'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Registry, estimateTokens, sanitizeName, summarizeArgs, TOKEN_OVERHEAD } = require('../lib/registry');
const { Sequences, STOPPED_MESSAGE } = require('../lib/sequences');

const BUILTIN = { name: 'vice_notify', description: 'Notify.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } };

test('token estimate', () => {
  const json = JSON.stringify({ name: BUILTIN.name, description: BUILTIN.description, inputSchema: BUILTIN.inputSchema });
  assert.equal(estimateTokens(BUILTIN), Math.ceil(json.length / 4) + TOKEN_OVERHEAD);
  const big = { ...BUILTIN, description: 'x'.repeat(4000) };
  assert.ok(estimateTokens(big) > 1000);
});

test('module tools are namespaced, validated and replaceable', () => {
  const r = new Registry([BUILTIN]);
  const res = r.setModuleTools('dev.ali.steam-pipe', [
    { name: 'upload', description: 'Upload a build.', inputSchema: { type: 'object', properties: { dir: { type: 'string' } } }, timeoutMs: 999999999, openUi: true },
    { name: 'status', description: 'Status.' },
    { name: 'bad', description: '' },
    { name: 'schema', description: 'x', inputSchema: { type: 'string' } },
    { name: 'upload', description: 'dup' },
  ]);
  assert.deepEqual(res.registered, ['dev_ali_steam-pipe_upload', 'dev_ali_steam-pipe_status']);
  assert.equal(res.rejected.length, 3);
  const up = r.find('dev_ali_steam-pipe_upload');
  assert.equal(up.local, 'upload');
  assert.equal(up.timeoutMs, 30 * 60_000);
  assert.equal(up.openUi, true);
  assert.deepEqual(r.find('dev_ali_steam-pipe_status').inputSchema, { type: 'object', properties: {} });
  // re-register replaces the set
  r.setModuleTools('dev.ali.steam-pipe', [{ name: 'only', description: 'Only.' }]);
  assert.deepEqual(r.all().map((t) => t.name), ['vice_notify', 'dev_ali_steam-pipe_only']);
  // hidden when unavailable, disabled tools not listed
  assert.deepEqual(r.listForAgent(() => true, () => false).map((t) => t.name), ['vice_notify']);
  assert.deepEqual(r.listForAgent((t) => t.name !== 'vice_notify', () => true).map((t) => t.name), ['dev_ali_steam-pipe_only']);
  // no clash with built-ins / other modules
  const clash = r.setModuleTools('vice', [{ name: 'notify', description: 'x' }]);
  assert.equal(clash.registered.length, 0);
  // persistence round trip
  const r2 = new Registry([BUILTIN]);
  r2.loadModules(r.serializeModules());
  assert.deepEqual(r2.all().map((t) => t.name), r.all().map((t) => t.name));
  assert.equal(r.removeModule('dev.ali.steam-pipe'), true);
  assert.equal(sanitizeName('a.b c/d'), 'a_b_c_d');
});

test('args summary hides secrets and truncates', () => {
  const s = summarizeArgs({ path: 'C:\\x', apiKey: 'sk-123', token: 't', n: 3, list: [1, 2], o: { a: 1 }, long: 'y'.repeat(100) });
  assert.ok(s.includes('apiKey=***') && s.includes('token=***'));
  assert.ok(!s.includes('sk-123'));
  assert.ok(s.includes('list=[2]') && s.includes('o={…}'));
  assert.ok(s.length <= 141);
});

test('sequences: grouping, idle end, stop/allow, disconnect', () => {
  let now = 1000;
  const seqs = new Sequences({ idleMs: 120_000, now: () => now });
  const ctxA = { conn: 'A', agent: 'claude', sessionId: 'S1' };
  const ctxB = { conn: 'B', agent: 'codex' };
  const a1 = seqs.begin(ctxA, 'vice');
  assert.equal(a1.isNew, true);
  assert.equal(seqs.begin(ctxA, 'vice').isNew, false);
  assert.equal(seqs.begin(ctxA, 'mod').isNew, true, 'per source');
  assert.equal(seqs.begin(ctxB, 'vice').isNew, true, 'per connection');
  const call = seqs.addCall(a1.seq, { tool: 'vice_notify', summary: 'x' });
  now += 500;
  seqs.endCall(a1.seq, call, { ok: true, result: { sent: true } });
  assert.equal(call.status, 'ok');
  assert.equal(call.ms, 500);
  assert.match(call.result, /"sent": true/);
  // idle: ends after 2 minutes without calls
  now += 119_000;
  seqs.sweep();
  assert.equal(seqs.statusOf(a1.seq), 'running');
  now += 2_000;
  seqs.sweep();
  assert.equal(seqs.statusOf(a1.seq), 'finished');
  assert.equal(seqs.begin(ctxA, 'vice').isNew, true, 'new sequence after idle end');
  // stop
  const { seq } = seqs.begin(ctxB, 'mod');
  const running = seqs.addCall(seq, { tool: 'mod_x' });
  const inflight = seqs.stop(seq.id);
  assert.deepEqual(inflight, [running]);
  seqs.endCall(seq, running, { ok: false, error: STOPPED_MESSAGE, stopped: true });
  assert.equal(running.status, 'stopped');
  assert.equal(seqs.isBlocked(ctxB, 'mod'), true);
  assert.equal(seqs.isBlocked(ctxB, 'vice'), false);
  now += 10 * 60_000;
  seqs.sweep();
  assert.equal(seqs.isBlocked(ctxB, 'mod'), true, 'a stopped sequence stays blocked while idle');
  assert.equal(seqs.allow(seq.id), true);
  assert.equal(seqs.isBlocked(ctxB, 'mod'), false);
  assert.equal(seqs.statusOf(seq), 'stopped');
  // disconnect ends sequences (and blocks) of that connection
  const s2 = seqs.begin(ctxB, 'mod').seq;
  seqs.stop(s2.id);
  seqs.disconnect(['B']);
  assert.equal(seqs.isBlocked(ctxB, 'mod'), false);
  assert.equal(seqs.statusOf(seqs.get(ctxB, 'vice') || seqs.find('s4')), 'finished');
  // JSON is newest first and has no functions
  const json = seqs.toJSON();
  assert.ok(json[0].started >= json[json.length - 1].started);
  assert.doesNotThrow(() => JSON.stringify(json));
});
