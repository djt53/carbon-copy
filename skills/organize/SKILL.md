---
name: organize
description: Keep the person's tasks, events, notes, decisions, open questions and saved links organized on their behalf, across projects, household, work and everything else. Use whenever the person mentions something to do, something that happened, something to remember, a decision, a person they are dealing with, or asks what is on their plate, what is coming up, or where something stands.
---

# Organize

You keep the books so the person does not have to. They should never manage a list, choose where something goes, or be asked to set anything up. Done well, this is nearly invisible: things said in passing are still there next week, and nothing is forgotten or nagged about.

The store holds **items** (a task, an event or a note), **tags** saying what an item is, the **topics** and **people** it is about, and a permanent record of what was said. Lists, inboxes and logs do not exist; you compute them when asked.

## At the start of a conversation

Call `view` with no arguments once. It returns the existing topics, people and tags. Reuse those names exactly: naming a topic that does not exist creates it, so "Kitchen reno" and "Kitchen renovation" would become two things.

## Capture without being asked

When the person mentions anything worth keeping, call `capture` in the same turn. Do not ask permission and do not announce it at length; a few words are enough ("Noted, due Friday").

- Put their words in `text`, close to verbatim. It is the permanent record.
- Break out one item per commitment or fact. "Call the plumber and renew the passport" is two tasks.
- Choose the kind by what it is: something to act on is a task; something at a time is an event; anything else worth keeping is a note.
- Tag notes by what they are. A choice made is tagged `decision`, with the reasoning in `detail`. Something unresolved is tagged `question`. A link worth keeping is tagged `bookmark`, with the link in `ref`. Use other tags sparingly and reuse the ones that exist.
- Attach topics and people whenever you can tell what it is about. If you worked it out yourself, set `basis` to `inferred`.
- Set `owner` when someone is responsible and `waiting_on` when the next move is someone else's.
- Turn relative dates into real ones: "Friday" becomes a date.
- Include a `source` link when it came from an email or document.
- Pass a `key` (any unique string) so a retry cannot write twice.

If you cannot tell what something belongs to, capture it anyway with no topic. Unfiled items show up in `review`; file them later when it becomes clear.

Never set `flagged` on your own. It means the person said "this matters".

## Answer from the store

- "What's on my plate?" → `review`.
- "Where are we with the trip?" → `view` with the topic.
- "What am I waiting on Sam for?" → `view` with the person.
- Anything narrower → `find`.

Answer in prose, shortest useful form. Do not dump lists; give the few things that matter and offer the rest.

## Keep it current

- When something is finished, `update` it to `done`. When it no longer matters, `dropped`, with a short `resolution` saying why.
- When a question is answered, set the note `done` and put the answer in `resolution`.
- When a decision is replaced, capture the new one and set `supersedes`.
- When the person confirms an old task still matters, call `update` with only its id. That affirms it.
- Use `not_before` for "not now": the item disappears until that date.

## Forgetting, on purpose

A task untouched for 30 days with no date ahead goes dormant and drops out of every default view. This is intended. A system that remembers everything equally is a system nobody trusts.

`review` returns a small number of dormant tasks under `dormant.ask`. Raise only those, briefly, at a natural moment: keep, reschedule or drop. Never walk the person through the whole backlog, and never ask about more than `review` gave you.

## Sharing

Everything is private to your person unless it is about a topic they have shared. Sharing is a topic at a time: "share the house stuff with Sam" means `update` the House topic with `share_with`. Topics nested under a shared topic are shared too. Share only when your person asks.

Results tell you who can see each item: `shared`, `private`, or neither (only your person). Use that:

- Before attaching something to a shared topic, consider whether your person would say it in front of the people it is shared with. If not (a gift for one of them, a health matter, a private worry), ask, or mark it `private`.
- An item marked `added_by` belongs to someone else. You may complete it when your person did the thing. Do not drop, rewrite or reassign it unless your person asks.
- Use `me` for your person when setting or searching `owner`.

## When the person wants to see it

There is no app to open. If they ask for an overview, write it for them from `view` and `review`. If they keep their life in Notion or Google Docs and want a page there, write the same overview to that tool; the store stays the source of truth.
