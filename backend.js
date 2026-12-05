// Agent Tools — Vice module backend.
// Runs the tool hub (named pipe) that mcp/server.js connects to, keeps the tool registry
// (Vice built-ins + tools other modules register), and writes/removes the "vice-agent-tools"
// MCP entry in the Claude Code / Codex / Antigravity config files. What agents do with the tools
// is shown on compact activity cards in the agent's terminal pane (vice.activity); this module
// never opens its own tab by itself.
'use strict';
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const vice = require('vice');
const { Hub } = require('./lib/hub');
const { Registry, estimateTokens, summarizeArgs } = require('./lib/registry');
const agents = require('./lib/agents');
const { Sequences, STOPPED_MESSAGE, blockedMessage } = require('./lib/sequences');
const { Questions, waitMs } = require('./lib/questions');
const { ActivityCards, cardFor } = require('./lib/cards');
const { resolveConfigHome } = require('./lib/safety');

const VERSION = require('./vice-module.json').version;
const QUESTION_LIFETIME_MS = 30 * 60_000;
const SEQUENCE_IDLE_MS = 2 * 60_000;

// ------------------------------------------------------------------ built-in tools
const BUILTINS = [
  {
    name: 'vice_notify',
    description: 'Show a desktop notification to the user via Vice. phone=true also sends it to their phone (webhook).',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, message: { type: 'string' }, phone: { type: 'boolean' } },
      required: ['title', 'message'],
    },
  },
  {
    name: 'vice_ask_user',
    description: 'Ask the user in Vice (card on your terminal pane + notification); waits ≤100 s. If unanswered returns pending+questionId: then call vice_ask_user_result.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' }, description: 'Suggested answers' },
        waitSeconds: { type: 'number', description: 'Max 100' },
      },
      required: ['question'],
    },
  },
  {
    name: 'vice_ask_user_result',
    description: 'Wait ≤100 s for the answer to a pending vice_ask_user question.',
    inputSchema: {
      type: 'object',
      properties: { questionId: { type: 'string' }, waitSeconds: { type: 'number', description: 'Max 100' } },
      required: ['questionId'],
    },
  },
  {
    name: 'vice_open_preview',
    description: 'Open a file for the user in a Vice preview tab (image, video, PDF, markdown, code); line highlights a line.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, line: { type: 'integer' } },
      required: ['path'],
    },
  },
  {
    name: 'vice_open_diff',
    description: "Open Vice's git diff/review tab for a repository folder so the user can review changes.",
    inputSchema: { type: 'object', properties: { folder: { type: 'string' } }, required: ['folder'] },
  },
];

const registry = new Registry(BUILTINS);
registry.loadModules(vice.storage.get('moduleTools', {}));

// ------------------------------------------------------------------ state helpers
const AGENT_NAMES = Object.fromEntries(agents.AGENTS.map((a) => [a.id, a.name]));

function toolEnabled(name) {
  const map = vice.storage.get('toolEnabled', {});
  return map[name] !== false;
}

/** Per-source (module or 'vice') switch; off hides all its tools from agents. Default on. */
function sourceEnabled(id) {
  const map = vice.storage.get('sourceEnabled', {});
  return map[id] !== false;
}

function setSourceEnabled(id, on) {
  const map = vice.storage.get('sourceEnabled', {});
  if (on) delete map[id];
  else map[id] = false;
  vice.storage.set('sourceEnabled', map);
  emitState();
}

/** Offered to agents: its source and the tool itself are switched on. */
function toolActive(t) {
  return sourceEnabled(t.source) && toolEnabled(t.name);
}

/** { enabled, toolCount, tokens } of a source; tokens = what its (per-tool enabled) tools cost. */
function sourceState(id) {
  const tools = registry.all(moduleVisible).filter((t) => t.source === id);
  const tokens = tools.filter((t) => toolEnabled(t.name)).reduce((n, t) => n + estimateTokens(t), 0);
  return { enabled: sourceEnabled(id), toolCount: tools.length, tokens };
}

function moduleVisible(id) {
  try {
    return !vice.modules || typeof vice.modules.isAvailable !== 'function' || vice.modules.isAvailable(id);
  } catch {
    return false;
  }
}

function persistModules() {
  vice.storage.set('moduleTools', registry.serializeModules());
}

let hub = null;
let hubError = '';
const restartHint = {}; // agentId -> true after a registration change this session
const questions = new Questions({ lifetimeMs: QUESTION_LIFETIME_MS, onChange: () => emitState() });
const sequences = new Sequences({
  idleMs: SEQUENCE_IDLE_MS,
  onChange: () => emitState(),
  hasOpenQuestion: (seq) => questions.open(seq.id).length > 0,
});
const sessionTitles = new Map(); // Vice session id -> tab title ('' while looking up, null = not a Vice session)
const noUi = new Set(); // module ids whose vice.modules.open() said NO_UI

// ------------------------------------------------------------------ activity cards
/** Vice's activity cards API (absent in older Vice: then only notifications + the tab). */
const activityApi = vice.activity && typeof vice.activity.show === 'function' ? vice.activity : null;

function cardsEnabled() {
  return vice.storage.get('activityCards', true) !== false;
}

const cards = activityApi
  ? new ActivityCards({
    api: activityApi,
    // Unique per backend run, so a restarted backend never patches a card of an earlier run.
    prefix: `at${Date.now().toString(36)}`,
    describe: (seq, cardId) => describeCard(seq, cardId),
    log: (...a) => vice.log(...a),
  })
  : null;
if (cards) cards.enabled = cardsEnabled();

function cardsActive() {
  return !!(cards && cards.enabled);
}

let emitTimer = null;
function emitState() {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    if (cards) cards.sync(sequences.items).catch(() => {});
    vice.ui.send('at:state', buildState());
  }, 50);
}

// ------------------------------------------------------------------ agent config locations
/**
 * Home folder whose agent configs we edit. `devConfigHome` (storage) or VICE_AGENT_TOOLS_HOME
 * redirects all of them for testing; `home: null` (a broken test setup, see lib/safety.js) means
 * hands off every agent config — never fall through to the user's real files.
 */
function homeInfo() {
  return resolveConfigHome({
    devConfigHome: vice.storage.get('devConfigHome', ''),
    env: process.env,
    dataDir: vice.dataDir,
    homedir: os.homedir(),
  });
}

async function claudeDirs(info) {
  if (info.test) {
    const dirs = vice.storage.get('devClaudeConfigDirs', []);
    return Array.isArray(dirs) ? dirs : [];
  }
  try {
    return (await vice.agents.claudeConfigDirs()).filter(Boolean);
  } catch (err) {
    vice.log('claudeConfigDirs failed:', err.message);
    return [];
  }
}

function spec(agent) {
  const viceExecutable = (vice.agents && vice.agents.viceExecutable) || process.execPath;
  return agents.serverSpec({ viceExecutable, moduleDir: vice.moduleDir, dataDir: vice.dataDir }, agent);
}

async function targets(agent) {
  const info = homeInfo();
  if (!info.home) return [];
  return agents.targetsFor(agent, { home: info.home, claudeDirs: agent === 'claude' ? await claudeDirs(info) : [] });
}

function backups() {
  return vice.storage.get('backups', {});
}

/**
 * Registration is ON by default for every agent whose CLI is installed: an agent counts as
 * wanted unless the user explicitly unregistered it (stored as false).
 */
function wantsAgent(desired, id) {
  return desired[id] !== false;
}

async function agentStates() {
  const desired = vice.storage.get('agents', {});
  const out = [];
  for (const a of agents.AGENTS) {
    const s = spec(a.id);
    const list = (await targets(a.id)).map((t) => ({ label: t.label, file: t.file, ...agents.targetStatus(t, s) }));
    out.push({ id: a.id, name: a.name, desired: wantsAgent(desired, a.id), targets: list, restart: !!restartHint[a.id] });
  }
  return out;
}

let agentCache = [];
async function refreshAgents() {
  agentCache = await agentStates();
  emitState();
  return agentCache;
}

/** Registers (on=true) or unregisters our MCP entry in every config file of `agent`. */
async function setAgent(agent, on) {
  if (!AGENT_NAMES[agent]) throw new Error(`Unknown agent ${agent}`);
  const info = homeInfo();
  if (!info.home) throw new Error(info.reason);
  const s = spec(agent);
  const b = backups();
  const errors = [];
  let changed = false;
  for (const t of await targets(agent)) {
    try {
      const st = agents.targetStatus(t, s).status;
      if (on && st === 'not-installed') continue;
      const r = on ? agents.registerTarget(t, s, b) : agents.unregisterTarget(t, b);
      changed = changed || r.changed;
    } catch (err) {
      errors.push(`${t.label}: ${err.message}`);
    }
  }
  vice.storage.set('backups', b);
  const desired = vice.storage.get('agents', {});
  desired[agent] = !!on;
  vice.storage.set('agents', desired);
  if (changed) restartHint[agent] = true;
  await refreshAgents();
  if (errors.length) throw new Error(errors.join('\n'));
  return { changed };
}

/**
 * On start: register with every installed agent the user hasn't opted out of (default ON), and
 * keep existing entries pointing at the current Vice executable / module folder. Agents whose CLI
 * isn't installed ('not-installed') are left alone.
 */
async function syncRegistrations() {
  const info = homeInfo();
  if (!info.home) {
    vice.log(`not registering: ${info.reason}`);
    return;
  }
  const desired = vice.storage.get('agents', {});
  for (const a of agents.AGENTS) {
    if (!wantsAgent(desired, a.id)) continue;
    const s = spec(a.id);
    const b = backups();
    for (const t of await targets(a.id)) {
      const st = agents.targetStatus(t, s).status;
      if (st !== 'outdated' && st !== 'not-registered') continue;
      try {
        agents.registerTarget(t, s, b);
        restartHint[a.id] = true;
        vice.log(`registered ${a.name} in ${t.file}`);
      } catch (err) {
        vice.log(`could not update ${t.file}: ${err.message}`);
      }
    }
    vice.storage.set('backups', b);
  }
}

async function unregisterAll() {
  const b = backups();
  for (const a of agents.AGENTS) {
    for (const t of await targets(a.id)) {
      try {
        agents.unregisterTarget(t, b);
      } catch (err) {
        vice.log(`could not unregister ${t.file}: ${err.message}`);
      }
    }
  }
  vice.storage.set('backups', b);
}

// ------------------------------------------------------------------ tool execution
function resolvePath(p, cwd) {
  const s = String(p || '').trim();
  if (!s) throw new Error('path is required');
  return path.isAbsolute(s) ? path.normalize(s) : path.resolve(cwd || os.homedir(), s);
}

/** Where the user sees a question (told to the agent so it can point the user there). */
function whereShown() {
  return cardsActive()
    ? 'in Vice as an activity card on your terminal pane (and as a notification)'
    : 'in Vice (Agent Tools tab) and as a notification';
}

function notifyQuestion(q, ctx) {
  const who = AGENT_NAMES[ctx.agent] || 'An agent';
  vice.notify(`${who} has a question`, q.question.slice(0, 200), { webhook: vice.storage.get('askPhone', false) === true }).catch(() => {});
}

/** Waits (≤ 100 s) for question `id`; the asking call shows as 'waiting' meanwhile. */
async function waitForAnswer(id, waitSeconds, ctx) {
  if (ctx.call) sequences.setWaiting(ctx.call);
  let r;
  try {
    r = await questions.wait(id, waitMs(waitSeconds), ctx.signal);
  } finally {
    if (ctx.call) sequences.setRunning(ctx.call);
  }
  if (r.pending) {
    return {
      pending: true,
      questionId: id,
      message: `The user hasn't answered yet. The question is still shown ${whereShown()}. Call vice_ask_user_result with this questionId to get the answer (it waits up to 100 s).`,
    };
  }
  if (r.expired) {
    return { expired: true, questionId: id, message: 'This question is no longer open (unanswered for 30 minutes, or Vice restarted). Ask again if you still need an answer.' };
  }
  return r;
}

function askUser(args, ctx) {
  const q = questions.create({ question: args.question, options: args.options, agent: ctx.agent, seqId: ctx.seq ? ctx.seq.id : '' });
  notifyQuestion(q, ctx);
  return waitForAnswer(q.id, args.waitSeconds, ctx);
}

async function runBuiltin(name, args, ctx) {
  switch (name) {
    case 'vice_notify': {
      const title = String(args.title || '').trim() || 'Agent';
      await vice.notify(title.slice(0, 200), String(args.message || '').slice(0, 2000), { webhook: args.phone === true });
      return { sent: true };
    }
    case 'vice_ask_user':
      return askUser(args, ctx);
    case 'vice_ask_user_result': {
      const id = String(args.questionId || '').trim();
      if (!id) throw new Error('questionId is required');
      return waitForAnswer(id, args.waitSeconds, ctx);
    }
    case 'vice_open_preview': {
      const file = resolvePath(args.path, ctx.cwd);
      const line = Number.isInteger(args.line) && args.line > 0 ? args.line : undefined;
      // beside the chat that asked (older Vice ignores the third argument)
      await vice.workspace.openPreview(file, line, { sessionId: ctx.sessionId });
      return { opened: file };
    }
    case 'vice_open_diff': {
      const folder = resolvePath(args.folder, ctx.cwd);
      await vice.workspace.openDiff(folder);
      return { opened: folder };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

async function runModuleTool(tool, args, ctx) {
  try {
    // Second argument: call metadata (callId lets the module support 'tool:$cancel').
    // cwd: the agent's working folder (the project), so modules can group what it does by project.
    const meta = { callId: ctx.call.id, agent: ctx.agent, sessionId: ctx.sessionId, cwd: ctx.cwd || undefined };
    return await vice.modules.call(tool.source, `tool:${tool.local}`, [args, meta], { timeoutMs: tool.timeoutMs });
  } catch (err) {
    if (err && err.code === 'MODULE_UNAVAILABLE') throw new Error(`Module ${tool.source} is not available`);
    if (err && err.code === 'TIMEOUT') throw new Error(`${tool.name} timed out after ${Math.round(tool.timeoutMs / 1000)} s`);
    throw err;
  }
}

/** Best-effort: tell the module a call was stopped (optional export 'tool:$cancel'). */
function callModuleCancel(source, callId) {
  if (source === 'vice' || !vice.modules || typeof vice.modules.call !== 'function') return;
  vice.modules.call(source, 'tool:$cancel', [{ callId }], { timeoutMs: 5000 }).catch(() => {});
}

function lookupSessionTitle(sessionId) {
  if (!sessionId || sessionTitles.has(sessionId)) return;
  sessionTitles.set(sessionId, '');
  if (!vice.sessions || typeof vice.sessions.get !== 'function') return;
  Promise.resolve()
    .then(() => vice.sessions.get(sessionId))
    .then((s) => {
      sessionTitles.set(sessionId, s ? String(s.title || s.tool || '') : null);
      emitState();
    })
    .catch(() => {});
}

let quietCalls = 0;
async function callTool(name, args, ctx) {
  const tool = registry.find(name, moduleVisible);
  if (!tool) throw new Error(`Unknown tool ${name} (Vice Agent Tools)`);
  if (!toolActive(tool)) throw new Error(`Tool ${name} is disabled in Vice Agent Tools`);
  // quiet tools: the module shows its own progress (Tasks' checklist), so no call card here
  if (tool.quiet && tool.source !== 'vice') {
    quietCalls += 1;
    return runModuleTool(tool, args, { ...ctx, call: { id: `quiet-${quietCalls}` } });
  }
  if (sequences.isBlocked(ctx, tool.source)) {
    const seq = sequences.get(ctx, tool.source);
    const call = sequences.addCall(seq, { tool: name, summary: summarizeArgs(args) });
    sequences.endCall(seq, call, { ok: false, error: 'Refused: stopped by the user', stopped: true });
    throw new Error(blockedMessage(sourceName(tool.source)));
  }
  const { seq, isNew } = sequences.begin(ctx, tool.source);
  if (isNew) lookupSessionTitle(seq.sessionId);
  // openUi: true no longer opens the module's tab; the card offers an "Open <module>" button.
  if (tool.openUi && tool.source !== 'vice' && !seq.offerOpen) seq.offerOpen = true;
  const call = sequences.addCall(seq, { tool: name, summary: summarizeArgs(args) });

  // One abort signal per call: the agent cancelled / disconnected (ctx.signal) or the user stopped it.
  const ac = new AbortController();
  let stoppedByUser = false;
  call.abort = () => {
    stoppedByUser = true;
    ac.abort();
  };
  if (ctx.signal) {
    if (ctx.signal.aborted) ac.abort();
    else ctx.signal.addEventListener('abort', () => ac.abort(), { once: true });
  }
  const aborted = new Promise((_, reject) => {
    const fire = () => reject(new Error(stoppedByUser ? STOPPED_MESSAGE : 'Cancelled by the agent'));
    if (ac.signal.aborted) fire();
    else ac.signal.addEventListener('abort', fire, { once: true });
  });
  aborted.catch(() => {});
  const callCtx = { ...ctx, signal: ac.signal, call, seq };
  try {
    const work = tool.source === 'vice' ? runBuiltin(name, args, callCtx) : runModuleTool(tool, args, callCtx);
    const result = await Promise.race([work, aborted]);
    sequences.endCall(seq, call, { ok: true, result });
    return result;
  } catch (err) {
    const msg = String((err && err.message) || err);
    sequences.endCall(seq, call, { ok: false, error: msg, stopped: stoppedByUser });
    if (stoppedByUser) throw new Error(STOPPED_MESSAGE);
    throw err;
  }
}

function abortCalls(pairs) {
  for (const { seq, call } of pairs) {
    if (typeof call.abort === 'function') call.abort();
    callModuleCancel(seq.source, call.id);
  }
}

const STOP_NOTE = 'The user stopped these tools in Vice.';

function stopSequence(seqId) {
  const seq = sequences.find(seqId);
  if (!seq) return false;
  abortCalls(sequences.stop(seqId).map((call) => ({ seq, call })));
  questions.cancelSequence(seqId, STOP_NOTE);
  return true;
}

function stopAll() {
  abortCalls(sequences.stopAll());
  for (const seq of sequences.items) if (seq.blocked) questions.cancelSequence(seq.id, STOP_NOTE);
}

/** The agent's MCP server went away: its questions can't be fetched any more. */
function onDisconnect(connIds) {
  const ids = new Set(connIds);
  for (const seq of sequences.items) {
    if (ids.has(seq.conn) && sequences.isActive(seq)) questions.cancelSequence(seq.id, 'The agent session ended.');
  }
  sequences.disconnect(connIds);
}

/** "Open <module>" on a card: only ever user-initiated. */
async function openModuleOf(seqId) {
  const seq = sequences.find(seqId);
  if (!seq || seq.source === 'vice' || !vice.modules || typeof vice.modules.open !== 'function') return false;
  try {
    await vice.modules.open(seq.source);
    return true;
  } catch (err) {
    if (err && err.code === 'NO_UI') {
      noUi.add(seq.source);
      emitState();
    }
    vice.log(`could not open ${seq.source}:`, (err && err.message) || String(err));
    return false;
  }
}

function describeCard(seq, cardId) {
  return cardFor(seq, {
    cardId,
    status: sequences.statusOf(seq),
    active: sequences.isActive(seq),
    sourceName: sourceName(seq.source),
    agentName: AGENT_NAMES[seq.agent] || seq.agent || 'Agent',
    sessionTitle: sessionTitles.get(seq.sessionId) || '',
    canOpen: seq.offerOpen && seq.source !== 'vice' && !noUi.has(seq.source) && moduleVisible(seq.source),
    question: questions.open(seq.id)[0] || null,
  });
}

/** Card buttons and inline answers: the same logic as the tab's buttons. */
function onActivityAction(e) {
  if (!cards) return;
  cards.dispatch(e, {
    stop: (seqId) => stopSequence(seqId),
    allow: (seqId) => sequences.allow(seqId),
    open: (seqId) => { openModuleOf(seqId); },
    answer: (questionId, answer) => questions.answer(questionId, answer),
    dismiss: (questionId) => questions.dismiss(questionId),
    openQuestion: (seqId) => questions.open(seqId)[0] || null,
  });
}

// ------------------------------------------------------------------ UI state
function sourceInfo() {
  const info = {};
  try {
    for (const m of vice.modules.list() || []) info[m.id] = { name: m.name, icon: m.iconDataUrl || '' };
  } catch { /* old Vice */ }
  return info;
}

function sourceName(id, sources = sourceInfo()) {
  return id === 'vice' ? 'Vice' : (sources[id] && sources[id].name) || id;
}

function buildState() {
  const sources = sourceInfo();
  const nameOf = (id) => sourceName(id, sources);
  const home = homeInfo();
  const groups = [];
  let total = 0;
  for (const t of registry.all(moduleVisible)) {
    let g = groups.find((x) => x.source === t.source);
    if (!g) {
      g = { source: t.source, name: nameOf(t.source), icon: (sources[t.source] && sources[t.source].icon) || '', enabled: sourceEnabled(t.source), tokens: 0, tools: [] };
      groups.push(g);
    }
    const enabled = toolEnabled(t.name);
    const tokens = estimateTokens(t);
    if (enabled) g.tokens += tokens;
    if (enabled && g.enabled) total += tokens;
    g.tools.push({ name: t.name, description: t.description, enabled, tokens });
  }
  const canJump = !!(vice.sessions && typeof vice.sessions.focus === 'function');
  return {
    version: VERSION,
    hub: { ok: !!(hub && hub.listening), pipe: hub ? hub.pipe : '', error: hubError },
    agents: agentCache,
    groups,
    totalTokens: total,
    sequences: sequences.toJSON().map((s) => ({
      ...s,
      sourceName: nameOf(s.source),
      sourceIcon: s.source === 'vice' ? '' : (sources[s.source] && sources[s.source].icon) || '',
      agentName: AGENT_NAMES[s.agent] || s.agent || 'Agent',
      sessionTitle: sessionTitles.get(s.sessionId) || '',
      canJump: canJump && !!s.sessionId && sessionTitles.get(s.sessionId) !== null,
      questions: questions.open(s.id).map(({ id, question, options }) => ({ id, question, options })),
    })),
    waiting: questions.open().length,
    activitySupported: !!activityApi,
    activityCards: cardsEnabled(),
    askPhone: vice.storage.get('askPhone', false) === true,
    devConfigHome: home.test ? home.home || '' : '',
    configBlocked: home.reason,
  };
}

ipcMain.handle('at:state', async () => {
  await refreshAgents();
  return buildState();
});
ipcMain.handle('at:setAgent', (_e, agent, on) => setAgent(String(agent), !!on));
ipcMain.handle('at:refreshAgents', () => refreshAgents());
ipcMain.handle('at:setToolEnabled', (_e, name, on) => {
  const map = vice.storage.get('toolEnabled', {});
  if (on) delete map[name];
  else map[name] = false;
  vice.storage.set('toolEnabled', map);
  emitState();
  return true;
});
ipcMain.handle('at:setSourceEnabled', (_e, id, on) => {
  setSourceEnabled(String(id), !!on);
  return true;
});
ipcMain.handle('at:answer', (_e, id, answer) => questions.answer(String(id), answer));
ipcMain.handle('at:dismiss', (_e, id) => questions.dismiss(String(id)));
ipcMain.handle('at:stop', (_e, seqId) => stopSequence(String(seqId)));
ipcMain.handle('at:stopAll', () => {
  stopAll();
  return true;
});
ipcMain.handle('at:openModule', (_e, seqId) => openModuleOf(String(seqId)));
ipcMain.handle('at:allow', (_e, seqId) => sequences.allow(String(seqId)));
ipcMain.handle('at:jump', async (_e, sessionId) => {
  if (!vice.sessions || typeof vice.sessions.focus !== 'function') throw new Error('This Vice version cannot focus agent sessions.');
  await vice.sessions.focus(String(sessionId));
  return true;
});
ipcMain.handle('at:clearFinished', () => {
  sequences.clearFinished();
  return true;
});
ipcMain.handle('at:setActivityCards', (_e, on) => {
  vice.storage.set('activityCards', !!on);
  if (cards) cards.setEnabled(!!on, sequences.items).catch(() => {});
  emitState();
  return true;
});
ipcMain.handle('at:setAskPhone', (_e, on) => {
  vice.storage.set('askPhone', !!on);
  emitState();
  return true;
});

// ------------------------------------------------------------------ module <-> module
if (vice.exports && typeof vice.exports.handle === 'function') {
  vice.exports.handle('registerTools', (ctx, specs) => {
    const res = registry.setModuleTools(ctx.from, specs);
    persistModules();
    emitState();
    if (res.rejected.length) vice.log(`registerTools from ${ctx.from}: rejected`, JSON.stringify(res.rejected));
    return res;
  });
  // Anyone may read a source's state; only a module itself may switch its own tools on/off.
  vice.exports.handle('getSourceState', (_ctx, id) => sourceState(String(id || _ctx.from)));
  vice.exports.handle('setSourceEnabled', (ctx, id, on) => {
    if (String(id) !== ctx.from) {
      const err = new Error('A module can only switch its own tools on or off.');
      err.code = 'FORBIDDEN';
      throw err;
    }
    setSourceEnabled(ctx.from, !!on);
    return sourceState(ctx.from);
  });
  vice.exports.handle('unregisterTools', (ctx) => {
    const removed = registry.removeModule(ctx.from);
    persistModules();
    emitState();
    return removed;
  });
} else {
  vice.log('vice.exports is not available in this Vice version: other modules cannot register tools.');
}

function onModulesChange() {
  // Forget tools of uninstalled modules; disabled modules are hidden (moduleVisible) until re-enabled.
  let installed = null;
  try {
    installed = new Set((vice.modules.list() || []).map((m) => m.id));
  } catch { /* old Vice */ }
  if (installed) {
    let changed = false;
    for (const id of registry.moduleIds()) if (!installed.has(id)) changed = registry.removeModule(id) || changed;
    if (changed) persistModules();
  }
  emitState();
}

if (typeof vice.on === 'function') {
  vice.on('modules-change', onModulesChange);
  if (cards) vice.on('activity-action', onActivityAction);
  vice.on('uninstall', async () => {
    if (cards) await cards.closeAll();
    await unregisterAll();
    if (hub) await hub.stop();
  });
}

// ------------------------------------------------------------------ startup / shutdown
app.whenReady().then(async () => {
  hub = new Hub({
    dataDir: vice.dataDir,
    version: VERSION,
    list: () => registry.listForAgent(toolActive, moduleVisible),
    call: callTool,
    disconnect: onDisconnect,
    log: (...a) => vice.log(...a),
  });
  try {
    await hub.start();
    vice.log(`hub listening on ${hub.pipe}`);
  } catch (err) {
    hubError = err.message;
    vice.log('hub failed to start:', err.message);
  }
  onModulesChange();
  try {
    await syncRegistrations();
  } catch (err) {
    vice.log('sync failed:', err.message);
  }
  await refreshAgents().catch(() => {});
});

setInterval(() => {
  questions.sweep();
  sequences.sweep();
  emitState(); // also fades out cards that finished or went quiet
}, 5_000).unref();

app.on('before-quit', () => {
  questions.cancelAll('Vice is closing.');
  if (cards) cards.closeAll().catch(() => {});
  if (hub) hub.stop();
});

// For the unit tests only (Vice ignores a backend's exports).
module.exports = { __test: { callTool, sequences, questions, cards, onActivityAction, onDisconnect, homeInfo, targets, syncRegistrations } };
