'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveConfigHome, storageWantsTestHome } = require('../lib/safety');
const { tempDir } = require('./helpers');

test('test home redirects; broken test setups never fall through to the real home', (t) => {
  const dir = tempDir(t);
  const base = { env: {}, dataDir: dir, homedir: 'C:\\Users\\real' };
  assert.deepEqual(resolveConfigHome({ ...base }), { home: 'C:\\Users\\real', test: false, reason: '' });
  assert.equal(resolveConfigHome({ ...base, devConfigHome: 'D:\\fake' }).home, 'D:\\fake');
  assert.equal(resolveConfigHome({ ...base, env: { VICE_AGENT_TOOLS_HOME: 'E:\\x' } }).home, 'E:\\x');
  const flagged = resolveConfigHome({ ...base, env: { VICE_AGENT_TOOLS_TEST: '1' } });
  assert.equal(flagged.home, null);
  assert.match(flagged.reason, /VICE_AGENT_TOOLS_TEST/);

  // storage mentions devConfigHome but the module's storage didn't load it (e.g. BOM / corrupt)
  const file = path.join(dir, 'vice-storage.json');
  fs.writeFileSync(file, '\ufeff{"devConfigHome": "D:\\\\fake"}');
  assert.equal(storageWantsTestHome(dir), true);
  assert.equal(resolveConfigHome({ ...base }).home, null);
  fs.writeFileSync(file, '{"devConfigHome": ');
  assert.equal(resolveConfigHome({ ...base }).home, null, 'unparseable');
  fs.rmSync(file);
  fs.writeFileSync(path.join(dir, 'vice-storage.json.corrupt-123'), '{"devConfigHome":"D:\\\\fake"}');
  assert.equal(resolveConfigHome({ ...base }).home, null, 'moved aside as corrupt');
  fs.rmSync(path.join(dir, 'vice-storage.json.corrupt-123'));
  fs.writeFileSync(file, '{"devConfigHome": "", "agents": {}}');
  assert.equal(resolveConfigHome({ ...base }).home, 'C:\\Users\\real', 'an empty value is no test setup');
  assert.equal(storageWantsTestHome(path.join(dir, 'missing')), false);
});
