'use strict';
// Agent activity "sequences": the run of tool calls one agent connection (one MCP server process)
// makes to one source (a module, or 'vice' for the built-ins). A sequence ends after `idleMs`
// without calls, or when the agent's MCP server disconnects. The user can stop a sequence: its
// in-flight calls are aborted and further calls from that connection to that source are refused
// until "Allow again" or until the agent session ends.

/** Error of an in-flight call the user stopped. */
const STOPPED_MESSAGE = 'Stopped by the user in Vice (this call was cancelled).';

/** Error of a call refused because the user stopped this source for the agent session. */
function blockedMessage(sourceName) {
  return `Blocked: the user stopped ${sourceName || 'these'} tools for this agent session in Vice. Calls are refused until the user clicks 'Allow again' on the activity card or starts a new agent session. Do not retry; ask the user.`;
}
const RESULT_PREVIEW = 4000;
const SUMMARY_MAX = 120;

function preview(value) {
  let text;
  if (typeof value === 'string') text = value;
  else if (value === undefined || value === null) text = '';
  else {
    try { text = JSON.stringify(value, null, 2); } catch { text = String(value); }
  }
  return text.length > RESULT_PREVIEW ? `${text.slice(0, RESULT_PREVIEW)}\n… (${text.length - RESULT_PREVIEW} more characters)` : text;
}

/** One short line for an activity card: MCP text content, a string or compact JSON. */
function summarize(value, max = SUMMARY_MAX) {
  let text;
  if (typeof value === 'string') text = value;
  else if (value === undefined || value === null) text = '';
  else if (value && Array.isArray(value.content)) {
    const block = value.content.find((b) => b && b.type === 'text' && typeof b.text === 'string');
    text = block ? block.text : `[${value.content.map((b) => (b && b.type) || '?').join(', ')}]`;
  } else {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  text = String(text).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

class Sequences {
  /**
   * `hasOpenQuestion(seq)`: an unanswered vice_ask_user question belongs to the sequence — it then
   * counts as 'waiting' and does not end while idle.
   */
  constructor({ idleMs = 120_000, keep = 40, maxCalls = 200, now = () => Date.now(), onChange = () => {}, hasOpenQuestion = () => false } = {}) {
    this.hasOpenQuestion = hasOpenQuestion;
    this.idleMs = idleMs;
    this.keep = keep;
    this.maxCalls = maxCalls;
    this.now = now;
    this.onChange = onChange;
    this.items = []; // newest last
    this.active = new Map(); // key -> sequence (running or stopped)
    this.nextSeq = 1;
    this.nextCall = 1;
  }

  static connOf(ctx) {
    return ctx.conn || `${ctx.agent || 'agent'}:${ctx.pid || 0}`;
  }

  key(ctx, source) {
    return `${Sequences.connOf(ctx)}\u0000${source}`;
  }

  /** The active sequence for (connection, source), or null. */
  get(ctx, source) {
    return this.active.get(this.key(ctx, source)) || null;
  }

  isBlocked(ctx, source) {
    const s = this.get(ctx, source);
    return !!(s && s.blocked);
  }

  /** Finds or starts the sequence for a call. Returns { seq, isNew }. */
  begin(ctx, source) {
    const k = this.key(ctx, source);
    let seq = this.active.get(k);
    if (seq) {
      seq.lastActivity = this.now();
      return { seq, isNew: false };
    }
    seq = {
      id: `s${this.nextSeq++}`,
      key: k,
      conn: Sequences.connOf(ctx),
      agent: ctx.agent || '',
      sessionId: ctx.sessionId || '',
      source,
      status: 'running',
      blocked: false,
      started: this.now(),
      lastActivity: this.now(),
      ended: 0,
      offerOpen: false, // a tool with openUi: true was called: the card offers "Open <module>"
      calls: [],
    };
    this.active.set(k, seq);
    this.items.push(seq);
    this.trim();
    this.onChange();
    return { seq, isNew: true };
  }

  addCall(seq, { tool, summary }) {
    const call = { id: `c${this.nextCall++}`, tool, summary: summary || '', status: 'running', started: this.now(), ms: 0 };
    seq.calls.push(call);
    if (seq.calls.length > this.maxCalls) seq.calls.splice(0, seq.calls.length - this.maxCalls);
    seq.lastActivity = this.now();
    this.onChange();
    return call;
  }

  /** outcome: { ok: true, result } | { ok: false, error, stopped? } */
  endCall(seq, call, outcome) {
    if (call.status !== 'running' && call.status !== 'waiting') return;
    call.ms = this.now() - call.started;
    delete call.abort;
    if (outcome.ok) {
      call.status = 'ok';
      call.result = preview(outcome.result);
      call.resultSummary = summarize(outcome.result);
    } else {
      call.status = outcome.stopped ? 'stopped' : 'error';
      call.error = String(outcome.error || 'error').slice(0, 2000);
      call.resultSummary = summarize(call.error);
    }
    seq.lastActivity = this.now();
    this.onChange();
  }

  /** The call waits for the user (vice_ask_user). */
  setWaiting(call) {
    if (call.status !== 'running') return;
    call.status = 'waiting';
    this.onChange();
  }

  /** A waiting call goes back to running (e.g. the question was answered). */
  setRunning(call) {
    if (call.status !== 'waiting') return;
    call.status = 'running';
    this.onChange();
  }

  find(seqId) {
    return this.items.find((s) => s.id === seqId) || null;
  }

  /** Marks a sequence stopped; returns its in-flight calls (the caller aborts them). */
  stop(seqId) {
    const seq = this.find(seqId);
    if (!seq || !this.isActive(seq)) return [];
    seq.status = 'stopped';
    seq.blocked = true;
    seq.lastActivity = this.now();
    const inflight = seq.calls.filter((c) => c.status === 'running' || c.status === 'waiting');
    this.onChange();
    return inflight;
  }

  stopAll() {
    const out = [];
    for (const seq of [...this.active.values()]) {
      if (seq.blocked) continue;
      for (const call of this.stop(seq.id)) out.push({ seq, call });
    }
    return out;
  }

  /** Lifts the block of a stopped sequence; the next call starts a fresh sequence. */
  allow(seqId) {
    const seq = this.find(seqId);
    if (!seq || !seq.blocked) return false;
    seq.blocked = false;
    this.finish(seq, 'stopped');
    return true;
  }

  isActive(seq) {
    return this.active.get(seq.key) === seq;
  }

  finish(seq, status = 'finished') {
    if (this.active.get(seq.key) === seq) this.active.delete(seq.key);
    seq.blocked = false;
    if (seq.status !== 'stopped') seq.status = status;
    seq.ended = this.now();
    this.onChange();
  }

  /** The agent's MCP server went away: end its sequences (and their blocks). */
  disconnect(connIds) {
    const ids = new Set(connIds);
    for (const seq of [...this.active.values()]) if (ids.has(seq.conn)) this.finish(seq);
  }

  /** Ends idle sequences (no call for idleMs and nothing in flight). Stopped ones stay blocked. */
  sweep() {
    const now = this.now();
    for (const seq of [...this.active.values()]) {
      if (seq.blocked) continue;
      if (seq.calls.some((c) => c.status === 'running' || c.status === 'waiting')) continue;
      if (this.hasOpenQuestion(seq)) continue;
      if (now - seq.lastActivity >= this.idleMs) this.finish(seq);
    }
  }

  trim() {
    while (this.items.length > this.keep) {
      const i = this.items.findIndex((s) => !this.isActive(s));
      if (i < 0) break;
      this.items.splice(i, 1);
    }
  }

  clearFinished() {
    this.items = this.items.filter((s) => this.isActive(s));
    this.onChange();
  }

  statusOf(seq) {
    if (seq.status === 'stopped') return 'stopped';
    if (!this.isActive(seq)) return 'finished';
    if (seq.calls.some((c) => c.status === 'waiting') || this.hasOpenQuestion(seq)) return 'waiting';
    return 'running';
  }

  /** Plain data, newest first. */
  toJSON() {
    return this.items.slice().reverse().map((s) => ({
      id: s.id,
      agent: s.agent,
      sessionId: s.sessionId,
      source: s.source,
      offerOpen: s.offerOpen,
      status: this.statusOf(s),
      blocked: s.blocked,
      started: s.started,
      lastActivity: s.lastActivity,
      ended: s.ended,
      calls: s.calls.map(({ abort, ...c }) => c), // eslint-disable-line no-unused-vars
    }));
  }
}

module.exports = { Sequences, STOPPED_MESSAGE, blockedMessage, preview, summarize };
