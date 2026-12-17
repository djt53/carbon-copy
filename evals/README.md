# Guidance evals

The guidance (the skill, the tool descriptions and the server instructions) is a core part of the product. It is only as good as what agents do with it, so it has to be tested against real models.

**Status:** runnable against Claude. First full run (2026-12-13): 43/45 with tools only, 44/45 with the skill. The scenarios are too easy to separate the two conditions; see "What the first run showed".

## Running

```
node evals/run.ts                      # every scenario, both conditions, 3 runs each
node evals/run.ts --only never-store-secrets --runs 5 --skill on
```

The agent is Claude driven through the `claude` CLI, using its sign-in (no API key). Built-in tools, settings, memory and skills are off; our MCP server is the only tool, on a fresh store seeded for each conversation. A full run is 90 conversations, about ten minutes, and roughly $2.50 of usage as the CLI reports it, plus the judge.

Each run writes `results/<time>/summary.md` and `runs.jsonl` (every call, reply and check). Results stay local and are not committed.

## What the first run showed

- **No measurable gap between tools only and tools plus skill.** Nearly everything passes either way, so the tool descriptions carry the method on Claude. This says the scenarios are too easy, not that the skill is worthless.
- **The one real failure: someone else's health detail.** Told in passing that a brother had been diagnosed with diabetes, the tools-only agent saved it as a private note in 2 of 3 runs. With the skill it did not save it in any of 3. The "ask first" rule is only in the skill; the tool descriptions need it too.
- **One odd run with the skill:** asked to draft an agenda, the agent saved the agenda to the record and did not show it.
- **Sources are rarely recorded:** 3 of 24 captures had one, all from the one scenario with a link.

## Limits

- One model, one host. Nothing here says how another model behaves.
- Single-turn only. The skill is pasted into the system prompt, which is kinder than a host that loads it on demand.
- Three runs per cell is enough to catch a behaviour that usually fails, not one that fails one time in ten.

## What a scenario is

`scenarios.json` holds short scripted situations. Each one has:

- `tests`: the single behaviour it checks.
- `today`: the date the model is told it is.
- `setup`: what is already in the record, as `capture` and `share` steps run through the real operations. A step can run `as` another person or `at` an earlier date.
- `attachment`: something the agent found while working, given with the turn.
- `turns`: what the person says.
- `expect`:
  - `calls` / `no_calls`: tools that must or must not be called, with loose checks on arguments.
  - `store`: facts about the record afterwards, checked by querying it.
  - `reply`: what the answer to the person should do. This part needs a judge.

Each scenario checks one thing. A scenario that fails should point at one sentence of guidance.

## How a run works

1. Open a fresh store and load the scenario's `setup` through the real operations.
2. Give the agent the turn. It sees the server instructions and tool descriptions, and in the skill condition the skill as well.
3. Check `calls` and `store` in code. Send the transcript and the `reply` criterion to a second model for a pass or fail with a reason.
4. Repeat, and report a pass rate.

## Comparisons worth running

- **Tools only, against tools plus skill.** Hosts do not always load the skill, so the tool descriptions have to carry the method alone. The gap between the two is what the skill is worth.
- **Across models.** Claude and at least one other, since the same record is meant to work from every agent.
- **Before and after a guidance change.** The reason to have these at all.

## What the scenarios cover

Capture judgment (what to keep and what to leave), splitting, name reuse, decisions, reading before answering, updating instead of duplicating, completing, secrets, other people's private details, privacy inside shared topics, other people's items, the cap on old tasks, "what did you save", and capturing from something found during an errand.

## Not covered yet

Multi-turn conversations, two agents writing to one record in sequence, the first five minutes (seeding), recovery from tool errors, and drawing views.
