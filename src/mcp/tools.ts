// The tool surface. Five coarse tools rather than many CRUD endpoints: the
// descriptions have to carry the method on their own, because a host may load
// the tools without the skill.

import { capture, find, review, update, view, InputError } from '../core/ops.ts';
import type { Ctx } from '../core/store.ts';

const date = { type: 'string', description: 'ISO date (2027-01-31) or datetime (2027-01-31T09:00)' };
const names = { type: 'array', items: { type: 'string' } };

const itemProperties = {
  kind: {
    type: 'string',
    enum: ['task', 'event', 'note'],
    description: 'task = something to act on; event = happens at a time; note = anything worth keeping. Default note.',
  },
  tags: {
    ...names,
    description:
      'What this is, as opposed to what it is about. Use these when they fit: decision (a choice made; put the reasoning in detail), question (unresolved), bookmark (a link worth keeping; put it in ref), idea. Others are allowed; reuse the ones view lists before inventing new ones.',
  },
  body: { type: 'string', description: 'One commitment or one fact, in a short sentence.' },
  detail: { type: 'string', description: 'Longer text: reasoning, background, the content of the note.' },
  topics: {
    ...names,
    description:
      'Names of the projects, areas or subjects this is about. A name that does not exist yet is created, so reuse existing names exactly (see view).',
  },
  people: { ...names, description: 'Names of people this is about.' },
  owner: { type: 'string', description: 'Name of the person responsible. "me" is the person you act for.' },
  waiting_on: { type: 'string', description: 'Name of the person whose move it is.' },
  due: { ...date, description: 'When it must be done by.' },
  not_before: { ...date, description: 'Hide until this date, then resurface.' },
  at: { ...date, description: 'When an event happens.' },
  repeat: { type: 'string', description: '"every week", "every 3 months", "every year". Completing it creates the next one.' },
  flagged: {
    type: 'boolean',
    description: 'The person said this matters. Set or clear only when the person says so, never on your own judgment.',
  },
  private: { type: 'boolean', description: 'Keep this to the person you act for even when its topic is shared with others.' },
  fields: { type: 'object', description: 'Free-form structured attributes, e.g. {"policy_number": "...", "premium": 1200}.' },
  ref: { type: 'string', description: 'Link or path to where the full document lives.' },
};

// On update, tags, topics and people change through add_/remove_ instead.
const { tags: _tags, topics: _topics, people: _people, ...editableProperties } = itemProperties;

export const TOOLS = [
  {
    name: 'capture',
    description:
      'Save something worth keeping to the person\'s record: the words as said or seen, plus the tasks, events and notes in them. Use it when a commitment, date, decision, fact about their life or open question comes up, whether the person said it or you found it while doing something for them. The test: would they be annoyed to have to say it again? Write each item so it makes sense to a different agent with none of this conversation: full names, real dates. Do it in the same turn and tell the person briefly. Naming a topic or person that does not exist creates it, so reuse the names view returns. Ask first before saving someone else\'s health, money or private life when the person did not say to keep it, or anything personal that would land in a shared topic. Not for your own working notes or drafts you are writing for them, and never for passwords or card numbers. Safe to retry with the same key.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'What was said or observed, close to the original words. Kept as the permanent record.' },
        source: { type: 'string', description: 'Where it came from: a link to the email, document or message.' },
        key: { type: 'string', description: 'Any unique string for this capture. Repeating it returns the first result instead of writing twice.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['body'],
            properties: {
              ...itemProperties,
              basis: {
                type: 'string',
                enum: ['asserted', 'inferred'],
                description: 'asserted = the person said which topics and people this belongs to; inferred = you worked it out. Default asserted.',
              },
            },
          },
        },
      },
    },
    run: capture,
  },
  {
    name: 'find',
    description:
      'Search items. Use it to answer a specific question from the record instead of from memory of the conversation, and before capturing something that may already be there. Returns active items by default and leaves out dormant tasks (untouched for 30 days) and deferred ones, reporting how many it left out.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['task', 'event', 'note'] },
        tags: { ...names, description: 'Only items carrying all of these tags.' },
        state: { type: 'string', enum: ['active', 'done', 'dropped', 'any'], description: 'Default active.' },
        topic: { type: 'string', description: 'Topic name or id.' },
        person: { type: 'string', description: 'Anything involving this person.' },
        owner: { type: 'string' },
        waiting_on: { type: 'string' },
        text: { type: 'string', description: 'Words to look for in the body or detail.' },
        due_by: date,
        due_from: date,
        flagged: { type: 'boolean' },
        unfiled: { type: 'boolean', description: 'Only items not yet attached to any topic or person.' },
        include_hidden: { type: 'boolean', description: 'Include dormant and deferred items.' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    run: find,
  },
  {
    name: 'view',
    description:
      'Look at the record. With no arguments: every topic, person and tag the person can see, with activity counts and who each topic is shared with; call this once early so you reuse existing names. With ref (a topic or person): everything that refers to it, open items by kind, what closed recently and its history. With since (a date): everything that changed since then, by whom and through which agent, which answers "what did you save today?"',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Topic or person, by name or id.' },
        since: { ...date, description: 'List what changed on or after this date instead.' },
      },
    },
    run: view,
  },
  {
    name: 'update',
    description:
      'Change one record by id. For an item: edit it, complete it (state done), drop it (state dropped, with a resolution saying why), move its dates, or relink it. Calling with only an id affirms that a task still matters, which keeps it from going dormant. For a topic (tp_): rename, describe, nest or share it, or accept or decline an invitation to one that view or review listed. For a person (pe_): rename or describe. Nothing is ever deleted.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        ...editableProperties,
        state: { type: 'string', description: 'Items: active, done, dropped. Topics: active, paused, done, dropped.' },
        resolution: { type: 'string', description: 'The answer to a question, the outcome, or why something was dropped.' },
        add_tags: names,
        remove_tags: names,
        add_topics: names,
        remove_topics: names,
        add_people: names,
        remove_people: names,
        blocks: { ...names, description: 'Ids of items this one blocks. Replaces the current set.' },
        part_of: { type: 'string', description: 'Item: id of the parent item. Topic you own: name of the parent topic; a nested topic is shared with whoever the parent is shared with.' },
        share_with: { ...names, description: 'Topics only: who to share this topic with, as the email address each person signs in with (a contact who has accepted a share before can be named instead). Each gets an invitation; once they accept from one of their own agents they see everything about the topic and about topics nested under it, except private items. Only when the person asks.' },
        accept: { type: 'boolean', description: 'Topics only: accept an invitation to this topic. Only when the person says to; tell them who it is from first.' },
        decline: { type: 'boolean', description: 'Topics only: decline an invitation to this topic.' },
        unshare_with: { ...names, description: 'Topics only: people to stop sharing this topic with.' },
        supersedes: { type: 'string', description: 'Id of the item this one replaces.' },
        name: { type: 'string', description: 'Topics and people only.' },
        summary: { type: 'string', description: 'Topics only: one line on what it is.' },
        context: { type: 'string', description: 'People only: who they are to the person.' },
        contact: { type: 'string', description: 'People only.' },
      },
    },
    run: update,
  },
  {
    name: 'review',
    description:
      'What needs attention: overdue, due soon, upcoming events, who is being waited on, unfiled items, and a small capped set of dormant tasks worth a quick keep, move or drop. Use it when the person asks what is on their plate, and before any briefing or check-in you do. Raise only the dormant tasks it returns; leave the rest alone.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        for: { type: 'string', description: 'Limit to one person: what they own, plus what nobody owns.' },
        horizon_days: { type: 'integer', minimum: 1, maximum: 90, description: 'How far ahead to look. Default 7.' },
        ask_limit: { type: 'integer', minimum: 0, maximum: 10, description: 'How many dormant tasks to surface. Default 3.' },
      },
    },
    run: review,
  },
] as const;

// The most a single call may carry, as JSON. Generous for anything a person
// would say; a ceiling for anything else.
const MAX_ARGS = 100_000;

export async function callTool(ctx: Ctx, name: string, args: unknown): Promise<unknown> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new InputError(`Unknown tool: ${name}`);
  if (JSON.stringify(args ?? {}).length > MAX_ARGS) throw new InputError(`That is too much for one call. Keep it under ${MAX_ARGS} characters, or split it up.`);
  return (tool.run as (ctx: Ctx, input: any) => Promise<unknown>)(ctx, args ?? {});
}
