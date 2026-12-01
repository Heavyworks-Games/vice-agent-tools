'use strict';
// Activity cards: one compact, non-modal card per sequence (agent connection × source), rendered
// by Vice itself in the pane of the agent's terminal session (vice.activity, Vice >= the version
// that has it). The card shows the source's icon and name, the calls in order, an inline question
// (vice_ask_user) and Stop / Allow again / Open <module> / Dismiss buttons. Nothing here opens a tab.

const AUTO_COLLAPSE_MS = 8000;
const CLOSE_AFTER_MS = 30_000; // finished cards fade away after this
const QUIET_HIDE_MS = 30_000; // an agent that made no call for this long: its card fades away (comes back on the next call)
const MAX_ITEMS = 50;
const MAX_DETAIL = 160;
const MAX_SHOWN = 12; // Vice allows 16 cards per module
/** actionId Vice sends when the user closes a card with its × button (Vice removes the card). */
const DISMISS_ACTION = 'vice:dismiss';

const WRENCH_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="2" y="2" width="60" height="60" rx="15" fill="#5b6cff"/><path fill="#fff" d="M38.6 14.2a10.5 10.5 0 0 0-11.9 13.6L14.6 39.9a4.2 4.2 0 0 0 0 5.9l3.6 3.6a4.2 4.2 0 0 0 5.9 0l12.1-12.1a10.5 10.5 0 0 0 13.6-11.9l-6.3 6.3-6.4-1.7-1.7-6.4 6.3-6.3a10.4 10.4 0 0 0-3.1-1.1z"/></svg>';
/** Icon of the Vice built-ins (source 'vice'). */
const VICE_ICON_DATA_URL = `data:image/svg+xml;base64,${Buffer.from(WRENCH_SVG).toString('base64')}`;

const ITEM_STATUS = { running: 'running', waiting: 'waiting', ok: 'done', error: 'error', stopped: 'stopped' };

/** Tool name without the "<moduleId>_" prefix (built-ins keep their full name). */
function shortTool(source, name) {
  const prefix = `${source}_`.replace(/[^a-zA-Z0-9_-]/g, '_');
  return source !== 'vice' && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function clip(text, max = MAX_DETAIL) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** "args summary → result/error summary" (one line). */
function itemDetail(call) {
  const args = call.summary || '';
  let outcome = '';
  if (call.status === 'waiting') outcome = 'waiting for you';
  else if (call.status !== 'running') outcome = call.resultSummary || (call.status === 'ok' ? 'done' : call.error || call.status);
  return clip(args && outcome ? `${args} → ${outcome}` : args || outcome);
}

function itemOf(seq, call) {
  const item = {
    id: call.id,
    label: shortTool(seq.source, call.tool),
    status: ITEM_STATUS[call.status] || 'running',
    startedAt: call.started,
  };
  const detail = itemDetail(call);
  if (detail) item.detail = detail;
  if (call.status !== 'running' && call.status !== 'waiting') item.durationMs = call.ms;
  return item;
}

/**
 * The card payload of a sequence.
 * @param {object} seq   a sequence of lib/sequences.js
 * @param {{ cardId: string, status: 'running'|'waiting'|'finished'|'stopped', active: boolean,
 *   sourceName: string, agentName: string, sessionTitle?: string, canOpen?: boolean,
 *   question?: { id: string, question: string, options: string[] } | null }} info
 */
function cardFor(seq, info) {
  const inflight = seq.calls.some((c) => c.status === 'running' || c.status === 'waiting');
  let status;
  if (info.status === 'stopped') status = 'stopped';
  else if (info.status === 'waiting') status = 'waiting';
  else if (info.status === 'finished') {
    const last = seq.calls[seq.calls.length - 1];
    status = last && last.status === 'error' ? 'error' : 'done';
  } else status = inflight ? 'running' : 'idle';

  const card = {
    id: info.cardId,
    title: seq.source === 'vice' ? 'Vice' : info.sourceName || seq.source,
    subtitle: info.sessionTitle ? `${info.agentName} · ${info.sessionTitle}` : info.agentName,
    status,
    items: seq.calls.slice(-MAX_ITEMS).map((c) => itemOf(seq, c)),
    question: null,
    actions: [],
    // A blocked card keeps its "Allow again" button visible: null = no automatic collapse.
    autoCollapseMs: seq.blocked ? null : AUTO_COLLAPSE_MS,
  };
  if (seq.sessionId) card.sessionId = seq.sessionId;
  if (seq.source === 'vice') card.iconDataUrl = VICE_ICON_DATA_URL;
  else card.iconModuleId = seq.source;

  const q = info.question;
  if (q) {
    card.question = {
      id: q.id,
      text: q.question,
      options: q.options.slice(),
      allowText: !q.options.length,
      placeholder: 'Type your answer…',
    };
  }
  if (info.active && !seq.blocked) card.actions.push({ id: 'stop', label: 'Stop', kind: 'danger' });
  if (q) card.actions.push({ id: 'dismiss', label: 'Dismiss question', kind: 'default' });
  if (seq.blocked) card.actions.push({ id: 'allow', label: 'Allow again', kind: 'primary' });
  if (info.canOpen && seq.source !== 'vice') card.actions.push({ id: 'open', label: `Open ${card.title}`, kind: 'default' });
  card.actions = card.actions.slice(0, 4);
  return card;
}

/**
 * Keeps Vice's activity cards in step with the sequences: show new cards, update changed ones
 * (only when the payload changed), close cards of sequences that are gone, replaced by a newer
 * sequence of the same agent connection and source, or finished more than `closeAfterMs` ago.
 */
class ActivityCards {
  /**
   * @param {{ api: { show(card): Promise<any>, update(id, patch): Promise<any>, close(id): Promise<any> },
   *   describe: (seq, cardId) => object | null, prefix?: string, now?: () => number,
   *   closeAfterMs?: number, log?: Function }} o   `describe` returns the card payload (cardFor).
   */
  constructor({ api, describe, prefix = 'at', now = () => Date.now(), closeAfterMs = CLOSE_AFTER_MS, quietHideMs = QUIET_HIDE_MS, log = () => {} }) {
    this.quietHideMs = quietHideMs;
    this.api = api;
    this.describe = describe;
    this.prefix = prefix;
    this.now = now;
    this.closeAfterMs = closeAfterMs;
    this.log = log;
    this.enabled = true;
    this.shown = new Map(); // card id -> last sent JSON
    this.retired = new Set(); // sequence ids whose card must not come back
    this.dismissed = new Set(); // sequence ids the user closed (×): hidden until a new question
    this.failed = new Set(); // card ids whose last show/update failed (logged once)
  }

  cardId(seq) {
    return `${this.prefix}-${seq.id}`;
  }

  /** Sequence id of one of our card ids, or null. */
  seqIdOf(cardId) {
    const s = String(cardId || '');
    return s.startsWith(`${this.prefix}-`) ? s.slice(this.prefix.length + 1) : null;
  }

  /** Turns cards on/off. Off closes every card; on shows only sequences that are still active. */
  setEnabled(on, seqs = []) {
    this.enabled = !!on;
    if (this.enabled) {
      for (const seq of seqs) if (seq.ended) this.retired.add(seq.id);
    }
    return this.sync(seqs);
  }

  /** @param {object[]} seqs every known sequence, oldest first (Sequences#items). */
  sync(seqs) {
    const now = this.now();
    const wanted = new Map();
    if (this.enabled) {
      const newest = new Map();
      for (const seq of seqs) newest.set(seq.key, seq);
      for (const seq of seqs) {
        if (this.retired.has(seq.id)) continue;
        const ended = !!seq.ended && !seq.blocked;
        if (ended && (newest.get(seq.key) !== seq || now - seq.ended >= this.closeAfterMs)) {
          this.retired.add(seq.id);
          continue;
        }
        const id = this.cardId(seq);
        const card = this.describe(seq, id);
        if (!card) continue;
        // Quiet (nothing running, nothing asked, not blocked): hide until the agent's next call
        if (!seq.ended && !seq.blocked && card.status === 'idle' && !card.question && now - (seq.lastActivity || 0) >= this.quietHideMs) continue;
        if (this.dismissed.has(seq.id)) {
          if (!card.question) continue;
          this.dismissed.delete(seq.id); // a new question: show the card again
        }
        wanted.set(id, card);
      }
      // Stay below Vice's per-module limit: drop the oldest finished cards first.
      if (wanted.size > MAX_SHOWN) {
        const finished = seqs.filter((q) => q.ended && !q.blocked && wanted.has(this.cardId(q)));
        finished.sort((a, b) => a.ended - b.ended);
        for (const q of finished) {
          if (wanted.size <= MAX_SHOWN) break;
          wanted.delete(this.cardId(q));
          this.retired.add(q.id);
        }
      }
      const known = new Set(seqs.map((q) => q.id));
      for (const id of this.retired) if (!known.has(id)) this.retired.delete(id);
      for (const id of this.dismissed) if (!known.has(id)) this.dismissed.delete(id);
    }
    const ops = [];
    for (const id of [...this.shown.keys()]) {
      if (wanted.has(id)) continue;
      this.shown.delete(id);
      ops.push(this.call('close', id));
    }
    for (const [id, card] of wanted) {
      const json = JSON.stringify(card);
      const prev = this.shown.get(id);
      if (prev === json) continue;
      this.shown.set(id, json);
      if (prev === undefined) ops.push(this.call('show', card));
      else {
        const { id: _omit, ...patch } = card; // eslint-disable-line no-unused-vars
        ops.push(this.call('update', id, patch));
      }
    }
    return Promise.all(ops);
  }

  async call(method, ...args) {
    const id = typeof args[0] === 'string' ? args[0] : args[0].id;
    try {
      await this.api[method](...args);
      this.failed.delete(id);
    } catch (err) {
      if (!this.failed.has(id)) this.log(`activity.${method} failed:`, (err && err.message) || String(err));
      if (method === 'close') return;
      this.failed.add(id);
      // Re-send the whole card next time instead of a patch to a card Vice may not have.
      this.shown.delete(id);
    }
  }

  /** Closes every card (module shutting down / cards switched off). */
  closeAll() {
    const ids = [...this.shown.keys()];
    this.shown.clear();
    return Promise.all(ids.map((id) => this.call('close', id)));
  }

  /**
   * Routes an 'activity-action' event to the handlers. Returns true if it was ours.
   * handlers: { stop(seqId), allow(seqId), open(seqId), answer(questionId, text, seqId), dismiss(questionId, seqId) }
   * `openQuestion(seqId)` gives the question shown on that card (for 'dismiss').
   */
  dispatch(e, handlers) {
    if (!e || typeof e !== 'object') return false;
    const seqId = this.seqIdOf(e.cardId);
    if (!seqId) return false;
    if (e.questionId !== undefined && e.questionId !== null && e.questionId !== '') {
      if (typeof handlers.answer === 'function') handlers.answer(String(e.questionId), String(e.answer ?? ''), seqId);
      return true;
    }
    switch (e.actionId) {
      case DISMISS_ACTION: {
        // The user closed the card (Vice already removed it). Closing a card that asks something
        // declines the question; the card comes back only for a new question.
        this.dismissed.add(seqId);
        this.shown.delete(e.cardId);
        const q = typeof handlers.openQuestion === 'function' ? handlers.openQuestion(seqId) : null;
        if (q && typeof handlers.dismiss === 'function') handlers.dismiss(q.id, seqId);
        return true;
      }
      case 'stop':
      case 'allow':
      case 'open':
        if (typeof handlers[e.actionId] === 'function') handlers[e.actionId](seqId);
        return true;
      case 'dismiss': {
        const q = typeof handlers.openQuestion === 'function' ? handlers.openQuestion(seqId) : null;
        if (q && typeof handlers.dismiss === 'function') handlers.dismiss(q.id, seqId);
        return true;
      }
      default:
        return false;
    }
  }
}

module.exports = { ActivityCards, DISMISS_ACTION, MAX_SHOWN, cardFor, itemOf, itemDetail, shortTool, VICE_ICON_DATA_URL, AUTO_COLLAPSE_MS, CLOSE_AFTER_MS, QUIET_HIDE_MS };
