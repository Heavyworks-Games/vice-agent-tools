'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Hub } = require('../lib/hub');
const { tempDir } = require('./helpers');

const SERVER = path.join(__dirname, '..', 'mcp', 'server.js');

/** Spawns the MCP server and returns a tiny JSON-RPC client over its stdio. */
function startServer(t, dataDir, env = {}) {
  const child = spawn(process.execPath, [SERVER, '--agent', 'claude', '--data', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  t.after(() => child.kill());
  let buf = '';
  const waiters = new Map();
  const stdoutLines = [];
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      stdoutLines.push(line);
      const msg = JSON.parse(line); // every stdout line must be JSON
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const myId = ++id;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 8000);
    waiters.set(myId, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: myId, method, params })}\n`);
  });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return { child, request, notify, stdoutLines, stderr: () => stderr, lastId: () => id };
}

test('without a hub: initialize works, tools/list is empty, tools/call is an error result', async (t) => {
  const dataDir = tempDir(t, 'vat-nohub');
  const s = startServer(t, dataDir);
  const init = await s.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'vice-agent-tools');
  // every session is told the tools exist, even before Vice answers
  assert.match(init.result.instructions, /running inside Vice/);
  assert.match(init.result.instructions, /check whether one of these tools does it/);
  assert.doesNotMatch(init.result.instructions, /Tool groups now/);
  s.notify('notifications/initialized');
  const unknownVersion = await s.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknownVersion.result.protocolVersion, '2025-06-18');
  assert.deepEqual((await s.request('ping')).result, {});
  assert.deepEqual((await s.request('tools/list', {})).result, { tools: [] });
  const call = await s.request('tools/call', { name: 'vice_notify', arguments: { title: 'a', message: 'b' } });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /Vice is not running/);
  const bad = await s.request('nope/method');
  assert.equal(bad.error.code, -32601);
  // stale hub.json (pipe gone) behaves the same
  fs.writeFileSync(path.join(dataDir, 'hub.json'), JSON.stringify({ pipe: '\\\\.\\pipe\\vice-agent-tools-doesnotexist', token: 'x' }));
  assert.deepEqual((await s.request('tools/list', {})).result, { tools: [] });
  assert.ok(s.stdoutLines.every((l) => JSON.parse(l).jsonrpc === '2.0'));
});

test('with a fake hub: list, call, errors, structured content, auth, cancel and disconnect', async (t) => {
  const dataDir = tempDir(t, 'vat-hub');
  const seen = [];
  const disconnected = [];
  let release;
  const hub = new Hub({
    dataDir,
    version: 'test',
    list: () => [{ name: 'vice_notify', description: 'Notify.', inputSchema: { type: 'object', properties: {} } }],
    call: async (name, args, ctx) => {
      seen.push({ name, args, ctx });
      if (name === 'echo') return args;
      if (name === 'text') return 'plain text';
      if (name === 'image') return { content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] };
      if (name === 'nothing') return undefined;
      if (name === 'slow') {
        return new Promise((resolve, reject) => {
          release = resolve;
          ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      throw new Error(`Unknown tool ${name}`);
    },
    disconnect: (ids) => disconnected.push(...ids),
  });
  await hub.start();
  t.after(() => hub.stop());
  const info = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub.json'), 'utf8'));
  assert.match(info.pipe, /^\\\\\.\\pipe\\vice-agent-tools-[0-9a-f]{12}$/);
  assert.equal(info.token.length, 64);

  const s = startServer(t, dataDir, { VICE_SESSION_ID: 'sess-42' });
  const init = await s.request('initialize', { protocolVersion: '2025-06-18' });
  assert.match(init.result.instructions, /Tool groups now: vice \(vice_notify\)\./, 'the groups Vice offers now are named');
  const list = await s.request('tools/list', {});
  assert.deepEqual(list.result.tools.map((x) => x.name), ['vice_notify']);

  const echo = await s.request('tools/call', { name: 'echo', arguments: { a: 1 } });
  assert.deepEqual(echo.result, { content: [{ type: 'text', text: '{"a":1}' }], isError: false });
  assert.equal(seen[0].ctx.agent, 'claude');
  assert.equal(seen[0].ctx.sessionId, 'sess-42');
  assert.match(seen[0].ctx.conn, /^\d+-[0-9a-f]{8}$/);
  assert.equal(seen[0].ctx.pid, s.child.pid);
  assert.equal((await s.request('tools/call', { name: 'text', arguments: {} })).result.content[0].text, 'plain text');
  assert.equal((await s.request('tools/call', { name: 'nothing' })).result.content[0].text, 'OK');
  assert.equal((await s.request('tools/call', { name: 'image' })).result.content[0].type, 'image');
  const err = await s.request('tools/call', { name: 'missing', arguments: {} });
  assert.equal(err.result.isError, true);
  assert.match(err.result.content[0].text, /Unknown tool missing/);

  // concurrent calls + MCP cancellation reaches the hub's AbortSignal
  const slow = s.request('tools/call', { name: 'slow', arguments: {} });
  const slowId = s.lastId();
  const quick = await s.request('tools/call', { name: 'echo', arguments: { b: 2 } });
  assert.equal(quick.result.content[0].text, '{"b":2}');
  s.notify('notifications/cancelled', { requestId: slowId, reason: 'user' });
  const slowRes = await slow;
  assert.equal(slowRes.result.isError, true);
  assert.match(slowRes.result.content[0].text, /aborted/);
  assert.ok(release);

  // wrong token is refused
  const net = require('node:net');
  const refused = await new Promise((resolve) => {
    const c = net.connect(info.pipe, () => c.write(`${JSON.stringify({ token: 'nope', id: 1, method: 'list' })}\n`));
    let d = '';
    c.on('data', (x) => (d += x));
    c.on('close', () => resolve(d));
  });
  assert.match(refused, /unauthorized/);

  // the server exits on stdin EOF and the hub reports the disconnect
  const conn = seen[0].ctx.conn;
  s.child.stdin.end();
  await new Promise((r) => s.child.on('exit', r));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(disconnected, [conn]);
});

test('hub restart: the server reconnects with the new token', async (t) => {
  const dataDir = tempDir(t, 'vat-restart');
  const mk = (label) => new Hub({ dataDir, list: () => [{ name: label, description: 'd', inputSchema: { type: 'object' } }], call: async () => label });
  let hub = mk('first');
  await hub.start();
  const s = startServer(t, dataDir);
  await s.request('initialize', {});
  assert.equal((await s.request('tools/list')).result.tools[0].name, 'first');
  await hub.stop();
  assert.equal(fs.existsSync(path.join(dataDir, 'hub.json')), false, 'hub.json removed on stop');
  hub = mk('second');
  await hub.start();
  t.after(() => hub.stop());
  assert.equal((await s.request('tools/list')).result.tools[0].name, 'second');
  assert.equal((await s.request('tools/call', { name: 'second' })).result.content[0].text, 'second');
});
