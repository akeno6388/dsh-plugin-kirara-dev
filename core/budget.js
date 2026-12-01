/**
 * Output budget and text/error extraction helpers shared by DSH and MCP.
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export function tail(text, lines) {
  const all = String(text ?? '').split(/\r?\n/);
  return all.length <= lines ? String(text ?? '') : all.slice(-lines).join('\n');
}

export function clampLine(line, maxChars) {
  const s = String(line);
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}… (+${s.length - maxChars} chars)`;
}

export function budgetLines(lines, budgetChars) {
  const out = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (used + line.length + 1 > budgetChars && out.length > 0) {
      return { lines: out, truncated: true, omitted: lines.length - i };
    }
    out.push(line);
    used += line.length + 1;
  }
  return { lines: out, truncated: false, omitted: 0 };
}

export function clampText(text, budgetChars) {
  const s = String(text);
  if (s.length <= budgetChars) return s;
  return `${s.slice(0, budgetChars)}\n… [输出已被 kirara-dev 截断：共 ${s.length} 字符，仅回传前 ${budgetChars}]`;
}

export function clampTextHard(text, budgetChars, hint = '') {
  const s = String(text);
  if (s.length <= budgetChars) return s;
  const note = `\n… [输出已被 kirara-dev 截断：共 ${s.length} 字符${hint ? `，完整版见 ${hint}` : ''}]`;
  return `${s.slice(0, Math.max(0, budgetChars - note.length))}${note}`;
}

export function extractErrors(text) {
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (
      /error\s+[A-Z]{2,}\d+/i.test(line) ||
      /\berror\b.*:\s*.+/i.test(line) ||
      /^\s*e:\s/.test(line) ||
      /FAILURE: Build failed/i.test(line) ||
      /What went wrong:/i.test(line) ||
      /error MSB\d+/i.test(line) ||
      /Task :.*FAILED/i.test(line) ||
      /^\*\* BUILD FAILED \*\*/.test(line) ||
      /\.(swift|m|mm|h):\d+:\d+:\s*error:/i.test(line) ||
      /^❌/.test(line)
    ) {
      if (!out.includes(line)) out.push(line);
    }
    if (out.length >= 25) break;
  }
  return out;
}

export function extractVerdicts(text, max = 6) {
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!/[✅❌⚠️]/.test(line)) continue;
    if (out.includes(line)) continue;
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

export function asStringList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (value === undefined || value === null || value === '') return [];
  return [String(value).trim()].filter(Boolean);
}

export function findFiles(base, pattern, maxDepth, maxHits) {
  const hits = [];
  const stack = [{ dir: base, depth: 0 }];
  while (stack.length && hits.length < maxHits) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (hits.length >= maxHits) break;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !/^(node_modules|\.git|bin|obj|build|\.gradle|\.idea|\.vs|\.kotlin)$/.test(e.name)) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (pattern.test(e.name)) {
        hits.push(full);
      }
    }
  }
  return hits;
}
