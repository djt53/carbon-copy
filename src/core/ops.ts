// The five operations an agent uses: capture, find, view, update, review.
// None of them calls a model. The calling agent does the understanding;
// these keep the books.

import { ITEM_KINDS, ITEM_STATES, TOPIC_KINDS, TOPIC_STATES } from './schema.ts';
import { ensureAccount, newId, shiftDate, today, tx } from './store.ts';
import type { Ctx, Unit } from './store.ts';

// An active task nobody has affirmed for this long, with no date ahead of it
// and no flag, is dormant: hidden from default views, never deleted.
export const DORMANT_DAYS = 30;

// Thrown for bad input. The message is written for the calling agent.
export class InputError extends Error {}

type Kind = (typeof ITEM_KINDS)[number];
type TopicSpec = string | { name: string; kind?: string };
type Row = Record<string, any>;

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

function logChange(ctx: Ctx, target: string, action: string, summary: string, data?: unknown): void {
  ctx.db
    .prepare('INSERT INTO change (id, at, account_id, client, target_id, action, summary, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(newId('ch'), stamp(ctx), ctx.account, ctx.client, target, action, summary, data ? JSON.stringify(data) : null);
}

// ---------------------------------------------------------------- visibility
//
// Everything is private to the account that owns it, with one exception: a
// topic can be shared with another account. Sharing a topic shares every
// item about it, and about anything nested under it, unless the item is
// marked private.

const NESTED = `SELECT r.from_id FROM relation r JOIN seen ON r.to_id = seen.id
                 WHERE r.rel = 'part_of' AND r.ended_at IS NULL AND r.from_id LIKE 'tp_%'`;

// Ids of the topics this account can see, as a JSON array for json_each.
function visibleTopics(ctx: Ctx): string {
  const rows = ctx.db
    .prepare(
      `WITH RECURSIVE seen(id) AS (
         SELECT id FROM topic WHERE owner_id = ?
         UNION SELECT topic_id FROM share WHERE account_id = ? AND ended_at IS NULL
         UNION ${NESTED})
       SELECT id FROM seen`,
    )
    .all(ctx.account, ctx.account) as Row[];
  return JSON.stringify(rows.map((r) => r.id));
}

// Ids of topics that someone other than their owner can see.
function sharedTopics(ctx: Ctx): Set<string> {
  const rows = ctx.db
    .prepare(
      `WITH RECURSIVE seen(id) AS (SELECT topic_id FROM share WHERE ended_at IS NULL UNION ${NESTED})
       SELECT id FROM seen`,
    )
    .all() as Row[];
  return new Set(rows.map((r) => r.id));
}

// Takes two parameters: the account id, then visibleTopics().
const VISIBLE = `(i.owner_id = ? OR (i.private = 0 AND EXISTS (
  SELECT 1 FROM relation v WHERE v.from_id = i.id AND v.rel = 'about' AND v.ended_at IS NULL
     AND v.to_id IN (SELECT value FROM json_each(?)))))`;
const vis = (ctx: Ctx) => [ctx.account, visibleTopics(ctx)];

// Looks a topic up by id or name among those the account can see, preferring
// its own when a name exists on both sides.
function findTopic(ctx: Ctx, ref: string): Row | null {
  const column = ref.startsWith('tp_') ? 'id' : 'name';
  const row = ctx.db
    .prepare(
      `SELECT * FROM topic WHERE ${column} = ? COLLATE NOCASE AND id IN (SELECT value FROM json_each(?))
        ORDER BY owner_id = ? DESC LIMIT 1`,
    )
    .get(ref.trim(), visibleTopics(ctx), ctx.account);
  return (row as Row) ?? null;
}

// People are contacts in the account's own record. "me" is the account holder.
function findPerson(ctx: Ctx, ref: string): Row | null {
  const name = ref.trim();
  const row =
    name.toLowerCase() === 'me'
      ? ctx.db.prepare('SELECT * FROM person WHERE owner_id = ? AND account_id = ?').get(ctx.account, ctx.account)
      : ctx.db
          .prepare(`SELECT * FROM person WHERE owner_id = ? AND ${name.startsWith('pe_') ? 'id' : 'name'} = ? COLLATE NOCASE`)
          .get(ctx.account, name);
  return (row as Row) ?? null;
}

// Two accounts each keep their own row for the same human. Relations may
// point at either, so matching by person means matching all rows that stand
// for the same account. Takes two parameters: person id, person account id.
const SAME_PERSON = `(SELECT id FROM person WHERE id = ? OR account_id = ?)`;

// Topics and people are created by mention: naming one that does not exist
// brings it into being. `created` collects the names so the caller can tell
// the agent, which is how it notices an accidental near-duplicate.
function ensureTopic(ctx: Ctx, spec: TopicSpec, created: string[]): string {
  const name = text(typeof spec === 'string' ? spec : spec?.name, 'topic name');
  const kind = typeof spec === 'string' || !spec.kind ? null : oneOf(spec.kind, TOPIC_KINDS, 'topic kind');
  const existing = findTopic(ctx, name);
  if (existing) return existing.id;
  const id = newId('tp');
  ctx.db
    .prepare('INSERT INTO topic (id, owner_id, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, ctx.account, name, kind ?? 'reference', stamp(ctx), stamp(ctx));
  logChange(ctx, id, 'created', `topic: ${name}`);
  created.push(name);
  return id;
}

function ensurePerson(ctx: Ctx, rawName: unknown, created: string[]): string {
  const name = text(rawName, 'person name');
  const existing = findPerson(ctx, name);
  if (existing) return existing.id;
  const id = newId('pe');
  ctx.db
    .prepare('INSERT INTO person (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, ctx.account, name, stamp(ctx), stamp(ctx));
  logChange(ctx, id, 'created', `person: ${name}`);
  created.push(name);
  return id;
}

function link(ctx: Ctx, from: string, rel: string, to: string, basis = 'asserted', reason?: string): void {
  ctx.db
    .prepare(
      'INSERT INTO relation (id, owner_id, from_id, rel, to_id, reason, basis, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    )
    .run(newId('re'), ctx.account, from, rel, to, reason ?? null, basis, stamp(ctx));
}

// Ends live relations rather than deleting them. Omit `to` to end all of a kind.
function unlink(ctx: Ctx, from: string, rel: string, to?: string): void {
  const sql = `UPDATE relation SET ended_at = ? WHERE from_id = ? AND rel = ? AND ended_at IS NULL${to ? ' AND to_id = ?' : ''}`;
  const args = [stamp(ctx), from, rel];
  if (to) args.push(to);
  ctx.db.prepare(sql).run(...args);
}

const DORMANT = `(i.kind = 'task' AND i.state = 'active' AND i.flagged = 0 AND
  max(substr(i.affirmed_at, 1, 10), coalesce(substr(i.due, 1, 10), ''), coalesce(substr(i.not_before, 1, 10), '')) < ?)`;
const DEFERRED = `(i.state = 'active' AND i.not_before IS NOT NULL AND substr(i.not_before, 1, 10) > ?)`;

const dormantCutoff = (ctx: Ctx) => shiftDate(today(ctx), -DORMANT_DAYS, 'day');

function isDormant(row: Row, cutoff: string): boolean {
  if (row.kind !== 'task' || row.state !== 'active' || row.flagged) return false;
  const latest = [row.affirmed_at, row.due, row.not_before].filter(Boolean).map((v: string) => v.slice(0, 10)).sort().pop();
  return latest < cutoff;
}

const rowById = (ctx: Ctx, id: string) => ctx.db.prepare('SELECT * FROM item WHERE id = ?').get(id) as Row;

// Turns item rows into what an agent sees: only the fields that are set, with
// relations resolved to names.
function hydrate(ctx: Ctx, rows: Row[]): Row[] {
  if (!rows.length) return [];
  const marks = rows.map(() => '?').join(', ');
  const rels = ctx.db
    .prepare(
      `SELECT r.from_id, r.rel, r.to_id, COALESCE(t.name, p.name) AS label
         FROM relation r
         LEFT JOIN topic t ON t.id = r.to_id
         LEFT JOIN person p ON p.id = r.to_id
        WHERE r.ended_at IS NULL AND r.from_id IN (${marks})`,
    )
    .all(...rows.map((r) => r.id)) as Row[];
  const others = new Map(
    (ctx.db.prepare('SELECT id, name FROM account WHERE id != ?').all(ctx.account) as Row[]).map((a) => [a.id, a.name]),
  );
  const shared = sharedTopics(ctx);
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
    else if (mine.some((r) => r.rel === 'about' && shared.has(r.to_id))) out.shared = true;
    if (row.owner_id !== ctx.account) out.added_by = others.get(row.owner_id);
    if (isDormant(row, cutoff)) out.dormant = true;
    return out;
  });
}

function getItem(ctx: Ctx, id: string): Row {
  const row = ctx.db.prepare(`SELECT * FROM item i WHERE i.id = ? AND ${VISIBLE}`).get(id, ...vis(ctx)) as Row | undefined;
  if (!row) throw new InputError(`No item with id ${id}`);
  return row;
}

const INSERT_ITEM = `INSERT INTO item (id, owner_id, kind, body, detail, tags, fields, ref, due, not_before, at, repeat,
                                       flagged, private, entry_id, affirmed_at, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function insertItem(ctx: Ctx, input: ItemInput, entryId: string | null, created: { topics: string[]; people: string[] }): string {
  const kind = oneOf(input.kind ?? 'note', ITEM_KINDS, 'kind');
  const tags = cleanTags(input.tags);
  const id = newId('it');
  const now = stamp(ctx);
  ctx.db
    .prepare(INSERT_ITEM)
    .run(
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
  for (const topic of input.topics ?? []) link(ctx, id, 'about', ensureTopic(ctx, topic, created.topics), basis);
  for (const person of input.people ?? []) link(ctx, id, 'about', ensurePerson(ctx, person, created.people), basis);
  if (input.owner) link(ctx, id, 'owner', ensurePerson(ctx, input.owner, created.people), basis);
  if (input.waiting_on) link(ctx, id, 'waiting_on', ensurePerson(ctx, input.waiting_on, created.people), basis);
  logChange(ctx, id, 'created', `${kind}: ${input.body.trim()}`);
  return id;
}

// ---------------------------------------------------------------- capture

// Records what was said (an immutable entry) and the items found in it.
// Passing the same `key` again returns the first result instead of writing
// twice, so an agent can safely retry. The entry itself is never shared;
// only the items are, and only through a shared topic.
export function capture(ctx: Ctx, input: CaptureInput): Row {
  const body = text(input?.text, 'text');
  return tx(ctx.db, () => {
    if (input.key) {
      const prior = ctx.db
        .prepare('SELECT id FROM entry WHERE owner_id = ? AND idem_key = ?')
        .get(ctx.account, input.key) as Row | undefined;
      if (prior) {
        const rows = ctx.db.prepare('SELECT * FROM item WHERE entry_id = ? ORDER BY rowid').all(prior.id) as Row[];
        return { entry_id: prior.id, repeated: true, items: hydrate(ctx, rows) };
      }
    }

    const entryId = newId('en');
    ctx.db
      .prepare('INSERT INTO entry (id, owner_id, at, client, text, source, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(entryId, ctx.account, stamp(ctx), ctx.client, body, input.source ?? null, input.key ?? null);

    const created = { topics: [] as string[], people: [] as string[] };
    const ids = (input.items ?? []).map((item) => insertItem(ctx, item, entryId, created));

    const result: Row = { entry_id: entryId, items: hydrate(ctx, ids.map((id) => rowById(ctx, id))) };
    if (created.topics.length) result.created_topics = created.topics;
    if (created.people.length) result.created_people = created.people;
    return result;
  });
}

// ---------------------------------------------------------------- find

// Structured query over items. By default returns active items and leaves
// out dormant and deferred ones, reporting how many were left out.
export function find(ctx: Ctx, q: FindInput = {}): Row {
  const where = [VISIBLE];
  const args: any[] = [...vis(ctx)];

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
    const topic = findTopic(ctx, q.topic);
    if (!topic) return { items: [], note: `No topic named "${q.topic}"` };
    where.push(`EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'about' AND r.to_id = ? AND r.ended_at IS NULL)`);
    args.push(topic.id);
  }
  const byPerson = (ref: string, rels: string[]): boolean => {
    const person = findPerson(ctx, ref);
    if (!person) return false;
    where.push(
      `EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.ended_at IS NULL
               AND r.rel IN (${rels.map((r) => `'${r}'`).join(', ')}) AND r.to_id IN ${SAME_PERSON})`,
    );
    args.push(person.id, person.account_id);
    return true;
  };
  if (q.person && !byPerson(q.person, ['about', 'owner', 'waiting_on'])) return { items: [], note: `No person named "${q.person}"` };
  if (q.owner && !byPerson(q.owner, ['owner'])) return { items: [], note: `No person named "${q.owner}"` };
  if (q.waiting_on && !byPerson(q.waiting_on, ['waiting_on'])) return { items: [], note: `No person named "${q.waiting_on}"` };

  for (const tag of cleanTags(q.tags)) {
    where.push('EXISTS (SELECT 1 FROM json_each(i.tags) WHERE value = ?)');
    args.push(tag);
  }
  if (q.text) {
    where.push('(i.body LIKE ? OR i.detail LIKE ?)');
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
    const hidden = ctx.db
      .prepare(
        `SELECT COALESCE(SUM(${DORMANT}), 0) AS dormant, COALESCE(SUM(${DEFERRED} AND NOT ${DORMANT}), 0) AS deferred
           FROM item i WHERE ${where.join(' AND ')}`,
      )
      .get(cutoff, day, cutoff, ...args) as Row;
    if (hidden.dormant || hidden.deferred) result.hidden = { dormant: hidden.dormant, deferred: hidden.deferred };
    where.push(`NOT ${DORMANT}`, `NOT ${DEFERRED}`);
    args.push(cutoff, day);
  }

  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM item i WHERE ${where.join(' AND ')}
        ORDER BY i.flagged DESC, COALESCE(i.due, i.at) IS NULL, COALESCE(i.due, i.at), i.created_at
        LIMIT ?`,
    )
    .all(...args, limit) as Row[];
  result.items = hydrate(ctx, rows);
  return result;
}

// ---------------------------------------------------------------- update

// Changes one record. The id prefix says which kind: it_ (item), tp_ (topic)
// or pe_ (person). Any change to an item also affirms it.
export function update(ctx: Ctx, input: UpdateInput): Row {
  const id = text(input?.id, 'id');
  return tx(ctx.db, () => {
    if (id.startsWith('it_')) return updateItem(ctx, input);
    if (id.startsWith('tp_')) return updateTopic(ctx, input);
    if (id.startsWith('pe_')) return updatePerson(ctx, input);
    throw new InputError('id must be an item (it_), topic (tp_) or person (pe_) id');
  });
}

function updateItem(ctx: Ctx, input: UpdateInput): Row {
  const before = getItem(ctx, input.id);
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
  ctx.db
    .prepare(`UPDATE item SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
    .run(...columns.map((c) => set[c]), input.id);

  const created = { topics: [] as string[], people: [] as string[] };
  const relinked: string[] = [];
  for (const topic of input.add_topics ?? []) {
    link(ctx, input.id, 'about', ensureTopic(ctx, topic, created.topics));
    relinked.push('topics');
  }
  for (const name of input.remove_topics ?? []) {
    const topic = findTopic(ctx, name);
    if (topic) unlink(ctx, input.id, 'about', topic.id);
    relinked.push('topics');
  }
  for (const name of input.add_people ?? []) {
    link(ctx, input.id, 'about', ensurePerson(ctx, name, created.people));
    relinked.push('people');
  }
  for (const name of input.remove_people ?? []) {
    const person = findPerson(ctx, name);
    if (person) unlink(ctx, input.id, 'about', person.id);
    relinked.push('people');
  }
  for (const rel of ['owner', 'waiting_on']) {
    if (!has(rel)) continue;
    unlink(ctx, input.id, rel);
    if (input[rel]) link(ctx, input.id, rel, ensurePerson(ctx, input[rel], created.people));
    relinked.push(rel);
  }
  for (const rel of ['blocks', 'part_of', 'supersedes']) {
    if (!has(rel)) continue;
    unlink(ctx, input.id, rel);
    for (const target of [input[rel]].flat().filter(Boolean)) link(ctx, input.id, rel, getItem(ctx, target).id);
    relinked.push(rel);
  }

  const what = [...new Set([...changed, ...relinked])].filter((key) => key !== 'state' && key !== 'closed_at');
  const action = changed.includes('state') ? set.state : what.length ? 'updated' : 'affirmed';
  const previous = Object.fromEntries(changed.map((key) => [key, before[key]]));
  logChange(ctx, input.id, action, `${action}${what.length ? ` (${what.join(', ')})` : ''}: ${set.body ?? before.body}`, previous);

  // Relinking can take an item out of the caller's own view (removing the
  // shared topic from someone else's item), so the result is read without
  // the visibility filter and still describes what was done.
  const after = rowById(ctx, input.id);
  const result: Row = { item: hydrate(ctx, [after])[0] };
  if (changed.includes('state') && after.state === 'done' && after.repeat && ['task', 'event'].includes(after.kind)) {
    result.next = hydrate(ctx, [rowById(ctx, spawnNext(ctx, after))])[0];
  }
  if (created.topics.length) result.created_topics = created.topics;
  if (created.people.length) result.created_people = created.people;
  return result;
}

// Completing a repeating item creates its next occurrence, carrying the same
// relations and the same owner. Dates move forward by whole intervals until
// they are in the future.
function spawnNext(ctx: Ctx, done: Row): string {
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
  ctx.db
    .prepare(INSERT_ITEM)
    .run(
      id, done.owner_id, done.kind, done.body, done.detail, done.tags, done.fields, done.ref,
      hasDate ? move(done.due) : shiftDate(day, every, unit as Unit),
      move(done.not_before), move(done.at), done.repeat, done.flagged, done.private, done.entry_id, now, now, now,
    );
  ctx.db
    .prepare(
      `INSERT INTO relation (id, owner_id, from_id, rel, to_id, reason, basis, created_at)
       SELECT 're_' || lower(hex(randomblob(8))), owner_id, ?, rel, to_id, reason, basis, ?
         FROM relation WHERE from_id = ? AND ended_at IS NULL AND rel IN ('about', 'owner', 'part_of')`,
    )
    .run(id, now, done.id);
  logChange(ctx, id, 'created', `${done.kind} (repeats ${done.repeat}): ${done.body}`);
  return id;
}

function updateTopic(ctx: Ctx, input: UpdateInput): Row {
  const before = findTopic(ctx, input.id);
  if (!before) throw new InputError(`No topic with id ${input.id}`);
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = ctx.db
      .prepare('SELECT id, name FROM topic WHERE owner_id = ? AND name = ? COLLATE NOCASE')
      .get(before.owner_id, set.name) as Row | undefined;
    if (clash && clash.id !== before.id) throw new InputError(`A topic named "${clash.name}" already exists (${clash.id})`);
  }
  if (input.kind !== undefined) set.kind = oneOf(input.kind, TOPIC_KINDS, 'kind');
  if (input.state !== undefined) set.state = oneOf(input.state, TOPIC_STATES, 'state');
  if (input.summary !== undefined) set.summary = input.summary ?? null;
  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  ctx.db.prepare(`UPDATE topic SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...columns.map((c) => set[c]), before.id);

  if (input.part_of !== undefined) {
    unlink(ctx, before.id, 'part_of');
    if (input.part_of) link(ctx, before.id, 'part_of', ensureTopic(ctx, input.part_of, []));
    changed.push('part_of');
  }

  const sharing = [...(input.share_with ?? []), ...(input.unshare_with ?? [])];
  if (sharing.length && before.owner_id !== ctx.account) {
    throw new InputError('Only the person who owns a topic can change who it is shared with');
  }
  for (const name of input.share_with ?? []) {
    const other = accountFor(ctx, name);
    if (other === ctx.account) throw new InputError('That topic is already yours');
    ctx.db
      .prepare('INSERT INTO share (id, topic_id, account_id, granted_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(newId('sh'), before.id, other, ctx.account, stamp(ctx));
    introduce(ctx, other);
    changed.push(`shared with ${name}`);
  }
  for (const name of input.unshare_with ?? []) {
    ctx.db
      .prepare('UPDATE share SET ended_at = ? WHERE topic_id = ? AND account_id = ? AND ended_at IS NULL')
      .run(stamp(ctx), before.id, accountFor(ctx, name));
    changed.push(`no longer shared with ${name}`);
  }

  logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.filter((k) => k in before).map((k) => [k, before[k]])));
  return { topic: topicRecord(ctx, findTopic(ctx, before.id)!) };
}

// The account behind one of the caller's contacts. Locally an account is
// made on the spot; in the hosted product this is where an invitation is
// sent and the share waits for it to be accepted.
function accountFor(ctx: Ctx, name: string): string {
  const person = findPerson(ctx, name) ?? findPerson(ctx, ensurePerson(ctx, name, []))!;
  if (person.account_id) return person.account_id;
  const account = ensureAccount(ctx.db, person.name, stamp(ctx), ctx.timezone);
  ctx.db.prepare('UPDATE person SET account_id = ? WHERE id = ?').run(account.id, person.id);
  return account.id;
}

// Gives the other account a contact row for the caller, linked to the
// caller's account, so that "owner: David" in their record and "me" in
// David's mean the same person. Reuses an unlinked contact of the same name.
function introduce(ctx: Ctx, other: string): void {
  const me = (ctx.db.prepare('SELECT name FROM account WHERE id = ?').get(ctx.account) as Row).name;
  if (ctx.db.prepare('SELECT 1 FROM person WHERE owner_id = ? AND account_id = ?').get(other, ctx.account)) return;
  const sameName = ctx.db.prepare('SELECT id FROM person WHERE owner_id = ? AND name = ? COLLATE NOCASE').get(other, me) as Row | undefined;
  if (sameName) {
    ctx.db.prepare('UPDATE person SET account_id = ? WHERE id = ?').run(ctx.account, sameName.id);
  } else {
    ctx.db
      .prepare('INSERT INTO person (id, owner_id, name, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId('pe'), other, me, ctx.account, stamp(ctx), stamp(ctx));
  }
}

function updatePerson(ctx: Ctx, input: UpdateInput): Row {
  const before = findPerson(ctx, input.id);
  if (!before) throw new InputError(`No person with id ${input.id}`);
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = findPerson(ctx, set.name);
    if (clash && clash.id !== before.id) throw new InputError(`A person named "${clash.name}" already exists (${clash.id})`);
  }
  for (const key of ['context', 'contact']) if (input[key] !== undefined) set[key] = input[key] ?? null;
  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  ctx.db.prepare(`UPDATE person SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...columns.map((c) => set[c]), before.id);
  logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.map((k) => [k, before[k]])));
  return { person: personRecord(ctx, findPerson(ctx, before.id)!) };
}

// ---------------------------------------------------------------- view

function topicRecord(ctx: Ctx, row: Row): Row {
  const out: Row = { id: row.id, name: row.name, kind: row.kind, state: row.state };
  if (row.summary) out.summary = row.summary;
  const parent = ctx.db
    .prepare(`SELECT t.name FROM relation r JOIN topic t ON t.id = r.to_id WHERE r.from_id = ? AND r.rel = 'part_of' AND r.ended_at IS NULL`)
    .get(row.id) as Row | undefined;
  if (parent) out.part_of = parent.name;
  if (row.owner_id !== ctx.account) {
    out.owned_by = (ctx.db.prepare('SELECT name FROM account WHERE id = ?').get(row.owner_id) as Row).name;
  }
  const shares = ctx.db
    .prepare('SELECT a.name FROM share s JOIN account a ON a.id = s.account_id WHERE s.topic_id = ? AND s.ended_at IS NULL ORDER BY a.name')
    .all(row.id) as Row[];
  if (shares.length) out.shared_with = shares.map((s) => s.name);
  else if (sharedTopics(ctx).has(row.id)) out.shared = 'through the topic it is part of';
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

function history(ctx: Ctx, where: string, args: any[], limit = 15): Row[] {
  const rows = ctx.db
    .prepare(
      `SELECT c.at, c.summary, c.client, a.name AS by
         FROM change c JOIN account a ON a.id = c.account_id
        WHERE ${where}
          AND (c.target_id NOT LIKE 'it_%' OR EXISTS (SELECT 1 FROM item i WHERE i.id = c.target_id AND ${VISIBLE}))
        ORDER BY c.at DESC, c.rowid DESC LIMIT ?`,
    )
    .all(...args, ...vis(ctx), limit) as Row[];
  return rows.map((r) => ({ ...r }));
}

// The page as a view. With no ref: everything the account can see at a
// glance. With a topic or person (name or id): everything that refers to it,
// computed on demand.
export function view(ctx: Ctx, input: { ref?: string; since?: string } = {}): Row {
  if (input.since) return recent(ctx, dateOrNull(input.since, 'since')!);
  if (!input.ref) return overview(ctx);
  const topic = findTopic(ctx, input.ref);
  if (topic) return topicView(ctx, topic);
  const person = findPerson(ctx, input.ref);
  if (person) return personView(ctx, person);
  throw new InputError(`Nothing named "${input.ref}". Call view with no ref to see what exists.`);
}

// Everything that changed since a date, newest first: the answer to "what
// did you save today?" Covers every agent that wrote to the record, not just
// the one asking.
function recent(ctx: Ctx, since: string): Row {
  const rows = ctx.db
    .prepare(
      `SELECT c.at, c.target_id AS id, c.summary, c.client, a.name AS by
         FROM change c JOIN account a ON a.id = c.account_id
        WHERE c.at >= ?
          AND (EXISTS (SELECT 1 FROM item i WHERE i.id = c.target_id AND ${VISIBLE})
               OR c.target_id IN (SELECT value FROM json_each(?))
               OR EXISTS (SELECT 1 FROM person p WHERE p.id = c.target_id AND p.owner_id = ?))
        ORDER BY c.at DESC, c.rowid DESC LIMIT 100`,
    )
    .all(since, ...vis(ctx), visibleTopics(ctx), ctx.account) as Row[];
  return { since, changes: rows.map((r) => ({ ...r })) };
}

function overview(ctx: Ctx): Row {
  const live = `r.rel = 'about' AND r.ended_at IS NULL AND ${VISIBLE}`;
  const topics = ctx.db
    .prepare(
      `SELECT t.*,
              (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.to_id = t.id AND i.state = 'active' AND ${live}) AS active_items,
              (SELECT MAX(i.updated_at) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.to_id = t.id AND ${live}) AS last_activity
         FROM topic t WHERE t.id IN (SELECT value FROM json_each(?))
        ORDER BY t.state = 'active' DESC, last_activity DESC`,
    )
    .all(...vis(ctx), ...vis(ctx), visibleTopics(ctx)) as Row[];
  const people = ctx.db
    .prepare(
      `SELECT p.*,
              (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.rel = 'owner' AND r.ended_at IS NULL AND i.state = 'active' AND ${VISIBLE}
                  AND r.to_id IN (SELECT id FROM person WHERE id = p.id OR account_id = p.account_id)) AS owns
         FROM person p WHERE p.owner_id = ? ORDER BY p.account_id IS ? DESC, p.name`,
    )
    .all(...vis(ctx), ctx.account, ctx.account) as Row[];
  const tags = ctx.db
    .prepare(
      `SELECT j.value AS tag, COUNT(*) AS active_items FROM item i, json_each(i.tags) j
        WHERE i.state = 'active' AND ${VISIBLE} GROUP BY j.value ORDER BY active_items DESC`,
    )
    .all(...vis(ctx)) as Row[];
  return {
    today: today(ctx),
    topics: topics.map((t) => {
      const out = topicRecord(ctx, t);
      if (t.active_items) out.active_items = t.active_items;
      if (t.last_activity) out.last_activity = t.last_activity;
      return out;
    }),
    people: people.map((p) => ({ ...personRecord(ctx, p), ...(p.owns ? { owns: p.owns } : {}) })),
    tags: tags.map((t) => ({ ...t })),
  };
}

function topicView(ctx: Ctx, topic: Row): Row {
  const open = find(ctx, { topic: topic.id, limit: 200 });
  const closed = ctx.db
    .prepare(
      `SELECT i.* FROM item i JOIN relation r ON r.from_id = i.id
        WHERE r.to_id = ? AND r.rel = 'about' AND r.ended_at IS NULL AND i.state != 'active' AND ${VISIBLE}
        ORDER BY i.closed_at DESC LIMIT 10`,
    )
    .all(topic.id, ...vis(ctx)) as Row[];
  const children = ctx.db
    .prepare(`SELECT t.name FROM relation r JOIN topic t ON t.id = r.from_id WHERE r.to_id = ? AND r.rel = 'part_of' AND r.ended_at IS NULL`)
    .all(topic.id) as Row[];

  const out: Row = { topic: topicRecord(ctx, topic) };
  if (children.length) out.contains = children.map((c) => c.name);
  for (const item of open.items as Row[]) (out[`${item.kind}s`] ??= []).push(item);
  if (open.hidden) out.hidden = open.hidden;
  if (closed.length) out.recently_closed = hydrate(ctx, closed);
  out.history = history(
    ctx,
    `(c.target_id = ? OR c.target_id IN (SELECT from_id FROM relation WHERE to_id = ? AND rel = 'about'))`,
    [topic.id, topic.id],
  );
  return out;
}

function personView(ctx: Ctx, person: Row): Row {
  const owns = find(ctx, { owner: person.id, limit: 200 }).items as Row[];
  const waiting = find(ctx, { waiting_on: person.id, limit: 200 }).items as Row[];
  const seen = new Set([...owns, ...waiting].map((item) => item.id));
  const about = (find(ctx, { person: person.id, limit: 200 }).items as Row[]).filter((item) => !seen.has(item.id));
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
export function review(ctx: Ctx, input: { for?: string; ask_limit?: number; horizon_days?: number } = {}): Row {
  const day = today(ctx);
  const horizon = shiftDate(day, Math.min(Math.max(Number(input.horizon_days) || 7, 1), 90), 'day');
  const askLimit = Math.min(Math.max(Number(input.ask_limit ?? 3), 0), 10);
  const cutoff = dormantCutoff(ctx);

  const where = [`i.state = 'active'`, VISIBLE];
  const args: any[] = [...vis(ctx)];
  if (input.for) {
    const person = findPerson(ctx, input.for);
    if (!person) throw new InputError(`No person named "${input.for}"`);
    // Theirs, or nobody's.
    where.push(
      `(EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.ended_at IS NULL AND r.to_id IN ${SAME_PERSON})
        OR NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.ended_at IS NULL))`,
    );
    args.push(person.id, person.account_id);
  }
  const base = where.join(' AND ');
  const select = (extra: string, extraArgs: any[], order: string, limit: number) =>
    hydrate(ctx, ctx.db.prepare(`SELECT * FROM item i WHERE ${base} AND ${extra} ORDER BY ${order} LIMIT ?`).all(...args, ...extraArgs, limit) as Row[]);

  const result: Row = { today: day };
  const sections: Row = {
    overdue: select(`i.kind = 'task' AND substr(i.due, 1, 10) < ? AND NOT ${DORMANT}`, [day, cutoff], 'i.due', 25),
    due_soon: select(`i.kind = 'task' AND substr(i.due, 1, 10) BETWEEN ? AND ?`, [day, horizon], 'i.due', 25),
    events: select(`i.kind = 'event' AND substr(i.at, 1, 10) BETWEEN ? AND ?`, [day, horizon], 'i.at', 25),
    waiting: select(
      `EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'waiting_on' AND r.ended_at IS NULL) AND NOT ${DORMANT}`,
      [cutoff],
      'i.affirmed_at',
      25,
    ),
    unfiled: select(
      `NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'about' AND r.ended_at IS NULL) AND NOT ${DORMANT}`,
      [cutoff],
      'i.created_at DESC',
      10,
    ),
  };
  for (const [name, items] of Object.entries(sections)) if (items.length) result[name] = items;

  const dormant = ctx.db.prepare(`SELECT COUNT(*) AS n FROM item i WHERE ${base} AND ${DORMANT}`).get(...args, cutoff) as Row;
  if (dormant.n) {
    result.dormant = {
      count: dormant.n,
      ask: select(DORMANT, [cutoff], 'i.affirmed_at', askLimit),
    };
  }
  return result;
}
