# Data model

This file describes what the code does.

## Records

| Record | Id prefix | Mutable | Purpose |
|---|---|---|---|
| account | `ac_` | yes | Someone who signs in. Every other record is owned by one account. Holds the timezone used to work out "today". |
| person | `pe_` | yes | A contact in the owner's record. `account_id` is set when that person is also a user. |
| entry | `en_` | **no** | What was said or observed, through which agent, from what source. Never shared. |
| item | `it_` | yes | A task, event or note. |
| topic | `tp_` | yes | A project, area or reference that items are about. |
| relation | `re_` | ended, not deleted | A typed link between two records. |
| share | `sh_` | ended, not deleted | Gives one account access to one topic. |
| change | `ch_` | **no** | One row per write. The audit trail and the source of every history view. |

## Item

- `kind`: `task`, `event`, `note`. Can be changed later. Kind is about lifecycle: something to act on, something at a time, something to keep.
- `tags`: lowercase labels saying what the item is: `decision`, `question`, `bookmark`, `idea`, or anything else. A tag has no record of its own; a topic does. A question is a note tagged `question` that becomes `done` with the answer in `resolution`.
- `state`: `active`, `done`, `dropped`. One lifecycle for every kind; `resolution` holds the outcome in words.
- Time fields: `due` (do by), `not_before` (hide until), `at` (when an event happens), `repeat` (`every N day|week|month|year`), `affirmed_at` (last time anyone touched or confirmed it).
- `flagged`: the person said it matters. Agents are told never to set it themselves; the server cannot enforce that.
- `private`: keeps the item to its owner even when its topic is shared.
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

## Who can see what

Everything is private to the account that owns it, with one exception: a topic can be shared.

- An account sees an item if it owns it, or if the item is not private and is about a topic the account can see.
- An account sees a topic if it owns it, if it has accepted a share of it, or if its owner nested it (`part_of`) under a topic the account can see. Sharing "Household" therefore shares every topic under it.
- Only links made by the owner of the thing linked count toward who sees it. Someone a topic is shared with can file its items under their own topics for their own use, but that shows them to nobody new, and they cannot remove the owner's links or nest the owner's topics.
- A shared item shows only the topics the viewer can see and the people the viewer has as contacts; the rest of the owner's record stays hidden.
- An item about two topics is visible through either. An item about no topic is visible only to its owner.
- Entries (the raw words) are never shared; only the items made from them are.
- Anyone who can see an item can edit or complete it. Only its owner can make it private. Only a topic's owner can change who it is shared with.
- Hosted, sharing is an invitation to an email address. It waits for whoever signs in with that address, and nothing is visible until they accept. The reply is the same whether or not the address has an account. Once someone has accepted a share from an owner, that owner's later shares to them take effect at once. Locally, shares take effect at once.
- Each account keeps its own contact rows. When a share is accepted, each side gets a contact for the other linked to their account, so "owner: Sam" in one record and "me" in theirs mean the same person.
- Results mark each item `shared`, `private` or neither, and `added_by` when someone else added it.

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

- No roles: everyone a topic is shared with can edit everything in it.
- No merge for duplicate topics or people.
- No full-text or semantic search; `find` uses substring match.
- Events are our own records, with no link to an external calendar.
- Concurrency relies on SQLite's single writer. There is no version check on update.
- Text from one member reaches another member's agent as tool output. Items carry `added_by` and the server instructions tell agents to treat them as information, not instructions; nothing stronger than that yet.
