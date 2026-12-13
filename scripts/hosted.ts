// Applies the schema to the hosted database, or runs one SQL statement on it.
//
//   node scripts/hosted.ts migrate
//   node scripts/hosted.ts sql "select count(*) from account"
//
// Uses the Supabase Management API with the token in ~/.agent-pm/supabase-token.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DDL, LOCKDOWN } from '../src/core/schema.ts';

const REF = 'apnmhbuhaqabrzfhucua';
const token = readFileSync(join(homedir(), '.agent-pm', 'supabase-token'), 'utf8').trim();

async function query(sql: string): Promise<unknown> {
  const res = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: sql }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${body}`);
  return JSON.parse(body);
}

const [command, arg] = process.argv.slice(2);
if (command === 'migrate') {
  await query(DDL + LOCKDOWN);
  console.log(await query(`select tablename, rowsecurity from pg_tables where schemaname = 'public' order by 1`));
} else if (command === 'sql' && arg) {
  console.log(JSON.stringify(await query(arg), null, 1));
} else {
  console.error('usage: node scripts/hosted.ts migrate | sql "<statement>"');
  process.exit(1);
}
