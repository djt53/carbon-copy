// The five operations an agent uses: capture, find, view, update, review.
// None of them calls a model. The calling agent does the understanding;
// these keep the books.

import { ITEM_KINDS, ITEM_STATES, TOPIC_KINDS, TOPIC_STATES } from './schema.ts';
import type { Row } from './db.ts';
import { ensureAccount, inTx, newId, shiftDate, today } from './store.ts';
import type { Ctx, Unit } from './store.ts';

// An active task nobody has affirmed for this long, with no date ahead of it
// and no flag, is dormant: hidden from default views, never deleted.
export const DORMANT_DAYS = 30;

// Thrown for bad input. The message is written for the calling agent.
export class InputError extends Error {}

type Kind = (typeof ITEM_KINDS)[number];
type TopicSpec = string | { name: string; kind?: string };

export type ItemInput = {
  kind?: Kind;
  body: string;
  detail?: string;
  tags?: string[];
  topics?: TopicSpec[];
  people?: string[];
  owner?: string;
  waiting_on?: string;
  due?: string;
  not_before?: string;
  at?: string;
  repeat?: string;
  flagged?: boolean;
  private?: boolean;
  fields?: Record<string, unknown>;
  ref?: string;
  basis?: 'asserted' | 'inferred';
};

export type CaptureInput = { text: string; source?: string; key?: string; items?: ItemInput[] };

export type FindInput = {
  kind?: string;
  state?: string;
  tags?: string[];
  topic?: string;
  person?: string;
  owner?: string;
  waiting_on?: string;
  text?: string;
  due_by?: string;
  due_from?: string;
  flagged?: boolean;
  unfiled?: boolean;
  include_hidden?: boolean;
  limit?: number;
};

export type UpdateInput = { id: string } & Record<string, any>;

// ---------------------------------------------------------------- helpers

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const REPEAT = /^every (?:(\d+) )?(day|week|month|year)s?$/;

const stamp = (ctx: Ctx) => ctx.now().toISOString();

const all = (ctx: Ctx, sql: string, ...args: unknown[]): Promise<Row[]> => ctx.db.all(sql, args);
const get = async (ctx: Ctx, sql: string, ...args: unknown[]): Promise<Row | undefined> => (await ctx.db.all(sql, args))[0];

// A JSON array passed as one parameter, used as a set. The parameter is
// typed as text so that no driver encodes it as JSON a second time.
const LIST = `(SELECT jsonb_array_elements_text(?::text::jsonb))`;

function oneOf(value: unknown, allowed: readonly string[], name: string): string {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new InputError(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function dateOrNull(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE.test(value)) {
    throw new InputError(`${name} must be an ISO date (2027-01-31) or datetime (2027-01-31T09:00)`);
  }
  return value;
}

function repeatOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !REPEAT.test(value)) {
    throw new InputError('repeat must look like "every week" or "every 3 months" (day, week, month or year)');
  }
  return value;
}

// A tag says what something is (a decision, a question, a bookmark); a topic
// says what it is about. Tags are plain lowercase labels with no record of
// their own.
function cleanTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new InputError('tags must be a list of words');
  return [...new Set(value.map((v: string) => v.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))];
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new InputError(`${name} is required`);
  return value.trim();
}

async function logChange(ctx: Ctx, target: string, action: string, summary: string, data?: unknown): Promise<void> {
  await all(ctx, 'INSERT INTO change (id, at, account_id, client, target_id, action, summary, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId('ch'), stamp(ctx), ctx.account, ctx.client, target, action, summary, data ? JSON.stringify(data) : null);
}

// ---------------------------------------------------------------- visibility
//
// Everything is private to the account that owns it, with one exception: a
// topic can be shared with another account, who sees it once they accept.
// Sharing a topic shares every item about it, and about anything nested under
// it, unless the item is marked private.
//
// Only links made by the owner of the thing being linked count. Someone a
// topic is shared with can file its items under their own topics, or nest it
// under one, for their own use, but that never shows the items to anyone the
// owner did not share with.

const NESTED = `SELECT r.from_id FROM relation r JOIN seen ON r.to_id = seen.id
                 JOIN topic child ON child.id = r.from_id AND child.owner_id = r.owner_id
                 WHERE r.rel = 'part_of' AND r.ended_at IS NULL`;

// Ids of the topics this account can see, as a JSON array for LIST.
async function visibleTopics(ctx: Ctx): Promise<string> {
  const rows = await all(
    ctx,
    `WITH RECURSIVE seen(id) AS (
       SELECT id FROM topic WHERE owner_id = ?
       UNION SELECT topic_id FROM share WHERE account_id = ? AND accepted_at IS NOT NULL AND ended_at IS NULL
       UNION ${NESTED})
     SELECT id FROM seen`,
    ctx.account,
    ctx.account,
  );
  return JSON.stringify(rows.map((r) => r.id));
}

// Of the topics this account can see, the ids that someone other than their
// owner can see too.
async function sharedTopics(ctx: Ctx): Promise<Set<string>> {
  const rows = await all(
    ctx,
    `WITH RECURSIVE seen(id) AS (
       SELECT topic_id FROM share WHERE accepted_at IS NOT NULL AND ended_at IS NULL AND topic_id IN ${LIST}
       UNION ${NESTED})
     SELECT id FROM seen`,
    await visibleTopics(ctx),
  );
  return new Set(rows.map((r) => r.id));
}

// Takes two parameters: the account id, then visibleTopics().
const VISIBLE = `(i.owner_id = ? OR (i.private = 0 AND EXISTS (
  SELECT 1 FROM relation v WHERE v.from_id = i.id AND v.rel = 'about' AND v.ended_at IS NULL
     AND v.owner_id = i.owner_id AND v.to_id IN ${LIST})))`;
const vis = async (ctx: Ctx) => [ctx.account, await visibleTopics(ctx)];

// Looks a topic up by id or name among those the account can see, preferring
// its own when a name exists on both sides.
async function findTopic(ctx: Ctx, ref: string): Promise<Row | null> {
  const match = ref.startsWith('tp_') ? 'id = ?' : 'lower(name) = lower(?)';
  const row = await get(
    ctx,
    `SELECT * FROM topic WHERE ${match} AND id IN ${LIST} ORDER BY (owner_id = ?) DESC LIMIT 1`,
    ref.trim(),
    await visibleTopics(ctx),
    ctx.account,
  );
  return row ?? null;
}

// People are contacts in the account's own record. "me" is the account holder.
async function findPerson(ctx: Ctx, ref: string): Promise<Row | null> {
  const name = ref.trim();
  const row =
    name.toLowerCase() === 'me'
      ? await get(ctx, 'SELECT * FROM person WHERE owner_id = ? AND account_id = ?', ctx.account, ctx.account)
      : await get(ctx, `SELECT * FROM person WHERE owner_id = ? AND ${name.startsWith('pe_') ? 'id = ?' : 'lower(name) = lower(?)'}`, ctx.account, name);
  return row ?? null;
}

// Two accounts each keep their own row for the same human. Relations may
// point at either, so matching by person means matching all rows that stand
// for the same account. Takes two parameters: person id, person account id.
const SAME_PERSON = `(SELECT id FROM person WHERE id = ? OR account_id = ?)`;

// Topics and people are created by mention: naming one that does not exist
// brings it into being. `created` collects the names so the caller can tell
// the agent, which is how it notices an accidental near-duplicate.
async function ensureTopic(ctx: Ctx, spec: TopicSpec, created: string[]): Promise<string> {
  const name = text(typeof spec === 'string' ? spec : spec?.name, 'topic name');
  const kind = typeof spec === 'string' || !spec.kind ? null : oneOf(spec.kind, TOPIC_KINDS, 'topic kind');
  const existing = await findTopic(ctx, name);
  if (existing) return existing.id;
  const id = newId('tp');
  await all(ctx, 'INSERT INTO topic (id, owner_id, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    id, ctx.account, name, kind ?? 'reference', stamp(ctx), stamp(ctx));
  await logChange(ctx, id, 'created', `topic: ${name}`);
  created.push(name);
  return id;
}

async function ensurePerson(ctx: Ctx, rawName: unknown, created: string[]): Promise<string> {
  const name = text(rawName, 'person name');
  const existing = await findPerson(ctx, name);
  if (existing) return existing.id;
  const id = newId('pe');
  await all(ctx, 'INSERT INTO person (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', id, ctx.account, name, stamp(ctx), stamp(ctx));
  await logChange(ctx, id, 'created', `person: ${name}`);
  created.push(name);
  return id;
}

async function link(ctx: Ctx, from: string, rel: string, to: string, basis = 'asserted', reason?: string | null, owner = ctx.account): Promise<void> {
  await all(
    ctx,
    'INSERT INTO relation (id, owner_id, from_id, rel, to_id, reason, basis, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    newId('re'), owner, from, rel, to, reason ?? null, basis, stamp(ctx),
  );
}

// Ends live relations rather than deleting them. Omit `to` to end all of a
// kind. With `onlyMine`, ends only the ones this account made.
async function unlink(ctx: Ctx, from: string, rel: string, to?: string, onlyMine = false): Promise<void> {
  const sql = `UPDATE relation SET ended_at = ? WHERE from_id = ? AND rel = ? AND ended_at IS NULL${to ? ' AND to_id = ?' : ''}${onlyMine ? ' AND owner_id = ?' : ''}`;
  const args = [stamp(ctx), from, rel];
  if (to) args.push(to);
  if (onlyMine) args.push(ctx.account);
  await all(ctx, sql, ...args);
}

const DORMANT = `(i.kind = 'task' AND i.state = 'active' AND i.flagged = 0 AND
  GREATEST(substr(i.affirmed_at, 1, 10), coalesce(substr(i.due, 1, 10), ''), coalesce(substr(i.not_before, 1, 10), '')) < ?)`;
const DEFERRED = `(i.state = 'active' AND i.not_before IS NOT NULL AND substr(i.not_before, 1, 10) > ?)`;

const dormantCutoff = (ctx: Ctx) => shiftDate(today(ctx), -DORMANT_DAYS, 'day');

function isDormant(row: Row, cutoff: string): boolean {
  if (row.kind !== 'task' || row.state !== 'active' || row.flagged) return false;
  const latest = [row.affirmed_at, row.due, row.not_before].filter(Boolean).map((v: string) => v.slice(0, 10)).sort().pop();
  return latest < cutoff;
}

const rowById = async (ctx: Ctx, id: string) => (await get(ctx, 'SELECT * FROM item WHERE id = ?', id)) as Row;

// Turns item rows into what an agent sees: only the fields that are set, with
// relations resolved to names. An item shared from someone else's record only
// shows the topics this account can see, the people it has as contacts of its
// own, and the items it can open; the rest of the owner's record stays hidden.
async function hydrate(ctx: Ctx, rows: Row[]): Promise<Row[]> {
  if (!rows.length) return [];
  const raw = await all(
    ctx,
    `SELECT r.from_id, r.rel, r.to_id, r.owner_id, t.id AS topic_id, t.name AS topic_name,
            p.name AS person_name, p.owner_id AS person_owner,
            (SELECT m.name FROM person m WHERE m.owner_id = ? AND m.account_id = p.account_id ORDER BY m.created_at LIMIT 1) AS contact_name
       FROM relation r
       LEFT JOIN topic t ON t.id = r.to_id
       LEFT JOIN person p ON p.id = r.to_id
      WHERE r.ended_at IS NULL AND r.from_id IN ${LIST}`,
    ctx.account,
    JSON.stringify(rows.map((r) => r.id)),
  );
  const topicsSeen = new Set<string>(JSON.parse(await visibleTopics(ctx)));
  const linked = [...new Set(raw.filter((r) => r.to_id.startsWith('it_')).map((r) => r.to_id))];
  const itemsSeen = new Set(
    linked.length ? (await all(ctx, `SELECT i.id FROM item i WHERE i.id IN ${LIST} AND ${VISIBLE}`, JSON.stringify(linked), ...(await vis(ctx)))).map((r) => r.id) : [],
  );
  const rels = raw
    .map((r) => {
      if (r.topic_id) return topicsSeen.has(r.topic_id) ? { ...r, label: r.topic_name } : null;
      if (r.to_id.startsWith('pe_')) {
        const label = r.person_owner === ctx.account ? r.person_name : r.contact_name;
        return label ? { ...r, label } : null;
      }
      return itemsSeen.has(r.to_id) ? r : null;
    })
    .filter((r): r is Row => r !== null);
  const theirs = [...new Set(rows.map((r) => r.owner_id).filter((id) => id !== ctx.account))];
  const others = new Map(
    theirs.length ? (await all(ctx, `SELECT id, name FROM account WHERE id IN ${LIST}`, JSON.stringify(theirs))).map((a) => [a.id, a.name]) : [],
  );
  const shared = await sharedTopics(ctx);
  const cutoff = dormantCutoff(ctx);

  return rows.map((row) => {
    const mine = rels.filter((r) => r.from_id === row.id);
    const names = (rel: string, prefix: string) =>
      mine.filter((r) => r.rel === rel && r.to_id.startsWith(prefix)).map((r) => r.label as string);
    const targets = (rel: string) => mine.filter((r) => r.rel === rel).map((r) => r.to_id as string);

    const out: Row = { id: row.id, kind: row.kind, body: row.body, state: row.state };
    for (const key of ['detail', 'resolution', 'due', 'not_before', 'at', 'repeat', 'ref']) {
      if (row[key] !== null) out[key] = row[key];
    }
    if (row.tags) out.tags = JSON.parse(row.tags);
    if (row.fields) out.fields = JSON.parse(row.fields);
    if (row.flagged) out.flagged = true;
    if (names('about', 'tp_').length) out.topics = names('about', 'tp_');
    if (names('about', 'pe_').length) out.people = names('about', 'pe_');
    if (names('owner', 'pe_').length) out.owner = names('owner', 'pe_')[0];
    if (names('waiting_on', 'pe_').length) out.waiting_on = names('waiting_on', 'pe_')[0];
    if (targets('blocks').length) out.blocks = targets('blocks');
    if (targets('part_of').length) out.part_of = targets('part_of')[0];
    // Who else can see it, so the agent never has to guess.
    if (row.private) out.private = true;
    else if (mine.some((r) => r.rel === 'about' && r.owner_id === row.owner_id && shared.has(r.to_id))) out.shared = true;
    if (row.owner_id !== ctx.account) out.added_by = others.get(row.owner_id);
    if (isDormant(row, cutoff)) out.dormant = true;
    return out;
  });
}

async function getItem(ctx: Ctx, id: string): Promise<Row> {
  const row = await get(ctx, `SELECT * FROM item i WHERE i.id = ? AND ${VISIBLE}`, id, ...(await vis(ctx)));
  if (!row) throw new InputError(`No item with id ${id}`);
  return row;
}

const INSERT_ITEM = `INSERT INTO item (id, owner_id, kind, body, detail, tags, fields, ref, due, not_before, at, repeat,
                                       flagged, private, entry_id, affirmed_at, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

async function insertItem(ctx: Ctx, input: ItemInput, entryId: string | null, created: { topics: string[]; people: string[] }): Promise<string> {
  const kind = oneOf(input.kind ?? 'note', ITEM_KINDS, 'kind');
  const tags = cleanTags(input.tags);
  const id = newId('it');
  const now = stamp(ctx);
  await all(
      ctx,
      INSERT_ITEM,
      id,
      ctx.account,
      kind,
      text(input.body, 'body'),
      input.detail ?? null,
      tags.length ? JSON.stringify(tags) : null,
      input.fields ? JSON.stringify(input.fields) : null,
      input.ref ?? null,
      dateOrNull(input.due, 'due'),
      dateOrNull(input.not_before, 'not_before'),
      dateOrNull(input.at, 'at'),
      repeatOrNull(input.repeat),
      input.flagged ? 1 : 0,
      input.private ? 1 : 0,
      entryId,
      now,
      now,
      now,
    );
  const basis = oneOf(input.basis ?? 'asserted', ['asserted', 'inferred'], 'basis');
  for (const topic of input.topics ?? []) await link(ctx, id, 'about', await ensureTopic(ctx, topic, created.topics), basis);
  for (const person of input.people ?? []) await link(ctx, id, 'about', await ensurePerson(ctx, person, created.people), basis);
  if (input.owner) await link(ctx, id, 'owner', await ensurePerson(ctx, input.owner, created.people), basis);
  if (input.waiting_on) await link(ctx, id, 'waiting_on', await ensurePerson(ctx, input.waiting_on, created.people), basis);
  await logChange(ctx, id, 'created', `${kind}: ${input.body.trim()}`);
  return id;
}

// ---------------------------------------------------------------- capture

// Records what was said (an immutable entry) and the items found in it.
// Passing the same `key` again returns the first result instead of writing
// twice, so an agent can safely retry. The entry itself is never shared;
// only the items are, and only through a shared topic.
export function capture(outer: Ctx, input: CaptureInput): Promise<Row> {
  const body = text(input?.text, 'text');
  return inTx(outer, async (ctx) => {
    if (input.key) {
      const prior = await get(ctx, 'SELECT id FROM entry WHERE owner_id = ? AND idem_key = ?', ctx.account, input.key);
      if (prior) {
        const rows = await all(ctx, 'SELECT * FROM item WHERE entry_id = ? ORDER BY seq', prior.id);
        return { entry_id: prior.id, repeated: true, items: await hydrate(ctx, rows) };
      }
    }

    const entryId = newId('en');
    await all(ctx, 'INSERT INTO entry (id, owner_id, at, client, text, source, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
      entryId, ctx.account, stamp(ctx), ctx.client, body, input.source ?? null, input.key ?? null);

    if ((input.items ?? []).length > 50) throw new InputError('At most 50 items per capture');
    const created = { topics: [] as string[], people: [] as string[] };
    const rows: Row[] = [];
    for (const item of input.items ?? []) rows.push(await rowById(ctx, await insertItem(ctx, item, entryId, created)));

    const result: Row = { entry_id: entryId, items: await hydrate(ctx, rows) };
    if (created.topics.length) result.created_topics = created.topics;
    if (created.people.length) result.created_people = created.people;
    return result;
  });
}

// ---------------------------------------------------------------- find

// Structured query over items. By default returns active items and leaves
// out dormant and deferred ones, reporting how many were left out.
export async function find(ctx: Ctx, q: FindInput = {}): Promise<Row> {
  const where = [VISIBLE];
  const args: any[] = [...(await vis(ctx))];

  if (q.kind) {
    where.push('i.kind = ?');
    args.push(oneOf(q.kind, ITEM_KINDS, 'kind'));
  }
  const state = q.state ?? 'active';
  if (state !== 'any') {
    where.push('i.state = ?');
    args.push(oneOf(state, ITEM_STATES, 'state'));
  }

  if (q.topic) {
    const topic = await findTopic(ctx, q.topic);
    if (!topic) return { items: [], note: `No topic named "${q.topic}"` };
    where.push(`EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'about' AND r.to_id = ? AND r.ended_at IS NULL)`);
    args.push(topic.id);
  }
  const byPerson = async (ref: string, rels: string[]): Promise<boolean> => {
    const person = await findPerson(ctx, ref);
    if (!person) return false;
    where.push(
      `EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.ended_at IS NULL
               AND r.rel IN (${rels.map((r) => `'${r}'`).join(', ')}) AND r.to_id IN ${SAME_PERSON})`,
    );
    args.push(person.id, person.account_id);
    return true;
  };
  if (q.person && !(await byPerson(q.person, ['about', 'owner', 'waiting_on']))) return { items: [], note: `No person named "${q.person}"` };
  if (q.owner && !(await byPerson(q.owner, ['owner']))) return { items: [], note: `No person named "${q.owner}"` };
  if (q.waiting_on && !(await byPerson(q.waiting_on, ['waiting_on']))) return { items: [], note: `No person named "${q.waiting_on}"` };

  for (const tag of cleanTags(q.tags)) {
    where.push('EXISTS (SELECT 1 FROM jsonb_array_elements_text(i.tags::jsonb) AS j(tag) WHERE j.tag = ?)');
    args.push(tag);
  }
  if (q.text) {
    where.push('(i.body ILIKE ? OR i.detail ILIKE ?)');
    args.push(`%${q.text}%`, `%${q.text}%`);
  }
  if (q.due_by) {
    where.push('substr(i.due, 1, 10) <= ?');
    args.push(dateOrNull(q.due_by, 'due_by')!.slice(0, 10));
  }
  if (q.due_from) {
    where.push('substr(i.due, 1, 10) >= ?');
    args.push(dateOrNull(q.due_from, 'due_from')!.slice(0, 10));
  }
  if (q.flagged) where.push('i.flagged = 1');
  if (q.unfiled) {
    where.push(`NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'about' AND r.ended_at IS NULL)`);
  }

  const result: Row = {};
  if (!q.include_hidden) {
    const cutoff = dormantCutoff(ctx);
    const day = today(ctx);
    const hidden = (await get(
      ctx,
      `SELECT (COUNT(*) FILTER (WHERE ${DORMANT}))::int AS dormant, (COUNT(*) FILTER (WHERE ${DEFERRED} AND NOT ${DORMANT}))::int AS deferred
         FROM item i WHERE ${where.join(' AND ')}`,
      cutoff, day, cutoff, ...args,
    )) as Row;
    if (hidden.dormant || hidden.deferred) result.hidden = { dormant: hidden.dormant, deferred: hidden.deferred };
    where.push(`NOT ${DORMANT}`, `NOT ${DEFERRED}`);
    args.push(cutoff, day);
  }

  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const rows = await all(
    ctx,
    `SELECT * FROM item i WHERE ${where.join(' AND ')}
      ORDER BY i.flagged DESC, (COALESCE(i.due, i.at) IS NULL), COALESCE(i.due, i.at), i.created_at, i.seq
      LIMIT ?`,
    ...args, limit,
  );
  result.items = await hydrate(ctx, rows);
  return result;
}

// ---------------------------------------------------------------- update

// Changes one record. The id prefix says which kind: it_ (item), tp_ (topic)
// or pe_ (person). Any change to an item also affirms it.
export function update(outer: Ctx, input: UpdateInput): Promise<Row> {
  const id = text(input?.id, 'id');
  return inTx(outer, async (ctx) => {
    if (id.startsWith('it_')) return updateItem(ctx, input);
    if (id.startsWith('tp_')) return updateTopic(ctx, input);
    if (id.startsWith('pe_')) return updatePerson(ctx, input);
    throw new InputError('id must be an item (it_), topic (tp_) or person (pe_) id');
  });
}

async function updateItem(ctx: Ctx, input: UpdateInput): Promise<Row> {
  const before = await getItem(ctx, input.id);
  const set: Row = {};
  const has = (key: string) => input[key] !== undefined;

  if (has('body')) set.body = text(input.body, 'body');
  if (has('kind')) set.kind = oneOf(input.kind, ITEM_KINDS, 'kind');
  for (const key of ['detail', 'resolution', 'ref']) if (has(key)) set[key] = input[key] ?? null;
  for (const key of ['due', 'not_before', 'at']) if (has(key)) set[key] = dateOrNull(input[key], key);
  if (has('repeat')) set.repeat = repeatOrNull(input.repeat);
  if (has('flagged')) set.flagged = input.flagged ? 1 : 0;
  if (has('private')) {
    if (before.owner_id !== ctx.account) throw new InputError('Only the person who added an item can make it private or not');
    set.private = input.private ? 1 : 0;
  }
  if (has('add_tags') || has('remove_tags')) {
    const remove = new Set(cleanTags(input.remove_tags));
    const tags = [...new Set([...(before.tags ? JSON.parse(before.tags) : []), ...cleanTags(input.add_tags)])].filter((t) => !remove.has(t));
    set.tags = tags.length ? JSON.stringify(tags) : null;
  }
  if (has('fields')) {
    // Merge: a null value removes that key; null for the whole thing clears it.
    const merged: Row = input.fields === null ? {} : { ...(before.fields ? JSON.parse(before.fields) : {}), ...input.fields };
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
    set.fields = Object.keys(merged).length ? JSON.stringify(merged) : null;
  }
  if (has('state')) {
    set.state = oneOf(input.state, ITEM_STATES, 'state');
    if (set.state !== before.state) set.closed_at = set.state === 'active' ? null : stamp(ctx);
  }

  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.affirmed_at = stamp(ctx);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  await all(ctx, `UPDATE item SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...columns.map((c) => set[c]), input.id);

  // On someone else's item, only links you made yourself can be removed, so
  // nobody can take an item out of the owner's topics.
  const theirs = before.owner_id !== ctx.account;
  const created = { topics: [] as string[], people: [] as string[] };
  const relinked: string[] = [];
  for (const topic of input.add_topics ?? []) {
    await link(ctx, input.id, 'about', await ensureTopic(ctx, topic, created.topics));
    relinked.push('topics');
  }
  for (const name of input.remove_topics ?? []) {
    const topic = await findTopic(ctx, name);
    if (topic) await unlink(ctx, input.id, 'about', topic.id, theirs);
    relinked.push('topics');
  }
  for (const name of input.add_people ?? []) {
    await link(ctx, input.id, 'about', await ensurePerson(ctx, name, created.people));
    relinked.push('people');
  }
  for (const name of input.remove_people ?? []) {
    const person = await findPerson(ctx, name);
    if (person) await unlink(ctx, input.id, 'about', person.id, theirs);
    relinked.push('people');
  }
  for (const rel of ['owner', 'waiting_on']) {
    if (!has(rel)) continue;
    await unlink(ctx, input.id, rel);
    if (input[rel]) await link(ctx, input.id, rel, await ensurePerson(ctx, input[rel], created.people));
    relinked.push(rel);
  }
  for (const rel of ['blocks', 'part_of', 'supersedes']) {
    if (!has(rel)) continue;
    await unlink(ctx, input.id, rel);
    for (const target of [input[rel]].flat().filter(Boolean)) await link(ctx, input.id, rel, (await getItem(ctx, target)).id);
    relinked.push(rel);
  }

  const what = [...new Set([...changed, ...relinked])].filter((key) => key !== 'state' && key !== 'closed_at');
  const action = changed.includes('state') ? set.state : what.length ? 'updated' : 'affirmed';
  const previous = Object.fromEntries(changed.map((key) => [key, before[key]]));
  await logChange(ctx, input.id, action, `${action}${what.length ? ` (${what.join(', ')})` : ''}: ${set.body ?? before.body}`, previous);

  // Read back without the visibility filter: the caller could see the item a
  // moment ago and should see what they did to it.
  const after = await rowById(ctx, input.id);
  const result: Row = { item: (await hydrate(ctx, [after]))[0] };
  if (changed.includes('state') && after.state === 'done' && after.repeat && ['task', 'event'].includes(after.kind)) {
    result.next = (await hydrate(ctx, [await rowById(ctx, await spawnNext(ctx, after))]))[0];
  }
  if (created.topics.length) result.created_topics = created.topics;
  if (created.people.length) result.created_people = created.people;
  return result;
}

// Completing a repeating item creates its next occurrence, carrying the same
// relations and the same owner. Dates move forward by whole intervals until
// they are in the future.
async function spawnNext(ctx: Ctx, done: Row): Promise<string> {
  const [, count, unit] = REPEAT.exec(done.repeat)!;
  const every = Number(count ?? 1);
  const day = today(ctx);
  const anchor: string = done.due ?? done.at ?? done.not_before ?? day;
  let steps = 1;
  while (shiftDate(anchor, steps * every, unit as Unit).slice(0, 10) <= day && steps < 10000) steps++;
  const move = (value: string | null) => (value ? shiftDate(value, steps * every, unit as Unit) : null);

  const id = newId('it');
  const now = stamp(ctx);
  const hasDate = done.due || done.at || done.not_before;
  await all(
      ctx,
      INSERT_ITEM,
      id, done.owner_id, done.kind, done.body, done.detail, done.tags, done.fields, done.ref,
      hasDate ? move(done.due) : shiftDate(day, every, unit as Unit),
      move(done.not_before), move(done.at), done.repeat, done.flagged, done.private, done.entry_id, now, now, now,
    );
  const carried = await all(ctx, `SELECT owner_id, rel, to_id, reason, basis FROM relation WHERE from_id = ? AND ended_at IS NULL AND rel IN ('about', 'owner', 'part_of')`, done.id);
  for (const r of carried) await link(ctx, id, r.rel, r.to_id, r.basis, r.reason, r.owner_id);
  await logChange(ctx, id, 'created', `${done.kind} (repeats ${done.repeat}): ${done.body}`);
  return id;
}

async function updateTopic(ctx: Ctx, input: UpdateInput): Promise<Row> {
  if (input.accept || input.decline) return answerInvitation(ctx, input.id, Boolean(input.accept));
  const before = await findTopic(ctx, input.id);
  if (!before) throw new InputError(`No topic with id ${input.id}`);
  const owned = before.owner_id === ctx.account;
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = await get(ctx, 'SELECT id, name FROM topic WHERE owner_id = ? AND lower(name) = lower(?)', before.owner_id, set.name);
    if (clash && clash.id !== before.id) throw new InputError(`A topic named "${clash.name}" already exists (${clash.id})`);
  }
  if (input.kind !== undefined) set.kind = oneOf(input.kind, TOPIC_KINDS, 'kind');
  if (input.state !== undefined) set.state = oneOf(input.state, TOPIC_STATES, 'state');
  if (input.summary !== undefined) set.summary = input.summary ?? null;
  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  await all(ctx, `UPDATE topic SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...columns.map((c) => set[c]), before.id);

  if (input.part_of !== undefined) {
    if (!owned) throw new InputError('Only the person who owns a topic can nest it under another');
    await unlink(ctx, before.id, 'part_of');
    if (input.part_of) await link(ctx, before.id, 'part_of', await ensureTopic(ctx, input.part_of, []));
    changed.push('part_of');
  }

  const sharing = [...(input.share_with ?? []), ...(input.unshare_with ?? [])];
  if (sharing.length && !owned) {
    throw new InputError('Only the person who owns a topic can change who it is shared with');
  }
  for (const name of input.share_with ?? []) {
    changed.push(ctx.hosted ? `invited ${name}` : `shared with ${name}`);
    await shareTopic(ctx, before.id, name);
  }
  for (const name of input.unshare_with ?? []) {
    const who = recipient(ctx, name);
    await all(ctx, `UPDATE share SET ended_at = ? WHERE topic_id = ? AND ended_at IS NULL AND (account_id = ? OR email = ?)`,
      stamp(ctx), before.id, ...(await who));
    changed.push(`no longer shared with ${name}`);
  }

  await logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.filter((k) => k in before).map((k) => [k, before[k]])));
  return { topic: await topicRecord(ctx, (await findTopic(ctx, before.id))!) };
}

// Shares a topic with someone.
//
// Locally the name is a contact, an account is made for it on the spot and
// the share takes effect at once: one machine, one trusted user.
//
// Hosted, a share is an invitation to the email address the other person
// signs in with, and they see nothing until they accept. The reply is the
// same whether or not anyone has signed in with that address, so sharing
// cannot be used to find out who uses the record. Someone who has accepted a
// share from the caller before can be named instead, and their later shares
// from the caller take effect at once.
async function shareTopic(ctx: Ctx, topicId: string, ref: string): Promise<void> {
  const name = text(ref, 'who to share with');
  const insert = (account: string | null, email: string | null, accepted: string | null) =>
    all(ctx, 'INSERT INTO share (id, topic_id, account_id, email, granted_by, created_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      newId('sh'), topicId, account, email, ctx.account, stamp(ctx), accepted);

  if (!ctx.hosted) {
    const person = (await findPerson(ctx, name)) ?? (await findPerson(ctx, await ensurePerson(ctx, name, [])))!;
    let account = person.account_id;
    if (!account) {
      account = (await ensureAccount(ctx.db, person.name, stamp(ctx), ctx.timezone)).id;
      await all(ctx, 'UPDATE person SET account_id = ? WHERE id = ?', account, person.id);
    }
    if (account === ctx.account) throw new InputError('That topic is already yours');
    await insert(account, null, stamp(ctx));
    await introduce(ctx, account);
    return;
  }

  const [account, email] = await recipient(ctx, name);
  if (account === ctx.account) throw new InputError('That topic is already yours');
  // They already accepted something from the caller: no need to ask again.
  const known = account && (await get(ctx, 'SELECT 1 AS found FROM person WHERE owner_id = ? AND account_id = ?', account, ctx.account));
  await insert(account, email, known ? stamp(ctx) : null);
}

// Who a share or unshare refers to, as [account id or null, email or null].
// Hosted, an email address, or the name of a contact linked to an account.
async function recipient(ctx: Ctx, ref: string): Promise<[string | null, string | null]> {
  const name = text(ref, 'who to share with');
  if (!ctx.hosted || !name.includes('@')) {
    const known = await findPerson(ctx, name);
    if (known?.account_id) {
      const account = await get(ctx, 'SELECT email FROM account WHERE id = ?', known.account_id);
      return [known.account_id, account?.email?.toLowerCase() ?? null];
    }
    if (!ctx.hosted) return [null, null];
    throw new InputError(`To share with ${name}, give the email address they sign in with.`);
  }
  const email = name.toLowerCase();
  const account = await get(ctx, 'SELECT id FROM account WHERE lower(email) = ? ORDER BY created_at LIMIT 1', email);
  return [account?.id ?? null, email];
}

// Accepts or declines a topic someone shared with this account. Accepting
// gives each side a contact for the other.
async function answerInvitation(ctx: Ctx, topicId: string, accept: boolean): Promise<Row> {
  const invite = await get(ctx, 'SELECT id, granted_by FROM share WHERE topic_id = ? AND account_id = ? AND accepted_at IS NULL AND ended_at IS NULL', topicId, ctx.account);
  if (!invite) throw new InputError(`No invitation to topic ${topicId}. view lists any that are waiting.`);
  if (!accept) {
    await all(ctx, 'UPDATE share SET ended_at = ? WHERE id = ?', stamp(ctx), invite.id);
    await logChange(ctx, topicId, 'declined', 'declined an invitation');
    return { declined: topicId };
  }
  await all(ctx, 'UPDATE share SET accepted_at = ? WHERE id = ?', stamp(ctx), invite.id);
  await introduce(ctx, invite.granted_by);
  await introduce({ ...ctx, account: invite.granted_by }, ctx.account);
  await logChange(ctx, topicId, 'accepted', 'accepted an invitation');
  return { topic: await topicRecord(ctx, (await findTopic(ctx, topicId))!) };
}

// Topics others have offered this account that it has not answered yet.
async function invitations(ctx: Ctx): Promise<Row[]> {
  const rows = await all(
    ctx,
    `SELECT t.id, t.name, a.name AS from_name, a.email AS from_email FROM share s
       JOIN topic t ON t.id = s.topic_id JOIN account a ON a.id = s.granted_by
      WHERE s.account_id = ? AND s.accepted_at IS NULL AND s.ended_at IS NULL ORDER BY s.created_at`,
    ctx.account,
  );
  return rows.map((r) => ({ topic: r.id, name: r.name, from: r.from_email ? `${r.from_name} (${r.from_email})` : r.from_name }));
}

// Gives the other account a contact row for the caller, linked to the
// caller's account, so that "owner: David" in their record and "me" in
// David's mean the same person. Reuses an unlinked contact of the same name.
async function introduce(ctx: Ctx, other: string): Promise<void> {
  const me = (await get(ctx, 'SELECT name, email FROM account WHERE id = ?', ctx.account))!;
  if (await get(ctx, 'SELECT 1 AS found FROM person WHERE owner_id = ? AND account_id = ?', other, ctx.account)) return;
  const sameName = await get(ctx, 'SELECT id, account_id FROM person WHERE owner_id = ? AND lower(name) = lower(?)', other, me.name);
  if (sameName && !sameName.account_id) {
    await all(ctx, 'UPDATE person SET account_id = ? WHERE id = ?', ctx.account, sameName.id);
  } else {
    const label = sameName ? `${me.name} (${me.email ?? ctx.account})` : me.name;
    await all(ctx, 'INSERT INTO person (id, owner_id, name, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      newId('pe'), other, label, ctx.account, stamp(ctx), stamp(ctx));
  }
}

async function updatePerson(ctx: Ctx, input: UpdateInput): Promise<Row> {
  const before = await findPerson(ctx, input.id);
  if (!before) throw new InputError(`No person with id ${input.id}`);
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = await findPerson(ctx, set.name);
    if (clash && clash.id !== before.id) throw new InputError(`A person named "${clash.name}" already exists (${clash.id})`);
  }
  for (const key of ['context', 'contact']) if (input[key] !== undefined) set[key] = input[key] ?? null;
  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  await all(ctx, `UPDATE person SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...columns.map((c) => set[c]), before.id);
  await logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.map((k) => [k, before[k]])));
  return { person: personRecord(ctx, (await findPerson(ctx, before.id))!) };
}

// ---------------------------------------------------------------- view

async function topicRecord(ctx: Ctx, row: Row): Promise<Row> {
  const out: Row = { id: row.id, name: row.name, kind: row.kind, state: row.state };
  if (row.summary) out.summary = row.summary;
  const parent = await get(
    ctx,
    `SELECT t.name FROM relation r JOIN topic t ON t.id = r.to_id
      WHERE r.from_id = ? AND r.rel = 'part_of' AND r.ended_at IS NULL AND r.owner_id = ? AND t.id IN ${LIST}`,
    row.id, row.owner_id, await visibleTopics(ctx),
  );
  if (parent) out.part_of = parent.name;
  if (row.owner_id !== ctx.account) {
    out.owned_by = (await get(ctx, 'SELECT name FROM account WHERE id = ?', row.owner_id))!.name;
  }
  const shares = await all(
    ctx,
    `SELECT a.name FROM share s JOIN account a ON a.id = s.account_id
      WHERE s.topic_id = ? AND s.accepted_at IS NOT NULL AND s.ended_at IS NULL ORDER BY a.name`,
    row.id,
  );
  if (shares.length) out.shared_with = shares.map((s) => s.name);
  else if ((await sharedTopics(ctx)).has(row.id)) out.shared = 'through the topic it is part of';
  // Invitations not yet accepted, by the address they went to. Only the owner
  // sees these, and never whether anyone has signed in with that address.
  if (row.owner_id === ctx.account) {
    const pending = await all(ctx, 'SELECT email FROM share WHERE topic_id = ? AND accepted_at IS NULL AND ended_at IS NULL ORDER BY created_at, email', row.id);
    if (pending.length) out.invited = pending.map((s) => s.email);
  }
  return out;
}

function personRecord(ctx: Ctx, row: Row): Row {
  const out: Row = { id: row.id, name: row.name };
  if (row.context) out.context = row.context;
  if (row.contact) out.contact = row.contact;
  if (row.account_id === ctx.account) out.you = true;
  else if (row.account_id) out.has_account = true;
  return out;
}

function history(ctx: Ctx, where: string, args: any[], limit = 15): Promise<Row[]> {
  return vis(ctx).then((v) =>
    all(
      ctx,
      `SELECT c.at, c.summary, c.client, a.name AS "by"
         FROM change c JOIN account a ON a.id = c.account_id
        WHERE ${where}
          AND (c.target_id NOT LIKE 'it_%' OR EXISTS (SELECT 1 FROM item i WHERE i.id = c.target_id AND ${VISIBLE}))
        ORDER BY c.at DESC, c.seq DESC LIMIT ?`,
      ...args, ...v, limit,
    ),
  );
}

// The page as a view. With no ref: everything the account can see at a
// glance. With a topic or person (name or id): everything that refers to it,
// computed on demand.
export async function view(ctx: Ctx, input: { ref?: string; since?: string } = {}): Promise<Row> {
  if (input.since) return recent(ctx, dateOrNull(input.since, 'since')!);
  if (!input.ref) return overview(ctx);
  const topic = await findTopic(ctx, input.ref);
  if (topic) return topicView(ctx, topic);
  const person = await findPerson(ctx, input.ref);
  if (person) return personView(ctx, person);
  throw new InputError(`Nothing named "${input.ref}". Call view with no ref to see what exists.`);
}

// Everything that changed since a date, newest first: the answer to "what
// did you save today?" Covers every agent that wrote to the record, not just
// the one asking.
async function recent(ctx: Ctx, since: string): Promise<Row> {
  const changes = await all(
    ctx,
    `SELECT c.at, c.target_id AS id, c.summary, c.client, a.name AS "by"
       FROM change c JOIN account a ON a.id = c.account_id
      WHERE c.at >= ?
        AND (EXISTS (SELECT 1 FROM item i WHERE i.id = c.target_id AND ${VISIBLE})
             OR c.target_id IN ${LIST}
             OR EXISTS (SELECT 1 FROM person p WHERE p.id = c.target_id AND p.owner_id = ?))
      ORDER BY c.at DESC, c.seq DESC LIMIT 100`,
    since, ...(await vis(ctx)), await visibleTopics(ctx), ctx.account,
  );
  return { since, changes };
}

async function overview(ctx: Ctx): Promise<Row> {
  const v = await vis(ctx);
  const live = `r.rel = 'about' AND r.ended_at IS NULL AND ${VISIBLE}`;
  const topics = await all(
    ctx,
    `SELECT t.*,
            (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
              WHERE r.to_id = t.id AND i.state = 'active' AND ${live})::int AS active_items,
            (SELECT MAX(i.updated_at) FROM relation r JOIN item i ON i.id = r.from_id
              WHERE r.to_id = t.id AND ${live}) AS last_activity
       FROM topic t WHERE t.id IN ${LIST}
      ORDER BY (t.state = 'active') DESC, last_activity DESC NULLS LAST, t.name`,
    ...v, ...v, v[1],
  );
  const people = await all(
    ctx,
    `SELECT p.*,
            (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
              WHERE r.rel = 'owner' AND r.ended_at IS NULL AND i.state = 'active' AND ${VISIBLE}
                AND r.to_id IN (SELECT id FROM person WHERE id = p.id OR account_id = p.account_id))::int AS owns
       FROM person p WHERE p.owner_id = ? ORDER BY (p.account_id IS NOT DISTINCT FROM ?) DESC, p.name`,
    ...v, ctx.account, ctx.account,
  );
  const tags = await all(
    ctx,
    `SELECT j.tag, COUNT(*)::int AS active_items FROM item i, jsonb_array_elements_text(i.tags::jsonb) AS j(tag)
      WHERE i.state = 'active' AND i.tags IS NOT NULL AND ${VISIBLE} GROUP BY j.tag ORDER BY active_items DESC, j.tag`,
    ...v,
  );
  const topicRecords: Row[] = [];
  for (const t of topics) {
    const out = await topicRecord(ctx, t);
    if (t.active_items) out.active_items = t.active_items;
    if (t.last_activity) out.last_activity = t.last_activity;
    topicRecords.push(out);
  }
  const invited = await invitations(ctx);
  return {
    today: today(ctx),
    ...(invited.length ? { invitations: invited } : {}),
    topics: topicRecords,
    people: people.map((p) => ({ ...personRecord(ctx, p), ...(p.owns ? { owns: p.owns } : {}) })),
    tags,
  };
}

async function topicView(ctx: Ctx, topic: Row): Promise<Row> {
  const open = await find(ctx, { topic: topic.id, limit: 200 });
  const closed = await all(
    ctx,
    `SELECT i.* FROM item i JOIN relation r ON r.from_id = i.id
      WHERE r.to_id = ? AND r.rel = 'about' AND r.ended_at IS NULL AND i.state != 'active' AND ${VISIBLE}
      ORDER BY i.closed_at DESC NULLS LAST LIMIT 10`,
    topic.id, ...(await vis(ctx)),
  );
  const children = await all(
    ctx,
    `SELECT t.name FROM relation r JOIN topic t ON t.id = r.from_id AND t.owner_id = r.owner_id
      WHERE r.to_id = ? AND r.rel = 'part_of' AND r.ended_at IS NULL AND t.id IN ${LIST} ORDER BY t.name`,
    topic.id, await visibleTopics(ctx),
  );

  const out: Row = { topic: await topicRecord(ctx, topic) };
  if (children.length) out.contains = children.map((c) => c.name);
  for (const item of open.items as Row[]) (out[`${item.kind}s`] ??= []).push(item);
  if (open.hidden) out.hidden = open.hidden;
  if (closed.length) out.recently_closed = await hydrate(ctx, closed);
  out.history = await history(
    ctx,
    `(c.target_id = ? OR c.target_id IN (SELECT from_id FROM relation WHERE to_id = ? AND rel = 'about'))`,
    [topic.id, topic.id],
  );
  return out;
}

async function personView(ctx: Ctx, person: Row): Promise<Row> {
  const owns = (await find(ctx, { owner: person.id, limit: 200 })).items as Row[];
  const waiting = (await find(ctx, { waiting_on: person.id, limit: 200 })).items as Row[];
  const seen = new Set([...owns, ...waiting].map((item) => item.id));
  const about = ((await find(ctx, { person: person.id, limit: 200 })).items as Row[]).filter((item) => !seen.has(item.id));
  const out: Row = { person: personRecord(ctx, person) };
  if (owns.length) out.owns = owns;
  if (waiting.length) out.waiting_on_them = waiting;
  if (about.length) out.about = about;
  return out;
}

// ---------------------------------------------------------------- review

// The digest an agent reads before talking to its person: what is overdue,
// what is coming, who is being waited on, what has no home, and a capped
// number of dormant tasks to raise. The cap is deliberate. It is the only
// attention this system is allowed to spend on old commitments per review.
export async function review(ctx: Ctx, input: { for?: string; ask_limit?: number; horizon_days?: number } = {}): Promise<Row> {
  const day = today(ctx);
  const horizon = shiftDate(day, Math.min(Math.max(Number(input.horizon_days) || 7, 1), 90), 'day');
  const askLimit = Math.min(Math.max(Number(input.ask_limit ?? 3), 0), 10);
  const cutoff = dormantCutoff(ctx);

  const where = [`i.state = 'active'`, VISIBLE];
  const args: any[] = [...(await vis(ctx))];
  if (input.for) {
    const person = await findPerson(ctx, input.for);
    if (!person) throw new InputError(`No person named "${input.for}"`);
    // Theirs, or nobody's.
    where.push(
      `(EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.ended_at IS NULL AND r.to_id IN ${SAME_PERSON})
        OR NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.ended_at IS NULL))`,
    );
    args.push(person.id, person.account_id);
  }
  const base = where.join(' AND ');
  const select = async (extra: string, extraArgs: any[], order: string, limit: number) =>
    hydrate(ctx, await all(ctx, `SELECT * FROM item i WHERE ${base} AND ${extra} ORDER BY ${order}, i.seq LIMIT ?`, ...args, ...extraArgs, limit));

  const result: Row = { today: day };
  const invited = await invitations(ctx);
  if (invited.length) result.invitations = invited;
  const sections: Row = {
    overdue: await select(`i.kind = 'task' AND substr(i.due, 1, 10) < ? AND NOT ${DORMANT}`, [day, cutoff], 'i.due', 25),
    due_soon: await select(`i.kind = 'task' AND substr(i.due, 1, 10) BETWEEN ? AND ?`, [day, horizon], 'i.due', 25),
    events: await select(`i.kind = 'event' AND substr(i.at, 1, 10) BETWEEN ? AND ?`, [day, horizon], 'i.at', 25),
    waiting: await select(
      `EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'waiting_on' AND r.ended_at IS NULL) AND NOT ${DORMANT}`,
      [cutoff],
      'i.affirmed_at',
      25,
    ),
    unfiled: await select(
      `NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'about' AND r.ended_at IS NULL) AND NOT ${DORMANT}`,
      [cutoff],
      'i.created_at DESC',
      10,
    ),
  };
  for (const [name, items] of Object.entries(sections)) if (items.length) result[name] = items;

  const dormant = (await get(ctx, `SELECT COUNT(*)::int AS n FROM item i WHERE ${base} AND ${DORMANT}`, ...args, cutoff))!;
  if (dormant.n) {
    result.dormant = {
      count: dormant.n,
      ask: await select(DORMANT, [cutoff], 'i.affirmed_at', askLimit),
    };
  }
  return result;
}
