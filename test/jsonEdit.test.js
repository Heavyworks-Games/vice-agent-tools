'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setMember, removeMember, getMember } = require('../lib/jsonEdit');
const { tempDir, copyReal } = require('./helpers');

const ENTRY = { type: 'stdio', command: 'C:\\Vice\\Vice.exe', args: ['C:\\m\\mcp\\server.js', '--agent', 'claude'], env: { ELECTRON_RUN_AS_NODE: '1' } };

/** Asserts that `after` equals `before` except for one inserted/replaced span. */
function onlyOneSpanChanged(before, after) {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  return { prefix: p, suffix: s, removed: before.slice(p, before.length - s), added: after.slice(p, after.length - s) };
}

test('duplicate-cased keys survive and mcpServers gets the entry', () => {
  const src = `{\n  "projects": {\n    "C:/WINDOWS/system32": { "a": 1 },\n    "C:/WINDOWS/System32": { "a": 2 },\n    "C:/WINDOWS/system32": { "dup": true }\n  },\n  "mcpServers": {\n    "heavyworks": {\n      "type": "stdio",\n      "command": "node",\n      "args": [],\n      "env": {}\n    }\n  },\n  "tail": "x"\n}\n`;
  const out = setMember(src, ['mcpServers'], 'vice-agent-tools', ENTRY);
  assert.deepEqual(getMember(out, ['mcpServers'], 'vice-agent-tools'), ENTRY);
  assert.ok(out.includes('"C:/WINDOWS/system32": { "dup": true }'), 'duplicate key kept');
  const d = onlyOneSpanChanged(src, out);
  assert.equal(d.removed, '');
  assert.match(d.added, /^,\n {4}"vice-agent-tools": \{\n {6}"type": "stdio"/);
  assert.equal(removeMember(out, ['mcpServers'], 'vice-agent-tools'), src);
});

test('replace keeps position and is idempotent', () => {
  const src = '{\n  "mcpServers": {\n    "vice-agent-tools": {"old": true},\n    "b": 1\n  }\n}';
  const out = setMember(src, ['mcpServers'], 'vice-agent-tools', ENTRY);
  assert.deepEqual(JSON.parse(out).mcpServers['vice-agent-tools'], ENTRY);
  assert.equal(JSON.parse(out).mcpServers.b, 1);
  assert.equal(setMember(out, ['mcpServers'], 'vice-agent-tools', ENTRY), out);
  const removed = removeMember(out, ['mcpServers'], 'vice-agent-tools');
  assert.equal(removed, '{\n  "mcpServers": {\n    "b": 1\n  }\n}');
});

test('missing mcpServers is created; empty object; compact JSON; CRLF; BOM', () => {
  const a = setMember('{\n  "x": 1\n}\n', ['mcpServers'], 'k', { v: 1 });
  assert.deepEqual(JSON.parse(a), { x: 1, mcpServers: { k: { v: 1 } } });
  assert.equal(a, '{\n  "x": 1,\n  "mcpServers": {\n    "k": {\n      "v": 1\n    }\n  }\n}\n');
  const b = setMember('{\n  "mcpServers": {}\n}', ['mcpServers'], 'k', 1);
  assert.equal(b, '{\n  "mcpServers": {\n    "k": 1\n  }\n}');
  assert.equal(removeMember(b, ['mcpServers'], 'k'), '{\n  "mcpServers": {}\n}');
  const c = setMember('{"mcpServers":{"a":1}}', ['mcpServers'], 'k', [1, 2]);
  assert.equal(c, '{"mcpServers":{"a":1,"k":[1,2]}}');
  assert.equal(removeMember(c, ['mcpServers'], 'k'), '{"mcpServers":{"a":1}}');
  const crlf = '\ufeff{\r\n  "mcpServers": {\r\n    "a": 1\r\n  }\r\n}\r\n';
  const d = setMember(crlf, ['mcpServers'], 'k', { z: true });
  assert.ok(d.startsWith('\ufeff'));
  assert.ok(!/[^\r]\n/.test(d), 'only CRLF newlines');
  assert.equal(removeMember(d, ['mcpServers'], 'k'), crlf);
  assert.equal(setMember('{}', ['mcpServers'], 'k', 1), '{"mcpServers":{"k":1}}');
});

test('duplicate entries of our own key are collapsed; nested mcpServers ignored', () => {
  const src = '{\n  "projects": {\n    "p": {\n      "mcpServers": {\n        "vice-agent-tools": 0\n      }\n    }\n  },\n  "mcpServers": {\n    "vice-agent-tools": 1,\n    "vice-agent-tools": 2\n  }\n}';
  const out = setMember(src, ['mcpServers'], 'vice-agent-tools', 3);
  assert.equal(out.match(/"vice-agent-tools"/g).length, 2); // the project one + ours
  assert.equal(JSON.parse(out).mcpServers['vice-agent-tools'], 3);
  assert.equal(JSON.parse(out).projects.p.mcpServers['vice-agent-tools'], 0);
  const removed = removeMember(src, ['mcpServers'], 'vice-agent-tools');
  assert.deepEqual(JSON.parse(removed).mcpServers, {});
  assert.equal(JSON.parse(removed).projects.p.mcpServers['vice-agent-tools'], 0);
});

test('invalid JSON is refused', () => {
  assert.throws(() => setMember('{"a": }', ['mcpServers'], 'k', 1));
  assert.throws(() => setMember('{"mcpServers": []}', ['mcpServers'], 'k', 1), /not an object/);
});

test('real ~/.claude.json copy: only the mcpServers span changes; remove restores bytes', (t) => {
  const dir = tempDir(t);
  const file = copyReal('.claude.json', dir);
  if (!file) return t.skip('no ~/.claude.json on this machine');
  const original = fs.readFileSync(file, 'utf8');
  const out = setMember(original, ['mcpServers'], 'vice-agent-tools', ENTRY);
  const d = onlyOneSpanChanged(original, out);
  assert.equal(d.removed, '', 'nothing outside the inserted member changed');
  assert.ok(d.added.includes('"vice-agent-tools"'));
  // the inserted text sits inside the top-level mcpServers object
  const before = JSON.parse(original);
  const after = JSON.parse(out);
  assert.deepEqual(after.mcpServers['vice-agent-tools'], ENTRY);
  for (const k of Object.keys(before.mcpServers || {})) assert.deepEqual(after.mcpServers[k], before.mcpServers[k]);
  assert.deepEqual(Object.keys(after), Object.keys(before).concat(before.mcpServers ? [] : ['mcpServers']));
  fs.writeFileSync(file, out);
  const back = removeMember(fs.readFileSync(file, 'utf8'), ['mcpServers'], 'vice-agent-tools');
  assert.equal(back, original, 'byte-identical after remove');
});
