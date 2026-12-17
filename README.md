# Carbon Copy

*Tell one. The rest are copied in.*

Carbon Copy is a headless record that agents keep for a person: tasks, events and notes, tagged by what they are (a decision, a question, a bookmark) and linked to the topics and people they are about. It has no app of its own. You use it through Claude, ChatGPT and other agents, and because they all read and write the same record, telling one of them means the rest already know.

It is meant for one person, a household or a team of up to five. Everything is private to its owner unless it belongs to a topic they have shared.

**Status:** hosted test version, invitation only. The name is pending a trademark check, and the folder and package are still called `agent-pm`.

## How it works

The server stores a handful of things: accounts, people, entries (an unchangeable record of what was said, through which agent, from what source), items, topics, the links between them, and shares. Everything else is a query. That includes a project page, a person page, an inbox, a daily log and a to-do list, so nothing needs maintaining and nothing drifts out of date. A task nobody touches for 30 days goes dormant instead of piling up, and `review` gives the agent at most a few of them to bring up.

The server never calls a model. The calling agent does the understanding, and Carbon Copy keeps the books.

Agents get five tools:

| Tool | What it does |
|---|---|
| `capture` | Save what was said or found, plus the tasks, events and notes in it |
| `find` | Search the record |
| `view` | A topic, a person, today, or what changed since a given time |
| `update` | Complete, reschedule, edit or share |
| `review` | The few things worth raising now |

Most of the product is the guidance: the tool descriptions, the server instructions and the `organize` skill, which tell an agent when to save something, what to leave out (passwords, someone else's health details unless asked) and how to write an item so a different agent can make sense of it later.

## Layout

```
src/core/schema.ts            tables and row-level lockdown
src/core/db.ts                the database seam (Postgres SQL, ? placeholders)
src/core/pglite.ts            local adapter: Postgres in process
src/core/store.ts             accounts, context, dates
src/core/ops.ts               capture, find, view, update, review
src/mcp/tools.ts              tool names, descriptions, input schemas
src/mcp/server.ts             MCP JSON-RPC handler (shared by local and hosted)
src/mcp/main.ts               local server over stdio
supabase/functions/mcp/       hosted server: Supabase Edge Function, Streamable HTTP
supabase/invites.sql          invitation list checked before any user is created
web/                          sign-in and consent pages (Cloudflare Pages)
skills/organize/              the skill: how and when an agent uses the record
evals/                        scripted conversations that test the guidance against Claude
scripts/hosted.ts             migrate or query the hosted database
scripts/import-pm.ts          read-only importer from a /pm project vault
docs/model.md                 the data model and what it guarantees
test/                         core and protocol tests
```

## Run it locally

Requires Node 24 or later, which runs TypeScript directly. The only dependency is PGlite.

```sh
npm install
npm test
```

To use the local server from Claude Code:

```sh
claude mcp add carbon-copy \
  --env AGENT_PM_ACCOUNT=David \
  --env AGENT_PM_CLIENT=claude-code \
  -- node /path/to/carbon-copy/src/mcp/main.ts
```

The store is created on first use in `~/.agent-pm/store`. The server reads these environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_PM_DB` | `~/.agent-pm/store` | Folder the store lives in |
| `AGENT_PM_ACCOUNT` | `Owner` | The person the agent acts for |
| `AGENT_PM_CLIENT` | `local` | Which agent is calling, for attribution |
| `AGENT_PM_TZ` | this machine's | Timezone for a new account |
| `AGENT_PM_NOW` | | Pretend it is this instant (ISO), for evals and demos |

To load the guidance alongside the tools, copy `skills/organize/` into `~/.claude/skills/`.

## Hosted version

- **MCP endpoint:** `https://apnmhbuhaqabrzfhucua.supabase.co/functions/v1/mcp`
- **Sign-in:** Supabase Auth is the OAuth 2.1 server, with dynamic client registration. Sign-in is Google only, and only addresses on the `allowed_email` list can create an account.
- **Consent page:** `web/`, served from agent-pm.pages.dev

Deploys are manual and use a project-scoped token kept outside the repo:

```sh
SUPABASE_ACCESS_TOKEN=$(cat ~/.agent-pm/supabase-token) supabase functions deploy mcp
node scripts/hosted.ts migrate              # apply the schema
node scripts/hosted.ts sql "select ..."     # run one statement
```

## Not built yet

- Porting the eval harness and the `/pm` importer to the async Postgres API
- Per-call usage logging (tool, client, time; no content)
- Export and delete
- Plugin packaging for Claude and ChatGPT
