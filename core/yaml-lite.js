/**
 * Zero-dependency YAML subset parser / emitter for `devloop.yml`.
 * ---------------------------------------------------------------------------
 * Why a subset: the plugin must run on a machine with nothing but Node, and
 * `devloop.yml` is the only file in the system that a human hand-edits and a
 * tool parses. A wrong parse there silently changes what every tool does, so
 * the parser is **strict**: anything outside the subset is an error with a
 * line number, never a best-effort guess.
 *
 * Supported:
 *   - block maps (`key: value`, `key:` + indented block) and block sequences
 *     (`- item`, `- key: value` with the remaining keys indented under it)
 *   - a sequence at the same indentation as its parent key
 *   - flow collections on one line: `[a, b]`, `{ k: v }`, `{}`, `[]`
 *   - scalars: plain, single-quoted (`''` is a literal quote), double-quoted
 *     (JSON escapes), integers / floats, `true` / `false`, `null` / `~`
 *   - `#` comments (line start or after whitespace, outside quotes)
 *   - a single leading `---`
 *
 * Not supported (each raises `YamlError` with the line number):
 *   tabs in indentation, block scalars (`|` / `>`), anchors / aliases / tags,
 *   multi-document streams, merge keys, complex keys.
 *
 * `stringifyYaml` is the inverse for JSON-shaped values, so a contract written
 * by a script round-trips: `parseYaml(stringifyYaml(v))` deep-equals `v`.
 */

export class YamlError extends Error {
  constructor(message, line) {
    super(line ? `${message}（第 ${line} 行）` : message);
    this.name = 'YamlError';
    this.line = line;
  }
}

const UNSUPPORTED_PREFIX = [
  ['|', '不支持块标量（|）'],
  ['>', '不支持块标量（>）'],
  ['&', '不支持锚点（&）'],
  ['*', '不支持别名（*）'],
  ['!', '不支持标签（!）'],
  ['%', '不支持指令（%）'],
  ['?', '不支持复杂键（?）'],
];

/**
 * Walk a line, calling `visit(ch, i)` for every character **outside** quotes.
 * `visit` may return `false` to stop; the index that stopped it is returned
 * (`-1` when it ran to the end). Quote handling is shared by every scanner so
 * `''` inside a single-quoted scalar and `\"` inside a double-quoted one can
 * never flip the state in the middle of a string.
 */
function walkOutsideQuotes(s, visit) {
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && s[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (visit(ch, i) === false) return i;
  }
  return -1;
}

function findCommentStart(line) {
  return walkOutsideQuotes(line, (ch, i) => !(ch === '#' && (i === 0 || /\s/.test(line[i - 1]))));
}

/** Split a flow collection body on top-level commas (quotes and nesting aware). */
function splitFlow(body, line) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const stop = walkOutsideQuotes(body, (ch, i) => {
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    return true;
  });
  if (stop !== -1) throw new YamlError('引号没有闭合', line);
  if (depth !== 0) throw new YamlError('流式集合的括号没有配平', line);
  const tail = body.slice(start);
  if (tail.trim() || parts.length) parts.push(tail);
  return parts.map((p) => p.trim());
}

function closingIndex(s, open, close, line) {
  let depth = 0;
  const stop = walkOutsideQuotes(s, (ch) => {
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return false;
    }
    return true;
  });
  // 括号「找不到」十有八九是里面有个没闭合的引号把收尾括号吃进了字符串 —— 报真正的原因。
  if (stop === -1) throw new YamlError(hasUnterminatedQuote(s) ? '引号没有闭合' : `流式集合缺少 ${close}`, line);
  return stop;
}

/** 扫到行尾时是否还停在引号里。 */
function hasUnterminatedQuote(s) {
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && s[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== '';
}

function closingQuoteIndex(s, quote, line) {
  for (let i = 1; i < s.length; i += 1) {
    const ch = s[i];
    if (quote === '"' && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch !== quote) continue;
    if (quote === "'" && s[i + 1] === "'") {
      i += 1;
      continue;
    }
    return i;
  }
  throw new YamlError('引号没有闭合', line);
}

function parseFlowSeq(s, line) {
  const end = closingIndex(s, '[', ']', line);
  const rest = s.slice(end + 1).trim();
  if (rest) throw new YamlError(`流式序列后面还有内容：${rest}`, line);
  const body = s.slice(1, end);
  if (!body.trim()) return [];
  return splitFlow(body, line).map((part) => parseScalar(part, line));
}

function parseFlowMap(s, line) {
  const end = closingIndex(s, '{', '}', line);
  const rest = s.slice(end + 1).trim();
  if (rest) throw new YamlError(`流式映射后面还有内容：${rest}`, line);
  const body = s.slice(1, end);
  const out = {};
  if (!body.trim()) return out;
  for (const part of splitFlow(body, line)) {
    const m = splitKey(part, line);
    if (!m) throw new YamlError(`流式映射里不是 key: value：${part}`, line);
    if (Object.prototype.hasOwnProperty.call(out, m.key)) throw new YamlError(`重复的键：${m.key}`, line);
    out[m.key] = parseScalar(m.value, line);
  }
  return out;
}

function parseScalar(raw, line) {
  const s = String(raw ?? '').trim();
  if (s === '') return null;
  for (const [prefix, message] of UNSUPPORTED_PREFIX) {
    if (s.startsWith(prefix)) throw new YamlError(`${message}：${s.slice(0, 24)}`, line);
  }
  if (s[0] === '"') {
    const end = closingQuoteIndex(s, '"', line);
    if (end !== s.length - 1) throw new YamlError(`双引号标量后面还有内容：${s.slice(end + 1).trim()}`, line);
    try {
      return JSON.parse(s);
    } catch {
      throw new YamlError(`双引号标量的转义不合法：${s}`, line);
    }
  }
  if (s[0] === "'") {
    const end = closingQuoteIndex(s, "'", line);
    if (end !== s.length - 1) throw new YamlError(`单引号标量后面还有内容：${s.slice(end + 1).trim()}`, line);
    return s.slice(1, end).replace(/''/g, "'");
  }
  if (s[0] === '[') return parseFlowSeq(s, line);
  if (s[0] === '{') return parseFlowMap(s, line);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/** `key: value` → { key, value } (value is the raw remainder, '' when absent). */
function splitKey(text, line) {
  const at = walkOutsideQuotes(text, (ch, i) => !(ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))));
  if (at === -1) return null;
  const rawKey = text.slice(0, at).trim();
  if (!rawKey) throw new YamlError('键为空', line);
  const parsedKey = parseScalar(rawKey, line);
  return { key: typeof parsedKey === 'string' ? parsedKey : rawKey, value: text.slice(at + 1).trim() };
}

function isSeqItem(trimmed) {
  return trimmed === '-' || trimmed.startsWith('- ');
}

/**
 * Parse a YAML subset document. Returns `null` for an empty document.
 * Throws `YamlError` (message includes the 1-based line number) on anything
 * outside the supported subset.
 */
export function parseYaml(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = [];
  let sawContent = false;
  raw.split(/\r?\n/).forEach((rawLine, i) => {
    const line = i + 1;
    if (/\t/.test(rawLine.slice(0, rawLine.length - rawLine.trimStart().length))) {
      throw new YamlError('缩进里不能有 Tab', line);
    }
    const cut = findCommentStart(rawLine);
    const cleaned = (cut === -1 ? rawLine : rawLine.slice(0, cut)).replace(/\s+$/, '');
    const trimmed = cleaned.trim();
    if (!trimmed) return;
    if (trimmed === '---') {
      if (sawContent) throw new YamlError('不支持多文档（---）', line);
      return;
    }
    if (trimmed === '...') throw new YamlError('不支持文档结束符（...）', line);
    // 指令行（%YAML / %TAG）单独拦：它不是 key: value，落到映射解析器只会得到一句「既不是键值也不是序列项」。
    if (trimmed.startsWith('%')) throw new YamlError(`不支持指令（%）：${trimmed.slice(0, 24)}`, line);
    // 复杂键（`? key` 换行后 `: value`）同理：整行以 `?` + 空白打头，不是 key: value。
    if (trimmed === '?' || (trimmed.startsWith('?') && /\s/.test(trimmed[1]))) {
      throw new YamlError(`不支持复杂键（?）：${trimmed.slice(0, 24)}`, line);
    }
    sawContent = true;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ line, indent, trimmed: trimmed.trimStart() });
  });

  let idx = 0;

  function parseBlock(indent) {
    if (idx >= lines.length) return null;
    return isSeqItem(lines[idx].trimmed) ? parseSeq(lines[idx].indent) : parseMap(indent);
  }

  function parseSeq(seqIndent) {
    const arr = [];
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < seqIndent) break;
      // 序列与它的键同缩进（`key:` 换行后 `- item` 顶格）时，下一个同缩进的非序列行属于父映射，序列到此结束。
      if (cur.indent === seqIndent && !isSeqItem(cur.trimmed)) break;
      if (cur.indent > seqIndent || !isSeqItem(cur.trimmed)) {
        throw new YamlError('序列项的缩进不一致', cur.line);
      }
      const afterDash = cur.trimmed === '-' ? '' : cur.trimmed.slice(2);
      const rest = afterDash.trim();
      const itemIndent = seqIndent + 2 + (afterDash.length - afterDash.trimStart().length);
      idx += 1;
      if (!rest) {
        arr.push(idx < lines.length && lines[idx].indent > seqIndent ? parseBlock(lines[idx].indent) : null);
        continue;
      }
      if (isSeqItem(rest)) throw new YamlError('不支持行内嵌套序列（- - …）', cur.line);
      const kv = splitKey(rest, cur.line);
      if (!kv) {
        arr.push(parseScalar(rest, cur.line));
        continue;
      }
      const obj = {};
      assignKey(obj, kv, cur, seqIndent);
      // 其余键接在同一个对象上（而不是 Object.assign 合并），这样 `- id: 1` 后再写一遍 id 会被当成重复键。
      if (idx < lines.length && lines[idx].indent >= itemIndent && !isSeqItem(lines[idx].trimmed)) {
        parseMap(itemIndent, obj);
      }
      arr.push(obj);
    }
    return arr;
  }

  function assignKey(obj, kv, cur, parentIndent) {
    if (Object.prototype.hasOwnProperty.call(obj, kv.key)) {
      throw new YamlError(`重复的键：${kv.key}`, cur.line);
    }
    if (kv.value) {
      obj[kv.key] = parseScalar(kv.value, cur.line);
      return;
    }
    const next = lines[idx];
    if (next && next.indent > cur.indent) {
      obj[kv.key] = parseBlock(next.indent);
    } else if (next && next.indent === cur.indent && isSeqItem(next.trimmed) && parentIndent === cur.indent) {
      // 序列与它的键同缩进（合法的 YAML 写法）。
      obj[kv.key] = parseSeq(next.indent);
    } else {
      obj[kv.key] = null;
    }
  }

  function parseMap(mapIndent, into = {}) {
    const obj = into;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) throw new YamlError('映射里的缩进不一致', cur.line);
      if (isSeqItem(cur.trimmed)) break;
      const kv = splitKey(cur.trimmed, cur.line);
      if (!kv) throw new YamlError(`这一行既不是 key: value 也不是序列项：${cur.trimmed}`, cur.line);
      idx += 1;
      assignKey(obj, kv, cur, mapIndent);
    }
    return obj;
  }

  if (!lines.length) return null;
  const value = parseBlock(lines[0].indent);
  if (idx < lines.length) {
    throw new YamlError('缩进结构没有闭合（上一层的块没有结束）', lines[idx].line);
  }
  return value;
}

// 裸标量（不加引号）只在「本解析器与标准 YAML 解析器都读回同一个字符串」时才用：
//   - 首字符必须是字母 / 下划线 / 汉字 —— YAML 的指示符（- ? : , [ ] { } # & * ! | > % @ ` " '）
//     与空白都不能打头；数字、正负号、小数点打头的一律加引号（见 NUMBERISH）；
//   - 里面不许出现引号：本解析器的扫描器按引号配对走，单个引号会把后面的 ` #` / `:` 判错；
//   - `: ` / 行尾的 `:` / 空白后的 `#` 会改变结构；换行、tab、控制字符只能进引号。
const PLAIN_SAFE = /^[A-Za-z_一-鿿][^'"\n\r\t]*$/;
/** 会被读成非字符串的写法：本解析器的 true / false / null / ~，以及 YAML 1.1 的布尔 / 空值别名。 */
const LOOKALIKE = /^(?:true|false|null|~|y|n|yes|no|on|off)$/i;
/** 数字 / 时间戳 / 六十进制 / .inf / .nan：都以数字、正负号或小数点打头。 */
const NUMBERISH = /^[-+.0-9]/;

function needsQuotes(s) {
  if (s === '') return true;
  if (s !== s.trim()) return true;
  if (LOOKALIKE.test(s) || NUMBERISH.test(s)) return true;
  if (/[\n\r\t]/.test(s)) return true;
  if (/[\0-\x1f\x7f]/.test(s)) return true;
  if (/^[-?:,[\]{}#&*!|>%@`"' ]/.test(s)) return true;
  if (/: |\s#|:$/.test(s)) return true;
  return !PLAIN_SAFE.test(s);
}

function quoteScalar(s) {
  if (!/[\n\r\t\0-\x1f\x7f]/.test(s) && (s.includes("'") || s.includes('\\')) && !s.includes('"')) {
    return JSON.stringify(s);
  }
  if (!/[\n\r\t\0-\x1f\x7f]/.test(s) && !s.includes("'")) return `'${s}'`;
  return JSON.stringify(s);
}

function scalarToYaml(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return needsQuotes(s) ? quoteScalar(s) : s;
}

function isScalar(v) {
  return v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function emit(value, indent, out) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) {
      out[out.length - 1] += ' []';
      return;
    }
    for (const item of value) {
      if (isScalar(item)) {
        out.push(`${pad}- ${scalarToYaml(item)}`);
        continue;
      }
      if (Array.isArray(item)) {
        if (!item.length) {
          out.push(`${pad}- []`);
          continue;
        }
        out.push(`${pad}-`);
        emit(item, indent + 2, out);
        continue;
      }
      const entries = Object.entries(item);
      if (!entries.length) {
        out.push(`${pad}- {}`);
        continue;
      }
      const nested = [];
      emit(item, indent + 2, nested);
      nested[0] = `${pad}- ${nested[0].slice(indent + 2)}`;
      out.push(...nested);
    }
    return;
  }
  for (const [key, v] of Object.entries(value)) {
    const k = needsQuotes(key) ? quoteScalar(key) : key;
    if (isScalar(v)) {
      out.push(`${pad}${k}: ${scalarToYaml(v)}`);
      continue;
    }
    if (Array.isArray(v)) {
      if (!v.length) {
        out.push(`${pad}${k}: []`);
        continue;
      }
      out.push(`${pad}${k}:`);
      emit(v, indent + 2, out);
      continue;
    }
    if (!Object.keys(v).length) {
      out.push(`${pad}${k}: {}`);
      continue;
    }
    out.push(`${pad}${k}:`);
    emit(v, indent + 2, out);
  }
}

/** Emit a JSON-shaped value as YAML in the subset `parseYaml` accepts. */
export function stringifyYaml(value) {
  if (isScalar(value)) return `${scalarToYaml(value)}\n`;
  if (Array.isArray(value) && !value.length) return '[]\n';
  if (!Array.isArray(value) && !Object.keys(value).length) return '{}\n';
  const out = [];
  emit(value, 0, out);
  return `${out.join('\n')}\n`;
}
