'use strict';
// The hub: a local named-pipe server the MCP stdio servers (one per agent session) connect to.
// Protocol: JSON lines. Request  {token, id, method: 'list'|'call'|'cancel'|'ping', name?, args?,
//                                 agent?, cwd?, conn?, sessionId?, pid?}
//                       Response {id, ok: true, result} | {id, ok: false, error}
// The token (random, in <dataDir>/hub.json, readable only by the same Windows user) authenticates
// every request; a connection that sends a wrong token is closed.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_LINE = 8 * 1024 * 1024;

function pipeNameFor(dataDir) {
  const hash = crypto.createHash('sha256').update(String(dataDir)).digest('hex').slice(0, 12);
  return process.platform === 'win32' ? `\\\\.\\pipe\\vice-agent-tools-${hash}` : path.join(require('node:os').tmpdir(), `vice-agent-tools-${hash}.sock`);
}

class Hub {
  /**
   * @param {{ dataDir: string, version?: string, list: (ctx) => any, call: (name, args, ctx) => Promise<any>,
   *   disconnect?: (connIds: string[]) => void, log?: Function }} o
   * ctx = { agent, cwd, conn, sessionId, pid, signal? }. `disconnect` is called with the client
   * connection ids (`conn`) seen on a pipe connection when it closes (the MCP server exited).
   */
  constructor({ dataDir, version = '', list, call, disconnect = () => {}, log = () => {} }) {
    this.dataDir = dataDir;
    this.version = version;
    this.pipe = pipeNameFor(dataDir);
    this.file = path.join(dataDir, 'hub.json');
    this.token = crypto.randomBytes(32).toString('hex');
    this.handlers = { list, call, disconnect };
    this.log = log;
    this.server = null;
    this.sockets = new Set();
    this.listening = false;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      let tries = 0;
      const attempt = () => {
        server.once('error', (err) => {
          // Another Vice window may own the pipe; retry a few times (it may be shutting down).
          if (err.code === 'EADDRINUSE' && tries++ < 10) setTimeout(attempt, 1500);
          else reject(err);
        });
        server.listen(this.pipe, () => {
          server.removeAllListeners('error');
          server.on('error', (e) => this.log('hub error', e.message));
          this.server = server;
          this.listening = true;
          this.writeHubFile();
          resolve();
        });
      };
      attempt();
    });
  }

  writeHubFile() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pipe: this.pipe, token: this.token, pid: process.pid, version: this.version }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  stop() {
    this.listening = false;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    try {
      const cur = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (cur.token === this.token) fs.unlinkSync(this.file);
    } catch { /* ignore */ }
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  onConnection(socket) {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    const pending = new Map(); // request id -> AbortController
    const connIds = new Set();
    let buf = '';
    let authed = false;
    const send = (obj) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(obj)}\n`);
    };
    socket.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE) {
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        if (!authed) {
          const a = Buffer.from(String(req.token || ''));
          const b = Buffer.from(this.token);
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            send({ id: req.id, ok: false, error: 'unauthorized' });
            socket.end();
            return;
          }
          authed = true;
        }
        if (typeof req.conn === 'string' && req.conn) connIds.add(req.conn.slice(0, 64));
        this.handle(req, send, pending);
      }
    });
    const cleanup = () => {
      this.sockets.delete(socket);
      for (const ac of pending.values()) ac.abort();
      pending.clear();
      if (connIds.size) {
        try { this.handlers.disconnect([...connIds]); } catch (err) { this.log('disconnect handler failed', err.message); }
      }
    };
    socket.on('close', cleanup);
    socket.on('error', () => socket.destroy());
  }

  async handle(req, send, pending) {
    const { id, method } = req;
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    const ctx = {
      agent: str(req.agent, 32),
      cwd: str(req.cwd, 1024),
      conn: str(req.conn, 64),
      sessionId: str(req.sessionId, 128),
      pid: Number.isInteger(req.pid) ? req.pid : 0,
    };
    try {
      if (method === 'ping') return send({ id, ok: true, result: { version: this.version } });
      if (method === 'list') return send({ id, ok: true, result: await this.handlers.list(ctx) });
      if (method === 'cancel') {
        const ac = pending.get(req.target);
        if (ac) ac.abort();
        return send({ id, ok: true, result: !!ac });
      }
      if (method === 'call') {
        const ac = new AbortController();
        pending.set(id, ac);
        try {
          const result = await this.handlers.call(String(req.name || ''), req.args && typeof req.args === 'object' ? req.args : {}, { ...ctx, signal: ac.signal });
          return send({ id, ok: true, result: result === undefined ? null : result });
        } finally {
          pending.delete(id);
        }
      }
      return send({ id, ok: false, error: `unknown method ${method}` });
    } catch (err) {
      return send({ id, ok: false, error: err && err.message ? err.message : String(err) });
    }
  }
}

module.exports = { Hub, pipeNameFor };
