'use strict';
// Targeted text edits of a JSON document: insert / replace / remove ONE member of a nested object
// without re-serializing the rest of the file. Everything outside the edited span stays
// byte-identical, which matters for files like ~/.claude.json (large, written by other programs,
// and on Windows sometimes containing duplicate keys that JSON.parse + stringify would drop).

const WS = new Set([' ', '\t', '\r', '\n']);

function skipWs(text, i) {
  while (i < text.length && WS.has(text[i])) i++;
  return i;
}

function fail(msg, i) {
  const err = new Error(`${msg} at offset ${i}`);
  err.code = 'JSON_SCAN';
  throw err;
}

function scanString(text, i) {
  if (text[i] !== '"') fail('Expected string', i);
  i++;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') i += 2;
    else if (c === '"') return i + 1;
    else i++;
  }
  return fail('Unterminated string', i);
}

/** Returns the index just past the JSON value starting at `i` (no leading whitespace). */
function scanValue(text, i) {
  const c = text[i];
  if (c === '{') return scanObject(text, i).end;
  if (c === '[') {
    i = skipWs(text, i + 1);
    if (text[i] === ']') return i + 1;
    for (;;) {
      i = skipWs(text, scanValue(text, i));
      if (text[i] === ',') i = skipWs(text, i + 1);
      else if (text[i] === ']') return i + 1;
      else fail('Expected , or ]', i);
    }
  }
  if (c === '"') return scanString(text, i);
  const start = i;
  while (i < text.length && !WS.has(text[i]) && text[i] !== ',' && text[i] !== '}' && text[i] !== ']') i++;
  if (i === start) fail('Unexpected character', i);
  return i;
}

/**
 * Scans the object starting at `start` ('{'). Returns
 * { start, end, members: [{ key, keyStart, keyEnd, valueStart, valueEnd }] } (end is past '}').
 */
function scanObject(text, start) {
  if (text[start] !== '{') fail('Expected object', start);
  const members = [];
  let i = skipWs(text, start + 1);
  if (text[i] === '}') return { start, end: i + 1, members };
  for (;;) {
    const keyStart = i;
    const keyEnd = scanString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    i = skipWs(text, keyEnd);
    if (text[i] !== ':') fail('Expected :', i);
    const valueStart = skipWs(text, i + 1);
    const valueEnd = scanValue(text, valueStart);
    members.push({ key, keyStart, keyEnd, valueStart, valueEnd });
    i = skipWs(text, valueEnd);
    if (text[i] === ',') i = skipWs(text, i + 1);
    else if (text[i] === '}') return { start, end: i + 1, members };
    else fail('Expected , or }', i);
  }
}

function rootObject(text) {
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  i = skipWs(text, i);
  const root = scanObject(text, i);
  if (skipWs(text, root.end) !== text.length) fail('Trailing content', root.end);
  return root;
}

/** Last member with `key` (JSON.parse semantics: the last duplicate wins). */
function lastMember(obj, key) {
  for (let k = obj.members.length - 1; k >= 0; k--) if (obj.members[k].key === key) return obj.members[k];
  return null;
}

/** Follows `parentPath` from the root; returns the object node or null when a step is missing. */
function findObject(text, parentPath) {
  let obj = rootObject(text);
  for (const key of parentPath) {
    const m = lastMember(obj, key);
    if (!m) return { obj: null, missingAt: key, parent: obj };
    if (text[m.valueStart] !== '{') {
      const err = new Error(`"${key}" is not an object`);
      err.code = 'NOT_OBJECT';
      throw err;
    }
    obj = scanObject(text, m.valueStart);
  }
  return { obj };
}

function lineIndentAt(text, i) {
  let ls = i;
  while (ls > 0 && text[ls - 1] !== '\n') ls--;
  let e = ls;
  while (e < text.length && (text[e] === ' ' || text[e] === '\t')) e++;
  return text.slice(ls, e);
}

/** Formatting style of a document: newline, indent unit, ': ' vs ':' and whether it is multi-line. */
function detectStyle(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const root = rootObject(text);
  let unit = '  ';
  let multiline = text.slice(root.start, root.end).includes('\n');
  let colon = ': ';
  if (root.members.length) {
    const first = root.members[0];
    const between = text.slice(root.start + 1, first.keyStart);
    if (between.includes('\n')) unit = lineIndentAt(text, first.keyStart) || '  ';
    else multiline = false;
    const sep = text.slice(first.keyEnd, first.valueStart);
    if (/^[ \t]*:[ \t]*$/.test(sep)) colon = sep;
  } else if (!multiline) colon = ':';
  return { nl, unit, multiline, colon };
}

function serialize(value, indent, style) {
  if (!style.multiline) return JSON.stringify(value);
  const unitLen = style.unit.includes('\t') ? '\t' : style.unit.length;
  return JSON.stringify(value, null, unitLen).split('\n').join(style.nl + indent);
}

function memberText(key, value, indent, style) {
  return JSON.stringify(key) + style.colon + serialize(value, indent, style);
}

function insertMember(text, obj, key, value, style) {
  if (obj.members.length === 0) {
    if (!style.multiline) {
      return text.slice(0, obj.start + 1) + memberText(key, value, '', style) + text.slice(obj.end - 1);
    }
    const objIndent = lineIndentAt(text, obj.start);
    const childIndent = objIndent + style.unit;
    return text.slice(0, obj.start + 1) + style.nl + childIndent + memberText(key, value, childIndent, style) +
      style.nl + objIndent + text.slice(obj.end - 1);
  }
  const last = obj.members[obj.members.length - 1];
  const first = obj.members[0];
  const onNewLines = text.slice(obj.start + 1, first.keyStart).includes('\n');
  if (!style.multiline || !onNewLines) {
    const sep = text.slice(obj.start + 1, first.keyStart).length ? ', ' : ',';
    return text.slice(0, last.valueEnd) + sep + memberText(key, value, '', { ...style, multiline: false }) +
      text.slice(last.valueEnd);
  }
  const indent = lineIndentAt(text, first.keyStart);
  return text.slice(0, last.valueEnd) + ',' + style.nl + indent + memberText(key, value, indent, style) +
    text.slice(last.valueEnd);
}

function removeMemberAt(text, obj, idx) {
  const m = obj.members[idx];
  if (obj.members.length === 1) return text.slice(0, obj.start + 1) + text.slice(obj.end - 1);
  if (idx > 0) return text.slice(0, obj.members[idx - 1].valueEnd) + text.slice(m.valueEnd);
  return text.slice(0, m.keyStart) + text.slice(obj.members[1].keyStart);
}

/**
 * Sets `parentPath.key = value`, creating missing parent objects. Duplicate members with `key`
 * are collapsed into one. Returns the new text (unchanged text if the value already matches).
 */
function setMember(text, parentPath, key, value) {
  const style = detectStyle(text);
  let found = findObject(text, parentPath);
  if (!found.obj) {
    // Build the missing chain as one nested value and insert it into the deepest existing object.
    const idx = parentPath.indexOf(found.missingAt);
    let nested = { [key]: value };
    for (let k = parentPath.length - 1; k > idx; k--) nested = { [parentPath[k]]: nested };
    return verify(insertMember(text, found.parent, found.missingAt, nested, style), parentPath, key, value);
  }
  let obj = found.obj;
  // Remove duplicates (all but the last occurrence), from the end so offsets stay valid.
  let dups = obj.members.map((m, i) => (m.key === key ? i : -1)).filter((i) => i >= 0);
  while (dups.length > 1) {
    text = removeMemberAt(text, obj, dups[dups.length - 2]);
    obj = findObject(text, parentPath).obj;
    dups = obj.members.map((m, i) => (m.key === key ? i : -1)).filter((i) => i >= 0);
  }
  if (dups.length === 1) {
    const m = obj.members[dups[0]];
    const current = text.slice(m.valueStart, m.valueEnd);
    try {
      if (JSON.stringify(JSON.parse(current)) === JSON.stringify(value)) return text;
    } catch {
      /* rewrite below */
    }
    const indent = lineIndentAt(text, m.keyStart);
    const ownLine = /\n[ \t]*$/.test(text.slice(0, m.keyStart));
    const out = text.slice(0, m.valueStart) +
      serialize(value, indent, ownLine ? style : { ...style, multiline: false }) + text.slice(m.valueEnd);
    return verify(out, parentPath, key, value);
  }
  return verify(insertMember(text, obj, key, value, style), parentPath, key, value);
}

/** Removes every `parentPath.key` member. Returns the text unchanged if there is none. */
function removeMember(text, parentPath, key) {
  for (;;) {
    const { obj } = findObject(text, parentPath);
    if (!obj) return text;
    let idx = -1;
    for (let k = obj.members.length - 1; k >= 0; k--) if (obj.members[k].key === key) { idx = k; break; }
    if (idx < 0) return verify(text, parentPath, key, undefined);
    text = removeMemberAt(text, obj, idx);
  }
}

/** Reads `parentPath.key` (last duplicate) as a parsed value, or undefined. */
function getMember(text, parentPath, key) {
  const { obj } = findObject(text, parentPath);
  if (!obj) return undefined;
  const m = lastMember(obj, key);
  return m ? JSON.parse(text.slice(m.valueStart, m.valueEnd)) : undefined;
}

function verify(text, parentPath, key, value) {
  let parsed;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    throw new Error(`Edit produced invalid JSON (${err.message}); nothing was written.`);
  }
  let node = parsed;
  for (const k of parentPath) node = node && typeof node === 'object' ? node[k] : undefined;
  const actual = node && typeof node === 'object' ? node[key] : undefined;
  if (JSON.stringify(actual) !== JSON.stringify(value)) {
    throw new Error('Edit verification failed; nothing was written.');
  }
  return text;
}

module.exports = { setMember, removeMember, getMember, scanObject, rootObject };
