import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLocal } from '../src/core/pglite.ts';
import { asAccount, openContext, shiftDate, signedIn } from '../src/core/store.ts';
import { capture, find, review, update, view, InputError } from '../src/core/ops.ts';

// A context with a clock the test controls.
async function setup(start = '2026-12-13T15:00:00Z') {
  const clock = { now: new Date(start) };
  const ctx = await openContext(await openLocal(), {
    timezone: 'UTC',
    account: 'David',
    client: 'test',
    now: () => clock.now,
  });
  const advance = (days: number) => {
    clock.now = new Date(clock.now.getTime() + days * 86_400_000);
  };
  return { ctx, advance };
}

test('capture creates the entry, its items, and topics and people by mention', async () => {
  const { ctx } = await setup();
  const result = (await capture(ctx, {
    text: 'Furnace is making a noise. Sam will call the HVAC guy this week.',
    items: [
      { kind: 'task', body: 'Call HVAC about furnace noise', owner: 'Sam', topics: [{ name: 'House', kind: 'area' }], due: '2026-12-18' },
      { kind: 'note', body: 'Furnace started rattling on startup', topics: ['House'] },
    ],
  }));

  assert.equal(result.items.length, 2);
  assert.deepEqual(result.created_topics, ['House']);
  assert.deepEqual(result.created_people, ['Sam']);
  assert.equal(result.items[0].owner, 'Sam');
  assert.deepEqual(result.items[1].topics, ['House']);

  const page = (await view(ctx, { ref: 'house' }));
  assert.equal(page.topic.kind, 'area');
  assert.equal(page.tasks.length, 1);
  assert.equal(page.notes.length, 1);
  assert.ok(page.history.length >= 3);
});

test('capture with the same key writes once', async () => {
  const { ctx } = await setup();
  const input = { text: 'Renew passport', key: 'msg-42', items: [{ kind: 'task' as const, body: 'Renew passport' }] };
  const first = (await capture(ctx, input));
  const second = (await capture(ctx, input));
  assert.equal(second.repeated, true);
  assert.equal(second.entry_id, first.entry_id);
  assert.equal((await find(ctx, {})).items.length, 1);
});

test('bad input is rejected with a message and leaves nothing behind', async () => {
  const { ctx } = await setup();
  await assert.rejects(async () => (await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'ok' }, { kind: 'task', body: 'bad', due: 'next Tuesday' }] })),
    InputError,
  );
  assert.equal((await find(ctx, { state: 'any' })).items.length, 0);
  assert.equal((await view(ctx)).topics.length, 0);
});

test('find filters by topic, person and text', async () => {
  const { ctx } = await setup();
  (await capture(ctx, {
    text: 'planning',
    items: [
      { kind: 'task', body: 'Book flights', topics: ['Lisbon trip'], owner: 'David' },
      { kind: 'task', body: 'Ask Rollie about the hall', topics: ['Council'], waiting_on: 'Rollie' },
      { kind: 'note', tags: ['Question'], body: 'Do we need travel insurance?', topics: ['Lisbon trip'] },
    ],
  }));
  assert.equal((await find(ctx, { topic: 'Lisbon trip' })).items.length, 2);
  assert.equal((await find(ctx, { topic: 'Lisbon trip', tags: ['question'] })).items.length, 1);
  assert.deepEqual((await view(ctx)).tags, [{ tag: 'question', active_items: 1 }]);
  assert.equal((await find(ctx, { waiting_on: 'Rollie' })).items[0].body, 'Ask Rollie about the hall');
  assert.equal((await find(ctx, { text: 'flights' })).items.length, 1);
  assert.match((await find(ctx, { topic: 'Nope' })).note, /No topic/);
});

test('completing a repeating task creates the next one with the same links', async () => {
  const { ctx } = await setup();
  const { items } = (await capture(ctx, {
    text: 'Pool filter needs cleaning monthly',
    items: [{ kind: 'task', body: 'Clean pool filter', topics: ['House'], owner: 'David', due: '2026-12-31', repeat: 'every month' }],
  }));
  const result = (await update(ctx, { id: items[0].id, state: 'done' }));
  assert.equal(result.item.state, 'done');
  assert.equal(result.next.due, '2027-01-31');
  assert.equal(result.next.owner, 'David');
  assert.deepEqual(result.next.topics, ['House']);
  assert.equal((await find(ctx, { topic: 'House' })).items.length, 1);
});

test('a long-overdue repeating task skips ahead to the next future date', async () => {
  const { ctx } = await setup();
  const { items } = (await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'Water plants', due: '2026-11-01', repeat: 'every week' }] }));
  assert.equal((await update(ctx, { id: items[0].id, state: 'done' })).next.due, '2026-12-20');
});

test('shiftDate clamps month ends and keeps the time', async () => {
  assert.equal(shiftDate('2027-01-31', 1, 'month'), '2027-02-28');
  assert.equal(shiftDate('2028-02-29', 1, 'year'), '2029-02-28');
  assert.equal(shiftDate('2026-12-30T09:00', 1, 'week'), '2027-01-06T09:00');
});

test('untouched tasks go dormant, and review raises only a capped few', async () => {
  const { ctx, advance } = await setup();
  (await capture(ctx, {
    text: 'brain dump',
    items: [
      ...Array.from({ length: 6 }, (_, i) => ({ kind: 'task' as const, body: `Someday thing ${i}` })),
      { kind: 'task', body: 'Flagged thing', flagged: true },
      { kind: 'task', body: 'Dated thing', due: '2027-03-01' },
      { kind: 'note', body: 'Notes never go dormant' },
    ],
  }));
  advance(40);

  const found = (await find(ctx, { kind: 'task' }));
  assert.deepEqual(found.items.map((i: any) => i.body).sort(), ['Dated thing', 'Flagged thing']);
  assert.equal(found.hidden.dormant, 6);
  assert.equal((await find(ctx, { kind: 'task', include_hidden: true })).items.length, 8);

  const digest = (await review(ctx));
  assert.equal(digest.dormant.count, 6);
  assert.equal(digest.dormant.ask.length, 3);

  // Affirming one brings it back; dropping one removes it for good.
  (await update(ctx, { id: digest.dormant.ask[0].id }));
  (await update(ctx, { id: digest.dormant.ask[1].id, state: 'dropped', resolution: 'No longer relevant' }));
  assert.equal((await find(ctx, { kind: 'task' })).items.length, 3);
  assert.equal((await review(ctx)).dormant.count, 4);
});

test('an overdue task stays visible until it has been overdue for the dormancy period', async () => {
  const { ctx, advance } = await setup();
  (await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'File the form', due: '2027-02-01' }] }));
  advance(55); // 2027-02-06: created long ago, but only just overdue
  assert.equal((await review(ctx)).overdue.length, 1);
  advance(40);
  assert.equal((await review(ctx)).overdue, undefined);
  assert.equal((await review(ctx)).dormant.count, 1);
});

test('review groups what is overdue, coming up, waited on and unfiled', async () => {
  const { ctx } = await setup();
  (await capture(ctx, {
    text: 'x',
    items: [
      { kind: 'task', body: 'Overdue', due: '2026-12-10', topics: ['A'] },
      { kind: 'task', body: 'Soon', due: '2026-12-15', topics: ['A'] },
      { kind: 'task', body: 'Far', due: '2027-06-01', topics: ['A'] },
      { kind: 'event', body: 'Board meeting', at: '2026-12-17T19:00', topics: ['A'] },
      { kind: 'task', body: 'Waiting', waiting_on: 'Rollie', topics: ['A'] },
      { kind: 'note', body: 'Loose thought' },
      { kind: 'task', body: 'Later', not_before: '2027-01-15', topics: ['A'] },
    ],
  }));
  const digest = (await review(ctx));
  assert.deepEqual(digest.overdue.map((i: any) => i.body), ['Overdue']);
  assert.deepEqual(digest.due_soon.map((i: any) => i.body), ['Soon']);
  assert.deepEqual(digest.events.map((i: any) => i.body), ['Board meeting']);
  assert.deepEqual(digest.waiting.map((i: any) => i.body), ['Waiting']);
  assert.deepEqual(digest.unfiled.map((i: any) => i.body), ['Loose thought']);
  assert.equal((await find(ctx, { topic: 'A' })).hidden.deferred, 1);
});

test('everything is private until a topic is shared', async () => {
  const { ctx } = await setup();
  (await capture(ctx, {
    text: 'x',
    items: [
      { kind: 'task', body: 'Fix the gate', topics: [{ name: 'House', kind: 'area' }] },
      { kind: 'task', body: 'Buy Sam a gift', topics: ['House'], private: true },
      { kind: 'note', body: 'Thinking about a new job', topics: ['Career'] },
      { kind: 'note', body: 'Loose thought' },
    ],
  }));
  const sam = await asAccount(ctx, 'Sam');
  assert.equal((await find(sam, {})).items.length, 0);
  assert.equal((await view(sam)).topics.length, 0);

  const house = (await view(ctx)).topics.find((t: any) => t.name === 'House');
  assert.deepEqual((await update(ctx, { id: house.id, share_with: ['Sam'] })).topic.shared_with, ['Sam']);

  // Sam now sees what is about House, except the private item, and nothing else.
  const seen = (await find(sam, {})).items;
  assert.deepEqual(seen.map((i: any) => i.body), ['Fix the gate']);
  assert.equal(seen[0].added_by, 'David');
  assert.equal(seen[0].shared, true);
  assert.deepEqual((await view(sam)).topics.map((t: any) => [t.name, t.owned_by]), [['House', 'David']]);
  assert.equal((await view(sam, { ref: 'House' })).history.some((h: any) => /gift/.test(h.summary)), false);
  await assert.rejects(async () => (await view(sam, { ref: 'Career' })), /Nothing named/);

  // David's own view marks what is shared and what is not.
  const mine = Object.fromEntries((await find(ctx, {})).items.map((i: any) => [i.body, i]));
  assert.equal(mine['Fix the gate'].shared, true);
  assert.equal(mine['Buy Sam a gift'].private, true);
  assert.equal(mine['Thinking about a new job'].shared, undefined);
});

test('people sharing a topic both write to it, and ownership crosses records', async () => {
  const { ctx } = await setup();
  const sam = await asAccount(ctx, 'Sam');
  (await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'Book the plumber', topics: ['House'], owner: 'Sam' }] }));
  (await update(ctx, { id: (await view(ctx)).topics[0].id, share_with: ['Sam'] }));

  // Naming the shared topic attaches to it instead of creating her own.
  const added = (await capture(sam, { text: 'y', items: [{ kind: 'task', body: 'Order salt', topics: ['house'], owner: 'David' }] }));
  assert.equal(added.created_topics, undefined);
  assert.equal((await view(sam)).topics.length, 1);

  // Each finds what the other assigned them, though each keeps their own contact rows.
  assert.deepEqual((await find(sam, { owner: 'me' })).items.map((i: any) => i.body), ['Book the plumber']);
  assert.deepEqual((await find(ctx, { owner: 'me' })).items.map((i: any) => [i.body, i.added_by]), [['Order salt', 'Sam']]);

  // Either can complete a shared task; only the one who added it can hide it.
  const salt = (await find(ctx, { text: 'salt' })).items[0];
  await assert.rejects(async () => (await update(ctx, { id: salt.id, private: true })), /Only the person who added/);
  assert.equal((await update(ctx, { id: salt.id, state: 'done' })).item.state, 'done');
  assert.equal((await find(sam, { text: 'salt', state: 'done' })).items.length, 1);
});

test('sharing covers nested topics, and only the owner can change it', async () => {
  const { ctx } = await setup();
  const sam = await asAccount(ctx, 'Sam');
  (await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'Pick tile', topics: ['Kitchen reno'] }, { kind: 'note', body: 'h', topics: ['Household'] }] }));
  const topics = Object.fromEntries((await view(ctx)).topics.map((t: any) => [t.name, t]));
  (await update(ctx, { id: topics['Kitchen reno'].id, part_of: 'Household' }));
  (await update(ctx, { id: topics['Household'].id, share_with: ['Sam'] }));

  assert.deepEqual((await find(sam, { topic: 'Kitchen reno' })).items.map((i: any) => i.body), ['Pick tile']);
  assert.match((await view(sam, { ref: 'Kitchen reno' })).topic.shared, /part of/);
  await assert.rejects(async () => (await update(sam, { id: topics['Household'].id, share_with: ['Jordan'] })), /Only the person who owns/);

  (await update(ctx, { id: topics['Household'].id, unshare_with: ['Sam'] }));
  assert.equal((await find(sam, {})).items.length, 0);
  assert.equal((await view(ctx, { ref: 'Household' })).topic.shared_with, undefined);
});

test('update edits, relinks and records history; topics can be renamed but not collide', async () => {
  const { ctx } = await setup();
  const { items } = (await capture(ctx, { text: 'x', items: [{ kind: 'note', body: 'Insurance renews in March', topics: ['Car'] }] }));
  const result = (await update(ctx, {
    id: items[0].id,
    kind: 'task',
    body: 'Renew car insurance',
    due: '2027-03-01',
    fields: { insurer: 'Aviva', premium: 1800 },
    add_topics: ['Money'],
    add_tags: ['#Renewal', 'insurance'],
    remove_topics: ['Car'],
    owner: 'David',
  }));
  assert.equal(result.item.kind, 'task');
  assert.deepEqual(result.item.topics, ['Money']);
  assert.deepEqual(result.item.tags, ['renewal', 'insurance']);
  assert.deepEqual((await update(ctx, { id: items[0].id, remove_tags: ['renewal'] })).item.tags, ['insurance']);
  assert.deepEqual(result.item.fields, { insurer: 'Aviva', premium: 1800 });
  assert.equal((await update(ctx, { id: items[0].id, fields: { premium: null } })).item.fields.premium, undefined);

  const money = (await view(ctx)).topics.find((t: any) => t.name === 'Money');
  await assert.rejects(async () => (await update(ctx, { id: money.id, name: 'car' })), /already exists/);
  assert.equal((await update(ctx, { id: money.id, name: 'Finances', kind: 'area' })).topic.name, 'Finances');
  assert.equal((await view(ctx, { ref: 'Finances' })).tasks.length, 1);
});

test('view of a person shows what they own and what is waiting on them', async () => {
  const { ctx } = await setup();
  (await capture(ctx, {
    text: 'x',
    items: [
      { kind: 'task', body: 'Send the invoice', owner: 'Jordan' },
      { kind: 'task', body: 'Sign off on the budget', waiting_on: 'Jordan' },
      { kind: 'note', body: 'Prefers email', people: ['Jordan'] },
    ],
  }));
  const page = (await view(ctx, { ref: 'Jordan' }));
  assert.equal(page.owns.length, 1);
  assert.equal(page.waiting_on_them.length, 1);
  assert.equal(page.about.length, 1);
});

test('view since a date lists what changed, by whom and through which agent, respecting privacy', async () => {
  const { ctx, advance } = await setup();
  (await capture(ctx, { text: 'old', items: [{ kind: 'note', body: 'Old note', topics: ['House'] }] }));
  advance(2);
  const claude = { ...ctx, client: 'claude' };
  const { items } = (await capture(claude, { text: 'new', items: [{ kind: 'task', body: 'Call the roofer', topics: ['House'] }, { kind: 'note', body: 'Secret', topics: ['Career'] }] }));
  (await update({ ...ctx, client: 'chatgpt' }, { id: items[0].id, state: 'done' }));

  const changes = (await view(ctx, { since: '2026-12-15' })).changes;
  assert.deepEqual(changes.map((c: any) => [c.summary, c.client]), [
    ['done: Call the roofer', 'chatgpt'],
    ['note: Secret', 'claude'],
    ['topic: Career', 'claude'],
    ['task: Call the roofer', 'claude'],
  ]);

  const sam = await asAccount(ctx, 'Sam');
  (await update(ctx, { id: (await view(ctx)).topics.find((t: any) => t.name === 'House').id, share_with: ['Sam'] }));
  const hers = (await view(sam, { since: '2026-12-15' })).changes.map((c: any) => c.summary);
  assert.equal(hers.some((s: string) => /Secret|Career/.test(s)), false);
  assert.equal(hers.includes('task: Call the roofer'), true);
});

test('signed-in accounts share by invitation to an email address', async () => {
  const db = await openLocal();
  const now = () => new Date('2026-12-13T15:00:00Z');
  const david = await signedIn(db, { authId: 'u-1', email: 'david@example.com', name: 'David', timezone: 'America/Toronto', client: 'claude', now });
  const sam = await signedIn(db, { authId: 'u-2', email: 'Sam@Example.com', name: 'Sam', client: 'chatgpt', now });
  const other = await signedIn(db, { authId: 'u-3', email: 'sam@elsewhere.com', name: 'Sam', now });

  // Signing in again finds the same account.
  assert.equal((await signedIn(db, { authId: 'u-1', email: 'david@example.com', name: 'David', now })).account, david.account);

  await capture(david, { text: 'x', items: [{ kind: 'task', body: 'Fix the gate', owner: 'me', topics: ['House'] }] });
  const house = (await view(david)).topics[0];

  // A bare name could be anyone.
  await assert.rejects(() => update(david, { id: house.id, share_with: ['Sam'] }), /email address/);

  // An address nobody uses yet and one somebody does get the same reply, and
  // the owner sees only the addresses, not who is behind them.
  const unknown = (await update(david, { id: house.id, share_with: ['nobody@example.com'] })).topic;
  const known = (await update(david, { id: house.id, share_with: ['sam@example.com'] })).topic;
  assert.deepEqual(unknown.invited, ['nobody@example.com']);
  assert.deepEqual(known.invited, ['nobody@example.com', 'sam@example.com']);
  assert.equal(known.shared_with, undefined);
  assert.equal((await view(david)).people.length, 1);

  // Nothing reaches Sam until Sam accepts.
  assert.equal((await find(sam, {})).items.length, 0);
  assert.deepEqual((await view(sam)).invitations, [{ topic: house.id, name: 'House', from: 'David (david@example.com)' }]);
  assert.deepEqual((await review(sam)).invitations?.length, 1);
  await assert.rejects(() => update(other, { id: house.id, accept: true }), /No invitation/);
  assert.deepEqual((await update(sam, { id: house.id, accept: true })).topic.owned_by, 'David');
  assert.deepEqual((await find(sam, {})).items.map((i: any) => [i.body, i.owner, i.added_by]), [['Fix the gate', 'David', 'David']]);
  assert.equal((await find(other, {})).items.length, 0);
  assert.equal((await view(sam)).invitations, undefined);
  assert.deepEqual((await view(david, { ref: 'House' })).topic.shared_with, ['Sam']);

  // Once accepted, the contact's name is enough, and later shares need no answer.
  await capture(david, { text: 'x', items: [{ kind: 'note', body: 'Garden plan', topics: ['Garden'] }] });
  const garden = (await view(david)).topics.find((t: any) => t.name === 'Garden');
  await update(david, { id: garden.id, share_with: ['Sam'] });
  assert.equal((await find(sam, { topic: 'Garden' })).items.length, 1);
  await update(david, { id: house.id, unshare_with: ['Sam'] });
  assert.equal((await find(sam, { topic: 'House' })).items.length, 0);

  // An invitation to an address waits for whoever signs in with it, who can decline.
  const later = await signedIn(db, { authId: 'u-4', email: 'nobody@example.com', name: 'Nobody', now });
  assert.equal((await view(later)).invitations.length, 1);
  assert.deepEqual(await update(later, { id: house.id, decline: true }), { declined: house.id });
  assert.equal((await view(later)).invitations, undefined);
  assert.equal((await find(later, {})).items.length, 0);
});

test('a shared item shows nothing else from its owner\'s record', async () => {
  const { ctx } = await setup();
  const sam = await asAccount(ctx, 'Sam');
  await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'Fix the gutter', topics: ['Home', 'Divorce'], people: ['Dr Lee'] }] });
  const topics = Object.fromEntries((await view(ctx)).topics.map((t: any) => [t.name, t]));
  await update(ctx, { id: topics['Home'].id, part_of: 'Private plans' });
  await update(ctx, { id: topics['Home'].id, share_with: ['Sam'] });

  const seen = (await find(sam, {})).items[0];
  assert.deepEqual(seen.topics, ['Home']);
  assert.equal(seen.people, undefined);
  assert.equal((await view(sam, { ref: 'Home' })).topic.part_of, undefined);
  // The owner still sees all of it.
  const mine = (await find(ctx, {})).items[0];
  assert.deepEqual([mine.topics.sort(), mine.people], [['Divorce', 'Home'], ['Dr Lee']]);
});

test('someone shared with cannot pass the owner\'s items on or take them out of the owner\'s topics', async () => {
  const { ctx } = await setup();
  const sam = await asAccount(ctx, 'Sam');
  const carol = await asAccount(ctx, 'Carol');
  await capture(ctx, { text: 'x', items: [{ kind: 'task', body: 'Pay rent', topics: ['Home'] }] });
  const home = (await view(ctx)).topics[0];
  await update(ctx, { id: home.id, share_with: ['Sam'] });

  await capture(sam, { text: 'x', items: [{ kind: 'note', body: 'Sam note', topics: ['Sams'] }] });
  const sams = (await view(sam)).topics.find((t: any) => t.name === 'Sams');
  await update(sam, { id: sams.id, share_with: ['Carol'] });
  const rent = (await find(sam, { text: 'rent' })).items[0];

  // Filing it under a topic of Sam's keeps it to Sam.
  await update(sam, { id: rent.id, add_topics: ['Sams'] });
  assert.deepEqual((await find(carol, {})).items.map((i: any) => i.body), ['Sam note']);
  assert.deepEqual((await find(sam, { topic: 'Sams' })).items.map((i: any) => i.body).sort(), ['Pay rent', 'Sam note']);

  // Nesting the owner's topic is the owner's call.
  await assert.rejects(() => update(sam, { id: home.id, part_of: 'Sams' }), /Only the person who owns/);

  // Removing the owner's topic from the owner's item does nothing.
  await update(sam, { id: rent.id, remove_topics: ['Home'] });
  assert.deepEqual((await find(ctx, { topic: 'Home' })).items.map((i: any) => i.body), ['Pay rent']);
  // Sam can still remove the link Sam made.
  await update(sam, { id: rent.id, remove_topics: ['Sams'] });
  assert.deepEqual((await find(sam, { topic: 'Sams' })).items.map((i: any) => i.body), ['Sam note']);
});
