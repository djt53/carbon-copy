// Entry point for local use: `node src/mcp/main.ts`.
//
//   AGENT_PM_DB      where the store lives (default ~/.agent-pm/store.db)
//   AGENT_PM_ACCOUNT name of the person the agent acts for (default "Owner")
//   AGENT_PM_CLIENT  which agent is calling, for attribution (default "local")
//   AGENT_PM_TZ      timezone for a newly created account (default: this machine's)
//   AGENT_PM_NOW     pretend it is this instant (ISO), for evals and demos

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openContext } from '../core/store.ts';
import { handle } from './server.ts';

const ctx = openContext({
  path: process.env.AGENT_PM_DB ?? join(homedir(), '.agent-pm', 'store.db'),
  account: process.env.AGENT_PM_ACCOUNT,
  client: process.env.AGENT_PM_CLIENT ?? 'local',
  timezone: process.env.AGENT_PM_TZ,
  now: process.env.AGENT_PM_NOW ? () => new Date(process.env.AGENT_PM_NOW!) : undefined,
});

const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const response = handle(ctx, msg);
  if (response) send(response);
});
