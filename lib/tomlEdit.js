'use strict';
// Line-based edits of a TOML file: find, replace, insert or remove the tables of ONE dotted key
// prefix (e.g. [mcp_servers.vice-agent-tools] and [mcp_servers.vice-agent-tools.env]) while
// leaving every other line untouched. Not a TOML parser: it only tracks enough state (multi-line
// strings, multi-line arrays / inline tables, comments) to recognise table header lines safely.

/** Parses the inside of a header like `mcp_servers."vice-agent-tools".env` into key parts. */
function parseKeyPath(src) {
  const keys = [];
  let i = 0;
  const ws = () => { while (src[i] === ' ' || src[i] === '\t') i++; };
  for (;;) {
    ws();
    if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) return null;
      try { keys.push(JSON.parse(src.slice(i, j + 1))); } catch { return null; }
      i = j + 1;
    } else if (src[i] === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return null;
      keys.push(src.slice(i + 1, j));
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
      if (!m) return null;
      keys.push(m[0]);
      i += m[0].length;
    }
    ws();
    if (i >= src.length) return keys;
    if (src[i] !== '.') return null;
    i++;
  }
}

/** Recognises `[a.b]` / `[[a.b]]` header lines (optionally followed by a comment). */
function parseHeader(line) {
  const m = /^[ \t]*(\[\[?)(.*)$/.exec(line);
  if (!m) return null;
  const isArray = m[1] === '[[';
  const rest = m[2];
  // find the closing bracket(s) outside quotes
  let i = 0;
  while (i < rest.length) {
    const c = rest[i];
    if (c === '"') { i++; while (i < rest.length && rest[i] !== '"') i += rest[i] === '\\' ? 2 : 1; i++; continue; }
    if (c === "'") { const j = rest.indexOf("'", i + 1); if (j < 0) return null; i = j + 1; continue; }
    if (c === ']') break;
    i++;
  }
  if (i >= rest.length) return null;
  const close = isArray ? ']]' : ']';
  if (rest.slice(i, i + close.length) !== close) return null;
  const after = rest.slice(i + close.length);
  if (!/^[ \t]*(#.*)?$/.test(after)) return null;
  const keys = parseKeyPath(rest.slice(0, i));
  return keys ? { keys, isArray } : null;
}

/** Splits into lines; returns { lines, nl }. A trailing newline yields a final '' element. */
function splitLines(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  return { lines: text.split(/\r?\n/), nl };
}

/** Index of every table header line (ignoring lines inside multi-line strings / values). */
function scanHeaders(lines) {
  const headers = [];
  let ml = null; // '"""' or "'''" while inside a multi-line string
  let depth = 0; // open [ / { of a multi-line value
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    let i = 0;
    if (!ml && depth === 0) {
      const h = parseHeader(line);
      if (h) { headers.push({ line: n, ...h }); continue; }
    }
    while (i < line.length) {
      if (ml) {
        const j = line.indexOf(ml, i);
        if (j < 0) { i = line.length; break; }
        i = j + 3;
        while (line[i] === ml[0]) i++; // up to two extra quotes may close the string
        ml = null;
        continue;
      }
      const c = line[i];
      if (c === '#') break;
      if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) { ml = c.repeat(3); i += 3; continue; }
        i++;
        while (i < line.length && line[i] !== c) i += c === '"' && line[i] === '\\' ? 2 : 1;
        i++;
        continue;
      }
      if (c === '[' || c === '{') depth++;
      else if ((c === ']' || c === '}') && depth > 0) depth--;
      i++;
    }
  }
  return headers;
}

function startsWith(keys, prefix) {
  return prefix.every((k, i) => keys[i] === k);
}

function isBlank(line) {
  return /^[ \t]*$/.test(line);
}

/** Line ranges [start, endInclusive] of tables under `prefix`, trailing blank lines excluded. */
function tableRanges(lines, prefix) {
  const headers = scanHeaders(lines);
  const ranges = [];
  for (let h = 0; h < headers.length; h++) {
    if (!startsWith(headers[h].keys, prefix)) continue;
    const next = h + 1 < headers.length ? headers[h + 1].line : lines.length;
    let end = next - 1;
    while (end > headers[h].line && isBlank(lines[end])) end--;
    ranges.push({ start: headers[h].line, end, keys: headers[h].keys });
  }
  return { ranges, headers };
}

function removeRanges(lines, ranges) {
  const out = lines.slice();
  for (const r of ranges.slice().sort((a, b) => b.start - a.start)) {
    let start = r.start;
    if (start > 0 && isBlank(out[start - 1])) start--;
    out.splice(start, r.end - start + 1);
  }
  return out;
}

/** Returns the text of the tables under `prefix` (joined with '\n'), or null if there are none. */
function getTables(text, prefix) {
  const { lines } = splitLines(text);
  const { ranges } = tableRanges(lines, prefix);
  if (!ranges.length) return null;
  return ranges.map((r) => lines.slice(r.start, r.end + 1).join('\n')).join('\n\n');
}

/** Whether a table whose key path is exactly `keys` exists. */
function hasTable(text, keys) {
  const { lines } = splitLines(text);
  return scanHeaders(lines).some((h) => h.keys.length === keys.length && startsWith(h.keys, keys));
}

/** Removes every table under `prefix` (and the blank line that preceded each one). */
function removeTables(text, prefix) {
  const { lines, nl } = splitLines(text);
  const { ranges } = tableRanges(lines, prefix);
  if (!ranges.length) return text;
  return removeRanges(lines, ranges).join(nl);
}

/**
 * Replaces the tables under `prefix` with `blockLines` (an array of lines that starts with a
 * header). The block goes after the last table under `groupPrefix` (e.g. ['mcp_servers']) or at
 * the end of the file, separated by one blank line, so removeTables() restores the original.
 */
function setTables(text, prefix, groupPrefix, blockLines) {
  const current = getTables(text, prefix);
  if (current !== null && current === blockLines.join('\n').replace(/\n{3,}/g, '\n\n')) return text;
  const { nl } = splitLines(text);
  const stripped = removeTables(text, prefix);
  const { lines } = splitLines(stripped);
  const { ranges } = tableRanges(lines, groupPrefix);
  let after;
  if (ranges.length) after = ranges[ranges.length - 1].end;
  else {
    after = lines.length - 1;
    while (after >= 0 && isBlank(lines[after])) after--;
  }
  const insert = after >= 0 ? ['', ...blockLines] : blockLines.slice();
  const out = lines.slice(0, after + 1).concat(insert, lines.slice(after + 1));
  if (out[out.length - 1] !== '') out.push(''); // keep a trailing newline
  return out.join(nl);
}

/** TOML string: literal ('...') when possible (Windows paths), basic ("...") otherwise. */
function tomlString(s) {
  s = String(s);
  if (!/['\r\n\u0000-\u001f\u007f]/.test(s)) return `'${s}'`;
  return JSON.stringify(s);
}

function tomlKey(k) {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

module.exports = { parseHeader, parseKeyPath, scanHeaders, getTables, hasTable, removeTables, setTables, tomlString, tomlKey };
