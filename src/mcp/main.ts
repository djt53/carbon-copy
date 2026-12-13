// Entry point for local use: `node src/mcp/main.ts`.
//
//   AGENT_PM_DB      where the store lives (default ~/.agent-pm/store.db)
//   AGENT_PM_SPACE   name of the space (default "Home")
//   AGENT_PM_ACTOR   name of the person the agent acts for
//   AGENT_PM_CLIENT  which agent is calling, for attribution (default "local")

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openContext } from '../core/store.ts';
import { handle } from './server.ts';

const ctx = openContext({
  path: process.env.AGENT_PM_DB ?? join(homedir(), '.agent-pm', 'store.db'),
  space: process.env.AGENT_PM_SPACE,
  actor: process.env.AGENT_PM_ACTOR,
  client: process.env.AGENT_PM_CLIENT ?? 'local',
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
