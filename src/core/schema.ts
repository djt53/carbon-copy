// The primitives (account, person, entry, item, topic, relation, share) plus
// the change log. Every record is owned by one account and private to it
// unless it is about a topic that has been shared. Everything an agent shows a person is a query over these tables;
// no list, inbox or log is stored. See docs/model.md.
//
// Postgres. Timestamps and dates are ISO strings in TEXT columns so that a
// date ("2027-01-31") and a datetime keep exactly what the agent wrote.
// Every statement is safe to run again.

export const ITEM_KINDS = ['task', 'event', 'note'] as const;
export const ITEM_STATES = ['active', 'done', 'dropped'] as const;
export const TOPIC_KINDS = ['project', 'area', 'reference'] as const;
export const TOPIC_STATES = ['active', 'paused', 'done', 'dropped'] as const;
export const RELATIONS = ['about', 'owner', 'waiting_on', 'blocks', 'part_of', 'supersedes'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const DDL = `
-- Someone who signs in. Their record is everything they own. auth_id and
-- email are set when the account comes from sign-in; local accounts have
-- neither and are found by name.
CREATE TABLE IF NOT EXISTS account (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  timezone   TEXT NOT NULL DEFAULT 'UTC',
  auth_id    TEXT UNIQUE,
  email      TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS account_email ON account(lower(email));

CREATE TABLE IF NOT EXISTS person (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES account(id),
  name       TEXT NOT NULL,
  context    TEXT,
  contact    TEXT,
  account_id TEXT REFERENCES account(id), -- set when this person is also a user
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS person_name ON person(owner_id, lower(name));

-- Immutable: rows are inserted and never updated.
CREATE TABLE IF NOT EXISTS entry (
  id       TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES account(id),
  at       TEXT NOT NULL,
  client   TEXT NOT NULL,
  text     TEXT NOT NULL,
  source   TEXT,
  idem_key TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS entry_key ON entry(owner_id, idem_key) WHERE idem_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS topic (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES account(id),
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'reference' CHECK (kind IN (${list(TOPIC_KINDS)})),
  summary    TEXT,
  state      TEXT NOT NULL DEFAULT 'active' CHECK (state IN (${list(TOPIC_STATES)})),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS topic_name ON topic(owner_id, lower(name));

CREATE TABLE IF NOT EXISTS item (
  id          TEXT PRIMARY KEY,
  seq         BIGINT GENERATED ALWAYS AS IDENTITY, -- insertion order
  owner_id    TEXT NOT NULL REFERENCES account(id),
  kind        TEXT NOT NULL CHECK (kind IN (${list(ITEM_KINDS)})),
  body        TEXT NOT NULL,
  detail      TEXT,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN (${list(ITEM_STATES)})),
  resolution  TEXT,
  tags        TEXT, -- JSON array
  fields      TEXT, -- JSON object
  ref         TEXT,
  due         TEXT,
  not_before  TEXT,
  at          TEXT,
  repeat      TEXT,
  flagged     INTEGER NOT NULL DEFAULT 0,
  private     INTEGER NOT NULL DEFAULT 0, -- owner only, even inside a shared topic
  entry_id    TEXT REFERENCES entry(id),
  affirmed_at TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  closed_at   TEXT
);
CREATE INDEX IF NOT EXISTS item_state ON item(owner_id, state, kind);
CREATE INDEX IF NOT EXISTS item_due ON item(owner_id, due);
CREATE INDEX IF NOT EXISTS item_entry ON item(entry_id);

-- from_id and to_id are ids of any record; the id prefix gives the type.
-- A retracted relation keeps its row and gets ended_at, so history survives.
CREATE TABLE IF NOT EXISTS relation (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES account(id),
  from_id    TEXT NOT NULL,
  rel        TEXT NOT NULL CHECK (rel IN (${list(RELATIONS)})),
  to_id      TEXT NOT NULL,
  reason     TEXT,
  basis      TEXT NOT NULL DEFAULT 'asserted' CHECK (basis IN ('asserted', 'inferred')),
  created_at TEXT NOT NULL,
  ended_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS relation_live ON relation(from_id, rel, to_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS relation_to ON relation(to_id, rel);

-- Sharing is a topic at a time. An accepted share gives an account everything
-- about the topic and about anything nested under it, except items marked
-- private. Hosted, a share is an invitation to an email address: account_id
-- is filled in once someone signs in with that address, and nothing is
-- visible until they accept.
CREATE TABLE IF NOT EXISTS share (
  id          TEXT PRIMARY KEY,
  topic_id    TEXT NOT NULL REFERENCES topic(id),
  account_id  TEXT REFERENCES account(id),
  email       TEXT,
  granted_by  TEXT NOT NULL REFERENCES account(id),
  created_at  TEXT NOT NULL,
  accepted_at TEXT,
  ended_at    TEXT
);
ALTER TABLE share ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE share ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE share ADD COLUMN IF NOT EXISTS accepted_at TEXT;
-- Shares made before invitations existed were local, had no email and took
-- effect at once.
UPDATE share SET accepted_at = created_at WHERE accepted_at IS NULL AND email IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS share_live ON share(topic_id, account_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS share_invite ON share(topic_id, email) WHERE ended_at IS NULL AND email IS NOT NULL;
CREATE INDEX IF NOT EXISTS share_account ON share(account_id);
CREATE INDEX IF NOT EXISTS share_email ON share(email) WHERE account_id IS NULL;

-- Written as a side effect of every write. Work logs and "last touched" are
-- views over this table.
CREATE TABLE IF NOT EXISTS change (
  id         TEXT PRIMARY KEY,
  seq        BIGINT GENERATED ALWAYS AS IDENTITY,
  at         TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id),
  client     TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  action     TEXT NOT NULL,
  summary    TEXT NOT NULL,
  data       TEXT
);
CREATE INDEX IF NOT EXISTS change_target ON change(target_id);
CREATE INDEX IF NOT EXISTS change_at ON change(at);
`;

// For the hosted database: nothing reaches these tables through Supabase's
// Data API. The MCP function connects directly and checks visibility itself.
export const LOCKDOWN = ['account', 'person', 'entry', 'topic', 'item', 'relation', 'share', 'change']
  .map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; REVOKE ALL ON ${t} FROM anon, authenticated;`)
  .join('\n');
