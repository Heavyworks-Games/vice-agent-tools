'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Questions, waitMs, MAX_WAIT_MS } = require('../lib/questions');

test('wait: pending after the wait, answer later, then fetchable', async () => {
  const qs = new Questions({ idPrefix: 'x' });
  const q = qs.create({ question: '  Ship it?  ', options: ['yes', ' ', 'no'] });
  assert.equal(q.id, 'q1-x');
  assert.equal(q.question, 'Ship it?');
  assert.deepEqual(q.options, ['yes', 'no']);
  assert.deepEqual(await qs.wait(q.id, 20), { pending: true });
  assert.equal(qs.open().length, 1, 'still open after a pending wait');
  const later = qs.wait(q.id, 5000);
  assert.equal(qs.answer(q.id, 'yes'), true);
  assert.deepEqual(await later, { answer: 'yes' });
  assert.deepEqual(await qs.wait(q.id, 10), { answer: 'yes' }, 'answer stays fetchable');
  assert.equal(qs.answer(q.id, 'again'), false);
  assert.deepEqual(await qs.wait('q99-x', 10), { expired: true });
  assert.throws(() => qs.create({ question: ' ' }), /question is required/);
});

test('abort signal ends the wait (pending), not the question', async () => {
  const qs = new Questions();
  const q = qs.create({ question: 'Q' });
  const ac = new AbortController();
  const p = qs.wait(q.id, 5000, ac.signal);
  ac.abort();
  assert.deepEqual(await p, { pending: true });
  assert.equal(qs.isOpen(q), true);
});

test('expiry after the lifetime, forget settled ones later; cancel per sequence', async () => {
  let now = 0;
  const changes = [];
  const qs = new Questions({ lifetimeMs: 30 * 60_000, now: () => now, onChange: () => changes.push(now) });
  const a = qs.create({ question: 'A', seqId: 's1' });
  const b = qs.create({ question: 'B', seqId: 's2' });
  qs.cancelSequence('s2', 'stopped');
  assert.deepEqual(await qs.wait(b.id), { cancelled: true, note: 'stopped' });
  assert.deepEqual(qs.open('s2'), []);
  now = 30 * 60_000;
  qs.sweep();
  assert.deepEqual(await qs.wait(a.id), { expired: true });
  now = 61 * 60_000;
  qs.sweep();
  assert.equal(qs.items.length, 0);
  assert.ok(changes.length >= 3);
});

test('waitSeconds is clamped to 100 s', () => {
  assert.equal(MAX_WAIT_MS, 100_000);
  assert.equal(waitMs(undefined), 100_000);
  assert.equal(waitMs(5), 5000);
  assert.equal(waitMs(500), 100_000);
  assert.equal(waitMs(-1), 100_000);
});
