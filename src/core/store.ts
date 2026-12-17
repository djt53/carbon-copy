import { randomBytes } from 'node:crypto';
import type { Db, Row } from './db.ts';

// Everything an operation needs to know about who is calling.
export type Ctx = {
  db: Db;
  account: string; // id of the account the agent acts for
  timezone: string;
  client: string; // which agent made the call: "claude", "chatgpt", ...
  now: () => Date;
  // True when accounts come from sign-in. Sharing then goes by email address
  // instead of creating an account on the spot.
  hosted: boolean;
};

export type ContextOptions = { account?: string; timezone?: string; client?: string; now?: () => Date };

export type SignedIn = { authId: string; email?: string; name?: string; timezone?: string; client?: string; now?: () => Date };

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

async function createAccount(db: Db, fields: { name: string; timezone: string; authId?: string; email?: string }, stamp: string): Promise<Row> {
  const account = { id: newId('ac'), name: fields.name, timezone: fields.timezone };
  await db.all('INSERT INTO account (id, name, timezone, auth_id, email, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
    account.id,
    fields.name,
    fields.timezone,
    fields.authId ?? null,
    fields.email ?? null,
    stamp,
  ]);
  // The person row that stands for the account holder in their own record.
  await db.all('INSERT INTO person (id, owner_id, name, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
    newId('pe'),
    account.id,
    fields.name,
    account.id,
    stamp,
    stamp,
  ]);
  return account;
}

// Finds a local account by name, creating it on first use. Only for stores
// with no sign-in: one machine, one trusted user.
export async function ensureAccount(db: Db, name: string, stamp: string, timezone?: string): Promise<Row> {
  const [existing] = await db.all('SELECT id, timezone FROM account WHERE auth_id IS NULL AND lower(name) = lower(?) ORDER BY created_at LIMIT 1', [name]);
  return existing ?? createAccount(db, { name, timezone: timezone ?? localZone() }, stamp);
}

// Opens a local store as one account, so there is no setup step.
export async function openContext(db: Db, opts: ContextOptions = {}): Promise<Ctx> {
  const now = opts.now ?? (() => new Date());
  const account = await ensureAccount(db, opts.account ?? 'Owner', now().toISOString(), opts.timezone);
  return { db, account: account.id, timezone: account.timezone, client: opts.client ?? 'unknown', now, hosted: false };
}

// The context for someone who signed in. Their account is created the first
// time any of their agents calls, and follows later changes to their name,
// email or timezone.
export async function signedIn(db: Db, who: SignedIn): Promise<Ctx> {
  const now = who.now ?? (() => new Date());
  const name = who.name?.trim() || who.email?.split('@')[0] || 'Me';
  let [account] = await db.all('SELECT id, name, timezone, email FROM account WHERE auth_id = ?', [who.authId]);
  if (!account) {
    account = await db.tx((tx) => createAccount(tx, { name, timezone: who.timezone ?? 'UTC', authId: who.authId, email: who.email }, now().toISOString()));
  } else {
    const timezone = who.timezone ?? account.timezone;
    const email = who.email ?? account.email;
    if (timezone !== account.timezone || email !== account.email) {
      await db.all('UPDATE account SET timezone = ?, email = ? WHERE id = ?', [timezone, email, account.id]);
      account.timezone = timezone;
    }
  }
  // Invitations sent to this address before the account existed now reach it.
  if (who.email) {
    await db.all('UPDATE share SET account_id = ? WHERE account_id IS NULL AND email = lower(?) AND ended_at IS NULL', [account.id, who.email]);
  }
  return { db, account: account.id, timezone: account.timezone, client: who.client ?? 'unknown', now, hosted: true };
}

// The same local store seen as a different account.
export async function asAccount(ctx: Ctx, name: string): Promise<Ctx> {
  const account = await ensureAccount(ctx.db, name, ctx.now().toISOString(), ctx.timezone);
  return { ...ctx, account: account.id, timezone: account.timezone };
}

// Runs fn in one transaction, with a context bound to it.
export function inTx<T>(ctx: Ctx, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  return ctx.db.tx((db) => fn({ ...ctx, db }));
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
