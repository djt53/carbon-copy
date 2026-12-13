# agent-pm (working name)

A headless organization layer that agents keep on a person's behalf: tasks, events and notes, tagged by what they are (a decision, a question, a bookmark) and linked to the topics and people they are about. It is meant for one person, a household or a team of up to five, and to be used through Claude, ChatGPT and other personal agents rather than through an app of its own.

**Status:** first cut, local only. Nothing is hosted, published or connected to any account.

Project notes, research and decision records live in `~/topaz/projects/agent-pm/`. Start with `assets/primitives-proposal.md`.

## What is here

```
src/core/schema.ts   the tables: six primitives plus a change log
src/core/store.ts    opening the store, context, dates
src/core/ops.ts      the five operations: capture, find, view, update, review
src/mcp/tools.ts     tool names, descriptions and input schemas
src/mcp/server.ts    a minimal MCP server (JSON-RPC over stdio)
src/mcp/main.ts      entry point for local use
skills/organize/     the guidance: how and when an agent should use the tools
evals/               scripted situations for testing the guidance (not yet runnable)
docs/model.md        what the data model is and what it guarantees
test/                core and protocol tests
```

There are no dependencies. It needs Node 24 or later, which runs TypeScript directly and includes SQLite.

## Run it

```sh
npm test
```

To try it from Claude Code, register the server (this has not been done for you):

```sh
claude mcp add agent-pm \
  --env AGENT_PM_ACCOUNT=David \
  --env AGENT_PM_CLIENT=claude-code \
  -- node /Users/davidtingle/projects/agent-pm/src/mcp/main.ts
```

The store is created on first use at `~/.agent-pm/store.db`. Set `AGENT_PM_DB` to put it elsewhere. Copy `skills/organize/` into `~/.claude/skills/` to load the method alongside the tools.

## Design in one paragraph

A handful of things are stored: accounts, people, entries (an immutable record of what was said), items, topics, the relations between them, and shares. Nothing else is. Everything is private to the person who owns it unless it is about a topic they have shared. A project page, a person page, an inbox, a daily log and a to-do list are all queries, so there is nothing for a person to maintain and nothing to drift. Tasks nobody has touched for 30 days go dormant instead of piling up, and the review operation hands the agent at most a few of them to raise. The server never calls a model: the calling agent does the understanding and this keeps the books.

## Not built yet

- Hosted server: Streamable HTTP, OAuth, real accounts and invitations.
- Plugin packaging for Claude and OpenAI.
- Adapters for Notion, Google Docs and Obsidian.
- See "Known gaps" in `docs/model.md`.
