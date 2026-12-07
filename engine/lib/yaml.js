'use strict';
/*
 * A small, dependency-free YAML subset, scoped to the shapes .conveyor/config.yml
 * uses: nested mappings, block sequences ("- item" and "- key: value"), flow
 * sequences ("[a, b]") and flow maps ("{a: b}"), quoted and plain scalars,
 * booleans, numbers, and block scalars (">" and "|"). Not a general YAML
 * parser: anchors, tags and multi-document files are out of scope.
 */

// ------------------------------------------------------------ line scanning

function indentOf(line) {
  const m = line.match(/^ */);
  return m ? m[0].length : 0;
}

/* Strips a trailing "# comment", respecting quotes and backslash escapes.
 * Only ever applied to mapping/sequence header lines — never to the body of
 * a block scalar, which is literal text and never has comments stripped. */
function stripComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && (inS || inD)) { i++; continue; }
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
}

/* First unquoted top-level ":" followed by a space or end-of-string. */
function splitKeyValue(content) {
  let inS = false, inD = false;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === '\\' && (inS || inD)) { i++; continue; }
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === ':' && !inS && !inD) {
      const next = content[i + 1];
      if (next === undefined || next === ' ') {
        return { key: content.slice(0, i).trim(), val: content.slice(i + 1), hasColon: true };
      }
    }
  }
  return { key: null, val: content, hasColon: false };
}

/* Comma split at depth 0 — sufficient for this schema's flow lists, which
 * never nest brackets or contain quoted commas. */
function splitTopLevel(s) {
  return s.split(',').map(x => x.trim()).filter(x => x !== '');
}

function unescapeDouble(s) {
  const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '0': '\0' };
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const n = s[i + 1];
      out += (n in map) ? map[n] : n;
      i++;
    } else out += s[i];
  }
  return out;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '') return '';
  if (s[0] === '[' && s[s.length - 1] === ']') {
    const inner = s.slice(1, -1).trim();
    return inner === '' ? [] : splitTopLevel(inner).map(parseScalar);
  }
  if (s[0] === '{' && s[s.length - 1] === '}') {
    const inner = s.slice(1, -1).trim();
    if (inner === '') return {};
    const obj = {};
    for (const pair of splitTopLevel(inner)) {
      const { key, val, hasColon } = splitKeyValue(pair);
      if (hasColon) obj[key] = parseScalar(val);
    }
    return obj;
  }
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') return unescapeDouble(s.slice(1, -1));
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}

function isBlockScalarIndicator(s) {
  return s === '>' || s === '>-' || s === '|' || s === '|-';
}

// ------------------------------------------------------------------ parser

function makeParser(lines) {
  const len = lines.length;

  function skipNoise(i) {
    while (i < len) {
      const t = lines[i].trim();
      if (t === '' || t[0] === '#' || t === '---' || t === '...') { i++; continue; }
      break;
    }
    return i;
  }

  function parseBlockScalar(i, parentIndent, style) {
    const body = [];
    let firstIndent = null;
    while (i < len) {
      const raw = lines[i];
      if (raw.trim() === '') { body.push(''); i++; continue; }
      const ind = indentOf(raw);
      if (ind <= parentIndent) break;
      if (firstIndent === null) firstIndent = ind;
      body.push(raw.slice(firstIndent));
      i++;
    }
    while (body.length && body[body.length - 1] === '') body.pop();
    let text;
    if (style[0] === '>') {
      let out = '', prevBlank = false;
      for (const l of body) {
        if (l === '') { out += '\n'; prevBlank = true; }
        else { if (out !== '' && !prevBlank) out += ' '; out += l.trim(); prevBlank = false; }
      }
      text = out;
    } else {
      text = body.join('\n');
    }
    return [text.trim(), i];
  }

  function parseValue(i, indent) {
    i = skipNoise(i);
    const content = stripComment(lines[i].slice(indent)).trimEnd();
    if (content === '-' || content.startsWith('- ')) return parseSequence(i, indent);
    return parseMapping(i, indent);
  }

  function parseMapping(i, indent) {
    const obj = {};
    for (;;) {
      i = skipNoise(i);
      if (i >= len) break;
      const line = lines[i];
      if (indentOf(line) !== indent) break;
      const content = stripComment(line.slice(indent)).trimEnd();
      if (content === '' ) { i++; continue; }
      if (content === '-' || content.startsWith('- ')) break;
      const { key, val, hasColon } = splitKeyValue(content);
      if (!hasColon) { i++; continue; } // malformed line; skip rather than guess
      i++;
      const rest = val.trim();
      if (rest === '') {
        const j = skipNoise(i);
        if (j < len && indentOf(lines[j]) > indent) {
          const [child, next] = parseValue(j, indentOf(lines[j]));
          obj[key] = child; i = next;
        } else { obj[key] = null; i = j; }
      } else if (isBlockScalarIndicator(rest)) {
        const [text, next] = parseBlockScalar(i, indent, rest);
        obj[key] = text; i = next;
      } else {
        obj[key] = parseScalar(rest);
      }
    }
    return [obj, i];
  }

  function parseSequence(i, indent) {
    const arr = [];
    for (;;) {
      i = skipNoise(i);
      if (i >= len) break;
      const line = lines[i];
      if (indentOf(line) !== indent) break;
      const content = stripComment(line.slice(indent)).trimEnd();
      if (!(content === '-' || content.startsWith('- '))) break;
      const rest0 = content === '-' ? '' : content.slice(2);
      const itemCol = indent + (content.length - rest0.length);
      i++;
      const rest = rest0.trim();
      if (rest === '') {
        const j = skipNoise(i);
        if (j < len && indentOf(lines[j]) > indent) {
          const [val, next] = parseValue(j, indentOf(lines[j]));
          arr.push(val); i = next;
        } else { arr.push(null); i = j; }
        continue;
      }
      const { key, val, hasColon } = splitKeyValue(rest);
      if (!hasColon) { arr.push(parseScalar(rest)); continue; }

      // A "- key: value" item is a one-or-more-key map; subsequent lines at
      // the same column as this item's first key continue the same map.
      const obj = {};
      const v0 = val.trim();
      if (v0 === '') {
        const j = skipNoise(i);
        if (j < len && indentOf(lines[j]) > itemCol) {
          const [child, next] = parseValue(j, indentOf(lines[j]));
          obj[key] = child; i = next;
        } else { obj[key] = null; i = j; }
      } else if (isBlockScalarIndicator(v0)) {
        const [text, next] = parseBlockScalar(i, itemCol, v0);
        obj[key] = text; i = next;
      } else {
        obj[key] = parseScalar(v0);
      }
      for (;;) {
        i = skipNoise(i);
        if (i >= len || indentOf(lines[i]) !== itemCol) break;
        const c2 = stripComment(lines[i].slice(itemCol)).trimEnd();
        if (c2 === '-' || c2.startsWith('- ')) break;
        const kv2 = splitKeyValue(c2);
        if (!kv2.hasColon) break;
        i++;
        const v2 = kv2.val.trim();
        if (v2 === '') {
          const j = skipNoise(i);
          if (j < len && indentOf(lines[j]) > itemCol) {
            const [child, next] = parseValue(j, indentOf(lines[j]));
            obj[kv2.key] = child; i = next;
          } else { obj[kv2.key] = null; i = j; }
        } else if (isBlockScalarIndicator(v2)) {
          const [text, next] = parseBlockScalar(i, itemCol, v2);
          obj[kv2.key] = text; i = next;
        } else {
          obj[kv2.key] = parseScalar(v2);
        }
      }
      arr.push(obj);
    }
    return [arr, i];
  }

  return { skipNoise, parseValue };
}

function resolveYaml(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const p = makeParser(lines);
  const start = p.skipNoise(0);
  if (start >= lines.length) return {};
  const [value] = p.parseValue(start, indentOf(lines[start]));
  return value;
}

module.exports = { resolveYaml };
