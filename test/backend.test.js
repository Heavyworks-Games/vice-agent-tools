'use strict';
// Loads backend.js with a fake `vice` and `electron` (app never becomes ready: no hub, and the
// agent registration never runs) and drives tool calls through it.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { tempDir } = require('./helpers');
const { STOPPED_MESSAGE } = require('../lib/sequences');

const BACKEND = path.join(__dirname, '..', 'backend.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeVice({ dataDir, withActivity }) {
  const log = { notify: [], uiOpen: 0, modulesOpen: [], activity: [] };
  const listeners = {};
  const exportsMap = {};
  const store = { devConfigHome: path.join(dataDir, 'fake-home') };
  const cards = new Map();
  const running = new Map();
  const vice = {
    moduleId: 'agent-tools',
    moduleDir: path.join(__dirname, '..'),
    dataDir,
    ui: { send() {}, open: async () => { log.uiOpen++; }, isOpen: () => false },
    notify: async (title, body, opts) => { log.notify.push({ title, body, opts }); },
    storage: {
      get: (k, d) => (k in store ? JSON.parse(JSON.stringify(store[k])) : d),
      set: (k, v) => { store[k] = v; },
      delete: (k) => { delete store[k]; },
      all: () => store,
    },
    exports: { handle: (name, fn) => { exportsMap[name] = fn; }, remove() {} },
    modules: {
      isAvailable: () => true,
      list: () => [{ id: 'demo', name: 'Demo Tools', version: '1', enabled: true, requires: [] }],
      call: (id, name, args) => {
        if (name === 'tool:echo') return Promise.resolve({ echoed: args[0].text });
        if (name === 'tool:meta') return Promise.resolve({ meta: args[1] });
        if (name === 'tool:wait') return new Promise((resolve) => running.set(args[1].callId, resolve));
        if (name === 'tool:$cancel') { const r = running.get(args[0].callId); if (r) r({ cancelled: true }); return Promise.resolve(true); }
        return Promise.reject(Object.assign(new Error('no export'), { code: 'NO_EXPORT' }));
      },
      open: async (id) => { log.modulesOpen.push(id); },
      on() { return () => {}; },
    },
    sessions: { get: async (id) => (id === 'S1' ? { id, title: 'pwsh', tool: 'shell', cwd: dataDir, status: 'running' } : null), focus: async () => {} },
    workspace: { openPreview: async () => {}, openDiff: async () => {} },
    agents: { viceExecutable: process.execPath, claudeConfigDirs: async () => [] },
    on: (ev, cb) => { (listeners[ev] ||= []).push(cb); return () => {}; },
    off() {},
    log() {},
  };
  if (withActivity) {
    vice.activity = {
      show: async (card) => { log.activity.push(['show', card.id]); cards.set(card.id, card); return card.id; },
      update: async (id, patch) => { log.activity.push(['update', id]); cards.set(id, { ...cards.get(id), ...patch }); },
      close: async (id) => { log.activity.push(['close', id]); cards.delete(id); },
    };
  }
  const emit = (ev, ...a) => (listeners[ev] || []).forEach((cb) => cb(...a));
  return { vice, log, cards, emit, exportsMap };
}

function loadBackend(fake) {
  const electron = { app: { whenReady: () => new Promise(() => {}), on() {} }, ipcMain: { handle() {} } };
  const orig = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'vice') return fake.vice;
    if (request === 'electron') return electron;
    return orig.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[BACKEND];
    return require(BACKEND).__test;
  } finally {
    Module._load = orig;
  }
}

const ctx = { agent: 'claude', conn: 'C1', sessionId: 'S1', pid: 1, cwd: __dirname };
const cardOf = (fake, title) => [...fake.cards.values()].find((c) => c.title === title);

test('activity cards: calls, ask_user on the card, Open, Stop / Allow again; no tab ever opens', async (t) => {
  const fake = fakeVice({ dataDir: tempDir(t), withActivity: true });
  const at = loadBackend(fake);
  t.after(() => at.questions.cancelAll());
  fake.exportsMap.registerTools({ from: 'demo' }, [
    { name: 'echo', description: 'Echo.', openUi: true },
    { name: 'wait', description: 'Wait.' },
  ]);

  assert.deepEqual(await at.callTool('vice_notify', { title: 'Hi', message: 'there' }, ctx), { sent: true });
  await sleep(120);
  const viceCard = cardOf(fake, 'Vice');
  assert.ok(viceCard, 'card for the built-ins');
  assert.equal(viceCard.sessionId, 'S1');
  assert.equal(viceCard.subtitle, 'Claude Code · pwsh');
  assert.match(viceCard.iconDataUrl, /^data:image\/svg\+xml/);
  assert.equal(viceCard.items[0].label, 'vice_notify');

  // module tool with openUi: true -> an Open button, but nothing opens by itself
  assert.deepEqual(await at.callTool('demo_echo', { text: 'yo' }, ctx), { echoed: 'yo' });
  await sleep(120);
  const demo = cardOf(fake, 'Demo Tools');
  assert.equal(demo.iconModuleId, 'demo');
  assert.equal(demo.items[0].label, 'echo');
  assert.ok(demo.actions.some((a) => a.id === 'open' && a.label === 'Open Demo Tools'));
  assert.deepEqual(fake.log.modulesOpen, []);
  fake.emit('activity-action', { cardId: demo.id, actionId: 'open' });
  await sleep(10);
  assert.deepEqual(fake.log.modulesOpen, ['demo']);

  // ask_user answered on the card
  const asking = at.callTool('vice_ask_user', { question: 'Deploy?', options: ['Yes', 'No'], waitSeconds: 5 }, ctx);
  await sleep(120);
  let card = cardOf(fake, 'Vice');
  assert.equal(card.status, 'waiting');
  assert.equal(card.question.text, 'Deploy?');
  assert.equal(card.question.allowText, false);
  assert.equal(fake.log.notify.at(-1).title, 'Claude Code has a question');
  fake.emit('activity-action', { cardId: card.id, questionId: card.question.id, answer: 'Yes' });
  assert.deepEqual(await asking, { answer: 'Yes' });
  await sleep(120);
  assert.equal(cardOf(fake, 'Vice').question, null);

  // unanswered within waitSeconds -> pending, then vice_ask_user_result
  const pending = await at.callTool('vice_ask_user', { question: 'Branch?', waitSeconds: 0.05 }, ctx);
  assert.equal(pending.pending, true);
  assert.match(pending.message, /activity card on your terminal pane/);
  assert.match(pending.message, /vice_ask_user_result/);
  await sleep(120);
  card = cardOf(fake, 'Vice');
  assert.equal(card.question.id, pending.questionId, 'question stays on the card');
  assert.equal(card.question.allowText, true);
  const result = at.callTool('vice_ask_user_result', { questionId: pending.questionId, waitSeconds: 5 }, ctx);
  await sleep(20);
  fake.emit('activity-action', { cardId: card.id, questionId: pending.questionId, answer: 'main' });
  assert.deepEqual(await result, { answer: 'main' });
  assert.deepEqual(await at.callTool('vice_ask_user_result', { questionId: 'q999-zz' }, ctx).then((r) => r.expired), true);

  // Stop on the card: in-flight call cancelled, later calls blocked until Allow again
  const long = at.callTool('demo_wait', { seconds: 60 }, ctx);
  await sleep(120);
  fake.emit('activity-action', { cardId: cardOf(fake, 'Demo Tools').id, actionId: 'stop' });
  await assert.rejects(long, { message: STOPPED_MESSAGE });
  await assert.rejects(at.callTool('demo_echo', { text: 'again' }, ctx), /^Error: Blocked: the user stopped Demo Tools tools for this agent session in Vice\./);
  await sleep(120);
  card = cardOf(fake, 'Demo Tools');
  assert.equal(card.status, 'stopped');
  assert.deepEqual(card.actions.map((a) => a.id), ['allow', 'open']);
  fake.emit('activity-action', { cardId: card.id, actionId: 'allow' });
  assert.deepEqual(await at.callTool('demo_echo', { text: 'ok' }, ctx), { echoed: 'ok' });

  assert.equal(fake.log.uiOpen, 0, 'the Agent Tools tab is never opened automatically');
  assert.deepEqual(fake.log.modulesOpen, ['demo'], 'modules only open on the user\'s click');
});

test('older Vice without vice.activity: questions only notify, nothing opens', async (t) => {
  const fake = fakeVice({ dataDir: tempDir(t), withActivity: false });
  const at = loadBackend(fake);
  t.after(() => at.questions.cancelAll());
  assert.equal(at.cards, null);
  const r = await at.callTool('vice_ask_user', { question: 'Q?', waitSeconds: 0.05 }, ctx);
  assert.equal(r.pending, true);
  assert.match(r.message, /Agent Tools tab/);
  assert.equal(fake.log.notify.length, 1);
  assert.equal(fake.log.uiOpen, 0);
});

test('a test-mode storage that failed to load never touches the real home', async (t) => {
  const fs = require('node:fs');
  const dataDir = tempDir(t);
  fs.writeFileSync(path.join(dataDir, 'vice-storage.json.corrupt-1'), '{"devConfigHome":"X:\\\\fake"}');
  const fake = fakeVice({ dataDir, withActivity: false });
  fake.vice.storage.delete('devConfigHome'); // as if the store came back empty
  const at = loadBackend(fake);
  assert.equal(at.homeInfo().home, null);
  assert.deepEqual(await at.targets('claude'), []);
  await at.syncRegistrations(); // logs and returns without touching anything
});

test('quiet tools run without a call card and get the agent folder (cwd) in their meta', async (t) => {
  const fake = fakeVice({ dataDir: tempDir(t), withActivity: true });
  const at = loadBackend(fake);
  t.after(() => at.questions.cancelAll());
  fake.exportsMap.registerTools({ from: 'demo' }, [{ name: 'meta', description: 'Meta.', quiet: true }]);
  const r = await at.callTool('demo_meta', {}, ctx);
  assert.equal(r.meta.cwd, ctx.cwd);
  assert.equal(r.meta.sessionId, 'S1');
  assert.equal(r.meta.agent, 'claude');
  assert.ok(r.meta.callId);
  await sleep(120);
  assert.equal(cardOf(fake, 'Demo Tools'), undefined, 'no card for a quiet tool');
});
