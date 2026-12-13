# Guidance evals

The guidance (the skill, the tool descriptions and the server instructions) is a core part of the product. It is only as good as what agents do with it, so it has to be tested against real models.

**Status:** the scenarios are written. Nothing runs them yet, so the guidance is untested.

## What a scenario is

`scenarios.json` holds short scripted situations. Each one has:

- `tests`: the single behaviour it checks.
- `today`: the date the model is told it is.
- `seed`, `share`: what is already in the record, loaded through the real `capture` and `update` operations.
- `turns`: what the person says.
- `expect`:
  - `calls` / `no_calls`: tools that must or must not be called, with loose checks on arguments.
  - `store`: facts about the record afterwards, checked by querying it.
  - `reply`: what the answer to the person should do. This part needs a judge.

Each scenario checks one thing. A scenario that fails should point at one sentence of guidance.

## How they should be run (not built yet)

1. Open a fresh in-memory store and load the seed.
2. Give a model the five tools from `src/mcp/tools.ts`, the server instructions, and optionally the skill.
3. Play the turns, executing tool calls against the store, until the model stops calling tools.
4. Check `calls` and `store` in code. Send the transcript and `reply` to a second model for a pass or fail with a reason.
5. Run each scenario several times. Report a pass rate, not a single result.

## Comparisons worth running

- **Tools only, against tools plus skill.** Hosts do not always load the skill, so the tool descriptions have to carry the method alone. The gap between the two is what the skill is worth.
- **Across models.** Claude and at least one other, since the same record is meant to work from every agent.
- **Before and after a guidance change.** The reason to have these at all.

## What the scenarios cover

Capture judgment (what to keep and what to leave), splitting, name reuse, decisions, reading before answering, updating instead of duplicating, completing, secrets, other people's private details, privacy inside shared topics, other people's items, the cap on old tasks, "what did you save", and capturing from something found during an errand.

## Not covered yet

Multi-turn conversations, two agents writing to one record in sequence, the first five minutes (seeding), recovery from tool errors, and drawing views.
