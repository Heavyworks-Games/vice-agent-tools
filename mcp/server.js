#!/usr/bin/env node
'use strict';
// Vice Agent Tools — MCP stdio server.
// Started by an agent CLI (Claude Code / Codex / Antigravity) with Vice's executable as plain Node
// (ELECTRON_RUN_AS_NODE=1). It speaks MCP (JSON-RPC 2.0, one message per line) on stdin/stdout and
// forwards tools/list and tools/call to the Agent Tools hub inside Vice over a named pipe.
// stdout carries protocol messages only; diagnostics go to stderr. No dependencies.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const VERSION = '0.3.4';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LIST_TIMEOUT_MS = 4000;
const CONNECT_TIMEOUT_MS = 2000;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}

const agent = (argValue('--agent') || 'unknown').slice(0, 32);
const dataDir = argValue('--data') ||
  path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Vice Terminal', 'module-data', 'agent-tools');
const hubFile = argValue('--hub') || path.join(dataDir, 'hub.json');
// Identifies this MCP server process (= one agent session) to the hub, and the Vice terminal
// session it runs in when the CLI was started inside Vice (env inherited from the pty).
const connId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const sessionId = (process.env.VICE_SESSION_ID || '').slice(0, 128);

function log(...args) {
  process.stderr.write(`[vice-agent-tools] ${args.join(' ')}\n`);
}

// ------------------------------------------------------------------ hub connection
let conn = null; // { socket, token, pending: Map }
let nextHubId = 1;

function readHubInfo() {
  const info = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  if (!info || typeof info.pipe !== 'string' || typeof info.token !== 'string') throw new Error('invalid hub.json');
  return info;
}

function connect() {
  if (conn && !conn.socket.destroyed) return Promise.resolve(conn);
  return new Promise((resolve, reject) => {
    let info;
    try {
      info = readHubInfo();
    } catch (err) {
      reject(new Error(`Vice is not running (or Agent Tools is disabled): ${err.code === 'ENOENT' ? 'no hub.json' : err.message}`));
      return;
    }
    const socket = net.connect(info.pipe);
    const c = { socket, token: info.token, pending: new Map() };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Timed out connecting to Vice'));
    }, CONNECT_TIMEOUT_MS);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      clearTimeout(timer);
      conn = c;
      resolve(c);
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = c.pending.get(msg.id);
        if (!p) continue;
        c.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'hub error'));
      }
    });
    const fail = (err) => {
      clearTimeout(timer);
      if (conn === c) conn = null;
      for (const p of c.pending.values()) p.reject(new Error('Lost connection to Vice'));
      c.pending.clear();
      reject(err || new Error('Could not connect to Vice'));
    };
    socket.on('error', (err) => fail(new Error(`Vice is not reachable: ${err.code || err.message}`)));
    socket.on('close', () => fail());
  });
}

/** Sends one request to the hub. Reconnects (re-reading hub.json) once if the pipe went away. */
async function hubRequest(method, params, { timeoutMs = 0, onId } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    let c;
    try {
      c = await connect();
    } catch (err) {
      lastErr = err;
      continue;
    }
    const id = nextHubId++;
    if (onId) onId(id);
    try {
      return await new Promise((resolve, reject) => {
        let timer = null;
        if (timeoutMs) timer = setTimeout(() => { c.pending.delete(id); reject(new Error('Vice did not answer in time')); }, timeoutMs);
        c.pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        c.socket.write(`${JSON.stringify({ token: c.token, id, method, agent, cwd: process.cwd(), conn: connId, sessionId, pid: process.pid, ...params })}\n`);
      });
    } catch (err) {
      lastErr = err;
      // A lost connection is retried for reads only: a tool call may already have run.
      if (err.message !== 'Lost connection to Vice' || method === 'call') throw err;
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------------ MCP (JSON-RPC over stdio)
function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

const inflight = new Map(); // JSON-RPC request id -> hub request id

function toContent(result) {
  if (result && typeof result === 'object' && Array.isArray(result.content)) {
    return { content: result.content, isError: !!result.isError };
  }
  const text = typeof result === 'string' ? result : result === null || result === undefined ? 'OK' : JSON.stringify(result);
  return { content: [{ type: 'text', text }], isError: false };
}

const INIT_LIST_TIMEOUT_MS = 1500;

/**
 * What the agent is told once per session: Vice's tools are here, which groups there are now,
 * and to check them for a task before doing it by hand. Kept short (it sits in every context).
 */
function instructionsFor(tools) {
  const groups = new Map();
  for (const t of tools) {
    const name = t && typeof t.name === 'string' ? t.name : '';
    if (!name) continue;
    const g = name.includes('_') ? name.slice(0, name.indexOf('_')) : name;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(name);
  }
  const lines = [
    "You are running inside Vice, the user's terminal for coding agents. These tools act on Vice and on the user's Vice modules (their boards, notes, tasks, helper agents, game tools and more).",
    'Before you do a task by hand (shell commands, editing files, asking the user), check whether one of these tools does it or helps with it, and use it when it fits. If your tools are deferred, search for them by name first.',
  ];
  if (groups.size) {
    const shown = [...groups.entries()].slice(0, 30).map(([g, names]) => `${g} (${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''})`);
    lines.push(`Tool groups now: ${shown.join('; ')}.`);
  }
  lines.push('Use vice_open_preview to show the user a file or image you made, inside Vice.');
  return lines.join('\n');
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      // The agent's CLI puts these instructions in the session's context: every new chat learns
      // that Vice's tools exist and checks them before doing a task by hand.
      let tools = [];
      try {
        const list = await hubRequest('list', {}, { timeoutMs: INIT_LIST_TIMEOUT_MS });
        if (Array.isArray(list)) tools = list;
      } catch {
        /* Vice not reachable yet: the general text below still applies */
      }
      reply(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'vice-agent-tools', version: VERSION },
        instructions: instructionsFor(tools),
      });
      return;
    }
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list': {
      let tools = [];
      try {
        const list = await hubRequest('list', {}, { timeoutMs: LIST_TIMEOUT_MS });
        if (Array.isArray(list)) tools = list;
      } catch (err) {
        log('tools/list: offering no tools:', err.message);
      }
      reply(id, { tools });
      return;
    }
    case 'tools/call': {
      const name = params && typeof params.name === 'string' ? params.name : '';
      if (!name) {
        replyError(id, -32602, 'Missing tool name');
        return;
      }
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const result = await hubRequest('call', { name, args }, { onId: (hid) => inflight.set(id, hid) });
        reply(id, toContent(result));
      } catch (err) {
        reply(id, { content: [{ type: 'text', text: err.message || String(err) }], isError: true });
      } finally {
        inflight.delete(id);
      }
      return;
    }
    case 'resources/list':
      reply(id, { resources: [] });
      return;
    case 'prompts/list':
      reply(id, { prompts: [] });
      return;
    default:
      replyError(id, -32601, `Method not found: ${method}`);
  }
}

function handleNotification(msg) {
  if (msg.method === 'notifications/cancelled' && msg.params) {
    const hid = inflight.get(msg.params.requestId);
    if (hid !== undefined && conn) hubRequest('cancel', { target: hid }, { timeoutMs: 2000 }).catch(() => {});
  }
  // notifications/initialized and others need no action.
}

function handleMessage(msg) {
  if (Array.isArray(msg)) {
    msg.forEach(handleMessage);
    return;
  }
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    if (msg && msg.id !== undefined) replyError(msg.id, -32600, 'Invalid Request');
    return;
  }
  if (typeof msg.method !== 'string') return; // a response to us: we never send requests
  if (msg.id === undefined || msg.id === null) {
    handleNotification(msg);
    return;
  }
  handleRequest(msg).catch((err) => replyError(msg.id, -32603, err.message || String(err)));
}

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf('\n')) >= 0) {
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    handleMessage(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', (err) => log('error:', err && err.stack ? err.stack : String(err)));
