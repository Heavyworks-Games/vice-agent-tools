// Agent Tools — Vice module backend.
// Runs the tool hub (named pipe) that mcp/server.js connects to, keeps the tool registry
// (Vice built-ins + tools other modules register), and writes/removes the "vice-agent-tools"
// MCP entry in the Claude Code / Codex / Antigravity config files.
'use strict';
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const vice = require('vice');
const { Hub } = require('./lib/hub');
const { Registry, estimateTokens, summarizeArgs } = require('./lib/registry');
const agents = require('./lib/agents');
const { Sequences, STOPPED_MESSAGE } = require('./lib/sequences');

const VERSION = require('./vice-module.json').version;
const ASK_TIMEOUT_MS = 10 * 60_000;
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
    description: 'Ask the user a question in Vice and wait for the answer (up to 10 min). Use when you need a decision and the user may not be watching the terminal.',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, description: 'Suggested answers' } },
      required: ['question'],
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

const questions = []; // { id, question, options, agent, time, finish }
let nextQuestionId = 1;
let hub = null;
let hubError = '';
const restartHint = {}; // agentId -> true after a registration change this session
const sequences = new Sequences({ idleMs: SEQUENCE_IDLE_MS, onChange: () => emitState() });
const sessionTitles = new Map(); // Vice session id -> tab title ('' while looking up, null = not a Vice session)

let emitTimer = null;
function emitState() {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    vice.ui.send('at:state', buildState());
  }, 50);
}

// ------------------------------------------------------------------ agent config locations
/** Home folder whose agent configs we edit. `devConfigHome` (storage) redirects all of them for testing. */
function configHome() {
  return vice.storage.get('devConfigHome', '') || process.env.VICE_AGENT_TOOLS_HOME || os.homedir();
}

async function claudeDirs() {
  if (vice.storage.get('devConfigHome', '') || process.env.VICE_AGENT_TOOLS_HOME) {
    return vice.storage.get('devClaudeConfigDirs', []);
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
  return agents.targetsFor(agent, { home: configHome(), claudeDirs: agent === 'claude' ? await claudeDirs() : [] });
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

function askUser(args, ctx) {
  const question = String(args.question || '').trim();
  if (!question) throw new Error('question is required');
  const options = Array.isArray(args.options) ? args.options.map(String).filter(Boolean).slice(0, 10) : [];
  return new Promise((resolve) => {
    const q = { id: nextQuestionId++, question: question.slice(0, 4000), options, agent: ctx.agent, time: Date.now() };
    let timer = null;
    const finish = (result) => {
      clearTimeout(timer);
      const i = questions.indexOf(q);
      if (i < 0) return;
      questions.splice(i, 1);
      if (ctx.call && ctx.call.status === 'waiting') {
        ctx.call.status = 'running';
        delete ctx.call.question;
      }
      emitState();
      resolve(result);
    };
    q.finish = finish;
    timer = setTimeout(() => finish({ timedOut: true }), ASK_TIMEOUT_MS);
    if (ctx.signal) ctx.signal.addEventListener('abort', () => finish({ cancelled: true }), { once: true });
    questions.push(q);
    if (ctx.call) sequences.setWaiting(ctx.call, { id: q.id, question: q.question, options });
    emitState();
    vice.ui.open().catch(() => {});
    const who = AGENT_NAMES[ctx.agent] || 'An agent';
    vice.notify(`${who} has a question`, question.slice(0, 200), { webhook: vice.storage.get('askPhone', false) === true }).catch(() => {});
  });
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
    case 'vice_open_preview': {
      const file = resolvePath(args.path, ctx.cwd);
      const line = Number.isInteger(args.line) && args.line > 0 ? args.line : undefined;
      await vice.workspace.openPreview(file, line);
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
    const meta = { callId: ctx.call.id, agent: ctx.agent, sessionId: ctx.sessionId };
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

function maybeOpenModuleUi(seq, tool) {
  if (!tool.openUi || seq.openedUi || tool.source === 'vice') return;
  seq.openedUi = true;
  if (vice.modules && typeof vice.modules.open === 'function') {
    Promise.resolve().then(() => vice.modules.open(tool.source)).catch(() => {});
  }
}

function onSequenceStart(seq, tool) {
  lookupSessionTitle(seq.sessionId);
  if (vice.storage.get('autoOpen', true) !== false) vice.ui.open().catch(() => {});
  maybeOpenModuleUi(seq, tool);
}

async function callTool(name, args, ctx) {
  const tool = registry.find(name, moduleVisible);
  if (!tool) throw new Error(`Unknown tool ${name} (Vice Agent Tools)`);
  if (!toolActive(tool)) throw new Error(`Tool ${name} is disabled in Vice Agent Tools`);
  if (sequences.isBlocked(ctx, tool.source)) {
    const seq = sequences.get(ctx, tool.source);
    const call = sequences.addCall(seq, { tool: name, summary: summarizeArgs(args) });
    sequences.endCall(seq, call, { ok: false, error: STOPPED_MESSAGE, stopped: true });
    throw new Error(STOPPED_MESSAGE);
  }
  const { seq, isNew } = sequences.begin(ctx, tool.source);
  if (isNew) onSequenceStart(seq, tool);
  else maybeOpenModuleUi(seq, tool);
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
  const callCtx = { ...ctx, signal: ac.signal, call };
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

function stopSequence(seqId) {
  const seq = sequences.find(seqId);
  if (!seq) return false;
  abortCalls(sequences.stop(seqId).map((call) => ({ seq, call })));
  return true;
}

// ------------------------------------------------------------------ UI state
function sourceInfo() {
  const info = {};
  try {
    for (const m of vice.modules.list() || []) info[m.id] = { name: m.name, icon: m.iconDataUrl || '' };
  } catch { /* old Vice */ }
  return info;
}

function buildState() {
  const sources = sourceInfo();
  const nameOf = (id) => (id === 'vice' ? 'Vice' : (sources[id] && sources[id].name) || id);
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
    })),
    waiting: questions.length,
    autoOpen: vice.storage.get('autoOpen', true) !== false,
    askPhone: vice.storage.get('askPhone', false) === true,
    devConfigHome: vice.storage.get('devConfigHome', '') || '',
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
ipcMain.handle('at:answer', (_e, id, answer) => {
  const q = questions.find((x) => x.id === id);
  if (!q) return false;
  q.finish({ answer: String(answer ?? '') });
  return true;
});
ipcMain.handle('at:dismiss', (_e, id) => {
  const q = questions.find((x) => x.id === id);
  if (!q) return false;
  q.finish({ dismissed: true, note: 'The user dismissed the question without answering.' });
  return true;
});
ipcMain.handle('at:stop', (_e, seqId) => stopSequence(String(seqId)));
ipcMain.handle('at:stopAll', () => {
  abortCalls(sequences.stopAll());
  return true;
});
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
ipcMain.handle('at:setAutoOpen', (_e, on) => {
  vice.storage.set('autoOpen', !!on);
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
  vice.on('uninstall', async () => {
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
    disconnect: (connIds) => sequences.disconnect(connIds),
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

setInterval(() => sequences.sweep(), 10_000).unref();

app.on('before-quit', () => {
  for (const q of questions.slice()) q.finish({ cancelled: true, note: 'Vice is closing.' });
  if (hub) hub.stop();
});
