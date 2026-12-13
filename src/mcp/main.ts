// Entry point for local use: `node src/mcp/main.ts`.
//
//   AGENT_PM_DB      folder the store lives in (default ~/.agent-pm/store)
//   AGENT_PM_ACCOUNT name of the person the agent acts for (default "Owner")
//   AGENT_PM_CLIENT  which agent is calling, for attribution (default "local")
//   AGENT_PM_TZ      timezone for a newly created account (default: this machine's)
//   AGENT_PM_NOW     pretend it is this instant (ISO), for evals and demos

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openLocal } from '../core/pglite.ts';
import { openContext } from '../core/store.ts';
import { handle } from './server.ts';

const ctx = await openContext(await openLocal(process.env.AGENT_PM_DB ?? join(homedir(), '.agent-pm', 'store')), {
  account: process.env.AGENT_PM_ACCOUNT,
  client: process.env.AGENT_PM_CLIENT ?? 'local',
  timezone: process.env.AGENT_PM_TZ,
  now: process.env.AGENT_PM_NOW ? () => new Date(process.env.AGENT_PM_NOW!) : undefined,
});

const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');

// One message at a time, in order: the local store is a single connection.
let queue = Promise.resolve();
createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const response = await handle(ctx, msg);
      if (response) send(response);
    });
  })
  .on('close', () => queue.then(() => ctx.db.close()));
