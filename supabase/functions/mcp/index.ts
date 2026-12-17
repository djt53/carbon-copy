// The hosted MCP server: Streamable HTTP, stateless, one JSON response per
// request. It checks the caller's token from Supabase Auth, opens the record
// as that person, and hands the message to the same handler the local stdio
// server uses.

import postgres from 'npm:postgres@3.4.7';
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5.9.6';
import { numbered } from '../../../src/core/db.ts';
import type { Db, Row } from '../../../src/core/db.ts';
import { signedIn } from '../../../src/core/store.ts';
import { handle } from '../../../src/mcp/server.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const RESOURCE = `${SUPABASE_URL}/functions/v1/mcp`;
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false, idle_timeout: 20, connect_timeout: 10 });
const keys = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

function wrap(q: any, inTx = false): Db {
  return {
    all: async (text, params = []) => [...(await q.unsafe(numbered(text), params as any[]))] as Row[],
    tx: (fn) => (inTx ? fn(wrap(q, true)) : q.begin((t: any) => fn(wrap(t, true)))),
    exec: async (text) => void (await q.unsafe(text)),
    close: async () => {},
  };
}
const db = wrap(sql);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Expose-Headers': 'WWW-Authenticate',
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS, ...headers } });

const unauthorized = (why: string) =>
  json({ error: 'unauthorized', error_description: why }, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${METADATA}"` });

// Which agent a token belongs to. Clients register themselves, so the id in
// the token is random; the name they registered with is what we record.
const clientNames = new Map<string, string>();
async function clientName(id: unknown): Promise<string> {
  if (typeof id !== 'string' || !id) return 'unknown';
  if (!clientNames.has(id)) {
    let name = 'unknown';
    try {
      const [row] = await sql.unsafe('SELECT client_name FROM auth.oauth_clients WHERE id::text = $1 LIMIT 1', [id]);
      if (row?.client_name) name = String(row.client_name).trim().toLowerCase().slice(0, 40);
    } catch (err) {
      console.error('client lookup failed', err);
    }
    clientNames.set(id, name);
  }
  return clientNames.get(id)!;
}

Deno.serve(async (req) => {
  const path = new URL(req.url).pathname;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (path.includes('oauth-protected-resource')) {
    return json({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'], resource_name: 'Carbon Copy' });
  }

  const token = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return unauthorized('Sign in to use this record.');
  let claims: Record<string, any>;
  try {
    claims = (await jwtVerify(token, keys, { issuer: ISSUER, audience: 'authenticated' })).payload;
  } catch {
    return unauthorized('The token is invalid or has expired.');
  }
  if (!claims.sub || claims.is_anonymous) return unauthorized('Sign in to use this record.');

  // No stream to offer: every reply goes back on the request that asked.
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405, { Allow: 'POST, OPTIONS' });

  // A ceiling on what one request may carry, so nobody can fill the database
  // or hold the function with one call.
  if (Number(req.headers.get('content-length') ?? 0) > 1_000_000) return json({ error: 'Request too large.' }, 413);
  let body: any;
  try {
    const raw = await req.text();
    if (raw.length > 1_000_000) return json({ error: 'Request too large.' }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  try {
    const meta = claims.user_metadata ?? {};
    const ctx = await signedIn(db, {
      authId: claims.sub,
      email: claims.email || undefined,
      name: meta.name || meta.full_name,
      timezone: meta.timezone,
      client: await clientName(claims.client_id),
    });
    const messages = Array.isArray(body) ? body : [body];
    if (messages.length > 20) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'At most 20 messages per request' } }, 400);
    const replies = [];
    for (const message of messages) {
      const reply = await handle(ctx, message);
      if (reply) replies.push(reply);
    }
    if (!replies.length) return new Response(null, { status: 202, headers: CORS });
    return json(Array.isArray(body) ? replies : replies[0]);
  } catch (err) {
    console.error(err);
    return json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32603, message: 'Internal error' } }, 500);
  }
});
