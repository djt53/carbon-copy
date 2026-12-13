// The five operations an agent uses: capture, find, view, update, review.
// None of them calls a model. The calling agent does the understanding;
// these keep the books.

import { ITEM_KINDS, ITEM_STATES, TOPIC_KINDS, TOPIC_STATES } from './schema.ts';
import { newId, shiftDate, today, tx } from './store.ts';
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
    .prepare(
      'INSERT INTO change (id, space_id, at, actor, client, target_id, action, summary, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(newId('ch'), ctx.space, stamp(ctx), ctx.actor, ctx.client, target, action, summary, data ? JSON.stringify(data) : null);
}

// Looks a topic or person up by id or by name. Returns null when absent.
function lookup(ctx: Ctx, table: 'topic' | 'person', ref: string): Row | null {
  const prefix = table === 'topic' ? 'tp_' : 'pe_';
  const column = ref.startsWith(prefix) ? 'id' : 'name';
  const row = ctx.db
    .prepare(`SELECT * FROM ${table} WHERE space_id = ? AND ${column} = ? COLLATE NOCASE`)
    .get(ctx.space, ref.trim());
  return (row as Row) ?? null;
}

// Topics and people are created by mention: naming one that does not exist
// brings it into being. `created` collects the names so the caller can tell
// the agent, which is how it notices an accidental near-duplicate.
function ensureTopic(ctx: Ctx, spec: TopicSpec, created: string[]): string {
  const name = text(typeof spec === 'string' ? spec : spec?.name, 'topic name');
  const kind = typeof spec === 'string' || !spec.kind ? null : oneOf(spec.kind, TOPIC_KINDS, 'topic kind');
  const existing = lookup(ctx, 'topic', name);
  if (existing) return existing.id;
  const id = newId('tp');
  ctx.db
    .prepare('INSERT INTO topic (id, space_id, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, ctx.space, name, kind ?? 'reference', stamp(ctx), stamp(ctx));
  logChange(ctx, id, 'created', `topic: ${name}`);
  created.push(name);
  return id;
}

function ensurePerson(ctx: Ctx, rawName: unknown, created: string[]): string {
  const name = text(rawName, 'person name');
  const existing = lookup(ctx, 'person', name);
  if (existing) return existing.id;
  const id = newId('pe');
  ctx.db
    .prepare('INSERT INTO person (id, space_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, ctx.space, name, stamp(ctx), stamp(ctx));
  logChange(ctx, id, 'created', `person: ${name}`);
  created.push(name);
  return id;
}

function link(ctx: Ctx, from: string, rel: string, to: string, basis = 'asserted', reason?: string): void {
  ctx.db
    .prepare(
      'INSERT INTO relation (id, space_id, from_id, rel, to_id, reason, basis, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    )
    .run(newId('re'), ctx.space, from, rel, to, reason ?? null, basis, stamp(ctx));
}

// Ends live relations rather than deleting them. Omit `to` to end all of a kind.
function unlink(ctx: Ctx, from: string, rel: string, to?: string): void {
  const sql = `UPDATE relation SET ended_at = ? WHERE from_id = ? AND rel = ? AND ended_at IS NULL${to ? ' AND to_id = ?' : ''}`;
  const args = [stamp(ctx), from, rel];
  if (to) args.push(to);
  ctx.db.prepare(sql).run(...args);
}

const VISIBLE = '(i.private_to IS NULL OR i.private_to = ?)';
const DORMANT = `(i.kind = 'task' AND i.state = 'active' AND i.flagged = 0 AND
  max(substr(i.affirmed_at, 1, 10), coalesce(substr(i.due, 1, 10), ''), coalesce(substr(i.not_before, 1, 10), '')) < ?)`;
const DEFERRED = `(i.state = 'active' AND i.not_before IS NOT NULL AND substr(i.not_before, 1, 10) > ?)`;

const dormantCutoff = (ctx: Ctx) => shiftDate(today(ctx), -DORMANT_DAYS, 'day');

function isDormant(row: Row, cutoff: string): boolean {
  if (row.kind !== 'task' || row.state !== 'active' || row.flagged) return false;
  const latest = [row.affirmed_at, row.due, row.not_before].filter(Boolean).map((v: string) => v.slice(0, 10)).sort().pop();
  return latest < cutoff;
}

// Turns item rows into what an agent sees: only the fields that are set, with
// relations resolved to names.
function hydrate(ctx: Ctx, rows: Row[]): Row[] {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const rels = ctx.db
    .prepare(
      `SELECT r.from_id, r.rel, r.to_id, COALESCE(t.name, p.name) AS label
         FROM relation r
         LEFT JOIN topic t ON t.id = r.to_id
         LEFT JOIN person p ON p.id = r.to_id
        WHERE r.ended_at IS NULL AND r.from_id IN (${ids.map(() => '?').join(', ')})`,
    )
    .all(...ids) as Row[];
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
    if (row.private_to) out.private = true;
    if (names('about', 'tp_').length) out.topics = names('about', 'tp_');
    if (names('about', 'pe_').length) out.people = names('about', 'pe_');
    if (names('owner', 'pe_').length) out.owner = names('owner', 'pe_')[0];
    if (names('waiting_on', 'pe_').length) out.waiting_on = names('waiting_on', 'pe_')[0];
    if (targets('blocks').length) out.blocks = targets('blocks');
    if (targets('part_of').length) out.part_of = targets('part_of')[0];
    if (isDormant(row, cutoff)) out.dormant = true;
    return out;
  });
}

function getItem(ctx: Ctx, id: string): Row {
  const row = ctx.db
    .prepare(`SELECT * FROM item i WHERE i.id = ? AND i.space_id = ? AND ${VISIBLE}`)
    .get(id, ctx.space, ctx.actor) as Row | undefined;
  if (!row) throw new InputError(`No item with id ${id}`);
  return row;
}

function insertItem(ctx: Ctx, input: ItemInput, entryId: string | null, created: { topics: string[]; people: string[] }): string {
  const kind = oneOf(input.kind ?? 'note', ITEM_KINDS, 'kind');
  if (input.private && !ctx.actor) throw new InputError('A private item needs a known person to be private to');
  const tags = cleanTags(input.tags);
  const id = newId('it');
  const now = stamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO item (id, space_id, kind, body, detail, tags, fields, ref, due, not_before, at, repeat, flagged,
                         private_to, entry_id, affirmed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.space,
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
      input.private ? ctx.actor : null,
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
// twice, so an agent can safely retry.
export function capture(ctx: Ctx, input: CaptureInput): Row {
  const body = text(input?.text, 'text');
  return tx(ctx.db, () => {
    if (input.key) {
      const prior = ctx.db
        .prepare('SELECT id FROM entry WHERE space_id = ? AND idem_key = ?')
        .get(ctx.space, input.key) as Row | undefined;
      if (prior) {
        const rows = ctx.db
          .prepare(`SELECT * FROM item i WHERE i.entry_id = ? AND ${VISIBLE} ORDER BY i.rowid`)
          .all(prior.id, ctx.actor) as Row[];
        return { entry_id: prior.id, repeated: true, items: hydrate(ctx, rows) };
      }
    }

    const entryId = newId('en');
    ctx.db
      .prepare('INSERT INTO entry (id, space_id, at, actor, client, text, source, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(entryId, ctx.space, stamp(ctx), ctx.actor, ctx.client, body, input.source ?? null, input.key ?? null);

    const created = { topics: [] as string[], people: [] as string[] };
    const ids = (input.items ?? []).map((item) => insertItem(ctx, item, entryId, created));
    const rows = ids.map((id) => getItem(ctx, id));

    const result: Row = { entry_id: entryId, items: hydrate(ctx, rows) };
    if (created.topics.length) result.created_topics = created.topics;
    if (created.people.length) result.created_people = created.people;
    return result;
  });
}

// ---------------------------------------------------------------- find

// Structured query over items. By default returns active items and leaves
// out dormant and deferred ones, reporting how many were left out.
export function find(ctx: Ctx, q: FindInput = {}): Row {
  const where = ['i.space_id = ?', VISIBLE];
  const args: any[] = [ctx.space, ctx.actor];

  if (q.kind) {
    where.push('i.kind = ?');
    args.push(oneOf(q.kind, ITEM_KINDS, 'kind'));
  }
  const state = q.state ?? 'active';
  if (state !== 'any') {
    where.push('i.state = ?');
    args.push(oneOf(state, ITEM_STATES, 'state'));
  }

  const related = (table: 'topic' | 'person', ref: string, rels: string[]): boolean => {
    const target = lookup(ctx, table, ref);
    if (!target) return false;
    where.push(
      `EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.to_id = ? AND r.ended_at IS NULL
               AND r.rel IN (${rels.map((r) => `'${r}'`).join(', ')}))`,
    );
    args.push(target.id);
    return true;
  };
  if (q.topic && !related('topic', q.topic, ['about'])) return { items: [], note: `No topic named "${q.topic}"` };
  if (q.person && !related('person', q.person, ['about', 'owner', 'waiting_on'])) {
    return { items: [], note: `No person named "${q.person}"` };
  }
  if (q.owner && !related('person', q.owner, ['owner'])) return { items: [], note: `No person named "${q.owner}"` };
  if (q.waiting_on && !related('person', q.waiting_on, ['waiting_on'])) {
    return { items: [], note: `No person named "${q.waiting_on}"` };
  }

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
    if (input.private && !ctx.actor) throw new InputError('A private item needs a known person to be private to');
    set.private_to = input.private ? ctx.actor : null;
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
    const topic = lookup(ctx, 'topic', name);
    if (topic) unlink(ctx, input.id, 'about', topic.id);
    relinked.push('topics');
  }
  for (const name of input.add_people ?? []) {
    link(ctx, input.id, 'about', ensurePerson(ctx, name, created.people));
    relinked.push('people');
  }
  for (const name of input.remove_people ?? []) {
    const person = lookup(ctx, 'person', name);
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

  const what = [...new Set([...changed, ...relinked])];
  const action = changed.includes('state') ? set.state : what.length ? 'updated' : 'affirmed';
  const previous = Object.fromEntries(changed.map((key) => [key, before[key]]));
  logChange(ctx, input.id, action, `${action}${what.length ? ` (${what.join(', ')})` : ''}: ${set.body ?? before.body}`, previous);

  const after = getItem(ctx, input.id);
  const result: Row = { item: hydrate(ctx, [after])[0] };
  if (changed.includes('state') && after.state === 'done' && after.repeat && ['task', 'event'].includes(after.kind)) {
    result.next = hydrate(ctx, [getItem(ctx, spawnNext(ctx, after))])[0];
  }
  if (created.topics.length) result.created_topics = created.topics;
  if (created.people.length) result.created_people = created.people;
  return result;
}

// Completing a repeating item creates its next occurrence, carrying the same
// relations. Dates move forward by whole intervals until they are in the future.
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
    .prepare(
      `INSERT INTO item (id, space_id, kind, body, detail, tags, fields, ref, due, not_before, at, repeat, flagged,
                         private_to, entry_id, affirmed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, ctx.space, done.kind, done.body, done.detail, done.tags, done.fields, done.ref,
      hasDate ? move(done.due) : shiftDate(day, every, unit as Unit),
      move(done.not_before), move(done.at), done.repeat, done.flagged,
      done.private_to, done.entry_id, now, now, now,
    );
  ctx.db
    .prepare(
      `INSERT INTO relation (id, space_id, from_id, rel, to_id, reason, basis, created_at)
       SELECT 're_' || lower(hex(randomblob(8))), space_id, ?, rel, to_id, reason, basis, ?
         FROM relation WHERE from_id = ? AND ended_at IS NULL AND rel IN ('about', 'owner', 'part_of')`,
    )
    .run(id, now, done.id);
  logChange(ctx, id, 'created', `${done.kind} (repeats ${done.repeat}): ${done.body}`);
  return id;
}

function updateTopic(ctx: Ctx, input: UpdateInput): Row {
  const before = lookup(ctx, 'topic', input.id);
  if (!before) throw new InputError(`No topic with id ${input.id}`);
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = lookup(ctx, 'topic', set.name);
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
  logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.filter((k) => k in before).map((k) => [k, before[k]])));
  return { topic: topicRecord(ctx, lookup(ctx, 'topic', before.id)!) };
}

function updatePerson(ctx: Ctx, input: UpdateInput): Row {
  const before = lookup(ctx, 'person', input.id);
  if (!before) throw new InputError(`No person with id ${input.id}`);
  const set: Row = {};
  if (input.name !== undefined) {
    set.name = text(input.name, 'name');
    const clash = lookup(ctx, 'person', set.name);
    if (clash && clash.id !== before.id) throw new InputError(`A person named "${clash.name}" already exists (${clash.id})`);
  }
  for (const key of ['context', 'contact']) if (input[key] !== undefined) set[key] = input[key] ?? null;
  const changed = Object.keys(set).filter((key) => set[key] !== before[key]);
  set.updated_at = stamp(ctx);
  const columns = Object.keys(set);
  ctx.db.prepare(`UPDATE person SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...columns.map((c) => set[c]), before.id);
  logChange(ctx, before.id, 'updated', `updated (${changed.join(', ') || 'nothing'}): ${set.name ?? before.name}`,
    Object.fromEntries(changed.map((k) => [k, before[k]])));
  return { person: personRecord(lookup(ctx, 'person', before.id)!) };
}

// ---------------------------------------------------------------- view

function topicRecord(ctx: Ctx, row: Row): Row {
  const out: Row = { id: row.id, name: row.name, kind: row.kind, state: row.state };
  if (row.summary) out.summary = row.summary;
  const parent = ctx.db
    .prepare(`SELECT t.name FROM relation r JOIN topic t ON t.id = r.to_id WHERE r.from_id = ? AND r.rel = 'part_of' AND r.ended_at IS NULL`)
    .get(row.id) as Row | undefined;
  if (parent) out.part_of = parent.name;
  return out;
}

function personRecord(row: Row): Row {
  const out: Row = { id: row.id, name: row.name };
  if (row.context) out.context = row.context;
  if (row.contact) out.contact = row.contact;
  if (row.is_member) out.member = true;
  return out;
}

function history(ctx: Ctx, where: string, args: any[], limit = 15): Row[] {
  return ctx.db
    .prepare(
      `SELECT c.at, c.summary, c.client, p.name AS by
         FROM change c LEFT JOIN person p ON p.id = c.actor
        WHERE c.space_id = ? AND ${where}
          AND NOT EXISTS (SELECT 1 FROM item i WHERE i.id = c.target_id AND NOT ${VISIBLE})
        ORDER BY c.at DESC, c.rowid DESC LIMIT ?`,
    )
    .all(ctx.space, ...args, ctx.actor, limit) as Row[];
}

// The page as a view. With no ref: the whole space at a glance. With a topic
// or person (name or id): everything that refers to it, computed on demand.
export function view(ctx: Ctx, input: { ref?: string } = {}): Row {
  if (!input.ref) return overview(ctx);
  const topic = lookup(ctx, 'topic', input.ref);
  if (topic) return topicView(ctx, topic);
  const person = lookup(ctx, 'person', input.ref);
  if (person) return personView(ctx, person);
  throw new InputError(`Nothing named "${input.ref}". Call view with no ref to see what exists.`);
}

function overview(ctx: Ctx): Row {
  const live = `r.rel = 'about' AND r.ended_at IS NULL AND ${VISIBLE}`;
  const topics = ctx.db
    .prepare(
      `SELECT t.id, t.name, t.kind, t.state, t.summary,
              (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.to_id = t.id AND i.state = 'active' AND ${live}) AS active_items,
              (SELECT MAX(i.updated_at) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.to_id = t.id AND ${live}) AS last_activity
         FROM topic t WHERE t.space_id = ?
        ORDER BY t.state = 'active' DESC, last_activity DESC`,
    )
    .all(ctx.actor, ctx.actor, ctx.space) as Row[];
  const people = ctx.db
    .prepare(
      `SELECT p.id, p.name, p.context, p.is_member,
              (SELECT COUNT(*) FROM relation r JOIN item i ON i.id = r.from_id
                WHERE r.to_id = p.id AND r.rel = 'owner' AND r.ended_at IS NULL AND i.state = 'active' AND ${VISIBLE}) AS owns
         FROM person p WHERE p.space_id = ? ORDER BY p.is_member DESC, p.name`,
    )
    .all(ctx.actor, ctx.space) as Row[];
  const tags = ctx.db
    .prepare(
      `SELECT j.value AS tag, COUNT(*) AS active_items FROM item i, json_each(i.tags) j
        WHERE i.space_id = ? AND i.state = 'active' AND ${VISIBLE} GROUP BY j.value ORDER BY active_items DESC`,
    )
    .all(ctx.space, ctx.actor) as Row[];
  const strip = (row: Row) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== 0));
  return { today: today(ctx), topics: topics.map(strip), people: people.map(strip), tags: tags.map(strip) };
}

function topicView(ctx: Ctx, topic: Row): Row {
  const open = find(ctx, { topic: topic.id, limit: 200 });
  const closed = ctx.db
    .prepare(
      `SELECT i.* FROM item i JOIN relation r ON r.from_id = i.id
        WHERE r.to_id = ? AND r.rel = 'about' AND r.ended_at IS NULL AND i.state != 'active' AND ${VISIBLE}
        ORDER BY i.closed_at DESC LIMIT 10`,
    )
    .all(topic.id, ctx.actor) as Row[];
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
  const out: Row = { person: personRecord(person) };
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

  const where = [`i.space_id = ?`, `i.state = 'active'`, VISIBLE];
  const args: any[] = [ctx.space, ctx.actor];
  if (input.for) {
    const person = lookup(ctx, 'person', input.for);
    if (!person) throw new InputError(`No person named "${input.for}"`);
    // Theirs, or nobody's.
    where.push(
      `(EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.to_id = ? AND r.ended_at IS NULL)
        OR NOT EXISTS (SELECT 1 FROM relation r WHERE r.from_id = i.id AND r.rel = 'owner' AND r.ended_at IS NULL))`,
    );
    args.push(person.id);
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
