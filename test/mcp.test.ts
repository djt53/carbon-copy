import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocal } from '../src/core/pglite.ts';
import { openContext } from '../src/core/store.ts';
import { handle } from '../src/mcp/server.ts';

const call = async (ctx: any, id: number, name: string, args: object) =>
  (await handle(ctx, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })) as any;

test('lists five tools, each with a schema and annotations', async () => {
  const ctx = await openContext(await openLocal(), {});
  const { result } = (await handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' })) as any;
  assert.deepEqual(result.tools.map((t: any) => t.name), ['capture', 'find', 'view', 'update', 'review']);
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(tool.run, undefined);
  }
});

test('a tool call returns JSON text; bad input comes back as a tool error', async () => {
  const ctx = await openContext(await openLocal(), { account: 'David' });
  const ok = await call(ctx, 1, 'capture', { text: 'Dentist on Friday', items: [{ kind: 'event', body: 'Dentist', at: '2026-12-18T10:00' }] });
  assert.equal(JSON.parse(ok.result.content[0].text).items[0].kind, 'event');

  const bad = await call(ctx, 2, 'update', { id: 'it_missing', state: 'done' });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /No item/);
});

test('notifications get no reply and unknown methods get an error', async () => {
  const ctx = await openContext(await openLocal(), {});
  assert.equal(await handle(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(((await handle(ctx, { jsonrpc: '2.0', id: 9, method: 'resources/list' })) as any).error.code, -32601);
});

test('the stdio process speaks the protocol end to end and persists to disk', async () => {
  const db = join(mkdtempSync(join(tmpdir(), 'agent-pm-')), 'store.db');
  const run = (lines: object[]) =>
    new Promise<any[]>((resolve, reject) => {
      const child = spawn(process.execPath, ['src/mcp/main.ts'], {
        env: { ...process.env, AGENT_PM_DB: db, AGENT_PM_ACCOUNT: 'David' },
      });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.on('error', reject);
      child.on('close', () => resolve(out.trim().split('\n').map((line) => JSON.parse(line))));
      child.stdin.end(lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    });

  const first = await run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capture', arguments: { text: 'Buy salt', items: [{ kind: 'task', body: 'Buy salt', topics: ['House'] }] } } },
  ]);
  assert.equal(first.length, 2);
  assert.equal(first[0].result.serverInfo.name, 'carbon-copy');

  const second = await run([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'view', arguments: { ref: 'House' } } }]);
  assert.equal(JSON.parse(second[0].result.content[0].text).tasks[0].body, 'Buy salt');
});
