// Loads an existing /pm vault into a store, read-only on the vault, to test
// the model against real data.
//
//   node scripts/import-pm.ts <projects-dir> <store.db> [--skip name,name]
//
// Each project folder becomes a topic; each checkbox in tasks.md a task; each
// file in decisions/ a note tagged decision. tasks.md carries no dates per task, so a
// task's last-affirmed date is taken to be the file's modification time.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { capture, find, review, update, view } from '../src/core/ops.ts';
import { openContext } from '../src/core/store.ts';

const [dir, dbPath, ...rest] = process.argv.slice(2);
if (!dir || !dbPath) {
  console.error('usage: node scripts/import-pm.ts <projects-dir> <store.db> [--skip name,name]');
  process.exit(1);
}
const skip = new Set((rest[rest.indexOf('--skip') + 1] ?? '').split(',').filter(Boolean));

const clock = { now: new Date() };
const ctx = openContext({ path: dbPath, account: 'Owner', client: 'import-pm', now: () => clock.now });

const CHECKBOX = /^\s*- \[([ xX])\] (.+)$/;
const COMPLETED = /\*\(completed: (\d{4}-\d{2}-\d{2})\)\*/;
const PRIORITY = /#(high|medium|low)\b/;

let projects = 0;
for (const name of readdirSync(dir).sort()) {
  const folder = join(dir, name);
  if (skip.has(name) || !statSync(folder).isDirectory()) continue;
  projects++;

  const overviewPath = join(folder, 'overview.md');
  const overview = existsSync(overviewPath) ? readFileSync(overviewPath, 'utf8') : '';
  const summary = /## What is this\?\s*\n+([^\n]+)/.exec(overview)?.[1]?.slice(0, 300);

  const tasksPath = join(folder, 'tasks.md');
  if (existsSync(tasksPath)) {
    clock.now = statSync(tasksPath).mtime;
    let section = '';
    const open: object[] = [];
    const done: { body: string; on?: string }[] = [];
    for (const line of readFileSync(tasksPath, 'utf8').split('\n')) {
      if (line.startsWith('#')) section = line.replace(/^#+\s*/, '').trim();
      const match = CHECKBOX.exec(line);
      if (!match) continue;
      const priority = PRIORITY.exec(match[2])?.[1];
      const body = match[2].replace(COMPLETED, '').replace(PRIORITY, '').trim().slice(0, 500);
      if (!body) continue;
      const fields = { ...(section && { section }), ...(priority && { priority }) };
      if (match[1] === ' ') open.push({ kind: 'task', body, fields, topics: [{ name, kind: 'project' }] });
      else done.push({ body, on: COMPLETED.exec(match[2])?.[1] });
    }
    const result = capture(ctx, {
      text: `Imported ${open.length} open and ${done.length} completed tasks from ${name}/tasks.md`,
      source: tasksPath,
      key: tasksPath,
      items: [...open, ...done.map((d) => ({ kind: 'task', body: d.body, topics: [{ name, kind: 'project' }] }))] as any,
    });
    if (!result.repeated) {
      for (const [i, d] of done.entries()) {
        clock.now = d.on ? new Date(`${d.on}T12:00:00Z`) : statSync(tasksPath).mtime;
        update(ctx, { id: result.items[open.length + i].id, state: 'done' });
      }
    }
  }

  const decisionsDir = join(folder, 'decisions');
  if (existsSync(decisionsDir)) {
    for (const file of readdirSync(decisionsDir).filter((f) => f.endsWith('.md')).sort()) {
      const path = join(decisionsDir, file);
      const content = readFileSync(path, 'utf8');
      const date = /\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})/.exec(content)?.[1];
      clock.now = date ? new Date(`${date}T12:00:00Z`) : statSync(path).mtime;
      capture(ctx, {
        text: `Imported decision record ${name}/decisions/${file}`,
        source: path,
        key: path,
        items: [
          {
            kind: 'note',
            tags: ['decision'],
            body: (/^#\s*(.+)$/m.exec(content)?.[1] ?? file).slice(0, 300),
            detail: content,
            ref: path,
            topics: [{ name, kind: 'project' }],
          },
        ],
      });
    }
  }

  const topic = view(ctx).topics.find((t: any) => t.name === name);
  if (topic && summary) update(ctx, { id: topic.id, summary });
}

// Report against the real clock.
clock.now = new Date();
const tasks = find(ctx, { kind: 'task' });
const digest = review(ctx);
const all = ctx.db.prepare(`SELECT kind, state, COUNT(*) AS n FROM item GROUP BY kind, state ORDER BY kind, state`).all();

console.log(`Imported ${projects} projects into ${dbPath}\n`);
console.table(all);
console.log('Open tasks shown by default:', ctx.db.prepare(`SELECT COUNT(*) AS n FROM item WHERE kind = 'task' AND state = 'active'`).get()!.n as number - (tasks.hidden?.dormant ?? 0));
console.log('Open tasks dormant (hidden):', tasks.hidden?.dormant ?? 0);
console.log('Dormant tasks review would raise:', digest.dormant?.ask.length ?? 0);
console.log('\nTopics by open tasks shown / total open:');
for (const t of view(ctx).topics as any[]) {
  const shown = find(ctx, { topic: t.id, kind: 'task', limit: 200 });
  const total = ctx.db
    .prepare(
      `SELECT COUNT(*) AS n FROM item i JOIN relation r ON r.from_id = i.id
        WHERE r.to_id = ? AND r.rel = 'about' AND i.kind = 'task' AND i.state = 'active'`,
    )
    .get(t.id) as { n: number };
  if (total.n) console.log(`  ${t.name.padEnd(24)} ${String(total.n - (shown.hidden?.dormant ?? 0)).padStart(4)} / ${String(total.n).padStart(4)}`);
}
