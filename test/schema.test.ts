import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DDL, LOCKDOWN } from '../src/core/schema.ts';

// The hosted database is reached only by the MCP function. Any table left out
// of LOCKDOWN would be open to Supabase's Data API under its default grants.
test('every table is locked down', () => {
  const tables = [...DDL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]).sort();
  const locked = [...LOCKDOWN.matchAll(/ALTER TABLE (\w+) ENABLE ROW LEVEL SECURITY/g)].map((m) => m[1]).sort();
  assert.deepEqual(locked, tables);
});
