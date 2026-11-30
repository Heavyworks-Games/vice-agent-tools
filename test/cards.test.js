'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Sequences, STOPPED_MESSAGE, blockedMessage } = require('../lib/sequences');
const { Questions } = require('../lib/questions');
const { ActivityCards, cardFor, VICE_ICON_DATA_URL, AUTO_COLLAPSE_MS } = require('../lib/cards');

/** A fake vice.activity that records calls and keeps the resulting cards. */
function fakeActivity() {
  const calls = [];
  const cards = new Map();
  return {
    calls,
    cards,
    show: async (card) => { calls.push(['show', card.id]); cards.set(card.id, JSON.parse(JSON.stringify(card))); return card.id; },
    update: async (id, patch) => { calls.push(['update', id]); assert.ok(cards.has(id), 'update of an unknown card'); cards.set(id, { ...cards.get(id), ...JSON.parse(JSON.stringify(patch)) }); },
    close: async (id) => { calls.push(['close', id]); cards.delete(id); },
  };
}

function setup({ now: start = 1000 } = {}) {
  let now = start;
  const clock = { get: () => now, add: (ms) => { now += ms; } };
  const questions = new Questions({ now: () => now, idPrefix: 't' });
  const seqs = new Sequences({ now: () => now, hasOpenQuestion: (s) => questions.open(s.id).length > 0 });
  const api = fakeActivity();
  const cards = new ActivityCards({
    api,
    prefix: 'at',
    now: () => now,
    describe: (seq, cardId) => cardFor(seq, {
      cardId,
      status: seqs.statusOf(seq),
      active: seqs.isActive(seq),
      sourceName: seq.source === 'steam' ? 'Steam Core' : seq.source,
      agentName: 'Claude Code',
      sessionTitle: 'Food Cart',
      canOpen: seq.offerOpen,
      question: questions.open(seq.id)[0] || null,
    }),
  });
  return { clock, questions, seqs, api, cards };
}

test('sequence -> card payload (module source)', () => {
  const { seqs, clock } = setup();
  const { seq } = seqs.begin({ conn: 'A', agent: 'claude', sessionId: 'S1' }, 'steam');
  seq.offerOpen = true;
  const c1 = seqs.addCall(seq, { tool: 'steam_upload_build', summary: 'branch="beta"' });
  clock.add(1500);
  seqs.endCall(seq, c1, { ok: true, result: { content: [{ type: 'text', text: 'Uploaded build 42\nall good' }] } });
  const c2 = seqs.addCall(seq, { tool: 'steam_status', summary: '' });
  const card = cardFor(seq, { cardId: 'at-s1', status: seqs.statusOf(seq), active: true, sourceName: 'Steam Core', agentName: 'Claude Code', sessionTitle: 'Food Cart', canOpen: true });
  assert.equal(card.id, 'at-s1');
  assert.equal(card.sessionId, 'S1');
  assert.equal(card.iconModuleId, 'steam');
  assert.equal(card.iconDataUrl, undefined);
  assert.equal(card.title, 'Steam Core');
  assert.equal(card.subtitle, 'Claude Code · Food Cart');
  assert.equal(card.status, 'running');
  assert.equal(card.autoCollapseMs, AUTO_COLLAPSE_MS);
  assert.equal(card.question, null);
  assert.deepEqual(card.items[0], { id: c1.id, label: 'upload_build', status: 'done', startedAt: 1000, detail: 'branch="beta" → Uploaded build 42 all good', durationMs: 1500 });
  assert.deepEqual(card.items[1], { id: c2.id, label: 'status', status: 'running', startedAt: 2500 });
  assert.deepEqual(card.actions.map((a) => [a.id, a.label, a.kind]), [['stop', 'Stop', 'danger'], ['open', 'Open Steam Core', 'default']]);
  // idle between calls
  seqs.endCall(seq, c2, { ok: false, error: 'Steam is offline' });
  const idle = cardFor(seq, { cardId: 'x', status: seqs.statusOf(seq), active: true, sourceName: 'Steam Core', agentName: 'Claude Code' });
  assert.equal(idle.status, 'idle');
  assert.equal(idle.subtitle, 'Claude Code');
  assert.equal(idle.items[1].status, 'error');
  assert.equal(idle.items[1].detail, 'Steam is offline');
  assert.deepEqual(idle.actions.map((a) => a.id), ['stop'], 'no Open button unless an openUi tool was called');
  // finished: last call failed -> error
  seqs.finish(seq);
  const done = cardFor(seq, { cardId: 'x', status: seqs.statusOf(seq), active: false, sourceName: 'Steam Core', agentName: 'Claude Code' });
  assert.equal(done.status, 'error');
  assert.deepEqual(done.actions, []);
});

test('built-ins use the Vice icon and title; blocked card offers Allow again and never collapses', () => {
  const { seqs } = setup();
  const { seq } = seqs.begin({ conn: 'A', agent: 'codex' }, 'vice');
  const c = seqs.addCall(seq, { tool: 'vice_notify', summary: 'title="Hi"' });
  seqs.endCall(seq, c, { ok: true, result: { sent: true } });
  let card = cardFor(seq, { cardId: 'k', status: seqs.statusOf(seq), active: true, sourceName: 'Vice', agentName: 'Codex', canOpen: true });
  assert.equal(card.title, 'Vice');
  assert.equal(card.iconDataUrl, VICE_ICON_DATA_URL);
  assert.match(VICE_ICON_DATA_URL, /^data:image\/svg\+xml;base64,/);
  assert.equal(card.iconModuleId, undefined);
  assert.equal(card.sessionId, undefined, 'no session id when the agent runs outside Vice');
  assert.equal(card.items[0].label, 'vice_notify');
  assert.equal(card.items[0].detail, 'title="Hi" → {"sent":true}');
  assert.ok(!card.actions.some((a) => a.id === 'open'), 'built-ins never offer Open');
  seqs.stop(seq.id);
  card = cardFor(seq, { cardId: 'k', status: seqs.statusOf(seq), active: true, sourceName: 'Vice', agentName: 'Codex' });
  assert.equal(card.status, 'stopped');
  assert.equal(card.autoCollapseMs, null, 'null: no automatic collapse (0 would collapse at once)');
  assert.deepEqual(card.actions.map((a) => [a.id, a.kind]), [['allow', 'primary']]);
});

test('sync: show once, update only on change, close replaced and old cards', async () => {
  const { seqs, api, cards, clock } = setup();
  const ctx = { conn: 'A', agent: 'claude', sessionId: 'S1' };
  const { seq } = seqs.begin(ctx, 'vice');
  const call = seqs.addCall(seq, { tool: 'vice_notify', summary: '' });
  await cards.sync(seqs.items);
  await cards.sync(seqs.items);
  assert.deepEqual(api.calls, [['show', 'at-s1']]);
  seqs.endCall(seq, call, { ok: true, result: 'ok' });
  await cards.sync(seqs.items);
  assert.deepEqual(api.calls.at(-1), ['update', 'at-s1']);
  assert.equal(api.cards.get('at-s1').items[0].status, 'done');
  assert.equal(api.cards.get('at-s1').id, 'at-s1', 'update keeps the id');
  // the sequence ends (idle) -> done, still shown (Vice collapses it)
  seqs.finish(seq);
  await cards.sync(seqs.items);
  assert.equal(api.cards.get('at-s1').status, 'done');
  // a new sequence of the same connection + source replaces the old card
  const s2 = seqs.begin(ctx, 'vice').seq;
  seqs.addCall(s2, { tool: 'vice_notify' });
  await cards.sync(seqs.items);
  assert.ok(!api.cards.has('at-s1'));
  assert.ok(api.cards.has('at-s2'));
  // finished cards go away after closeAfterMs
  seqs.finish(s2);
  await cards.sync(seqs.items);
  clock.add(10 * 60_000);
  await cards.sync(seqs.items);
  assert.equal(api.cards.size, 0);
  await cards.sync(seqs.items);
  assert.equal(api.calls.filter(([m]) => m === 'show').length, 2, 'retired cards never come back');
});

test('sync: cards off closes everything; back on shows only active sequences', async () => {
  const { seqs, api, cards } = setup();
  const a = seqs.begin({ conn: 'A' }, 'vice').seq;
  const b = seqs.begin({ conn: 'B' }, 'steam').seq;
  seqs.addCall(a, { tool: 'vice_notify' });
  seqs.addCall(b, { tool: 'steam_x' });
  await cards.sync(seqs.items);
  assert.equal(api.cards.size, 2);
  await cards.setEnabled(false, seqs.items);
  assert.equal(api.cards.size, 0);
  seqs.finish(a);
  await cards.setEnabled(true, seqs.items);
  assert.deepEqual([...api.cards.keys()], [`at-${b.id}`]);
});

test('a failed show is retried as a full show, not an update', async () => {
  const { seqs, cards, api } = setup();
  let fail = true;
  const show = api.show;
  api.show = async (card) => { if (fail) throw new Error('boom'); return show(card); };
  seqs.addCall(seqs.begin({ conn: 'A' }, 'vice').seq, { tool: 'vice_notify' });
  await cards.sync(seqs.items);
  fail = false;
  await cards.sync(seqs.items);
  assert.deepEqual(api.calls, [['show', 'at-s1']]);
});

test('ask_user flow: question on the card, answer via activity-action', async () => {
  const { seqs, questions, api, cards } = setup();
  const { seq } = seqs.begin({ conn: 'A', agent: 'claude', sessionId: 'S1' }, 'vice');
  const call = seqs.addCall(seq, { tool: 'vice_ask_user', summary: 'question="Deploy?"' });
  const q = questions.create({ question: 'Deploy now?', options: ['Yes', 'No'], seqId: seq.id });
  seqs.setWaiting(call);
  const waiting = questions.wait(q.id, 5000);
  await cards.sync(seqs.items);
  let card = api.cards.get('at-s1');
  assert.equal(card.status, 'waiting');
  assert.deepEqual(card.question, { id: q.id, text: 'Deploy now?', options: ['Yes', 'No'], allowText: false, placeholder: 'Type your answer…' });
  assert.equal(card.items[0].status, 'waiting');
  assert.deepEqual(card.actions.map((a) => a.id), ['stop', 'dismiss']);
  // the user answers on the card
  const handlers = {
    answer: (id, text) => questions.answer(id, text),
    dismiss: (id) => questions.dismiss(id),
    openQuestion: (sid) => questions.open(sid)[0] || null,
  };
  assert.equal(cards.dispatch({ cardId: 'at-s1', questionId: q.id, answer: 'Yes' }, handlers), true);
  assert.deepEqual(await waiting, { answer: 'Yes' });
  seqs.setRunning(call);
  seqs.endCall(seq, call, { ok: true, result: { answer: 'Yes' } });
  await cards.sync(seqs.items);
  card = api.cards.get('at-s1');
  assert.equal(card.question, null, 'question removed from the card');
  assert.equal(card.status, 'idle');
  // free-text question (no options) and Dismiss
  const q2 = questions.create({ question: 'Which branch?', seqId: seq.id });
  await cards.sync(seqs.items);
  assert.equal(api.cards.get('at-s1').question.allowText, true);
  cards.dispatch({ cardId: 'at-s1', actionId: 'dismiss' }, handlers);
  assert.equal((await questions.wait(q2.id, 10)).dismissed, true);
  // not our card / unknown action
  assert.equal(cards.dispatch({ cardId: 'other-s1', actionId: 'stop' }, handlers), false);
  assert.equal(cards.dispatch({ cardId: 'at-s1', actionId: 'nope' }, handlers), false);
});

test('actions route to stop / allow / open', () => {
  const { cards } = setup();
  const got = [];
  const h = { stop: (s) => got.push(['stop', s]), allow: (s) => got.push(['allow', s]), open: (s) => got.push(['open', s]) };
  for (const actionId of ['stop', 'allow', 'open']) cards.dispatch({ cardId: 'at-s7', actionId }, h);
  assert.deepEqual(got, [['stop', 's7'], ['allow', 's7'], ['open', 's7']]);
});

test('stop / blocked messages are distinct', () => {
  assert.equal(STOPPED_MESSAGE, 'Stopped by the user in Vice (this call was cancelled).');
  const m = blockedMessage('Steam Core');
  assert.match(m, /^Blocked: the user stopped Steam Core tools for this agent session in Vice\./);
  assert.match(m, /'Allow again' on the activity card/);
  assert.match(m, /Do not retry; ask the user\.$/);
});

test('an open question keeps its sequence alive and waiting', () => {
  const { seqs, questions, clock } = setup();
  const { seq } = seqs.begin({ conn: 'A' }, 'vice');
  const q = questions.create({ question: 'Q?', seqId: seq.id });
  assert.equal(seqs.statusOf(seq), 'waiting');
  clock.add(5 * 60_000);
  seqs.sweep();
  assert.equal(seqs.isActive(seq), true);
  questions.answer(q.id, 'ok');
  assert.equal(seqs.statusOf(seq), 'running');
  seqs.sweep();
  assert.equal(seqs.isActive(seq), false);
});

test('closing a card (×) hides it and declines its question; a new question brings it back', async () => {
  const { seqs, questions, api, cards } = setup();
  const { DISMISS_ACTION } = require('../lib/cards');
  const { seq } = seqs.begin({ conn: 'A' }, 'vice');
  seqs.addCall(seq, { tool: 'vice_ask_user' });
  const q1 = questions.create({ question: 'One?', seqId: seq.id });
  await cards.sync(seqs.items);
  const handlers = { dismiss: (id) => questions.dismiss(id), openQuestion: (sid) => questions.open(sid)[0] || null };
  api.cards.delete('at-s1'); // Vice removes the card itself
  assert.equal(cards.dispatch({ cardId: 'at-s1', actionId: DISMISS_ACTION }, handlers), true);
  assert.equal((await questions.wait(q1.id, 10)).dismissed, true);
  seqs.addCall(seq, { tool: 'vice_notify' });
  await cards.sync(seqs.items);
  assert.equal(api.cards.size, 0, 'stays hidden while the agent keeps working');
  questions.create({ question: 'Two?', seqId: seq.id });
  await cards.sync(seqs.items);
  assert.equal(api.cards.get('at-s1').question.text, 'Two?');
  assert.deepEqual(api.calls.filter(([m]) => m !== 'close').map(([m]) => m), ['show', 'show'], 'shown again as a full card');
});

test('never more than MAX_SHOWN cards: oldest finished ones go first', async () => {
  const { seqs, api, cards, clock } = setup();
  const { MAX_SHOWN } = require('../lib/cards');
  const all = [];
  for (let i = 0; i < MAX_SHOWN + 3; i++) {
    const { seq } = seqs.begin({ conn: `C${i}` }, 'vice');
    seqs.addCall(seq, { tool: 'vice_notify' });
    all.push(seq);
    clock.add(10);
  }
  for (const seq of all.slice(0, 5)) { seqs.finish(seq); clock.add(10); }
  await cards.sync(seqs.items);
  assert.equal(api.cards.size, MAX_SHOWN);
  assert.ok(!api.cards.has(`at-${all[0].id}`) && !api.cards.has(`at-${all[2].id}`));
  assert.ok(api.cards.has(`at-${all[3].id}`) && api.cards.has(`at-${all.at(-1).id}`));
});
