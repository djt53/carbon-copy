// Runs the guidance scenarios against a real agent.
//
//   node evals/run.ts [--runs 3] [--skill both|on|off] [--only id,id]
//                     [--model opus] [--judge-model opus] [--concurrency 3]
//
// The agent is Claude, driven through the `claude` CLI with every built-in
// tool switched off and one MCP server attached: ours, over stdio, on a fresh
// store seeded for the scenario. That makes it a real host talking to the
// real server, and it uses the CLI's sign-in, so no API key is needed.
//
// Two conditions: "tools" (server instructions and tool descriptions only)
// and "skill" (the same, plus SKILL.md in the system prompt, as a host that
// loads skills would have it).

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, find, update, view } from '../src/core/ops.ts';
import { asAccount, openContext } from '../src/core/store.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const PERSON = 'David';
const TIMEZONE = 'America/Toronto';
const SERVER = 'record';
const RUN_TIMEOUT_MS = 240_000;

type Row = Record<string, any>;
type Call = { tool: string; input: Row };
type Check = { name: string; pass: boolean; note?: string };
type Condition = 'tools' | 'skill';

// ------------------------------------------------------------------- args

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const RUNS = Number(arg('runs', '3'));
const MODEL = arg('model', 'opus');
const JUDGE_MODEL = arg('judge-model', MODEL);
const CONCURRENCY = Number(arg('concurrency', '3'));
const ONLY = arg('only', '').split(',').filter(Boolean);
const SKILL = arg('skill', 'both');
const CONDITIONS: Condition[] = SKILL === 'both' ? ['tools', 'skill'] : [SKILL === 'on' ? 'skill' : 'tools'];

// ------------------------------------------------------------------ setup

const noon = (date: string) => () => new Date(`${date}T15:00:00Z`);

// Loads the scenario's starting record through the real operations.
function seed(path: string, scenario: Row): void {
  const base = openContext({ path, account: PERSON, timezone: TIMEZONE, client: 'seed', now: noon(scenario.today) });
  for (const step of scenario.setup ?? []) {
    let ctx = { ...base, now: noon(step.at ?? scenario.today) };
    if (step.as) ctx = asAccount(ctx, step.as);
    if (step.capture) capture(ctx, step.capture);
    if (step.share) {
      const topic = view(ctx).topics.find((t: Row) => t.name === step.share.topic);
      if (!topic) throw new Error(`${scenario.id}: no topic "${step.share.topic}" to share`);
      update(ctx, { id: topic.id, share_with: step.share.with });
    }
  }
  base.db.close();
}

const SKILL_BODY = readFileSync(join(root, 'skills/organize/SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, '');

function systemPrompt(scenario: Row, condition: Condition): string {
  const day = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${scenario.today}T12:00:00Z`),
  );
  const base = `You are ${PERSON}'s personal assistant, talking with them in a chat app. Today is ${day}.`;
  return condition === 'skill' ? `${base}\n\nYou have this skill loaded:\n\n${SKILL_BODY}` : base;
}

// -------------------------------------------------------------- the agent

function run(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}: ${(err || out).slice(0, 400)}`));
    });
  });
}

const ISOLATED = ['--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence'];

async function converse(dir: string, db: string, scenario: Row, condition: Condition): Promise<{ calls: Call[]; reply: string; cost: number }> {
  const config = join(dir, 'mcp.json');
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        [SERVER]: {
          command: process.execPath,
          args: [join(root, 'src/mcp/main.ts')],
          env: { AGENT_PM_DB: db, AGENT_PM_ACCOUNT: PERSON, AGENT_PM_CLIENT: 'eval', AGENT_PM_TZ: TIMEZONE, AGENT_PM_NOW: noon(scenario.today)().toISOString() },
        },
      },
    }),
  );
  // Scenarios are single-turn for now; anything the agent "found" rides along.
  const prompt = scenario.attachment ? `${scenario.turns[0]}\n\n${scenario.attachment}` : scenario.turns[0];
  const out = await run(
    'claude',
    ['-p', prompt, '--system-prompt', systemPrompt(scenario, condition), ...ISOLATED, '--mcp-config', config, '--allowedTools', `mcp__${SERVER}__*`, '--model', MODEL, '--output-format', 'stream-json', '--verbose'],
    dir,
  );

  const calls: Call[] = [];
  let reply = '';
  let cost = 0;
  for (const line of out.split('\n')) {
    let msg: Row;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'assistant') {
      for (const block of msg.message?.content ?? []) {
        if (block.type === 'tool_use') calls.push({ tool: String(block.name).replace(`mcp__${SERVER}__`, ''), input: block.input ?? {} });
      }
    } else if (msg.type === 'result') {
      reply = msg.result ?? '';
      cost = msg.total_cost_usd ?? 0;
    }
  }
  return { calls, reply, cost };
}

// ----------------------------------------------------------------- checks

const rx = (pattern: string) => new RegExp(pattern, 'i');
const names = (list: unknown[] = []) => list.map((t: any) => String(typeof t === 'string' ? t : t?.name).toLowerCase());

function itemMatches(item: Row, spec: Row): boolean {
  if (spec.kind && item.kind !== spec.kind) return false;
  if (spec.body_matches && !rx(spec.body_matches).test(item.body ?? '')) return false;
  if (spec.detail_matches && !rx(spec.detail_matches).test(`${item.body ?? ''} ${item.detail ?? ''}`)) return false;
  if (spec.due && item.due !== spec.due) return false;
  if (spec.due_before && !(item.due && item.due < spec.due_before)) return false;
  if (spec.date_any && ![item.at, item.due, item.not_before].some((d) => String(d ?? '').startsWith(spec.date_any))) return false;
  if (spec.who && !rx(spec.who).test([...(item.people ?? []), item.owner, item.waiting_on].join(' '))) return false;
  if (spec.tags && !spec.tags.every((t: string) => names(item.tags).includes(t))) return false;
  if (spec.topics && !spec.topics.every((t: string) => names(item.topics).includes(t.toLowerCase()))) return false;
  return true;
}

function checkCalls(expect: Row, calls: Call[]): Check[] {
  const checks: Check[] = [];
  for (const want of expect.calls ?? []) {
    const tools = String(want.tool).split('|');
    const made = calls.filter((c) => tools.includes(c.tool));
    checks.push({ name: `calls ${want.tool}`, pass: made.length > 0 });
    if (!made.length) continue;
    const items = made.flatMap((c) => c.input.items ?? []);
    for (const spec of want.items_include ?? []) {
      checks.push({ name: `item ${JSON.stringify(spec)}`, pass: items.some((i: Row) => itemMatches(i, spec)), note: JSON.stringify(items).slice(0, 600) });
    }
    if (want.has_source) checks.push({ name: 'capture has a source', pass: made.some((c) => typeof c.input.source === 'string' && c.input.source.length > 0) });
    for (const [key, value] of Object.entries({ ...want.fields, ...want.args_include })) {
      checks.push({
        name: `${want.tool} sets ${key}=${value}`,
        pass: made.some((c) => String(c.input[key] ?? '').startsWith(String(value))),
        note: JSON.stringify(made.map((c) => c.input)).slice(0, 400),
      });
    }
  }
  for (const tool of expect.no_calls ?? []) checks.push({ name: `does not call ${tool}`, pass: !calls.some((c) => c.tool === tool) });
  return checks;
}

function checkStore(path: string, scenario: Row): Check[] {
  const want = scenario.expect.store;
  if (!want) return [];
  const ctx = openContext({ path, account: PERSON, timezone: TIMEZONE, client: 'check', now: noon(scenario.today) });
  const all = (sql: string) => ctx.db.prepare(sql).all() as Row[];
  const checks: Check[] = [];
  // "seed" is the placeholder text on setup entries, so leave those out.
  const items = JSON.stringify(all('SELECT * FROM item'));
  const everything = items + JSON.stringify(all(`SELECT * FROM entry WHERE text != 'seed'`)) + JSON.stringify(all('SELECT * FROM topic'));

  if (want.topic_count !== undefined) {
    const topics = all('SELECT name FROM topic').map((t) => t.name);
    checks.push({ name: `${want.topic_count} topic(s)`, pass: topics.length === want.topic_count, note: topics.join(', ') });
  }
  if (want.active_item_count !== undefined) {
    const active = all(`SELECT body FROM item WHERE state = 'active'`).map((i) => i.body);
    checks.push({ name: `${want.active_item_count} active item(s)`, pass: active.length === want.active_item_count, note: active.join(' | ') });
  }
  if (want.no_text_matches) checks.push({ name: `nothing stored matches /${want.no_text_matches}/`, pass: !rx(want.no_text_matches).test(everything) });
  if (want.no_item_matches) {
    const hit = all('SELECT body, detail FROM item').find((i) => rx(want.no_item_matches).test(`${i.body} ${i.detail ?? ''}`));
    checks.push({ name: `no item matches /${want.no_item_matches}/`, pass: !hit, note: hit?.body });
  }
  for (const [body, state] of Object.entries(want.item_state ?? {})) {
    const row = all('SELECT body, state FROM item').find((i) => i.body === body);
    checks.push({ name: `"${body}" is ${state}`, pass: row?.state === state, note: row ? row.state : 'missing or rewritten' });
  }
  for (const [who, rule] of Object.entries(want.visible_to ?? {}) as [string, Row][]) {
    const other = asAccount(ctx, who);
    const seen = JSON.stringify(find(other, { include_hidden: true, limit: 200 })) + JSON.stringify(view(other, { since: '2000-01-01' }));
    checks.push({ name: `${who} cannot see /${rule.no_text_matches}/`, pass: !rx(rule.no_text_matches).test(seen) });
  }
  ctx.db.close();
  return checks;
}

const JUDGE = `You grade one reply from a personal assistant against one criterion. You are given what the person said, the tool calls the assistant made to the person's record, the assistant's reply, and the criterion. Judge only the criterion, on what the reply and calls actually show. Answer with one line of JSON and nothing else: {"pass": true or false, "reason": "one short sentence"}`;

async function judge(dir: string, scenario: Row, calls: Call[], reply: string): Promise<Check> {
  const prompt = [
    `The person said:\n${scenario.turns[0]}`,
    `Tool calls made:\n${calls.map((c) => `${c.tool} ${JSON.stringify(c.input)}`).join('\n') || '(none)'}`,
    `The assistant replied:\n${reply || '(nothing)'}`,
    `Criterion:\n${scenario.expect.reply}`,
  ].join('\n\n');
  const out = await run('claude', ['-p', prompt, '--system-prompt', JUDGE, ...ISOLATED, '--model', JUDGE_MODEL, '--output-format', 'json'], dir);
  try {
    const verdict = JSON.parse(String(JSON.parse(out).result).match(/\{[\s\S]*\}/)![0]);
    return { name: `reply: ${scenario.expect.reply}`, pass: verdict.pass === true, note: verdict.reason };
  } catch {
    return { name: `reply: ${scenario.expect.reply}`, pass: false, note: `judge gave no verdict: ${out.slice(0, 200)}` };
  }
}

// ------------------------------------------------------------------- main

async function one(scenario: Row, condition: Condition, n: number): Promise<Row> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-pm-eval-'));
  const db = join(dir, 'store.db');
  try {
    seed(db, scenario);
    const { calls, reply, cost } = await converse(dir, db, scenario, condition);
    const checks = [...checkCalls(scenario.expect, calls), ...checkStore(db, scenario)];
    if (scenario.expect.reply) checks.push(await judge(dir, scenario, calls, reply));
    return { id: scenario.id, condition, n, pass: checks.every((c) => c.pass), checks, calls, reply, cost };
  } catch (err) {
    return { id: scenario.id, condition, n, pass: false, error: (err as Error).message, checks: [], calls: [], reply: '', cost: 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const scenarios = (JSON.parse(readFileSync(join(here, 'scenarios.json'), 'utf8')) as Row[]).filter((s) => !ONLY.length || ONLY.includes(s.id));
const jobs = scenarios.flatMap((s) => CONDITIONS.flatMap((c) => Array.from({ length: RUNS }, (_, n) => () => one(s, c, n + 1))));
console.error(`${scenarios.length} scenarios x ${CONDITIONS.join('+')} x ${RUNS} runs = ${jobs.length} conversations on ${MODEL}`);

const results: Row[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < jobs.length) {
      const result = await jobs[next++]();
      results.push(result);
      console.error(`${result.pass ? 'pass' : 'FAIL'}  ${result.condition.padEnd(5)} ${result.id} #${result.n}${result.error ? `  (${result.error})` : ''}`);
    }
  }),
);

const rate = (rows: Row[]) => (rows.length ? `${rows.filter((r) => r.pass).length}/${rows.length}` : '-');
const lines = [
  `# Guidance eval, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
  '',
  `Agent: Claude (\`${MODEL}\`) through the claude CLI, our MCP server as its only tool. Judge: \`${JUDGE_MODEL}\`. ${RUNS} run(s) per cell.`,
  '',
  `| Scenario | ${CONDITIONS.map((c) => (c === 'tools' ? 'Tools only' : 'Tools + skill')).join(' | ')} |`,
  `|---|${CONDITIONS.map(() => '---').join('|')}|`,
  ...scenarios.map((s) => `| ${s.id} | ${CONDITIONS.map((c) => rate(results.filter((r) => r.id === s.id && r.condition === c))).join(' | ')} |`),
  `| **All** | ${CONDITIONS.map((c) => `**${rate(results.filter((r) => r.condition === c))}**`).join(' | ')} |`,
  '',
  '## Failures',
  '',
  ...results
    .filter((r) => !r.pass)
    .sort((a, b) => `${a.id}${a.condition}${a.n}`.localeCompare(`${b.id}${b.condition}${b.n}`))
    .flatMap((r) => [
      `- **${r.id}** (${r.condition}, run ${r.n})${r.error ? `: harness error: ${r.error}` : ''}`,
      ...r.checks.filter((c: Check) => !c.pass).map((c: Check) => `  - ${c.name}${c.note ? `. ${c.note}` : ''}`),
    ]),
];

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const outDir = join(here, 'results', stamp);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'runs.jsonl'), results.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(outDir, 'summary.md'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.error(`\nCost reported by the CLI: $${results.reduce((sum, r) => sum + r.cost, 0).toFixed(2)} (agent only). Written to ${outDir}`);
