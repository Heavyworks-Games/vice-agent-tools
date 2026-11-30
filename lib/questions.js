'use strict';
// Questions from vice_ask_user. A question stays open (shown on the activity card and in the tab)
// for up to `lifetimeMs` (30 min) and is independent of the tool calls waiting for it: Claude Code
// turns calls running > 120 s into background tasks, so each call waits at most ~100 s and then
// returns { pending } — the agent fetches the answer later with vice_ask_user_result.
//
// Outcomes: { answer } | { dismissed, note } | { cancelled, note? } (stopped / agent gone /
// Vice closing) | { expired } (unanswered for lifetimeMs, or an unknown/forgotten id).
const crypto = require('node:crypto');

const MAX_WAIT_MS = 100_000;

class Questions {
  /** @param {{ lifetimeMs?: number, now?: () => number, onChange?: (q?) => void, idPrefix?: string }} o */
  constructor({ lifetimeMs = 30 * 60_000, now = () => Date.now(), onChange = () => {}, idPrefix } = {}) {
    this.lifetimeMs = lifetimeMs;
    this.now = now;
    this.onChange = onChange;
    this.items = []; // { id, question, options, agent, seqId, time, result, settledAt, waiters:Set }
    this.nextId = 1;
    // Ids from an earlier Vice run never match a new question.
    this.prefix = idPrefix || crypto.randomBytes(2).toString('hex');
  }

  /** Creates an open question. `seqId` ties it to an activity sequence (card). */
  create({ question, options = [], agent = '', seqId = '' }) {
    const text = String(question || '').trim();
    if (!text) throw new Error('question is required');
    const opts = Array.isArray(options) ? options.map((o) => String(o).trim()).filter(Boolean).slice(0, 8) : []; // Vice cards show <= 8
    const q = {
      id: `q${this.nextId++}-${this.prefix}`,
      question: text.slice(0, 4000),
      options: opts,
      agent,
      seqId,
      time: this.now(),
      result: null,
      settledAt: 0,
      waiters: new Set(),
    };
    this.items.push(q);
    this.onChange(q);
    return q;
  }

  find(id) {
    return this.items.find((x) => x.id === String(id)) || null;
  }

  isOpen(q) {
    return !!q && !q.result;
  }

  /** Open questions (oldest first), optionally of one sequence. */
  open(seqId) {
    return this.items.filter((q) => !q.result && (seqId === undefined || q.seqId === seqId));
  }

  /** Settles an open question; wakes every waiting call. Returns false if it wasn't open. */
  settle(id, result) {
    const q = this.find(id);
    if (!q || q.result) return false;
    q.result = result;
    q.settledAt = this.now();
    for (const w of [...q.waiters]) w(result);
    q.waiters.clear();
    this.onChange(q);
    return true;
  }

  answer(id, answer) {
    return this.settle(id, { answer: String(answer ?? '') });
  }

  dismiss(id) {
    return this.settle(id, { dismissed: true, note: 'The user dismissed the question without answering.' });
  }

  cancel(id, note) {
    return this.settle(id, note ? { cancelled: true, note } : { cancelled: true });
  }

  cancelSequence(seqId, note) {
    for (const q of this.open(seqId)) this.cancel(q.id, note);
  }

  cancelAll(note) {
    for (const q of this.open()) this.cancel(q.id, note);
  }

  /**
   * Waits up to `ms` (capped at 100 s) for the outcome. Resolves with the outcome, { expired }
   * for unknown ids, or { pending: true } when time runs out / `signal` aborts first.
   */
  wait(id, ms = MAX_WAIT_MS, signal = null) {
    const q = this.find(id);
    if (!q) return Promise.resolve({ expired: true });
    if (q.result) return Promise.resolve(q.result);
    const limit = Math.max(0, Math.min(Number(ms) || 0, MAX_WAIT_MS));
    return new Promise((resolve) => {
      let timer = null;
      const done = (result) => {
        clearTimeout(timer);
        q.waiters.delete(done);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => done({ pending: true });
      q.waiters.add(done);
      timer = setTimeout(() => done({ pending: true }), limit);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /** Expires open questions older than lifetimeMs and forgets settled ones after lifetimeMs. */
  sweep() {
    const now = this.now();
    for (const q of this.items.slice()) {
      if (!q.result && now - q.time >= this.lifetimeMs) this.settle(q.id, { expired: true });
    }
    const before = this.items.length;
    this.items = this.items.filter((q) => !q.result || now - q.settledAt < this.lifetimeMs);
    if (this.items.length !== before) this.onChange();
  }

  /** Plain data of the open questions. */
  toJSON() {
    return this.open().map(({ id, question, options, agent, seqId, time }) => ({ id, question, options, agent, seqId, time }));
  }
}

/** Clamps an agent-provided waitSeconds to (0, 100] s; default 100 s. */
function waitMs(waitSeconds) {
  const s = Number(waitSeconds);
  if (!Number.isFinite(s) || s <= 0) return MAX_WAIT_MS;
  return Math.min(Math.round(s * 1000), MAX_WAIT_MS);
}

module.exports = { Questions, MAX_WAIT_MS, waitMs };
