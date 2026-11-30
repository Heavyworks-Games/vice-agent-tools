'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const toml = require('../lib/tomlEdit');
const { codexBlock } = require('../lib/agents');
const { tempDir, copyReal, SPEC } = require('./helpers');

const PREFIX = ['mcp_servers', 'vice-agent-tools'];
const GROUP = ['mcp_servers'];
const BLOCK = codexBlock({ ...SPEC, args: SPEC.args.map((a) => (a === 'x' ? 'codex' : a)) });

test('header parsing', () => {
  assert.deepEqual(toml.parseHeader('[mcp_servers.vice-agent-tools]').keys, ['mcp_servers', 'vice-agent-tools']);
  assert.deepEqual(toml.parseHeader('  [ mcp_servers . "vice-agent-tools" . env ] # c').keys, ['mcp_servers', 'vice-agent-tools', 'env']);
  assert.deepEqual(toml.parseHeader("[projects.'e:\\unity packages\\crisp gi']").keys, ['projects', 'e:\\unity packages\\crisp gi']);
  assert.deepEqual(toml.parseHeader('[projects."c:\\\\users\\\\x"]').keys, ['projects', 'c:\\users\\x']);
  assert.equal(toml.parseHeader('[[arr]]').isArray, true);
  assert.equal(toml.parseHeader('x = [1]'), null);
  assert.equal(toml.parseHeader('[1, 2],'), null);
});

test('headers inside multi-line strings and arrays are ignored', () => {
  const src = [
    'a = """',
    '[mcp_servers.vice-agent-tools]',
    '"""',
    'b = [',
    '  ["x"]',
    ']',
    "c = '''",
    '[fake]',
    "'''",
    '[real]',
    'k = 1 # [not]',
    '',
  ].join('\n');
  const headers = toml.scanHeaders(src.split('\n'));
  assert.deepEqual(headers.map((h) => h.keys.join('.')), ['real']);
  assert.equal(toml.getTables(src, PREFIX), null);
});

test('insert after the last mcp_servers table, remove restores bytes', () => {
  const src = 'model = "x"\n\n[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.a.env]\nK = "v"\n\n[plugins."p@q"]\nenabled = true\n';
  const out = toml.setTables(src, PREFIX, GROUP, BLOCK);
  assert.ok(out.includes(`K = "v"\n\n${BLOCK.join('\n')}\n\n[plugins."p@q"]`));
  assert.equal(toml.getTables(out, PREFIX), BLOCK.join('\n'));
  assert.equal(toml.setTables(out, PREFIX, GROUP, BLOCK), out, 'idempotent');
  assert.equal(toml.removeTables(out, PREFIX), src);
  // replacing an outdated block
  const other = BLOCK.map((l) => l.replace('codex', 'old'));
  const outdated = toml.setTables(src, PREFIX, GROUP, other);
  const fixed = toml.setTables(outdated, PREFIX, GROUP, BLOCK);
  assert.equal(fixed, out);
});

test('append at end without mcp_servers; empty file; CRLF', () => {
  const src = 'model = "x"';
  const out = toml.setTables(src, PREFIX, GROUP, BLOCK);
  assert.ok(out.startsWith('model = "x"\n\n[mcp_servers.vice-agent-tools]'));
  assert.ok(out.endsWith('ELECTRON_RUN_AS_NODE = \'1\'\n'));
  assert.equal(toml.removeTables(out, PREFIX), 'model = "x"\n');
  const empty = toml.setTables('', PREFIX, GROUP, BLOCK);
  assert.ok(empty.startsWith('[mcp_servers.vice-agent-tools]'));
  const crlf = 'a = 1\r\n\r\n[mcp_servers.x]\r\ncommand = "y"\r\n';
  const c = toml.setTables(crlf, PREFIX, GROUP, BLOCK);
  assert.ok(!/[^\r]\n/.test(c), 'only CRLF');
  assert.equal(toml.removeTables(c, PREFIX), crlf);
});

test('toml strings', () => {
  assert.equal(toml.tomlString('C:\\a b\\c.exe'), "'C:\\a b\\c.exe'");
  assert.equal(toml.tomlString("it's"), '"it\'s"');
});

test('real ~/.codex/config.toml copy: add + remove is byte-identical', (t) => {
  const dir = tempDir(t);
  const file = copyReal('.codex/config.toml', dir);
  if (!file) return t.skip('no ~/.codex/config.toml on this machine');
  const original = fs.readFileSync(file, 'utf8');
  const out = toml.setTables(original, PREFIX, GROUP, BLOCK);
  assert.equal(toml.getTables(out, PREFIX), BLOCK.join('\n'));
  // every original line is still present, in order
  const lines = out.split(/\r?\n/);
  const blockStart = lines.indexOf(BLOCK[0]);
  assert.ok(blockStart > 0);
  const without = lines.slice(0, blockStart - 1).concat(lines.slice(blockStart + BLOCK.length));
  assert.equal(without.join('\n'), original.split(/\r?\n/).join('\n'));
  // other mcp servers untouched
  for (const name of ['unityMCP', 'node_repl']) {
    assert.equal(toml.getTables(out, ['mcp_servers', name]), toml.getTables(original, ['mcp_servers', name]));
  }
  assert.equal(toml.removeTables(out, PREFIX), original);
});
