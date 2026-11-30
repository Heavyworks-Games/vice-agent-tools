'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Resolves symlinks so the real file is replaced (not the link). */
function realFile(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** Writes via a temp file in the same folder + rename (retried: other programs may hold the file). */
function writeAtomic(file, text) {
  const target = realFile(file);
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.vat-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, text, 'utf8');
  let lastErr;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) break;
      sleepSync(50 + attempt * 25);
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr;
}

/**
 * Read-modify-write of a text file. `edit(text)` returns the new text (or the same text for "no
 * change"). If the file changes on disk between our read and our write (e.g. Claude Code saving
 * its state), the edit is redone on the fresh content. Before the first write to a file a
 * timestamped backup is made next to it (`backups` = { [file]: backupPath } persisted by the caller).
 * Returns { changed, backup? }.
 */
function editFile(file, edit, { backups, create = false } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let before = null;
    let text = '';
    try {
      before = fs.statSync(file);
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT' || !create) throw err;
    }
    const next = edit(text);
    if (next === text) return { changed: false };
    let backup;
    if (before && backups && !backups[file]) {
      backup = `${file}.vice-agent-tools-backup-${stamp()}`;
      fs.copyFileSync(file, backup);
      backups[file] = backup;
    }
    if (!before) fs.mkdirSync(path.dirname(file), { recursive: true });
    if (before) {
      const now = fs.statSync(file);
      if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) continue; // changed under us: redo
    }
    writeAtomic(file, next);
    return { changed: true, backup };
  }
  throw new Error(`${path.basename(file)} keeps changing on disk; try again.`);
}

module.exports = { writeAtomic, editFile, stamp };
