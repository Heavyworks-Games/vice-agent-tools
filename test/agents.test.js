'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agents = require('../lib/agents');
const { tempDir } = require('./helpers');

const opts = { viceExecutable: 'C:\\Vice\\Vice Terminal.exe', moduleDir: 'C:\\mods\\agent-tools', dataDir: 'C:\\data\\agent-tools' };

/** A fake home with copies of this machine's real configs (or small synthetic ones). */
function fakeHome(t) {
  const home = tempDir(t, 'vat-home');
  const real = os.homedir();
  const copy = (rel, fallback) => {
    const dst = path.join(home, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const src = path.join(real, rel);
    if (fs.existsSync(src)) fs.copyFileSync(src, dst);
    else fs.writeFileSync(dst, fallback);
  };
  copy('.claude.json', '{\n  "numStartups": 1,\n  "mcpServers": {\n    "heavyworks": {\n      "type": "stdio",\n      "command": "node",\n      "args": []\n    }\n  }\n}');
  copy('.codex/config.toml', 'model = "m"\n\n[mcp_servers.unityMCP]\ncommand = "uvx"\n');
  copy('.gemini/antigravity/mcp_config.json', '{\n  "mcpServers": {\n    "unityMCP": {\n      "command": "uvx",\n      "args": [],\n      "type": "stdio",\n      "disabled": false\n    }\n  }\n}');
  return home;
}

for (const agent of ['claude', 'codex', 'agy']) {
  test(`${agent}: register, status, re-register no-op, unregister restores the file`, (t) => {
    const home = fakeHome(t);
    const [target] = agents.targetsFor(agent, { home });
    const spec = agents.serverSpec(opts, agent);
    const original = fs.readFileSync(target.file, 'utf8');
    assert.equal(agents.targetStatus(target, spec).status, 'not-registered');
    const backups = {};
    const r1 = agents.registerTarget(target, spec, backups);
    assert.equal(r1.changed, true);
    assert.ok(r1.backup && fs.readFileSync(r1.backup, 'utf8') === original, 'backup = original');
    assert.equal(agents.targetStatus(target, spec).status, 'registered');
    assert.equal(agents.registerTarget(target, spec, backups).changed, false);
    // a different Vice path -> outdated, then fixed in place
    const moved = agents.serverSpec({ ...opts, viceExecutable: 'D:\\Vice\\Vice.exe' }, agent);
    assert.equal(agents.targetStatus(target, moved).status, 'outdated');
    agents.registerTarget(target, moved, backups);
    assert.equal(agents.targetStatus(target, moved).status, 'registered');
    assert.equal(Object.keys(backups).length, 1, 'one backup per file');
    const r2 = agents.unregisterTarget(target, backups);
    assert.equal(r2.changed, true);
    assert.equal(agents.targetStatus(target, spec).status, 'not-registered');
    const after = fs.readFileSync(target.file, 'utf8');
    if (agent === 'agy') assert.deepEqual(JSON.parse(after), JSON.parse(original));
    else assert.equal(after, original, 'byte-identical after unregister');
    // no stray temp files
    assert.deepEqual(fs.readdirSync(path.dirname(target.file)).filter((f) => f.endsWith('.tmp')), []);
  });
}

test('entries have the expected shape', (t) => {
  const home = fakeHome(t);
  const spec = agents.serverSpec(opts, 'claude');
  assert.deepEqual(spec.args, ['C:\\mods\\agent-tools\\mcp\\server.js', '--agent', 'claude', '--data', 'C:\\data\\agent-tools']);
  const [c] = agents.targetsFor('claude', { home });
  agents.registerTarget(c, spec, {});
  const claude = JSON.parse(fs.readFileSync(c.file, 'utf8'));
  assert.deepEqual(claude.mcpServers['vice-agent-tools'], { type: 'stdio', command: opts.viceExecutable, args: spec.args, env: { ELECTRON_RUN_AS_NODE: '1' } });
  if (claude.mcpServers.heavyworks) assert.ok(claude.mcpServers.heavyworks.command);
  const [a] = agents.targetsFor('agy', { home });
  agents.registerTarget(a, agents.serverSpec(opts, 'agy'), {});
  const agy = JSON.parse(fs.readFileSync(a.file, 'utf8'));
  assert.deepEqual(Object.keys(agy.mcpServers['vice-agent-tools']), ['command', 'args', 'env', 'type', 'disabled']);
  assert.ok(agy.mcpServers.unityMCP, 'other servers kept');
  const [x] = agents.targetsFor('codex', { home });
  agents.registerTarget(x, agents.serverSpec(opts, 'codex'), {});
  const text = fs.readFileSync(x.file, 'utf8');
  assert.ok(text.includes("command = 'C:\\Vice\\Vice Terminal.exe'"));
  assert.ok(text.includes("[mcp_servers.vice-agent-tools.env]\nELECTRON_RUN_AS_NODE = '1'"));
  assert.ok(text.includes("env_vars = [ 'VICE_SESSION_ID' ]"));
});

test('missing CLIs report not-installed; extra Claude profiles are separate targets', (t) => {
  const home = tempDir(t, 'vat-empty');
  for (const agent of ['claude', 'codex', 'agy']) {
    const spec = agents.serverSpec(opts, agent);
    for (const target of agents.targetsFor(agent, { home })) {
      assert.equal(agents.targetStatus(target, spec).status, 'not-installed');
      assert.throws(() => agents.registerTarget(target, spec, {}), /not found/);
      assert.equal(agents.unregisterTarget(target, {}).changed, false);
    }
  }
  const prof = path.join(home, 'profiles', 'work');
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, '.claude.json'), '{"a":1}');
  const targets = agents.targetsFor('claude', { home, claudeDirs: ['', prof, prof] });
  assert.equal(targets.length, 2);
  const spec = agents.serverSpec(opts, 'claude');
  agents.registerTarget(targets[1], spec, {});
  assert.equal(agents.targetStatus(targets[1], spec).status, 'registered');
  // Codex folder exists but no config.toml yet: the file is created
  fs.mkdirSync(path.join(home, '.codex'));
  const [codex] = agents.targetsFor('codex', { home });
  assert.equal(agents.targetStatus(codex, spec).status, 'not-registered');
  agents.registerTarget(codex, agents.serverSpec(opts, 'codex'), {});
  assert.ok(fs.readFileSync(codex.file, 'utf8').startsWith('[mcp_servers.vice-agent-tools]'));
});

test('a broken config file is reported and never overwritten', (t) => {
  const home = tempDir(t, 'vat-broken');
  fs.writeFileSync(path.join(home, '.claude.json'), '{ "a": ');
  const [c] = agents.targetsFor('claude', { home });
  const spec = agents.serverSpec(opts, 'claude');
  assert.equal(agents.targetStatus(c, spec).status, 'error');
  assert.throws(() => agents.registerTarget(c, spec, {}));
  assert.equal(fs.readFileSync(c.file, 'utf8'), '{ "a": ');
});
