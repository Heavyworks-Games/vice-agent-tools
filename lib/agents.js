'use strict';
// Registration of the "vice-agent-tools" MCP server in the config files of the agent CLIs.
// Every function touches ONLY our own entry and leaves the rest of the file as it was.
const fs = require('node:fs');
const path = require('node:path');
const jsonEdit = require('./jsonEdit');
const toml = require('./tomlEdit');
const { editFile } = require('./fileOps');

const SERVER_NAME = 'vice-agent-tools';
/** Environment variables the MCP server needs from the agent's own environment. */
const PASS_ENV = ['VICE_SESSION_ID'];

const AGENTS = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'agy', name: 'Antigravity' },
];

/**
 * Config files per agent.
 * @param {{ home: string, claudeDirs?: string[] }} o  claudeDirs: extra Claude profile config dirs
 */
function targetsFor(agent, { home, claudeDirs = [] }) {
  if (agent === 'claude') {
    const list = [{ label: 'Default profile', file: path.join(home, '.claude.json'), kind: 'claude', needsFile: true }];
    const seen = new Set([list[0].file.toLowerCase()]);
    for (const dir of claudeDirs) {
      if (!dir) continue;
      const file = path.join(dir, '.claude.json');
      if (seen.has(file.toLowerCase())) continue;
      seen.add(file.toLowerCase());
      list.push({ label: `Profile ${path.basename(dir)}`, file, kind: 'claude', needsFile: true });
    }
    return list;
  }
  if (agent === 'codex') {
    return [{ label: 'config.toml', file: path.join(home, '.codex', 'config.toml'), kind: 'codex', needsDir: path.join(home, '.codex') }];
  }
  if (agent === 'agy') {
    const dir = path.join(home, '.gemini', 'antigravity');
    return [{ label: 'mcp_config.json', file: path.join(dir, 'mcp_config.json'), kind: 'agy', needsDir: dir }];
  }
  throw new Error(`Unknown agent ${agent}`);
}

/** The server launch spec: Vice's executable as plain Node running mcp/server.js. */
function serverSpec({ viceExecutable, moduleDir, dataDir }, agent) {
  return {
    command: viceExecutable,
    args: [path.join(moduleDir, 'mcp', 'server.js'), '--agent', agent, '--data', dataDir],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

function claudeEntry(spec) {
  return { type: 'stdio', command: spec.command, args: spec.args, env: spec.env };
}

function agyEntry(spec) {
  return { command: spec.command, args: spec.args, env: spec.env, type: 'stdio', disabled: false };
}

function codexBlock(spec) {
  const lines = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${toml.tomlString(spec.command)}`,
    `args = [ ${spec.args.map(toml.tomlString).join(', ')} ]`,
    // Codex starts MCP servers with a filtered environment; pass Vice's terminal session id through.
    `env_vars = [ ${PASS_ENV.map(toml.tomlString).join(', ')} ]`,
    // Codex's default tool timeout (60 s) is too short for vice_ask_user.
    'tool_timeout_sec = 900',
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
  ];
  for (const [k, v] of Object.entries(spec.env)) lines.push(`${toml.tomlKey(k)} = ${toml.tomlString(v)}`);
  return lines;
}

function installed(target) {
  if (target.needsFile) return fs.existsSync(target.file);
  return fs.existsSync(target.needsDir);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function parseAgyJson(text) {
  if (text === null || !text.trim()) return {};
  const obj = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('mcp_config.json is not a JSON object');
  return obj;
}

/** 'registered' | 'outdated' | 'not-registered' | 'not-installed' | 'error' */
function targetStatus(target, spec) {
  try {
    if (!installed(target)) return { status: 'not-installed' };
    const text = readText(target.file);
    if (target.kind === 'claude') {
      if (text === null) return { status: 'not-installed' };
      const cur = jsonEdit.getMember(text, ['mcpServers'], SERVER_NAME);
      if (cur === undefined) return { status: 'not-registered' };
      return { status: JSON.stringify(cur) === JSON.stringify(claudeEntry(spec)) ? 'registered' : 'outdated' };
    }
    if (target.kind === 'codex') {
      if (text === null) return { status: 'not-registered' };
      const cur = toml.getTables(text, ['mcp_servers', SERVER_NAME]);
      if (cur === null) return { status: 'not-registered' };
      return { status: cur === codexBlock(spec).join('\n') ? 'registered' : 'outdated' };
    }
    const obj = parseAgyJson(text);
    const cur = obj.mcpServers && obj.mcpServers[SERVER_NAME];
    if (!cur) return { status: 'not-registered' };
    return { status: JSON.stringify(cur) === JSON.stringify(agyEntry(spec)) ? 'registered' : 'outdated' };
  } catch (err) {
    return { status: 'error', error: err.message };
  }
}

function agyEdit(text, entry) {
  const obj = parseAgyJson(text === '' ? null : text);
  const had = obj.mcpServers && Object.prototype.hasOwnProperty.call(obj.mcpServers, SERVER_NAME);
  if (entry) {
    if (!obj.mcpServers || typeof obj.mcpServers !== 'object') obj.mcpServers = {};
    if (had && JSON.stringify(obj.mcpServers[SERVER_NAME]) === JSON.stringify(entry)) return text;
    obj.mcpServers[SERVER_NAME] = entry;
  } else {
    if (!had) return text;
    delete obj.mcpServers[SERVER_NAME];
  }
  const nl = text && text.includes('\r\n') ? '\r\n' : '\n';
  const trailing = text === '' || /\r?\n$/.test(text) ? nl : '';
  const bom = text && text.charCodeAt(0) === 0xfeff ? '﻿' : '';
  return bom + JSON.stringify(obj, null, 2).split('\n').join(nl) + trailing;
}

/** Adds/updates our entry in one target file. */
function registerTarget(target, spec, backups) {
  if (!installed(target)) throw new Error(`${target.file} not found (is the CLI installed?)`);
  if (target.kind === 'claude') {
    return editFile(target.file, (t) => jsonEdit.setMember(t, ['mcpServers'], SERVER_NAME, claudeEntry(spec)), { backups });
  }
  if (target.kind === 'codex') {
    return editFile(target.file, (t) => toml.setTables(t, ['mcp_servers', SERVER_NAME], ['mcp_servers'], codexBlock(spec)), { backups, create: true });
  }
  return editFile(target.file, (t) => agyEdit(t, agyEntry(spec)), { backups, create: true });
}

/** Removes our entry from one target file (no-op if absent or the file does not exist). */
function unregisterTarget(target, backups) {
  if (!fs.existsSync(target.file)) return { changed: false };
  if (target.kind === 'claude') {
    return editFile(target.file, (t) => jsonEdit.removeMember(t, ['mcpServers'], SERVER_NAME), { backups });
  }
  if (target.kind === 'codex') {
    return editFile(target.file, (t) => toml.removeTables(t, ['mcp_servers', SERVER_NAME]), { backups });
  }
  return editFile(target.file, (t) => agyEdit(t, null), { backups });
}

module.exports = {
  SERVER_NAME, AGENTS, targetsFor, serverSpec, claudeEntry, agyEntry, codexBlock,
  targetStatus, registerTarget, unregisterTarget,
};
