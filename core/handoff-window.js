/**
 * 交接窗口账本（方案 A 的运行时门禁）。
 *
 * 窗口的生命周期：kirara_start(handoff) 布窗 → 期间每一次「越界工具」的完成事件记一笔
 * → kirara_handoff(open) 读账裁决（拒绝 / force 放行并把越界事实写进 brief）→ open 成功即清窗。
 *
 * 2026-12-22 修订：账本从纯内存改为落盘 `<handoffRoot>/window.json`。
 * 原因：纯内存账本在 DSH 热更新 / 重启后静默消失，门禁 fail-open —— 而 docs/handoff.md
 * 一直把它写成硬门禁。落盘后同一次交接即使跨进程也拦得住；6 小时 TTL 防止崩溃遗留的
 * 窗口永远拦住下一次交接。
 *
 * 并发口径：同进程内是单线程的 Map + 整文件原子写；跨进程是「读-改-写」，
 * 两个 DSH 进程同时记账可能丢其中一次的违规记录（不会凭空多记）—— 这是有意的取舍：
 * 账本只做门禁的证据，不做审计日志。
 */

import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { handoffRoot } from './handoff.js';
import { atomicWriteJson, readJsonUtf8 } from './workspace.js';

/** 窗口账本文件名（与 run 目录同级；run 目录都是 `KH-…`，不会撞名）。 */
export const HANDOFF_WINDOW_FILE = 'window.json';

/** 窗口有效期：布窗后 6 小时没人 open 就作废（崩溃遗留的窗口不该拦住下一轮）。 */
export const HANDOFF_WINDOW_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * 窗口内被拦的工具名。命中即记一笔 `{ name, why, n }`。
 *
 * `kirara_build` / `kirara_ui` / `kirara_delegate_dsh` 用 `(?:^|__)` 而不是 `^`：
 * 同一套工具经 MCP 挂载后名字会变成 `mcp__kirara-dev__kirara_build`，
 * 只锚行首会漏掉这种副本。`kirara_docs` / `kirara_profile` / `kirara_start` 不在表里 ——
 * 需求拆分与知识库前置是 open 之前**应该**做的。
 */
export const HANDOFF_BLOCKED = [
  [/(?:^|__)kirara_build$/, '构建与装包（kirara_build）'],
  [/(?:^|__)kirara_ui$/, '设备取证与截图（kirara_ui）'],
  [/(?:^|__)kirara_delegate_dsh$/, '委派无头 DSH 代做（kirara_delegate_dsh）'],
  [/^(?:read|grep|glob|read_image)$/, '读/检索源码'],
  [/^(?:pwsh|bash)$/, '任意 shell（含 gradle / adb）'],
  [/^mcp__android-mcp__/, '设备取证（Android 设备 MCP）'],
  [/^mcp__playwright-mcp__/, '页面取证（浏览器 MCP）'],
  [/^mcp__xcode__/, '构建/设备取证（Xcode MCP）'],
  [/^avalonia_/, '桌面端构建/取证（Avalonia 工具链）'],
];

/** 进程内缓存：`${账本文件}::${窗口 key}` → `{ agentId, armedAt, violations }`。 */
const memory = new Map();
let warned = false;

function windowKey(agent) {
  const id = agent && typeof agent.id === 'string' ? agent.id.trim() : '';
  if (!id) return '(default)';
  return /^[A-Za-z0-9_.-]{1,80}$/.test(id) ? id : `sha-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}

function windowFile(base, opts) {
  return join(handoffRoot(base, opts), HANDOFF_WINDOW_FILE);
}

function cacheKey(file, key) {
  return `${file}::${key}`;
}

function isFresh(entry, now = Date.now()) {
  return Boolean(entry) && Number.isFinite(entry.armedAt) && now - entry.armedAt < HANDOFF_WINDOW_TTL_MS;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const armedAt = Number(raw.armedAt);
  if (!Number.isFinite(armedAt)) return null;
  const violations = Array.isArray(raw.violations)
    ? raw.violations
        .filter((v) => v && typeof v.name === 'string')
        .map((v) => ({ name: v.name, why: String(v.why || ''), n: Number.isFinite(v.n) ? v.n : 1 }))
    : [];
  return {
    ...(typeof raw.agentId === 'string' ? { agentId: raw.agentId } : {}),
    armedAt,
    violations,
  };
}

function loadWindows(file) {
  const data = readJsonUtf8(file, null);
  const windows = data && typeof data === 'object' && data.windows && typeof data.windows === 'object' ? data.windows : {};
  const out = new Map();
  for (const [key, raw] of Object.entries(windows)) {
    const entry = normalizeEntry(raw);
    if (entry && isFresh(entry)) out.set(key, entry);
  }
  return out;
}

function persist(file, key, entry) {
  try {
    const windows = loadWindows(file);
    if (entry) windows.set(key, entry);
    else windows.delete(key);
    atomicWriteJson(file, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      windows: Object.fromEntries(windows),
    });
    return true;
  } catch (error) {
    // 落盘失败不该让整套工具挂不上：退化成「只剩进程内账本」，并只说一次。
    if (!warned) {
      warned = true;
      console.error('[kirara-dev] 交接窗口账本落盘失败（门禁仅在本进程内有效）：', error);
    }
    return false;
  }
}

function readEntry(file, key) {
  const ck = cacheKey(file, key);
  const cached = memory.get(ck);
  if (cached) {
    if (isFresh(cached)) return cached;
    memory.delete(ck);
  }
  const entry = loadWindows(file).get(key) || null;
  if (entry) memory.set(ck, entry);
  return entry;
}

/** 窗口 key：agent.id；没有 agent 时退回共享的 `(default)`。 */
export function handoffWindowKey(agent) {
  return windowKey(agent);
}

/** 布窗（kirara_start 判定走外协分支时调用）。重复布窗即清空违规记录。 */
export function armHandoffWindow(base, opts, agent) {
  const file = windowFile(base, opts);
  const key = windowKey(agent);
  const entry = {
    ...(agent && typeof agent.id === 'string' ? { agentId: agent.id } : {}),
    armedAt: Date.now(),
    violations: [],
  };
  memory.set(cacheKey(file, key), entry);
  persist(file, key, entry);
  return entry;
}

/** 清窗（open 成功之后调用）。 */
export function clearHandoffWindow(base, opts, agent) {
  const file = windowFile(base, opts);
  const key = windowKey(agent);
  memory.delete(cacheKey(file, key));
  persist(file, key, null);
}

/** 读当前窗口的违规记录（open 裁决的输入）。没布窗 / 已过期 → 空数组。 */
export function readHandoffViolations(base, opts, agent) {
  const entry = readEntry(windowFile(base, opts), windowKey(agent));
  return entry ? entry.violations.map((v) => ({ ...v })) : [];
}

/**
 * 记一笔工具完成事件。只在「名字命中被拦表」且「该 agent 有未过期的窗口」时落账。
 * 返回是否记账成功（夹具用）。
 */
export function recordHandoffToolResult(base, opts, exec) {
  const name = String(exec?.name || '');
  const hit = HANDOFF_BLOCKED.find(([re]) => re.test(name));
  if (!hit) return false;
  const file = windowFile(base, opts);
  const key = windowKey(exec?.agent);
  const entry = readEntry(file, key);
  if (!entry) return false;
  const seen = entry.violations.find((x) => x.name === name);
  if (seen) seen.n += 1;
  else entry.violations.push({ name, why: hit[1], n: 1 });
  memory.set(cacheKey(file, key), entry);
  persist(file, key, entry);
  return true;
}

/** 账本文件路径（doctor / 夹具用）。 */
export function handoffWindowFile(base, opts) {
  return windowFile(base, opts);
}
