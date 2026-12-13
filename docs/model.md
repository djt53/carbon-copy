# Data model

The reasoning behind this model is in the project folder, not here:
`~/topaz/projects/agent-pm/assets/primitives-proposal.md` and `decisions/003-primitives-v0.md`.
This file describes what the code does.

## Records

| Record | Id prefix | Mutable | Purpose |
|---|---|---|---|
| space | `sp_` | yes | The sharing boundary. Every other record belongs to one. Holds the timezone used to work out "today". |
| person | `pe_` | yes | Anyone who matters. `is_member` marks people who share the space. |
| entry | `en_` | **no** | What was said or observed, by whom, through which agent, from what source. |
| item | `it_` | yes | A task, event or note. |
| topic | `tp_` | yes | A project, area or reference that items are about. |
| relation | `re_` | ended, not deleted | A typed link between two records. |
| change | `ch_` | **no** | One row per write. The audit trail and the source of every history view. |

## Item

- `kind`: `task`, `event`, `note`. Can be changed later. Kind is about lifecycle: something to act on, something at a time, something to keep.
- `tags`: lowercase labels saying what the item is: `decision`, `question`, `bookmark`, `idea`, or anything else. A tag has no record of its own; a topic does. A question is a note tagged `question` that becomes `done` with the answer in `resolution`.
- `state`: `active`, `done`, `dropped`. One lifecycle for every kind; `resolution` holds the outcome in words.
- Time fields: `due` (do by), `not_before` (hide until), `at` (when an event happens), `repeat` (`every N day|week|month|year`), `affirmed_at` (last time anyone touched or confirmed it).
- `flagged`: the person said it matters. Agents are told never to set it themselves; the server cannot enforce that.
- `private_to`: a person id. Every read filters on it.
- `fields`: free-form JSON for structured attributes. `ref`: pointer to a document that lives elsewhere.
- `entry_id`: the entry it came from.

## Relations

| `rel` | From → to | Meaning |
|---|---|---|
| `about` | item → topic or person | What the item concerns. A topic or person page is the set of items about it. |
| `owner` | item → person | Who is responsible. At most one. |
| `waiting_on` | item → person | Whose move it is. At most one. |
| `blocks` | item → item | This must happen first. |
| `part_of` | item → item, topic → topic | Nesting. |
| `supersedes` | item → item | This replaces that. |

Each relation has a `basis`: `asserted` (a person said so) or `inferred` (an agent worked it out), and an optional `reason`. Removing a relation sets `ended_at`.

## Computed, never stored

- **Dormant:** an active, unflagged task whose latest of `affirmed_at`, `due` and `not_before` is more than 30 days ago (`DORMANT_DAYS` in `src/core/ops.ts`). Hidden from `find`, `view` and the main sections of `review`.
- **Deferred:** an active item whose `not_before` is in the future. Hidden the same way.
- **Unfiled:** an active item with no `about` relation.
- **History, last activity:** read from `change`.

## Invariants

1. Nothing is deleted. Items close, relations end, topics change state.
2. Every write records a change with the acting person and client.
3. `capture` with a repeated `key` writes nothing.
4. The server never calls a model and never parses natural language (dates must be ISO; names must be given).
5. Operations take a context (space, actor, client, clock) and nothing else from the environment, so the same code runs behind stdio, HTTP or a test.

## Known gaps

- One space per record and no accounts: a person who is in two spaces is two person rows. The hosted version needs identities above spaces.
- No merge for duplicate topics or people.
- No full-text or semantic search; `find` uses substring match.
- Events are our own records, with no link to an external calendar.
- Concurrency relies on SQLite's single writer. There is no version check on update.
- Text from one member reaches another member's agent as tool output. Nothing yet marks it as untrusted.
