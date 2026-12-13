import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DDL, SCHEMA_VERSION } from './schema.ts';

// Everything an operation needs to know about who is calling and where.
export type Ctx = {
  db: DatabaseSync;
  space: string;
  timezone: string;
  actor: string | null; // person id of the human the agent acts for
  client: string; // which agent made the call: "claude", "chatgpt", ...
  now: () => Date;
};

export type ContextOptions = {
  path: string;
  space?: string;
  timezone?: string;
  actor?: string;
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

// Opens the store and resolves the space and acting person, creating either
// on first use so there is no setup step.
export function openContext(opts: ContextOptions): Ctx {
  const db = openDb(opts.path);
  const now = opts.now ?? (() => new Date());
  const stamp = now().toISOString();

  const spaceName = opts.space ?? 'Home';
  let space = db.prepare('SELECT id, timezone FROM space WHERE name = ? COLLATE NOCASE').get(spaceName) as
    | { id: string; timezone: string }
    | undefined;
  if (!space) {
    space = { id: newId('sp'), timezone: opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
    db.prepare('INSERT INTO space (id, name, timezone, created_at) VALUES (?, ?, ?, ?)').run(
      space.id,
      spaceName,
      space.timezone,
      stamp,
    );
  }

  let actor: string | null = null;
  if (opts.actor) {
    const row = db
      .prepare('SELECT id FROM person WHERE space_id = ? AND name = ? COLLATE NOCASE')
      .get(space.id, opts.actor) as { id: string } | undefined;
    actor = row?.id ?? newId('pe');
    if (!row) {
      db.prepare(
        'INSERT INTO person (id, space_id, name, is_member, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(actor, space.id, opts.actor, stamp, stamp);
    } else {
      db.prepare('UPDATE person SET is_member = 1 WHERE id = ?').run(actor);
    }
  }

  return { db, space: space.id, timezone: space.timezone, actor, client: opts.client ?? 'unknown', now };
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

// Today's date (YYYY-MM-DD) in the space's timezone.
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
