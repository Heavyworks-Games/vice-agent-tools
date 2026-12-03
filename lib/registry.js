'use strict';
// Tool registry: Vice built-ins + tools registered by other modules (namespaced by module id).

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TOOLS_PER_MODULE = 64;
const MAX_DESCRIPTION = 2000;
const MAX_SCHEMA_CHARS = 20000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
/** Per-tool framing the client adds around name/description/schema (rough). */
const TOKEN_OVERHEAD = 8;

function sanitizeName(s) {
  return String(s).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function estimateTokens(tool) {
  const json = JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
  return Math.ceil(json.length / 4) + TOKEN_OVERHEAD;
}

/** Validates one spec from a module; returns a normalized copy or throws. */
function normalizeSpec(moduleId, spec) {
  if (!spec || typeof spec !== 'object') throw new Error('tool spec must be an object');
  const local = String(spec.name || '');
  if (!local) throw new Error('tool spec needs a name');
  if (local.length > 64) throw new Error(`tool name "${local}" is too long`);
  const name = sanitizeName(`${moduleId}_${local}`);
  if (!NAME_RE.test(name)) throw new Error(`invalid tool name "${local}"`);
  const description = String(spec.description || '').trim().slice(0, MAX_DESCRIPTION);
  if (!description) throw new Error(`tool "${local}" needs a description`);
  let inputSchema = spec.inputSchema;
  if (inputSchema === undefined || inputSchema === null) inputSchema = { type: 'object', properties: {} };
  if (typeof inputSchema !== 'object' || Array.isArray(inputSchema)) throw new Error(`tool "${local}": inputSchema must be a JSON Schema object`);
  if (inputSchema.type === undefined) inputSchema = { type: 'object', ...inputSchema };
  if (inputSchema.type !== 'object') throw new Error(`tool "${local}": inputSchema.type must be "object"`);
  const schemaText = JSON.stringify(inputSchema);
  if (schemaText.length > MAX_SCHEMA_CHARS) throw new Error(`tool "${local}": inputSchema is too large`);
  let timeoutMs = Number(spec.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS;
  timeoutMs = Math.min(Math.round(timeoutMs), MAX_TIMEOUT_MS);
  return { name, local, description, inputSchema: JSON.parse(schemaText), timeoutMs, openUi: spec.openUi === true, quiet: spec.quiet === true, source: moduleId };
}

class Registry {
  /** @param {Array<{name, description, inputSchema}>} builtins */
  constructor(builtins) {
    this.builtins = builtins.map((t) => ({ ...t, source: 'vice' }));
    this.modules = new Map(); // moduleId -> normalized specs
  }

  /** Replaces a module's tool set. Returns { registered: string[], rejected: [{name, error}] }. */
  setModuleTools(moduleId, specs) {
    if (!Array.isArray(specs)) throw new Error('registerTools expects an array of tool specs');
    if (specs.length > MAX_TOOLS_PER_MODULE) throw new Error(`at most ${MAX_TOOLS_PER_MODULE} tools per module`);
    const taken = new Set(this.builtins.map((t) => t.name));
    for (const [id, tools] of this.modules) if (id !== moduleId) for (const t of tools) taken.add(t.name);
    const accepted = [];
    const rejected = [];
    for (const spec of specs) {
      try {
        const t = normalizeSpec(moduleId, spec);
        if (taken.has(t.name)) throw new Error(`tool name "${t.name}" is already in use`);
        taken.add(t.name);
        accepted.push(t);
      } catch (err) {
        rejected.push({ name: spec && spec.name ? String(spec.name) : '?', error: err.message });
      }
    }
    if (accepted.length) this.modules.set(moduleId, accepted);
    else this.modules.delete(moduleId);
    return { registered: accepted.map((t) => t.name), rejected };
  }

  removeModule(moduleId) {
    return this.modules.delete(moduleId);
  }

  moduleIds() {
    return [...this.modules.keys()];
  }

  /** Every tool (built-ins first). `visible(moduleId)` hides tools of unavailable modules. */
  all(visible = () => true) {
    const out = this.builtins.slice();
    for (const [id, tools] of this.modules) if (visible(id)) out.push(...tools);
    return out;
  }

  find(name, visible = () => true) {
    return this.all(visible).find((t) => t.name === name) || null;
  }

  /** What an agent sees: enabled tools only, MCP shape. `isEnabled(tool)` gets the full tool. */
  listForAgent(isEnabled, visible) {
    return this.all(visible)
      .filter((t) => isEnabled(t))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }

  /** Plain data for persistence. */
  serializeModules() {
    const out = {};
    for (const [id, tools] of this.modules) {
      out[id] = tools.map((t) => ({ name: t.local, description: t.description, inputSchema: t.inputSchema, timeoutMs: t.timeoutMs, openUi: t.openUi, quiet: t.quiet }));
    }
    return out;
  }

  loadModules(data) {
    if (!data || typeof data !== 'object') return;
    for (const [id, specs] of Object.entries(data)) {
      try { this.setModuleTools(id, specs); } catch { /* ignore broken persisted data */ }
    }
  }
}

/** Short, secret-free summary of tool arguments for the activity log. */
function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(args)) {
    let s;
    if (/token|secret|pass(word)?|key|auth|cookie|credential/i.test(k)) s = '***';
    else if (typeof v === 'string') s = JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v);
    else if (Array.isArray(v)) s = `[${v.length}]`;
    else if (v && typeof v === 'object') s = '{…}';
    else s = String(v);
    parts.push(`${k}=${s}`);
  }
  const out = parts.join(' ');
  return out.length > 140 ? `${out.slice(0, 140)}…` : out;
}

module.exports = { Registry, sanitizeName, estimateTokens, normalizeSpec, summarizeArgs, NAME_RE, TOKEN_OVERHEAD };
