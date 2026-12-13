// A minimal MCP server: JSON-RPC 2.0 over stdio, tools only. Written by hand
// so the first cut has no dependencies. The hosted version (Streamable HTTP
// plus OAuth) should use the official SDK; only this file and main.ts change.

import { InputError } from '../core/ops.ts';
import type { Ctx } from '../core/store.ts';
import { TOOLS, callTool } from './tools.ts';

const PROTOCOL_VERSION = '2025-06-18';

const INSTRUCTIONS = `This is the person's organization layer: tasks, events and notes, tagged by what they are and linked to the topics and people they are about. Everything is private to the person unless it is about a topic they have shared; results say which items are shared. You keep it; the person never manages lists. Call view once early to learn existing topic and person names, capture things as they come up without being asked, and use review before any check-in.`;

type Message = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: any };

// Handles one message. Returns the response, or null for notifications.
export function handle(ctx: Ctx, msg: Message): object | null {
  if (msg.id === undefined) return null;
  const reply = (result: object) => ({ jsonrpc: '2.0', id: msg.id, result });

  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-pm', version: '0.0.1' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: TOOLS.map(({ name, description, annotations, inputSchema }) => ({ name, description, annotations, inputSchema })),
      });
    case 'tools/call':
      try {
        const result = callTool(ctx, msg.params?.name, msg.params?.arguments);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (err) {
        // Bad input is reported to the agent as a tool error it can correct.
        // Anything else is a bug here, so say so without leaking internals.
        const text = err instanceof InputError ? err.message : `Internal error: ${(err as Error).message}`;
        return reply({ content: [{ type: 'text', text }], isError: true });
      }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}
