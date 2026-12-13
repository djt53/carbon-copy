import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DDL, SCHEMA_VERSION } from './schema.ts';

// Everything an operation needs to know about who is calling.
export type Ctx = {
  db: DatabaseSync;
  account: string; // id of the account the agent acts for
  timezone: string;
  client: string; // which agent made the call: "claude", "chatgpt", ...
  now: () => Date;
};

export type ContextOptions = {
  path: string;
  account?: string;
  timezone?: string;
  client?: string;
  now?: () => Date;
};

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (user_version === 0) {
    db.exec(DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } else if (user_version !== SCHEMA_VERSION) {
    throw new Error(`Store is schema version ${user_version}; this build expects ${SCHEMA_VERSION}`);
  }
  return db;
}

// Finds an account by name, creating it (and the person row that stands for
// the account holder in their own record) on first use. In the hosted
// product accounts come from sign-in; this is the local stand-in.
export function ensureAccount(db: DatabaseSync, name: string, stamp: string, timezone?: string): { id: string; timezone: string } {
  const existing = db.prepare('SELECT id, timezone FROM account WHERE name = ? COLLATE NOCASE').get(name) as
    | { id: string; timezone: string }
    | undefined;
  if (existing) return existing;
  const account = { id: newId('ac'), timezone: timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
  db.prepare('INSERT INTO account (id, name, timezone, created_at) VALUES (?, ?, ?, ?)').run(account.id, name, account.timezone, stamp);
  db.prepare('INSERT INTO person (id, owner_id, name, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    newId('pe'),
    account.id,
    name,
    account.id,
    stamp,
    stamp,
  );
  return account;
}

// Opens the store as one account, so there is no setup step.
export function openContext(opts: ContextOptions): Ctx {
  const db = openDb(opts.path);
  const now = opts.now ?? (() => new Date());
  const account = ensureAccount(db, opts.account ?? 'Owner', now().toISOString(), opts.timezone);
  return { db, account: account.id, timezone: account.timezone, client: opts.client ?? 'unknown', now };
}

// The same store seen as a different account.
export function asAccount(ctx: Ctx, name: string): Ctx {
  const account = ensureAccount(ctx.db, name, ctx.now().toISOString(), ctx.timezone);
  return { ...ctx, account: account.id, timezone: account.timezone };
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Today's date (YYYY-MM-DD) in the account's timezone.
export function today(ctx: Ctx): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ctx.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(ctx.now());
}

export type Unit = 'day' | 'week' | 'month' | 'year';

// Shifts the date part of an ISO date or datetime, keeping any time suffix.
// Month and year shifts clamp to the last day of the target month.
export function shiftDate(value: string, amount: number, unit: Unit): string {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number);
  const suffix = value.slice(10);
  let date: Date;
  if (unit === 'day' || unit === 'week') {
    date = new Date(Date.UTC(y, m - 1, d + amount * (unit === 'week' ? 7 : 1)));
  } else {
    const months = m - 1 + amount * (unit === 'year' ? 12 : 1);
    const lastDay = new Date(Date.UTC(y, months + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(y, months, Math.min(d, lastDay)));
  }
  return date.toISOString().slice(0, 10) + suffix;
}
