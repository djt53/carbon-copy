// The six primitives (space, person, entry, item, topic, relation) plus the
// change log. Everything an agent shows a person is a query over these tables;
// no list, inbox or log is stored. See docs/model.md.

export const SCHEMA_VERSION = 1;

export const ITEM_KINDS = ['task', 'event', 'note', 'decision', 'question'] as const;
export const ITEM_STATES = ['active', 'done', 'dropped'] as const;
export const TOPIC_KINDS = ['project', 'area', 'reference'] as const;
export const TOPIC_STATES = ['active', 'paused', 'done', 'dropped'] as const;
export const RELATIONS = ['about', 'owner', 'waiting_on', 'blocks', 'part_of', 'supersedes'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const DDL = `
CREATE TABLE space (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  timezone   TEXT NOT NULL DEFAULT 'UTC',
  created_at TEXT NOT NULL
);

CREATE TABLE person (
  id         TEXT PRIMARY KEY,
  space_id   TEXT NOT NULL REFERENCES space(id),
  name       TEXT NOT NULL,
  context    TEXT,
  contact    TEXT,
  is_member  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX person_name ON person(space_id, name COLLATE NOCASE);

-- Immutable: rows are inserted and never updated.
CREATE TABLE entry (
  id       TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES space(id),
  at       TEXT NOT NULL,
  actor    TEXT REFERENCES person(id),
  client   TEXT NOT NULL,
  text     TEXT NOT NULL,
  source   TEXT,
  idem_key TEXT
);
CREATE UNIQUE INDEX entry_key ON entry(space_id, idem_key) WHERE idem_key IS NOT NULL;

CREATE TABLE topic (
  id         TEXT PRIMARY KEY,
  space_id   TEXT NOT NULL REFERENCES space(id),
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'reference' CHECK (kind IN (${list(TOPIC_KINDS)})),
  summary    TEXT,
  state      TEXT NOT NULL DEFAULT 'active' CHECK (state IN (${list(TOPIC_STATES)})),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX topic_name ON topic(space_id, name COLLATE NOCASE);

CREATE TABLE item (
  id          TEXT PRIMARY KEY,
  space_id    TEXT NOT NULL REFERENCES space(id),
  kind        TEXT NOT NULL CHECK (kind IN (${list(ITEM_KINDS)})),
  body        TEXT NOT NULL,
  detail      TEXT,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN (${list(ITEM_STATES)})),
  resolution  TEXT,
  fields      TEXT,
  ref         TEXT,
  due         TEXT,
  not_before  TEXT,
  at          TEXT,
  repeat      TEXT,
  flagged     INTEGER NOT NULL DEFAULT 0,
  private_to  TEXT REFERENCES person(id),
  entry_id    TEXT REFERENCES entry(id),
  affirmed_at TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  closed_at   TEXT
);
CREATE INDEX item_state ON item(space_id, state, kind);
CREATE INDEX item_due ON item(space_id, due);

-- from_id and to_id are ids of any record; the id prefix gives the type.
-- A retracted relation keeps its row and gets ended_at, so history survives.
CREATE TABLE relation (
  id         TEXT PRIMARY KEY,
  space_id   TEXT NOT NULL REFERENCES space(id),
  from_id    TEXT NOT NULL,
  rel        TEXT NOT NULL CHECK (rel IN (${list(RELATIONS)})),
  to_id      TEXT NOT NULL,
  reason     TEXT,
  basis      TEXT NOT NULL DEFAULT 'asserted' CHECK (basis IN ('asserted', 'inferred')),
  created_at TEXT NOT NULL,
  ended_at   TEXT
);
CREATE UNIQUE INDEX relation_live ON relation(from_id, rel, to_id) WHERE ended_at IS NULL;
CREATE INDEX relation_to ON relation(to_id, rel);

-- Written as a side effect of every write. Work logs and "last touched" are
-- views over this table.
CREATE TABLE change (
  id        TEXT PRIMARY KEY,
  space_id  TEXT NOT NULL REFERENCES space(id),
  at        TEXT NOT NULL,
  actor     TEXT REFERENCES person(id),
  client    TEXT NOT NULL,
  target_id TEXT NOT NULL,
  action    TEXT NOT NULL,
  summary   TEXT NOT NULL,
  data      TEXT
);
CREATE INDEX change_target ON change(target_id);
CREATE INDEX change_at ON change(space_id, at);
`;
