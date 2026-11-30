'use strict';
/* global window, document */
const api = window.vice;
const $ = (id) => document.getElementById(id);

let state = null;
let view = 'activity';
const drafts = {}; // question id -> typed text (survives re-renders)
const busy = new Set(); // agent ids with a pending register/unregister
const expandedCalls = new Set();
const allCallsShown = new Set(); // sequence ids showing every call
const CALLS_VISIBLE = 8;

const WRENCH_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M14.7 3.2a5.2 5.2 0 0 0-5.9 6.7l-6 6a2 2 0 0 0 0 2.9l1.7 1.7a2 2 0 0 0 2.9 0l6-6a5.2 5.2 0 0 0 6.7-5.9l-3.1 3.1-3.2-.8-.8-3.2 3.1-3.1a5 5 0 0 0-1.4-.4z"/></svg>';

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'value') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c.nodeType ? c : String(c));
  return node;
}

function toast(msg, kind = 'error') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), kind === 'error' ? 8000 : 5000);
}

function errText(err) {
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

async function invoke(channel, ...args) {
  try {
    return await api.invoke(channel, ...args);
  } catch (err) {
    toast(errText(err));
    return undefined;
  }
}

function toggle(checked, onChange, { disabled, title } = {}) {
  return el('label', { class: 'switch', title },
    el('input', { type: 'checkbox', checked, disabled, onchange: (e) => onChange(e.target.checked, e.target) }),
    el('span', { class: 'slider' }));
}

function fmtDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ------------------------------------------------------------------ Activity
const SEQ_STATUS = { running: 'Running', waiting: 'Waiting for you', finished: 'Finished', stopped: 'Stopped' };

function sourceLogo(seq) {
  if (seq.source === 'vice') {
    const span = el('span', { class: 'logo vice' });
    span.innerHTML = WRENCH_SVG; // static markup
    return span;
  }
  if (seq.sourceIcon) return el('img', { class: 'logo', src: seq.sourceIcon, alt: '' });
  return el('span', { class: 'logo generic' }, (seq.sourceName || '?').slice(0, 1).toUpperCase());
}

function callIcon(status) {
  if (status === 'running') return el('span', { class: 'ci spin', title: 'Running' });
  if (status === 'waiting') return el('span', { class: 'ci wait', title: 'Waiting for you' }, '?');
  if (status === 'ok') return el('span', { class: 'ci ok', title: 'Done' }, '✓');
  if (status === 'stopped') return el('span', { class: 'ci stop', title: 'Stopped' }, '■');
  return el('span', { class: 'ci err', title: 'Error' }, '✕');
}

function questionBox(q) {
  const send = async (answer) => {
    const ok = await invoke('at:answer', q.id, answer);
    if (ok !== undefined) delete drafts[q.id];
  };
  const input = el('textarea', {
    rows: 2,
    placeholder: q.options.length ? 'Or type another answer… (Enter to send)' : 'Type your answer… (Enter to send)',
    'data-qid': String(q.id),
    value: drafts[q.id] || '',
    oninput: (e) => (drafts[q.id] = e.target.value),
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && e.target.value.trim()) {
        e.preventDefault();
        send(e.target.value.trim());
      }
    },
  });
  return el('div', { class: 'question' },
    el('div', { class: 'q-text' }, q.question),
    q.options.length ? el('div', { class: 'q-options' }, q.options.map((o) => el('button', { class: 'option', onclick: () => send(o) }, o))) : null,
    el('div', { class: 'q-answer' }, input,
      el('div', { class: 'q-buttons' },
        el('button', { class: 'primary small', onclick: () => input.value.trim() && send(input.value.trim()) }, 'Send'),
        el('button', { class: 'ghost small', onclick: () => invoke('at:dismiss', q.id) }, 'Dismiss'))));
}

function shortTool(seq, name) {
  const prefix = `${seq.source}_`.replace(/[^a-zA-Z0-9_-]/g, '_');
  return seq.source !== 'vice' && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function renderCall(seq, c) {
  const open = expandedCalls.has(c.id);
  const detail = c.status === 'ok' ? c.result : c.error;
  const hasDetail = !!detail && c.status !== 'running' && c.status !== 'waiting';
  const row = el('div', { class: `call ${c.status}${open ? ' open' : ''}` },
    el('div', {
      class: `call-row${hasDetail ? ' clickable' : ''}`,
      title: hasDetail ? (open ? 'Hide result' : 'Show result') : undefined,
      onclick: hasDetail ? () => { open ? expandedCalls.delete(c.id) : expandedCalls.add(c.id); renderSequences(); } : undefined,
    },
    callIcon(c.status),
    el('span', { class: 'mono call-name' }, shortTool(seq, c.tool)),
    el('span', { class: 'muted small mono call-sum' }, c.summary),
    el('span', { class: 'muted small call-ms', 'data-start': c.status === 'running' || c.status === 'waiting' ? String(c.started) : undefined },
      c.status === 'running' || c.status === 'waiting' ? fmtDuration(Date.now() - c.started) : fmtDuration(c.ms)),
    hasDetail ? el('span', { class: 'chev muted' }, open ? '▾' : '▸') : el('span', { class: 'chev' })),
    open && hasDetail ? el('pre', { class: `detail${c.status === 'ok' ? '' : ' bad'}` }, detail) : null);
  return row;
}

function renderSequence(seq) {
  const active = seq.status === 'running' || seq.status === 'waiting';
  const agentLine = seq.sessionTitle ? `${seq.agentName} · ${seq.sessionTitle}` : seq.agentName;
  const end = active || seq.blocked ? 0 : seq.ended || seq.lastActivity;
  const calls = seq.calls;
  const showAll = allCallsShown.has(seq.id);
  const hidden = showAll ? 0 : Math.max(0, calls.length - CALLS_VISIBLE);
  return el('article', { class: `seq ${seq.status}` },
    el('div', { class: 'seq-head' },
      sourceLogo(seq),
      el('div', { class: 'seq-title' },
        el('div', { class: 'seq-name' }, seq.sourceName),
        el('div', { class: 'muted small seq-agent', title: seq.sessionId || '' }, agentLine)),
      el('span', { class: `pill ${seq.status}` }, SEQ_STATUS[seq.status] || seq.status),
      el('span', { class: 'muted small elapsed', 'data-start': end ? undefined : String(seq.started) },
        fmtDuration((end || Date.now()) - seq.started)),
      el('span', { class: 'spacer' }),
      seq.canJump ? el('button', { class: 'ghost small', onclick: () => invoke('at:jump', seq.sessionId) }, 'Jump to agent') : null,
      seq.offerOpen && seq.source !== 'vice' ? el('button', { class: 'ghost small', onclick: () => invoke('at:openModule', seq.id) }, `Open ${seq.sourceName}`) : null,
      active ? el('button', { class: 'danger small', title: 'Abort running calls and refuse further calls from this agent to this extension', onclick: () => invoke('at:stop', seq.id) }, 'Stop') : null,
      seq.blocked ? el('button', { class: 'small', onclick: () => invoke('at:allow', seq.id) }, 'Allow again') : null),
    seq.blocked ? el('div', { class: 'blocked muted small' }, 'Calls from this agent to this extension are refused until you allow them again or the agent session ends.') : null,
    (seq.questions || []).map(questionBox),
    el('div', { class: 'calls' },
      hidden ? el('button', { class: 'link small', onclick: () => { allCallsShown.add(seq.id); renderSequences(); } }, `Show ${hidden} earlier call${hidden === 1 ? '' : 's'}`) : null,
      calls.slice(hidden).map((c) => renderCall(seq, c))));
}

function renderSequences() {
  const box = $('sequences');
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.qid : null;
  const scroll = document.scrollingElement.scrollTop;
  box.replaceChildren(...state.sequences.map(renderSequence));
  $('activity-empty').hidden = state.sequences.length > 0;
  $('stop-all').disabled = !state.sequences.some((s) => s.status === 'running' || s.status === 'waiting');
  $('clear-finished').disabled = !state.sequences.some((s) => s.status === 'finished' || (s.status === 'stopped' && !s.blocked));
  if (focused) {
    const input = box.querySelector(`textarea[data-qid="${focused}"]`);
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }
  document.scrollingElement.scrollTop = scroll;
}

function tick() {
  for (const node of document.querySelectorAll('[data-start]')) node.textContent = fmtDuration(Date.now() - Number(node.dataset.start));
}

// ------------------------------------------------------------------ Agents
const STATUS_TEXT = {
  registered: 'Registered',
  outdated: 'Needs update',
  'not-registered': 'Not registered',
  'not-installed': 'Not installed',
  error: 'Error',
};

function agentSummary(a) {
  const installed = a.targets.filter((t) => t.status !== 'not-installed');
  if (!installed.length) return { text: 'Not installed', cls: 'muted' };
  const reg = installed.filter((t) => t.status === 'registered').length;
  if (installed.some((t) => t.status === 'error')) return { text: 'Error', cls: 'bad' };
  if (reg === installed.length) return { text: installed.length > 1 ? `Registered (${reg} profiles)` : 'Registered', cls: 'good' };
  if (reg > 0) return { text: `Registered in ${reg}/${installed.length}`, cls: 'warn' };
  if (installed.some((t) => t.status === 'outdated')) return { text: 'Needs update', cls: 'warn' };
  return { text: 'Not registered', cls: 'muted' };
}

function renderAgents() {
  const box = $('agents');
  box.replaceChildren();
  for (const a of state.agents) {
    const sum = agentSummary(a);
    const installed = a.targets.some((t) => t.status !== 'not-installed');
    const on = a.targets.some((t) => t.status === 'registered' || t.status === 'outdated');
    box.append(el('div', { class: 'agent' },
      el('div', { class: 'agent-main' },
        el('div', { class: 'agent-name' }, a.name),
        el('span', { class: `badge ${sum.cls}` }, sum.text),
        el('span', { class: 'spacer' }),
        toggle(on, async (checked, input) => {
          busy.add(a.id);
          input.disabled = true;
          try {
            await api.invoke('at:setAgent', a.id, checked);
            toast(checked ? `${a.name}: registered. Restart running ${a.name} sessions to see the tools.` : `${a.name}: unregistered. Restart running sessions to drop the tools.`, 'ok');
          } catch (err) {
            toast(errText(err));
          } finally {
            busy.delete(a.id);
            refresh();
          }
        }, { disabled: !installed || busy.has(a.id), title: installed ? (on ? 'Remove the MCP entry' : 'Add the MCP entry') : 'CLI config not found' })),
      el('div', { class: 'targets' },
        a.targets.map((t) => el('div', { class: 'target', title: t.error || t.file },
          el('span', { class: `dot ${t.status}` }),
          el('span', { class: 'target-label' }, t.label),
          el('span', { class: 'muted mono path' }, t.file),
          el('span', { class: 'muted small' }, STATUS_TEXT[t.status] || t.status),
          t.error ? el('span', { class: 'bad small' }, t.error) : null))),
      a.restart ? el('div', { class: 'hint' }, `Restart already-running ${a.name} sessions to load the change.`) : null));
  }
}

// ------------------------------------------------------------------ Tools
function renderTools() {
  const total = `≈ ${state.totalTokens.toLocaleString()} tokens added to each agent session`;
  $('total').textContent = total;
  $('tools-tokens').textContent = `≈ ${state.totalTokens.toLocaleString()}`;
  const box = $('tools');
  box.replaceChildren();
  for (const g of state.groups) {
    const enabledCount = g.tools.filter((t) => t.enabled).length;
    const logo = g.source === 'vice' ? sourceLogo({ source: 'vice' }) : sourceLogo({ source: g.source, sourceIcon: g.icon, sourceName: g.name });
    box.append(el('div', { class: `card group${g.enabled ? '' : ' source-off'}` },
      el('div', { class: 'group-head' },
        toggle(g.enabled, (checked) => invoke('at:setSourceEnabled', g.source, checked), { title: g.enabled ? 'Turn off every tool of this extension' : 'Turn this extension on' }),
        logo,
        el('span', { class: 'group-name' }, g.source === 'vice' ? 'Vice built-ins' : g.name),
        g.source !== 'vice' ? el('span', { class: 'muted small mono' }, g.source) : null,
        el('span', { class: 'spacer' }),
        g.enabled
          ? el('span', { class: 'muted small' }, `${enabledCount}/${g.tools.length} enabled · ≈ ${g.tokens.toLocaleString()} tok`)
          : el('span', { class: 'muted small' }, `Off · ≈ ${g.tokens.toLocaleString()} tokens saved`)),
      g.tools.map((t) => el('div', { class: `tool${t.enabled ? '' : ' off'}` },
        toggle(t.enabled, (checked) => invoke('at:setToolEnabled', t.name, checked), { disabled: !g.enabled, title: t.enabled ? 'Disable (agents will not see it)' : 'Enable' }),
        el('div', { class: 'tool-text' },
          el('div', { class: 'mono tool-name' }, t.name),
          el('div', { class: 'muted small desc', title: t.description }, t.description)),
        el('span', { class: 'tokens', title: 'Estimated tokens this tool adds to every session' }, `≈ ${t.tokens} tok`)))));
  }
  if (!state.groups.some((g) => g.source !== 'vice')) {
    box.append(el('p', { class: 'muted small' }, 'No module has registered tools yet. Modules that support Agent Tools add theirs here automatically.'));
  }
}

// ------------------------------------------------------------------ shell
function setView(v) {
  view = v;
  for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.view === v);
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== `view-${v}`;
  if (v === 'agents') invoke('at:refreshAgents');
}

function render() {
  if (!state) return;
  $('version').textContent = `v${state.version}`;
  const hub = $('hub');
  hub.textContent = state.hub.ok ? 'Hub running' : 'Hub not running';
  hub.className = `pill ${state.hub.ok ? 'good' : 'bad'}`;
  hub.title = state.hub.ok ? state.hub.pipe : state.hub.error;
  const dev = $('dev');
  dev.hidden = !state.devConfigHome && !state.configBlocked;
  dev.textContent = state.configBlocked || (state.devConfigHome ? `Test mode: agent configs are read from ${state.devConfigHome}` : '');
  const badge = $('waiting-badge');
  badge.hidden = !state.waiting;
  badge.textContent = String(state.waiting || '');
  $('activity-cards').checked = state.activityCards;
  $('activity-cards').disabled = !state.activitySupported;
  $('activity-cards-label').title = state.activitySupported
    ? 'Show what agents do as a small card on their terminal pane (questions are answered there)'
    : 'This Vice version has no activity cards: questions show up here and as notifications';
  $('ask-phone').checked = state.askPhone;
  renderSequences();
  renderAgents();
  renderTools();
}

async function refresh() {
  try {
    state = await api.invoke('at:state');
    render();
  } catch (err) {
    toast(errText(err));
  }
}

api.on('at:state', (s) => {
  state = s;
  render();
});
for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setView(b.dataset.view));
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-goto]');
  if (a) {
    e.preventDefault();
    setView(a.dataset.goto);
  }
});
$('stop-all').addEventListener('click', () => invoke('at:stopAll'));
$('clear-finished').addEventListener('click', () => invoke('at:clearFinished'));
$('activity-cards').addEventListener('change', (e) => invoke('at:setActivityCards', e.target.checked));
$('ask-phone').addEventListener('change', (e) => invoke('at:setAskPhone', e.target.checked));
window.addEventListener('focus', () => { if (view === 'agents') invoke('at:refreshAgents'); });
setInterval(tick, 1000);
refresh();
