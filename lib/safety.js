'use strict';
// Which home folder's agent configs (~/.claude.json, ~/.codex/config.toml, ~/.gemini/...) Agent
// Tools may edit. Test setups redirect it with the storage key `devConfigHome` (or the env var
// VICE_AGENT_TOOLS_HOME). This guard makes sure a broken test setup can never fall through to the
// user's REAL configs:
//   - VICE_AGENT_TOOLS_TEST=1 without a redirect → refuse;
//   - the raw storage file mentions devConfigHome but the loaded storage has none (unreadable /
//     BOM / moved aside as vice-storage.json.corrupt-*) → refuse.
const fs = require('node:fs');
const path = require('node:path');

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** True when a storage file in `dataDir` (or a corrupt copy of it) asks for a test home. */
function storageWantsTestHome(dataDir, fsImpl = fs) {
  if (!dataDir) return false;
  let names = [];
  try {
    names = fsImpl.readdirSync(dataDir).filter((n) => n === 'vice-storage.json' || n.startsWith('vice-storage.json.corrupt-'));
  } catch {
    return false;
  }
  for (const name of names) {
    let text;
    try {
      text = stripBom(fsImpl.readFileSync(path.join(dataDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!text.includes('devConfigHome')) continue;
    try {
      const data = JSON.parse(text);
      if (data && typeof data === 'object' && data.devConfigHome) return true;
    } catch {
      return true; // unparseable but mentions it: treat as a test setup
    }
  }
  return false;
}

/**
 * @returns {{ home: string|null, test: boolean, reason: string }}
 * home === null means: do not read or write any agent config.
 */
function resolveConfigHome({ devConfigHome = '', env = process.env, dataDir = '', homedir, fsImpl = fs }) {
  if (devConfigHome) return { home: String(devConfigHome), test: true, reason: '' };
  if (env.VICE_AGENT_TOOLS_HOME) return { home: env.VICE_AGENT_TOOLS_HOME, test: true, reason: '' };
  if (env.VICE_AGENT_TOOLS_TEST === '1') {
    return { home: null, test: true, reason: 'VICE_AGENT_TOOLS_TEST=1 is set but no test home (devConfigHome) is configured: agent configs are left alone.' };
  }
  if (storageWantsTestHome(dataDir, fsImpl)) {
    return { home: null, test: true, reason: 'The module storage asks for a test home (devConfigHome) but could not be read: agent configs are left alone.' };
  }
  return { home: homedir, test: false, reason: '' };
}

module.exports = { resolveConfigHome, storageWantsTestHome };
