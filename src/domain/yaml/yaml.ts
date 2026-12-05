/**
 * General YAML 1.2 data reader and writer for JSON-compatible values
 * (objects, arrays, strings, numbers, booleans, null).
 */

export type YamlData = string | number | boolean | null | YamlData[] | { [key: string]: YamlData };

export class YamlDataError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
    this.name = 'YamlDataError';
  }
}

const MAX_FLOW_SCALAR_COLLECTION = 120;
const MAX_FLOW_SEQ_IN_RECORD = 160;
const MAX_FLOW_RECORD_WITH_SEQ = 260;

const RESERVED_PLAIN_RE = /^(?:true|false|null|~|yes|no|on|off|y|n|[-+]?\.(?:inf|nan))$/i;
const NUMERIC_PLAIN_RE =
  /^(?:[+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][-+]?\d[\d_]*)?|[+]?0[xXoObB][\da-fA-F_]+|[+]?\d+(?::[0-5]?\d)+(?:\.\d+)?|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}.*)?)$/;
const CORE_NUMBER_RE = /^[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const HEX_INT_RE = /^[-+]?0x[0-9a-fA-F]+$/;
const OCT_INT_RE = /^[-+]?0o[0-7]+$/;

const INDENTS: string[] = [];
function pad(n: number): string {
  let s = INDENTS[n];
  if (s === undefined) {
    s = ' '.repeat(n);
    INDENTS[n] = s;
  }
  return s;
}

function isLeadingIndicatorCode(c: number): boolean {
  // - ? : , [ ] { } # & * ! | > ' " % @ `
  switch (c) {
    case 0x2d:
    case 0x3f:
    case 0x3a:
    case 0x2c:
    case 0x5b:
    case 0x5d:
    case 0x7b:
    case 0x7d:
    case 0x23:
    case 0x26:
    case 0x2a:
    case 0x21:
    case 0x7c:
    case 0x3e:
    case 0x27:
    case 0x22:
    case 0x25:
    case 0x40:
    case 0x60:
      return true;
    default:
      return false;
  }
}

function isUnicodeWs(c: number): boolean {
  return (
    c <= 0x20 ||
    c === 0x85 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function canBePlain(s: string, inFlowOrKey: boolean): boolean {
  const len = s.length;
  if (len === 0) return false;
  const c0 = s.charCodeAt(0);
  const cLast = s.charCodeAt(len - 1);
  if (isUnicodeWs(c0) || isUnicodeWs(cLast)) return false;
  if (isLeadingIndicatorCode(c0)) return false;
  if (c0 === 0x2e && len >= 3 && s.charCodeAt(1) === 0x2e && s.charCodeAt(2) === 0x2e) {
    return false;
  }
  if (len <= 5 && RESERVED_PLAIN_RE.test(s)) return false;
  if ((c0 >= 0x30 && c0 <= 0x39) || c0 === 0x2b || c0 === 0x2e) {
    if (NUMERIC_PLAIN_RE.test(s)) return false;
  }

  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x85 ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0xfeff
    ) {
      return false;
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      return false;
    }
    if (c === 0x3a) {
      if (i + 1 === len) return false;
      const nx = s.charCodeAt(i + 1);
      if (isUnicodeWs(nx)) return false;
      if (
        inFlowOrKey &&
        (nx === 0x2c || nx === 0x5b || nx === 0x5d || nx === 0x7b || nx === 0x7d)
      ) {
        return false;
      }
    } else if (c === 0x23) {
      if (i > 0 && isUnicodeWs(s.charCodeAt(i - 1))) return false;
    } else if (
      inFlowOrKey &&
      (c === 0x2c || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d)
    ) {
      return false;
    }
  }
  return true;
}

function hex4(code: number): string {
  return `\\u${code.toString(16).padStart(4, '0')}`;
}

function quoteDouble(s: string): string {
  const len = s.length;
  let out = '"';
  let last = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    let esc: string | undefined;
    if (c === 0x22) esc = '\\"';
    else if (c === 0x5c) esc = '\\\\';
    else if (c === 0x0a) esc = '\\n';
    else if (c === 0x0d) esc = '\\r';
    else if (c === 0x09) esc = '\\t';
    else if (c === 0x08) esc = '\\b';
    else if (c === 0x0c) esc = '\\f';
    else if (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x85 ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0xfeff
    ) {
      esc = hex4(c);
    } else if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      esc = hex4(c);
    }
    if (esc !== undefined) {
      if (i > last) out += s.slice(last, i);
      out += esc;
      last = i + 1;
    }
  }
  if (last === 0) return `"${s}"`;
  if (last < len) out += s.slice(last);
  return `${out}"`;
}

function canUseBlockLiteral(s: string): boolean {
  const len = s.length;
  let hasNonWs = false;
  let lineHasSpace = false;
  let lineNonSpace = false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0a) {
      if (!lineNonSpace && lineHasSpace) return false;
      lineHasSpace = false;
      lineNonSpace = false;
      continue;
    }
    if (c === 0x20) {
      if (!lineNonSpace) lineHasSpace = true;
      continue;
    }
    if (c === 0x09) {
      if (!lineNonSpace) return false;
      hasNonWs = true;
      continue;
    }
    if (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x85 ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0xfeff
    ) {
      return false;
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const nx = s.charCodeAt(i + 1);
        if (nx >= 0xdc00 && nx <= 0xdfff) {
          hasNonWs = true;
          lineNonSpace = true;
          i++;
          continue;
        }
      }
      return false;
    }
    hasNonWs = true;
    lineNonSpace = true;
  }
  if (!lineNonSpace && lineHasSpace) return false;
  return hasNonWs;
}

function formatBlockLiteral(s: string, contentIndent: number, indentDelta: number): string {
  let chomp = '';
  let body = s;
  if (!s.endsWith('\n')) {
    chomp = '-';
  } else if (s.endsWith('\n\n')) {
    chomp = '+';
    body = s.slice(0, -1);
  } else {
    body = s.slice(0, -1);
  }
  const needsExplicitIndent = s.charCodeAt(0) === 0x20 || s.charCodeAt(0) === 0x0a;
  const header = `|${needsExplicitIndent ? String(indentDelta) : ''}${chomp}`;
  const prefix = pad(contentIndent);
  const rawLines = body.split('\n');
  const out: string[] = [header];
  for (let i = 0; i < rawLines.length; i++) {
    const ln = rawLines[i]!;
    out.push(ln.length > 0 ? `${prefix}${ln}` : '');
  }
  return out.join('\n');
}

function formatNumber(n: number): string {
  if (Number.isNaN(n)) return '.nan';
  if (n === Infinity) return '.inf';
  if (n === -Infinity) return '-.inf';
  if (Object.is(n, -0)) return '-0';
  return String(n);
}

function formatScalarInline(v: string | number | boolean | null, inFlow: boolean): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return formatNumber(v);
  return canBePlain(v, inFlow) ? v : quoteDouble(v);
}

function formatKey(k: string): string {
  return canBePlain(k, true) ? k : quoteDouble(k);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isSingleLineScalar(v: unknown): v is string | number | boolean | null {
  if (v === null || typeof v === 'boolean' || typeof v === 'number') return true;
  if (typeof v === 'string') return !v.includes('\n');
  return false;
}

function tryFormatFlowSeq(arr: readonly unknown[], maxLen: number): string | undefined {
  const n = arr.length;
  if (n === 0) return '[]';
  let len = 2;
  const parts = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const raw = arr[i] === undefined ? null : arr[i];
    if (!isSingleLineScalar(raw)) return undefined;
    const part = formatScalarInline(raw, true);
    len += part.length + (i > 0 ? 2 : 0);
    if (len > maxLen) return undefined;
    parts[i] = part;
  }
  return `[${parts.join(', ')}]`;
}

function tryFormatFlowMap(obj: Record<string, unknown>): string | undefined {
  const keys = Object.keys(obj);
  let count = 0;
  let hasSeq = false;
  let scalarOnlyLen = 4;
  let totalLen = 4;
  const parts: string[] = [];

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = obj[k];
    if (v === undefined) continue;
    const fk = formatKey(k);
    if (isSingleLineScalar(v)) {
      const fv = formatScalarInline(v, true);
      const entry = `${fk}: ${fv}`;
      totalLen += (count > 0 ? 2 : 0) + entry.length;
      if (totalLen > MAX_FLOW_RECORD_WITH_SEQ) return undefined;
      scalarOnlyLen += (scalarOnlyLen > 4 ? 2 : 0) + entry.length;
      if (scalarOnlyLen > MAX_FLOW_SCALAR_COLLECTION) return undefined;
      parts.push(entry);
      count++;
    } else if (Array.isArray(v)) {
      const fv = tryFormatFlowSeq(v, MAX_FLOW_SEQ_IN_RECORD);
      if (fv === undefined) return undefined;
      hasSeq = true;
      const entry = `${fk}: ${fv}`;
      totalLen += (count > 0 ? 2 : 0) + entry.length;
      if (totalLen > MAX_FLOW_RECORD_WITH_SEQ) return undefined;
      parts.push(entry);
      count++;
    } else {
      return undefined;
    }
  }

  if (count === 0) return '{}';
  if (!hasSeq && totalLen > MAX_FLOW_SCALAR_COLLECTION) return undefined;
  return `{ ${parts.join(', ')} }`;
}

/**
 * Serializes a JSON-compatible value as YAML with 2-space indentation, insertion key order,
 * single-line flow collections for compact records/lists (one line per rack in layouts),
 * block literals (`|`) for printable multi-line strings, and trailing newline.
 */
export function stringifyYamlData(value: unknown): string {
  const lines: string[] = [];

  function emitMapEntry(prefix: string, entryIndent: number, k: string, v: unknown): void {
    const fk = formatKey(k);
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      lines.push(`${prefix}${fk}: ${formatScalarInline(v, false)}`);
      return;
    }
    if (typeof v === 'string') {
      if (v.includes('\n') && canUseBlockLiteral(v)) {
        lines.push(`${prefix}${fk}: ${formatBlockLiteral(v, entryIndent + 2, 2)}`);
      } else {
        lines.push(`${prefix}${fk}: ${canBePlain(v, false) ? v : quoteDouble(v)}`);
      }
      return;
    }
    if (Array.isArray(v)) {
      const flow = tryFormatFlowSeq(v, MAX_FLOW_SCALAR_COLLECTION);
      if (flow !== undefined) {
        lines.push(`${prefix}${fk}: ${flow}`);
      } else {
        lines.push(`${prefix}${fk}:`);
        emitSeq(v, entryIndent + 2);
      }
      return;
    }
    if (isPlainRecord(v)) {
      const flow = tryFormatFlowMap(v);
      if (flow !== undefined) {
        lines.push(`${prefix}${fk}: ${flow}`);
      } else {
        lines.push(`${prefix}${fk}:`);
        emitMap(v, entryIndent + 2);
      }
      return;
    }
    throw new TypeError(`Unsupported YAML data value: ${typeof v}`);
  }

  function emitMap(obj: Record<string, unknown>, indent: number): void {
    const p = pad(indent);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const v = obj[k];
      if (v === undefined) continue;
      emitMapEntry(p, indent, k, v);
    }
  }

  function emitSeq(arr: readonly unknown[], indent: number): void {
    const p = pad(indent);
    const dashPrefix = `${p}- `;
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i] === undefined ? null : arr[i];
      if (el === null || typeof el === 'boolean' || typeof el === 'number') {
        lines.push(`${dashPrefix}${formatScalarInline(el, false)}`);
      } else if (typeof el === 'string') {
        if (el.includes('\n') && canUseBlockLiteral(el)) {
          lines.push(`${dashPrefix}${formatBlockLiteral(el, indent + 2, 2)}`);
        } else {
          lines.push(`${dashPrefix}${canBePlain(el, false) ? el : quoteDouble(el)}`);
        }
      } else if (Array.isArray(el)) {
        const flow = tryFormatFlowSeq(el, MAX_FLOW_SCALAR_COLLECTION);
        if (flow !== undefined) {
          lines.push(`${dashPrefix}${flow}`);
        } else {
          lines.push(`${p}-`);
          emitSeq(el, indent + 2);
        }
      } else if (isPlainRecord(el)) {
        const flow = tryFormatFlowMap(el);
        if (flow !== undefined) {
          lines.push(`${dashPrefix}${flow}`);
        } else {
          const keys = Object.keys(el);
          let firstIdx = -1;
          for (let j = 0; j < keys.length; j++) {
            if (el[keys[j]!] !== undefined) {
              firstIdx = j;
              break;
            }
          }
          if (firstIdx < 0) {
            lines.push(`${dashPrefix}{}`);
          } else {
            const childIndent = indent + 2;
            const childPad = pad(childIndent);
            emitMapEntry(dashPrefix, childIndent, keys[firstIdx]!, el[keys[firstIdx]!]);
            for (let j = firstIdx + 1; j < keys.length; j++) {
              const k = keys[j]!;
              const v = el[k];
              if (v === undefined) continue;
              emitMapEntry(childPad, childIndent, k, v);
            }
          }
        }
      } else {
        throw new TypeError(`Unsupported YAML data value: ${typeof el}`);
      }
    }
  }

  const root = value === undefined ? null : value;
  if (root === null || typeof root === 'boolean' || typeof root === 'number') {
    return `${formatScalarInline(root, false)}\n`;
  }
  if (typeof root === 'string') {
    if (root.includes('\n') && canUseBlockLiteral(root)) {
      return `${formatBlockLiteral(root, 2, 2)}\n`;
    }
    return `${canBePlain(root, false) ? root : quoteDouble(root)}\n`;
  }
  if (Array.isArray(root)) {
    const flow = tryFormatFlowSeq(root, MAX_FLOW_SCALAR_COLLECTION);
    if (flow !== undefined) return `${flow}\n`;
    emitSeq(root, 0);
    return `${lines.join('\n')}\n`;
  }
  if (isPlainRecord(root)) {
    const flow = tryFormatFlowMap(root);
    if (flow !== undefined) return `${flow}\n`;
    emitMap(root, 0);
    return `${lines.join('\n')}\n`;
  }
  throw new TypeError(`Unsupported YAML data value: ${typeof root}`);
}

function setOwnProp(obj: { [key: string]: YamlData }, key: string, value: YamlData): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function resolvePlainScalar(s: string, line: number): YamlData {
  const len = s.length;
  if (len === 0) return null;
  const c0 = s.charCodeAt(0);
  if (
    c0 === 0x26 ||
    c0 === 0x2a ||
    c0 === 0x21 ||
    c0 === 0x25 ||
    c0 === 0x40 ||
    c0 === 0x60
  ) {
    throw new YamlDataError(`unsupported indicator "${s[0]}"`, line);
  }
  if (len === 1 && c0 === 0x7e) return null;
  if (len <= 5) {
    if (s === 'true' || s === 'True' || s === 'TRUE') return true;
    if (s === 'false' || s === 'False' || s === 'FALSE') return false;
    if (s === 'null' || s === 'Null' || s === 'NULL') return null;
    const lower = s.toLowerCase();
    if (lower === '.nan') return NaN;
    if (lower === '.inf' || lower === '+.inf') return Infinity;
    if (lower === '-.inf') return -Infinity;
  }
  if ((c0 >= 0x30 && c0 <= 0x39) || c0 === 0x2d || c0 === 0x2b || c0 === 0x2e) {
    if (CORE_NUMBER_RE.test(s)) return Number(s);
    if (HEX_INT_RE.test(s)) {
      const neg = c0 === 0x2d;
      const start = c0 === 0x2d || c0 === 0x2b ? 3 : 2;
      const parsed = Number.parseInt(s.slice(start), 16);
      return neg ? -parsed : parsed;
    }
    if (OCT_INT_RE.test(s)) {
      const neg = c0 === 0x2d;
      const start = c0 === 0x2d || c0 === 0x2b ? 3 : 2;
      const parsed = Number.parseInt(s.slice(start), 8);
      return neg ? -parsed : parsed;
    }
  }
  return s;
}

/**
 * Parses a YAML 1.2 data document into JSON-compatible values.
 * Throws `YamlDataError` carrying a 1-based `line` number on syntax or indentation errors.
 */
export function parseYamlData(text: string): YamlData {
  const len = text.length;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  let docEnded = false;

  function consumeLineBreak(): void {
    const c = text.charCodeAt(pos);
    if (c === 0x0d) {
      pos++;
      if (pos < len && text.charCodeAt(pos) === 0x0a) pos++;
      line++;
    } else if (c === 0x0a) {
      pos++;
      line++;
    }
  }

  function skipToEol(): void {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x0a || c === 0x0d) break;
      pos++;
    }
  }

  function skipHorizontalAndComment(): void {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09) {
        pos++;
      } else if (c === 0x23) {
        skipToEol();
        break;
      } else {
        break;
      }
    }
  }

  function expectEndOfLine(): void {
    let sawWs = false;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09) {
        sawWs = true;
        pos++;
      } else if (c === 0x23 && sawWs) {
        skipToEol();
        break;
      } else if (c === 0x0a || c === 0x0d) {
        break;
      } else {
        throw new YamlDataError(`unexpected trailing content "${text.slice(pos, pos + 16)}"`, line);
      }
    }
    if (pos < len) consumeLineBreak();
  }

  let lineIndent = -1;
  let lineContentReady = false;

  function peekContentIndent(allowDocStart: boolean): number {
    if (lineContentReady) return lineIndent;
    while (pos < len) {
      let i = pos;
      while (i < len && text.charCodeAt(i) === 0x20) i++;
      if (i >= len) {
        pos = i;
        lineIndent = -1;
        lineContentReady = true;
        return -1;
      }
      const c = text.charCodeAt(i);
      if (c === 0x0a || c === 0x0d) {
        pos = i;
        consumeLineBreak();
        continue;
      }
      if (c === 0x23) {
        pos = i;
        skipToEol();
        if (pos < len) consumeLineBreak();
        continue;
      }
      if (c === 0x09) {
        let j = i + 1;
        while (j < len && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09)) j++;
        if (j >= len || text.charCodeAt(j) === 0x0a || text.charCodeAt(j) === 0x0d) {
          pos = j;
          if (pos < len) consumeLineBreak();
          continue;
        }
        if (text.charCodeAt(j) === 0x23) {
          pos = j;
          skipToEol();
          if (pos < len) consumeLineBreak();
          continue;
        }
        throw new YamlDataError('tabs are not allowed for indentation', line);
      }

      const indent = i - pos;
      if (indent === 0) {
        if (
          c === 0x2d &&
          text.charCodeAt(i + 1) === 0x2d &&
          text.charCodeAt(i + 2) === 0x2d &&
          (i + 3 >= len ||
            text.charCodeAt(i + 3) === 0x20 ||
            text.charCodeAt(i + 3) === 0x09 ||
            text.charCodeAt(i + 3) === 0x0a ||
            text.charCodeAt(i + 3) === 0x0d)
        ) {
          if (!allowDocStart || docEnded) {
            throw new YamlDataError('multiple documents are not supported', line);
          }
          allowDocStart = false;
          pos = i + 3;
          skipHorizontalAndComment();
          if (pos >= len || text.charCodeAt(pos) === 0x0a || text.charCodeAt(pos) === 0x0d) {
            if (pos < len) consumeLineBreak();
            continue;
          }
          lineIndent = 0;
          lineContentReady = true;
          return 0;
        }
        if (
          c === 0x2e &&
          text.charCodeAt(i + 1) === 0x2e &&
          text.charCodeAt(i + 2) === 0x2e &&
          (i + 3 >= len ||
            text.charCodeAt(i + 3) === 0x20 ||
            text.charCodeAt(i + 3) === 0x09 ||
            text.charCodeAt(i + 3) === 0x0a ||
            text.charCodeAt(i + 3) === 0x0d)
        ) {
          pos = i + 3;
          expectEndOfLine();
          docEnded = true;
          continue;
        }
      }

      if (docEnded) {
        throw new YamlDataError('unexpected content after document end', line);
      }

      pos = i;
      lineIndent = indent;
      lineContentReady = true;
      return indent;
    }
    lineIndent = -1;
    lineContentReady = true;
    return -1;
  }

  function parseDoubleQuoted(): string {
    const startLine = line;
    pos++;
    let i = pos;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        const s = text.slice(pos, i);
        pos = i + 1;
        return s;
      }
      if (c === 0x5c || c === 0x0a || c === 0x0d) break;
      i++;
    }
    if (i >= len) throw new YamlDataError('unterminated double-quoted string', startLine);

    let out = text.slice(pos, i);
    pos = i;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        pos++;
        return out;
      }
      if (c === 0x5c) {
        pos++;
        if (pos >= len) throw new YamlDataError('unterminated double-quoted string', startLine);
        const e = text.charCodeAt(pos);
        if (e === 0x0a || e === 0x0d) {
          consumeLineBreak();
          while (pos < len && (text.charCodeAt(pos) === 0x20 || text.charCodeAt(pos) === 0x09)) {
            pos++;
          }
          continue;
        }
        pos++;
        switch (e) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x30: out += '\0'; break;
          case 0x61: out += '\x07'; break;
          case 0x62: out += '\b'; break;
          case 0x74:
          case 0x09: out += '\t'; break;
          case 0x6e: out += '\n'; break;
          case 0x76: out += '\v'; break;
          case 0x66: out += '\f'; break;
          case 0x72: out += '\r'; break;
          case 0x65: out += '\x1b'; break;
          case 0x20: out += ' '; break;
          case 0x4e: out += '\u0085'; break;
          case 0x5f: out += '\u00a0'; break;
          case 0x4c: out += '\u2028'; break;
          case 0x50: out += '\u2029'; break;
          case 0x78: {
            const hex = text.slice(pos, pos + 2);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
              throw new YamlDataError('invalid \\x escape sequence', line);
            }
            pos += 2;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          case 0x75: {
            const hex = text.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new YamlDataError('invalid \\u escape sequence', line);
            }
            pos += 4;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          case 0x55: {
            const hex = text.slice(pos, pos + 8);
            if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
              throw new YamlDataError('invalid \\U escape sequence', line);
            }
            pos += 8;
            const cp = Number.parseInt(hex, 16);
            if (cp > 0x10ffff) {
              throw new YamlDataError('Unicode code point out of range', line);
            }
            out += String.fromCodePoint(cp);
            break;
          }
          default:
            throw new YamlDataError(`invalid escape sequence "\\${String.fromCharCode(e)}"`, line);
        }
        continue;
      }
      if (c === 0x0a || c === 0x0d) {
        out = out.replace(/[ \t]+$/, '');
        let breaks = 0;
        while (pos < len && (text.charCodeAt(pos) === 0x0a || text.charCodeAt(pos) === 0x0d)) {
          consumeLineBreak();
          breaks++;
          while (pos < len && (text.charCodeAt(pos) === 0x20 || text.charCodeAt(pos) === 0x09)) {
            pos++;
          }
        }
        out += breaks > 1 ? '\n'.repeat(breaks - 1) : ' ';
        continue;
      }
      const chunkStart = pos;
      pos++;
      while (pos < len) {
        const ch = text.charCodeAt(pos);
        if (ch === 0x22 || ch === 0x5c || ch === 0x0a || ch === 0x0d) break;
        pos++;
      }
      out += text.slice(chunkStart, pos);
    }
    throw new YamlDataError('unterminated double-quoted string', startLine);
  }

  function parseSingleQuoted(): string {
    const startLine = line;
    pos++;
    let i = pos;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x27) {
        if (i + 1 < len && text.charCodeAt(i + 1) === 0x27) break;
        const s = text.slice(pos, i);
        pos = i + 1;
        return s;
      }
      if (c === 0x0a || c === 0x0d) break;
      i++;
    }
    if (i >= len) throw new YamlDataError('unterminated single-quoted string', startLine);

    let out = text.slice(pos, i);
    pos = i;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x27) {
        if (pos + 1 < len && text.charCodeAt(pos + 1) === 0x27) {
          out += "'";
          pos += 2;
          continue;
        }
        pos++;
        return out;
      }
      if (c === 0x0a || c === 0x0d) {
        out = out.replace(/[ \t]+$/, '');
        let breaks = 0;
        while (pos < len && (text.charCodeAt(pos) === 0x0a || text.charCodeAt(pos) === 0x0d)) {
          consumeLineBreak();
          breaks++;
          while (pos < len && (text.charCodeAt(pos) === 0x20 || text.charCodeAt(pos) === 0x09)) {
            pos++;
          }
        }
        out += breaks > 1 ? '\n'.repeat(breaks - 1) : ' ';
        continue;
      }
      const chunkStart = pos;
      pos++;
      while (pos < len) {
        const ch = text.charCodeAt(pos);
        if (ch === 0x27 || ch === 0x0a || ch === 0x0d) break;
        pos++;
      }
      out += text.slice(chunkStart, pos);
    }
    throw new YamlDataError('unterminated single-quoted string', startLine);
  }

  function skipFlowWs(): void {
    let afterWs = true;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09) {
        afterWs = true;
        pos++;
      } else if (c === 0x0a || c === 0x0d) {
        consumeLineBreak();
        afterWs = true;
      } else if (c === 0x23 && afterWs) {
        skipToEol();
      } else {
        break;
      }
    }
  }

  function readPlainFlowToken(isKey: boolean): string {
    const start = pos;
    let end = pos;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x2c || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x0a || c === 0x0d) {
        break;
      }
      if (c === 0x23 && pos > start && (text.charCodeAt(pos - 1) === 0x20 || text.charCodeAt(pos - 1) === 0x09)) {
        break;
      }
      if (c === 0x3a) {
        const nx = pos + 1 < len ? text.charCodeAt(pos + 1) : 0x20;
        if (
          nx === 0x20 ||
          nx === 0x09 ||
          nx === 0x0a ||
          nx === 0x0d ||
          nx === 0x2c ||
          nx === 0x5b ||
          nx === 0x5d ||
          nx === 0x7b ||
          nx === 0x7d
        ) {
          if (isKey) break;
          throw new YamlDataError('unexpected ":" in plain flow scalar', line);
        }
      }
      pos++;
      if (c !== 0x20 && c !== 0x09) end = pos;
    }
    return text.slice(start, end);
  }

  function parseFlowKey(): string {
    const keyLine = line;
    const c = text.charCodeAt(pos);
    if (c === 0x22) return parseDoubleQuoted();
    if (c === 0x27) return parseSingleQuoted();
    const raw = readPlainFlowToken(true);
    if (raw.length === 0) throw new YamlDataError('expected mapping key', keyLine);
    const v = resolvePlainScalar(raw, keyLine);
    if (v === null || typeof v === 'object') throw new YamlDataError('invalid mapping key', keyLine);
    return String(v);
  }

  function parseFlowValue(): YamlData {
    skipFlowWs();
    if (pos >= len) throw new YamlDataError('unexpected end of flow collection', line);
    const startLine = line;
    const c = text.charCodeAt(pos);
    if (c === 0x7b) {
      pos++;
      const out: { [key: string]: YamlData } = {};
      skipFlowWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        return out;
      }
      for (;;) {
        skipFlowWs();
        if (pos >= len) throw new YamlDataError('unterminated flow mapping', startLine);
        const keyLine = line;
        const k = parseFlowKey();
        skipFlowWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) {
          throw new YamlDataError(`expected ":" after key "${k}"`, line);
        }
        pos++;
        if (Object.hasOwn(out, k)) {
          throw new YamlDataError(`duplicate key "${k}"`, keyLine);
        }
        skipFlowWs();
        if (pos >= len) throw new YamlDataError('unterminated flow mapping', startLine);
        const vc = text.charCodeAt(pos);
        const val = vc === 0x2c || vc === 0x7d ? null : parseFlowValue();
        setOwnProp(out, k, val);
        skipFlowWs();
        if (pos >= len) throw new YamlDataError('unterminated flow mapping', startLine);
        const sep = text.charCodeAt(pos);
        if (sep === 0x2c) {
          pos++;
          skipFlowWs();
          if (pos < len && text.charCodeAt(pos) === 0x7d) {
            pos++;
            return out;
          }
          continue;
        }
        if (sep === 0x7d) {
          pos++;
          return out;
        }
        throw new YamlDataError('expected "," or "}" in flow mapping', line);
      }
    }
    if (c === 0x5b) {
      pos++;
      const out: YamlData[] = [];
      skipFlowWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        return out;
      }
      for (;;) {
        skipFlowWs();
        if (pos >= len) throw new YamlDataError('unterminated flow sequence', startLine);
        out.push(parseFlowValue());
        skipFlowWs();
        if (pos >= len) throw new YamlDataError('unterminated flow sequence', startLine);
        const sep = text.charCodeAt(pos);
        if (sep === 0x2c) {
          pos++;
          skipFlowWs();
          if (pos < len && text.charCodeAt(pos) === 0x5d) {
            pos++;
            return out;
          }
          continue;
        }
        if (sep === 0x5d) {
          pos++;
          return out;
        }
        throw new YamlDataError('expected "," or "]" in flow sequence', line);
      }
    }
    if (c === 0x22) return parseDoubleQuoted();
    if (c === 0x27) return parseSingleQuoted();
    if (c === 0x7d || c === 0x5d || c === 0x2c) {
      throw new YamlDataError(`unexpected "${String.fromCharCode(c)}"`, line);
    }
    const raw = readPlainFlowToken(false);
    return resolvePlainScalar(raw, startLine);
  }

  function parseBlockScalar(parentIndent: number): string {
    const style = text.charCodeAt(pos);
    pos++;
    let chomp: 'clip' | 'strip' | 'keep' = 'clip';
    let explicitIndent = 0;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if ((c === 0x2d || c === 0x2b) && chomp === 'clip') {
        chomp = c === 0x2d ? 'strip' : 'keep';
        pos++;
      } else if (c >= 0x31 && c <= 0x39 && explicitIndent === 0) {
        explicitIndent = c - 0x30;
        pos++;
      } else {
        break;
      }
    }
    expectEndOfLine();

    const minIndent = parentIndent < 0 ? 1 : parentIndent + 1;
    let contentIndent = explicitIndent > 0 ? (parentIndent < 0 ? explicitIndent : parentIndent + explicitIndent) : 0;
    const collected: string[] = [];
    const leadingBlanks: { spaces: number; lineNo: number }[] = [];

    while (pos < len) {
      const curLineNo = line;
      let i = pos;
      while (i < len && text.charCodeAt(i) === 0x20) i++;
      const spaces = i - pos;
      const c = i < len ? text.charCodeAt(i) : -1;
      const isBlankLine = c === -1 || c === 0x0a || c === 0x0d;

      if (isBlankLine) {
        if (c === -1 && spaces === 0) break;
        if (contentIndent === 0) {
          leadingBlanks.push({ spaces, lineNo: curLineNo });
        } else {
          collected.push(spaces > contentIndent ? ' '.repeat(spaces - contentIndent) : '');
        }
        pos = i;
        if (pos < len) consumeLineBreak();
        continue;
      }

      if (spaces === 0 && (text.startsWith('---', pos) || text.startsWith('...', pos))) {
        const nx = pos + 3 < len ? text.charCodeAt(pos + 3) : 0x20;
        if (nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d) break;
      }

      if (contentIndent === 0) {
        if (spaces < minIndent) {
          if (c === 0x09) throw new YamlDataError('tabs are not allowed for indentation', curLineNo);
          break;
        }
        contentIndent = spaces;
        for (let b = 0; b < leadingBlanks.length; b++) {
          if (leadingBlanks[b]!.spaces > contentIndent) {
            throw new YamlDataError(
              'leading blank line has more spaces than block scalar indentation',
              leadingBlanks[b]!.lineNo,
            );
          }
          collected.push('');
        }
        leadingBlanks.length = 0;
      } else if (spaces < contentIndent) {
        if (c === 0x09) throw new YamlDataError('tabs are not allowed for indentation', curLineNo);
        break;
      }

      let lineEnd = i;
      while (lineEnd < len) {
        const ch = text.charCodeAt(lineEnd);
        if (ch === 0x0a || ch === 0x0d) break;
        lineEnd++;
      }
      collected.push(text.slice(pos + contentIndent, lineEnd));
      pos = lineEnd;
      if (pos < len) consumeLineBreak();
    }

    if (contentIndent === 0) {
      for (let b = 0; b < leadingBlanks.length; b++) collected.push('');
    }

    let trailingEmpty = 0;
    while (trailingEmpty < collected.length && collected[collected.length - 1 - trailingEmpty] === '') {
      trailingEmpty++;
    }
    const bodyLines = collected.slice(0, collected.length - trailingEmpty);

    let body: string;
    if (style === 0x7c) {
      body = bodyLines.join('\n');
    } else {
      let acc = '';
      for (let idx = 0; idx < bodyLines.length; idx++) {
        const ln = bodyLines[idx]!;
        const moreIndented = ln.startsWith(' ') || ln.startsWith('\t');
        if (idx === 0) {
          acc = ln;
        } else if (ln === '') {
          acc += '\n';
        } else {
          const prev = bodyLines[idx - 1]!;
          const prevMore = prev.startsWith(' ') || prev.startsWith('\t');
          if (prev === '') {
            acc += prevMore || moreIndented ? `\n${ln}` : ln;
          } else if (moreIndented || prevMore) {
            acc += `\n${ln}`;
          } else {
            acc += ` ${ln}`;
          }
        }
      }
      body = acc;
    }

    if (bodyLines.length === 0) {
      return chomp === 'keep' ? '\n'.repeat(trailingEmpty) : '';
    }
    if (chomp === 'strip') return body;
    if (chomp === 'keep') return `${body}\n${'\n'.repeat(trailingEmpty)}`;
    return `${body}\n`;
  }

  function isDashAtPos(): boolean {
    if (pos >= len || text.charCodeAt(pos) !== 0x2d) return false;
    if (pos + 1 >= len) return true;
    const nx = text.charCodeAt(pos + 1);
    if (nx === 0x09) throw new YamlDataError('tabs are not allowed for indentation', line);
    return nx === 0x20 || nx === 0x0a || nx === 0x0d;
  }

  function hasMappingColonOnLine(): boolean {
    let i = pos;
    const c0 = i < len ? text.charCodeAt(i) : -1;
    if (c0 === 0x7b || c0 === 0x5b) return false;
    if (c0 === 0x22) {
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 0x5c) {
          i += 2;
          continue;
        }
        if (c === 0x22) {
          i++;
          break;
        }
        if (c === 0x0a || c === 0x0d) return false;
        i++;
      }
      while (i < len && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
      if (i < len && text.charCodeAt(i) === 0x3a) {
        const nx = i + 1 < len ? text.charCodeAt(i + 1) : 0x20;
        return nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d;
      }
      return false;
    }
    if (c0 === 0x27) {
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 0x27) {
          if (i + 1 < len && text.charCodeAt(i + 1) === 0x27) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (c === 0x0a || c === 0x0d) return false;
        i++;
      }
      while (i < len && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
      if (i < len && text.charCodeAt(i) === 0x3a) {
        const nx = i + 1 < len ? text.charCodeAt(i + 1) : 0x20;
        return nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d;
      }
      return false;
    }
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x0a || c === 0x0d) return false;
      if (c === 0x23 && i > pos && (text.charCodeAt(i - 1) === 0x20 || text.charCodeAt(i - 1) === 0x09)) {
        return false;
      }
      if (c === 0x3a) {
        const nx = i + 1 < len ? text.charCodeAt(i + 1) : 0x20;
        if (nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d) return true;
      }
      i++;
    }
    return false;
  }

  function parseBlockMapKey(): string {
    const keyLine = line;
    const c0 = text.charCodeAt(pos);
    if (c0 === 0x22) {
      const key = parseDoubleQuoted();
      while (pos < len && (text.charCodeAt(pos) === 0x20 || text.charCodeAt(pos) === 0x09)) pos++;
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) {
        throw new YamlDataError('expected ":" after quoted key', keyLine);
      }
      pos++;
      return key;
    }
    if (c0 === 0x27) {
      const key = parseSingleQuoted();
      while (pos < len && (text.charCodeAt(pos) === 0x20 || text.charCodeAt(pos) === 0x09)) pos++;
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) {
        throw new YamlDataError('expected ":" after quoted key', keyLine);
      }
      pos++;
      return key;
    }
    const start = pos;
    let end = pos;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x0a || c === 0x0d) {
        throw new YamlDataError('expected ":" in mapping entry', keyLine);
      }
      if (c === 0x3a) {
        const nx = pos + 1 < len ? text.charCodeAt(pos + 1) : 0x20;
        if (nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d) {
          const raw = text.slice(start, end);
          pos++;
          if (raw.length === 0) throw new YamlDataError('empty plain mapping key', keyLine);
          const v = resolvePlainScalar(raw, keyLine);
          if (v === null || typeof v === 'object') throw new YamlDataError('invalid mapping key', keyLine);
          return String(v);
        }
      }
      pos++;
      if (c !== 0x20 && c !== 0x09) end = pos;
    }
    throw new YamlDataError('expected ":" in mapping entry', keyLine);
  }

  function parseInlineLineValue(parentIndent: number): YamlData {
    const valLine = line;
    const c = text.charCodeAt(pos);
    if (c === 0x7b || c === 0x5b) {
      const v = parseFlowValue();
      expectEndOfLine();
      lineContentReady = false;
      const nxIndent = peekContentIndent(false);
      if (nxIndent > parentIndent) {
        throw new YamlDataError('bad indentation', line);
      }
      return v;
    }
    if (c === 0x7c || c === 0x3e) {
      const s = parseBlockScalar(parentIndent);
      lineContentReady = false;
      return s;
    }
    if (c === 0x22) {
      const s = parseDoubleQuoted();
      expectEndOfLine();
      lineContentReady = false;
      const nxIndent = peekContentIndent(false);
      if (nxIndent > parentIndent) {
        throw new YamlDataError('bad indentation', line);
      }
      return s;
    }
    if (c === 0x27) {
      const s = parseSingleQuoted();
      expectEndOfLine();
      lineContentReady = false;
      const nxIndent = peekContentIndent(false);
      if (nxIndent > parentIndent) {
        throw new YamlDataError('bad indentation', line);
      }
      return s;
    }
    const start = pos;
    let end = pos;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x0a || ch === 0x0d) break;
      if (ch === 0x23 && pos > start && (text.charCodeAt(pos - 1) === 0x20 || text.charCodeAt(pos - 1) === 0x09)) {
        skipToEol();
        break;
      }
      if (ch === 0x3a) {
        const nx = pos + 1 < len ? text.charCodeAt(pos + 1) : 0x20;
        if (nx === 0x20 || nx === 0x09 || nx === 0x0a || nx === 0x0d) {
          throw new YamlDataError('unexpected ":" in plain scalar', valLine);
        }
      }
      pos++;
      if (ch !== 0x20 && ch !== 0x09) end = pos;
    }
    if (pos < len) consumeLineBreak();
    lineContentReady = false;
    const nxIndent = peekContentIndent(false);
    if (nxIndent > parentIndent) {
      throw new YamlDataError('bad indentation', line);
    }
    return resolvePlainScalar(text.slice(start, end), valLine);
  }

  function parseValueAfterKey(entryIndent: number): YamlData {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09) pos++;
      else break;
    }
    if (
      pos >= len ||
      text.charCodeAt(pos) === 0x0a ||
      text.charCodeAt(pos) === 0x0d ||
      text.charCodeAt(pos) === 0x23
    ) {
      if (pos < len && text.charCodeAt(pos) === 0x23) skipToEol();
      if (pos < len) consumeLineBreak();
      lineContentReady = false;
      const nxIndent = peekContentIndent(false);
      if (nxIndent > entryIndent) {
        return parseBlock(nxIndent);
      }
      if (nxIndent === entryIndent && isDashAtPos()) {
        return parseSeq(entryIndent, false);
      }
      return null;
    }
    return parseInlineLineValue(entryIndent);
  }

  function parseMap(indent: number, firstOnDash: boolean): { [key: string]: YamlData } {
    const out: { [key: string]: YamlData } = {};
    if (firstOnDash) {
      const k = parseBlockMapKey();
      setOwnProp(out, k, parseValueAfterKey(indent));
    }
    for (;;) {
      const curIndent = peekContentIndent(false);
      if (curIndent !== indent) break;
      if (isDashAtPos()) {
        throw new YamlDataError('unexpected sequence item in mapping', line);
      }
      lineContentReady = false;
      const keyLine = line;
      if (!hasMappingColonOnLine()) {
        throw new YamlDataError(
          `expected "key: value", got "${text.slice(pos, pos + 24).split(/\r?\n/)[0]}"`,
          keyLine,
        );
      }
      const k = parseBlockMapKey();
      if (Object.hasOwn(out, k)) {
        throw new YamlDataError(`duplicate key "${k}"`, keyLine);
      }
      setOwnProp(out, k, parseValueAfterKey(indent));
    }
    const afterIndent = peekContentIndent(false);
    if (afterIndent > indent) {
      throw new YamlDataError('bad indentation', line);
    }
    return out;
  }

  function parseSeqItemAtPos(indent: number): YamlData {
    pos++;
    let spaces = 0;
    while (pos < len && text.charCodeAt(pos) === 0x20) {
      pos++;
      spaces++;
    }
    if (pos < len && text.charCodeAt(pos) === 0x09) {
      let j = pos + 1;
      while (j < len && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09)) j++;
      const cj = j < len ? text.charCodeAt(j) : -1;
      if (cj === -1 || cj === 0x0a || cj === 0x0d || cj === 0x23) {
        pos = j;
      } else {
        throw new YamlDataError('tabs are not allowed for indentation', line);
      }
    }
    if (
      pos >= len ||
      text.charCodeAt(pos) === 0x0a ||
      text.charCodeAt(pos) === 0x0d ||
      text.charCodeAt(pos) === 0x23
    ) {
      if (pos < len && text.charCodeAt(pos) === 0x23) skipToEol();
      if (pos < len) consumeLineBreak();
      lineContentReady = false;
      const nxIndent = peekContentIndent(false);
      if (nxIndent > indent) {
        return parseBlock(nxIndent);
      }
      return null;
    }
    const itemCol = indent + 1 + spaces;
    if (isDashAtPos()) {
      return parseSeq(itemCol, true);
    }
    if (hasMappingColonOnLine()) {
      return parseMap(itemCol, true);
    }
    return parseInlineLineValue(indent);
  }

  function parseSeq(indent: number, firstInlineDash: boolean): YamlData[] {
    const out: YamlData[] = [];
    if (firstInlineDash) {
      out.push(parseSeqItemAtPos(indent));
    }
    for (;;) {
      const curIndent = peekContentIndent(false);
      if (curIndent !== indent) break;
      if (!isDashAtPos()) break;
      lineContentReady = false;
      out.push(parseSeqItemAtPos(indent));
    }
    const afterIndent = peekContentIndent(false);
    if (afterIndent > indent) {
      throw new YamlDataError('bad indentation', line);
    }
    return out;
  }

  function parseBlock(indent: number): YamlData {
    if (isDashAtPos()) return parseSeq(indent, false);
    if (hasMappingColonOnLine()) return parseMap(indent, false);
    lineContentReady = false;
    return parseInlineLineValue(indent);
  }

  const rootIndent = peekContentIndent(true);
  if (rootIndent < 0) return null;
  const result = parseBlock(rootIndent);
  const trailingIndent = peekContentIndent(false);
  if (trailingIndent >= 0) {
    throw new YamlDataError('bad indentation', line);
  }
  return result;
}
