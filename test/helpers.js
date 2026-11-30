'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** A fresh temp directory removed after the test file finishes. */
function tempDir(t, name = 'vat') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Copies a real file of this machine (if present) into `dir`; returns the copy path or null. */
function copyReal(rel, dir) {
  const src = path.join(os.homedir(), rel);
  if (!fs.existsSync(src)) return null;
  const dst = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dst);
  return dst;
}

const SPEC = {
  command: 'C:\\Program Files\\Vice Terminal\\Vice Terminal.exe',
  args: ['C:\\Users\\me\\AppData\\Roaming\\Vice Terminal\\modules\\agent-tools\\mcp\\server.js', '--agent', 'x', '--data', 'C:\\Users\\me\\AppData\\Roaming\\Vice Terminal\\module-data\\agent-tools'],
  env: { ELECTRON_RUN_AS_NODE: '1' },
};

module.exports = { tempDir, copyReal, SPEC };
