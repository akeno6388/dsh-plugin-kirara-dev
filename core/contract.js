/**
 * `devloop.yml` 合同：工作区根下一份声明式的项目表。
 *
 * 有 `<root>/devloop.yml` 时它是**唯一真值** —— 路由信号、平台能力矩阵、构建命令、
 * 文档清单、验证清单、MCP 用法全部读它；没有时回落到内置的 Kirara 预设
 * （`core/presets/kirara.json`，由 0.5.0 的代码事实冻结而来）。
 *
 * 这个模块只依赖 `yaml-lite.js`（不 import workspace / projects），因此 workspace.js
 * 可以放心地反过来问它「这个目录的合同声明了哪些仓库」，不会绕成循环依赖。
 *
 * 正则的写法：字段名 `re` 的字符串一律编译成 RegExp，flags 取同级 `reFlags`（默认空）；
 * `route.repo / route.signals / route.ui / route.db.*` 一律大小写不敏感（`i`）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml, YamlError } from './yaml-lite.js';

export const DEVLOOP_FILE = 'devloop.yml';
export const CONTRACT_VERSION = 1;

const PRESET_FILE = new URL('./presets/kirara.json', import.meta.url);

export class ContractError extends Error {
  constructor(message, file = '') {
    super(message);
    this.name = 'ContractError';
    this.file = file;
  }
}

// ── 形状描述 ──────────────────────────────────────────────────────────────────
const s = (type, required = false) => ({ type, required });
const obj = (shape, required = false) => ({ type: 'object', shape, required });
const arr = (items, required = false) => ({ type: 'array', items, required });
const rec = (values, required = false) => ({ type: 'record', values, required });

const CMD = { cmd: s('string', true), args: s('string[]', true) };
const RE = { re: s('string', true), reFlags: s('string') };
const DECISION = { question: s('string', true), options: s('string[]', true), recommend: s('string', true) };
const STEP = { action: s('nullable-string'), expected: s('nullable-string') };

const IOS_SHAPE = {
  title: s('string'),
  bundleId: s('string'),
  targets: s('string[]'),
  versionLock: s('string'),
  klibTasks: s('string[]'),
  linkTasks: s('string[]'),
  script: s('string', true),
  /** 跑 script 时要带的环境变量（值里可用 {device} {evidenceDir} {dir} {javaHome} 占位符；宿主已有的同名变量优先）。 */
  env: rec(s('string')),
  device: s('string'),
  evidenceDir: s('string'),
  shots: s('string[]'),
  javaHome: s('string'),
  simGui: s('string'),
  docs: s('string[]'),
  pitfalls: s('string[]'),
  /** 只改这些路径时复跑默认走 Android（不碰 iOS）。 */
  androidOnlyPaths: obj(RE),
  /** 命中这些路径就算动了 iOS 侧。 */
  iosPaths: obj(RE),
};

const RELEASE_SHAPE = {
  versionFrom: arr(obj({ label: s('string', true), file: s('string', true), ...RE })),
  bump: s('string'),
  publish: obj({ script: s('string', true), versionArg: s('string'), outputArg: s('string') }),
  package: obj({
    mode: s('string', true),
    from: obj({ dir: s('string'), ...RE }),
    outName: s('string'),
    image: s('string'),
    tarName: s('string'),
    precheck: obj(CMD),
  }),
  preflight: arr(obj({ kind: s('string', true), file: s('string'), why: s('string', true) })),
  readme: s('string[]'),
};

const ROUTE_SHAPE = {
  repo: s('string'),
  signals: s('string'),
  ui: s('string'),
  db: obj({ action: s('string', true), object: s('string', true) }),
  dbQuestion: s('string'),
  dbOptions: s('string[]'),
  dbRecommend: s('string'),
};

const TARGET_STEPS = new Set(['build', 'klib', 'link', 'script']);

const PROJECT_SHAPE = {
  key: s('string'),
  dir: s('string', true),
  title: s('string', true),
  stack: s('string'),
  tfm: s('string'),
  build: obj(CMD, true),
  run: obj(CMD),
  publish: obj(CMD),
  specs: s('string'),
  docs: s('string[]'),
  techDocs: s('string'),
  constraints: s('string[]'),
  apk: s('string'),
  ios: obj(IOS_SHAPE),
  release: obj(RELEASE_SHAPE),
  /**
   * 构建目标 → 支持的宿主平台 + 标签。`step` 说明这个目标走哪条流水线：
   * build（默认，项目的 build 命令）/ klib / link / script（iosPlan 的三步）。
   * 单目标项目用 `default` 键；多目标项目的能力键 = `<项目key>:<目标>`。
   */
  platforms: rec(obj({ platforms: s('string[]', true), label: s('string', true), step: s('string') }), true),
  /** 多目标项目的默认目标：目标名，或按宿主平台给（{win32, darwin, linux} → 目标名）。 */
  defaultTarget: s('target-default'),
  route: obj(ROUTE_SHAPE),
  device: obj(DECISION),
  /** 有用户可见的界面（交接包里要求视觉环 / 截图）。 */
  ui: s('boolean'),
  /** kirara_ui 能驱动的端（真机 / 模拟器）。 */
  uiLoop: obj({
    dir: s('string', true),
    androidAppId: s('string'),
    axes: s('string[]'),
    previewNote: s('string'),
  }),
  docRules: arr(obj({ id: s('string', true), ...RE, docs: s('string[]', true), why: s('string', true) })),
  docAppendix: s('string'),
  mcp: s('string[]'),
  mcpIos: s('string[]'),
  mcpBrowser: s('boolean'),
  verify: obj({
    howToInstall: s('string'),
    howToInstallIos: s('string'),
    steps: arr(obj(STEP)),
    stepsIos: arr(obj(STEP)),
  }),
};

const TOP_SHAPE = {
  version: s('number', true),
  safetyRules: s('string[]'),
  projects: rec(obj(PROJECT_SHAPE), true),
};

const TYPE_LABEL = {
  string: '字符串',
  'string[]': '字符串数组',
  'nullable-string': '字符串或留空',
  'target-default': '目标名，或按宿主平台给的目标名映射（win32 / darwin / linux）',
  boolean: '布尔值（true / false）',
  number: '数字',
};
const PROJECT_KEY_RE = /^[a-z][a-z0-9_-]*$/;
const TARGET_KEY_RE = /^[a-z][a-z0-9-]*$/;
const HOST_PLATFORMS = new Set(['win32', 'darwin', 'linux']);

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function typeOk(value, type) {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'nullable-string':
      return value === null || value === undefined || typeof value === 'string';
    case 'string[]':
      return Array.isArray(value) && value.every((x) => typeof x === 'string');
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'target-default':
      return typeof value === 'string' || (isPlain(value) && Object.values(value).every((v) => typeof v === 'string'));
    default:
      return false;
  }
}

function describeValue(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return '数组';
  if (typeof v === 'object') return '对象';
  return typeof v === 'string' ? '字符串' : typeof v === 'number' ? '数字' : typeof v === 'boolean' ? '布尔值' : typeof v;
}

function check(node, spec, path, errors) {
  if (typeof spec === 'string') {
    if (!typeOk(node, spec)) errors.push(`${path}: 应为${TYPE_LABEL[spec]}，实际是${describeValue(node)}`);
    return;
  }
  if (node === undefined || node === null) {
    if (spec.required) errors.push(`${path}: 必填`);
    return;
  }
  if (spec.type === 'object') {
    if (!isPlain(node)) {
      errors.push(`${path}: 应为对象，实际是${describeValue(node)}`);
      return;
    }
    for (const k of Object.keys(node)) {
      if (!(k in spec.shape)) errors.push(`${path}.${k}: 未知字段`);
    }
    for (const [k, sub] of Object.entries(spec.shape)) check(node[k], sub, `${path}.${k}`, errors);
    return;
  }
  if (spec.type === 'array') {
    if (!Array.isArray(node)) {
      errors.push(`${path}: 应为数组，实际是${describeValue(node)}`);
      return;
    }
    node.forEach((item, i) => check(item, spec.items, `${path}[${i}]`, errors));
    return;
  }
  if (spec.type === 'record') {
    if (!isPlain(node)) {
      errors.push(`${path}: 应为对象，实际是${describeValue(node)}`);
      return;
    }
    for (const [k, v] of Object.entries(node)) check(v, spec.values, `${path}.${k}`, errors);
  }
}

/** 结构校验：只收集错误，不抛。返回 `{ ok, errors }`。 */
export function validateContract(doc) {
  const errors = [];
  if (!isPlain(doc)) return { ok: false, errors: ['顶层应为对象（version / projects）'] };
  for (const k of Object.keys(doc)) {
    if (!(k in TOP_SHAPE)) errors.push(`${k}: 未知字段`);
  }
  check(doc.version, TOP_SHAPE.version, 'version', errors);
  check(doc.safetyRules, TOP_SHAPE.safetyRules, 'safetyRules', errors);
  check(doc.projects, TOP_SHAPE.projects, 'projects', errors);
  if (doc.version !== undefined && doc.version !== CONTRACT_VERSION) {
    errors.push(`version: 只支持 ${CONTRACT_VERSION}，实际是 ${JSON.stringify(doc.version)}`);
  }
  if (isPlain(doc.projects)) {
    if (Object.keys(doc.projects).length === 0) errors.push('projects: 至少要声明一个项目');
    for (const [key, p] of Object.entries(doc.projects)) {
      if (!PROJECT_KEY_RE.test(key)) {
        errors.push(`projects.${key}: 项目 key 只能是小写字母开头的 [a-z0-9_-]`);
        continue;
      }
      if (!isPlain(p)) continue;
      if (p.key !== undefined && p.key !== key) errors.push(`projects.${key}.key: 与项目 key 不一致（${p.key}）`);
      if (p.platforms !== undefined && !isPlain(p.platforms)) continue;
      const targets = isPlain(p.platforms) ? Object.keys(p.platforms) : [];
      if (isPlain(p.platforms) && targets.length === 0) errors.push(`projects.${key}.platforms: 至少要声明一个目标`);
      if (targets.includes('default') && targets.length > 1) {
        errors.push(`projects.${key}.platforms: default 是单目标项目的专用键，不能和别的目标并列`);
      }
      const steps = new Set();
      for (const t of targets) {
        if (t !== 'default' && !TARGET_KEY_RE.test(t)) {
          errors.push(`projects.${key}.platforms.${t}: 目标名只能是小写字母开头的 [a-z0-9-]`);
        }
        const spec = isPlain(p.platforms[t]) ? p.platforms[t] : {};
        if (spec.step !== undefined && !TARGET_STEPS.has(spec.step)) {
          errors.push(`projects.${key}.platforms.${t}.step: 只能是 ${[...TARGET_STEPS].join(' / ')}`);
        }
        if (typeof spec.step === 'string') steps.add(spec.step);
        if (Array.isArray(spec.platforms)) {
          for (const host of spec.platforms) {
            if (!HOST_PLATFORMS.has(host)) {
              errors.push(`projects.${key}.platforms.${t}.platforms: 未知平台 ${JSON.stringify(host)}（win32 / darwin / linux）`);
            }
          }
        }
      }
      const declaredDefaults =
        typeof p.defaultTarget === 'string' ? [p.defaultTarget] : isPlain(p.defaultTarget) ? Object.values(p.defaultTarget) : [];
      for (const d of declaredDefaults) {
        if (!targets.includes(d)) {
          errors.push(`projects.${key}.defaultTarget: ${d} 不在 platforms 里（${targets.join(', ') || '无'}）`);
        }
      }
      if (isPlain(p.defaultTarget)) {
        for (const host of Object.keys(p.defaultTarget)) {
          if (!HOST_PLATFORMS.has(host)) {
            errors.push(`projects.${key}.defaultTarget.${host}: 未知平台（win32 / darwin / linux）`);
          }
        }
      }
      if (p.ios !== undefined && p.ios !== null && isPlain(p.ios)) {
        for (const need of ['klib', 'script']) {
          if (!steps.has(need)) {
            errors.push(`projects.${key}: 声明了 ios 就必须在 platforms 里同时声明 step: ${need} 的目标`);
          }
        }
      }
      if (isPlain(p.route) && p.route.db !== undefined && p.route.db !== null) {
        for (const need of ['dbQuestion', 'dbOptions', 'dbRecommend']) {
          if (p.route[need] === undefined) errors.push(`projects.${key}.route.${need}: 声明了 route.db 就必须一起给`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function toRegExp(source, path, flags = '') {
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new ContractError(`${path}: 正则不合法（${String(err?.message ?? err)}）`);
  }
}

/** 把任意 `{ re, reFlags }` 形状里的 `re` 字符串编译成 RegExp（`reFlags` 随之消耗掉）。 */
function revive(node, path) {
  if (Array.isArray(node)) return node.map((v, i) => revive(v, `${path}[${i}]`));
  if (!isPlain(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'reFlags') continue;
    if (k === 're' && typeof v === 'string') {
      out.re = toRegExp(v, `${path}.re`, typeof node.reFlags === 'string' ? node.reFlags : '');
      continue;
    }
    out[k] = revive(v, `${path}.${k}`);
  }
  return out;
}

function reviveProject(p, key) {
  const path = `projects.${key}`;
  const out = revive(p, path);
  out.key = key;
  if (isPlain(out.route)) {
    for (const k of ['repo', 'signals', 'ui']) {
      if (typeof out.route[k] === 'string') out.route[k] = toRegExp(out.route[k], `${path}.route.${k}`, 'i');
    }
    if (isPlain(out.route.db)) {
      for (const k of ['action', 'object']) {
        if (typeof out.route.db[k] === 'string') out.route.db[k] = toRegExp(out.route.db[k], `${path}.route.db.${k}`, 'i');
      }
    }
  }
  return out;
}

function deepFreeze(node) {
  // RegExp 不冻结：`lastIndex` 被写死的话，带 g / y 的正则一 test 就抛。
  if (!node || typeof node !== 'object' || node instanceof RegExp || Object.isFrozen(node)) return node;
  Object.freeze(node);
  for (const v of Object.values(node)) deepFreeze(v);
  return node;
}

/**
 * 校验 + 归一化：产出冻结的 `{ projects, safetyRules }`。
 * 结构错误一次性列出（最多 8 条），正则错误直接抛。
 */
export function normalizeContract(doc, file = DEVLOOP_FILE) {
  const { ok, errors } = validateContract(doc);
  if (!ok) {
    const shown = errors.slice(0, 8).join('\n  - ');
    const more = errors.length > 8 ? `\n  … 另有 ${errors.length - 8} 条` : '';
    throw new ContractError(`${file} 合同不合法：\n  - ${shown}${more}`, file);
  }
  const projects = Object.entries(doc.projects).map(([key, p]) => reviveProject(p, key));
  return deepFreeze({
    projects,
    safetyRules: Array.isArray(doc.safetyRules) ? [...doc.safetyRules] : [],
  });
}

// ── 预设（冻结的 Kirara 三仓事实）──────────────────────────────────────────────
let presetCache = null;

function presetResult() {
  if (!presetCache) {
    const raw = JSON.parse(readFileSync(PRESET_FILE, 'utf8'));
    const normalized = normalizeContract(raw, 'core/presets/kirara.json');
    presetCache = deepFreeze({ ok: true, file: '', source: 'preset', ...normalized });
  }
  return presetCache;
}

/** 内置 Kirara 预设的项目表（已编译正则、已冻结）。 */
export function presetProjects() {
  return presetResult().projects;
}

/** 内置 Kirara 预设的进程清理红线。 */
export function presetSafetyRules() {
  return presetResult().safetyRules;
}

/** 内置预设登记的仓库目录名。 */
export function presetRepoNames() {
  return presetResult().projects.map((p) => p.dir);
}

// ── 合同读取（按 mtime + size 缓存）──────────────────────────────────────────
const contractCache = new Map();
const repoDirsCache = new Map();

function emptyResult(file) {
  return { ok: true, file, source: 'preset', projects: presetResult().projects, safetyRules: presetResult().safetyRules };
}

/**
 * 读 `<root>/devloop.yml`。
 *   - 没有合同 → `{ ok: true, source: 'preset', projects, safetyRules }`
 *   - 有且合法 → `{ ok: true, source: 'contract', file, projects, safetyRules }`
 *   - 有但不合法 → `{ ok: false, source: 'contract', file, error }`（**不抛**，由调用方决定）
 */
export function loadContract(root) {
  const file = root ? join(root, DEVLOOP_FILE) : '';
  if (!file || !existsSync(file)) return emptyResult(file);
  let st;
  try {
    st = statSync(file);
  } catch {
    return emptyResult(file);
  }
  const hit = contractCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result;
  let result;
  try {
    const doc = parseYaml(readFileSync(file, 'utf8'));
    result = deepFreeze({ ok: true, file, source: 'contract', ...normalizeContract(doc, file) });
  } catch (err) {
    let message;
    if (err instanceof YamlError) {
      message = `${file}: ${err.message}`;
    } else if (err instanceof ContractError) {
      // 结构错误的消息已经以文件名开头（normalizeContract 拼的），别再拼一遍；正则错误没有，带上。
      message = err.message.startsWith(file) ? err.message : `${file}: ${err.message}`;
    } else {
      message = `${file} 读取失败：${String(err?.message ?? err)}`;
    }
    result = deepFreeze({ ok: false, file, source: 'contract', error: message });
  }
  if (contractCache.size >= 32) contractCache.clear();
  contractCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

/** 当前工作区的项目表；合同不合法时抛 ContractError（信息里带文件名与逐条原因）。 */
export function getProjects(root) {
  const c = loadContract(root);
  if (!c.ok) throw new ContractError(c.error, c.file);
  return c.projects;
}

/** 当前工作区的进程清理红线（合同没写就用预设的）。 */
export function getSafetyRules(root) {
  const c = loadContract(root);
  return c.ok ? c.safetyRules : presetResult().safetyRules;
}

/**
 * `<dir>/devloop.yml` 里声明的仓库目录名（大小写原样）。
 * 给 workspace.js 的根探测用：只做最轻的解析，任何错误都当作「没声明」。
 */
export function contractRepoDirs(dir) {
  const file = dir ? join(dir, DEVLOOP_FILE) : '';
  if (!file || !existsSync(file)) return [];
  let st;
  try {
    st = statSync(file);
  } catch {
    return [];
  }
  const hit = repoDirsCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.dirs;
  let dirs = [];
  try {
    const doc = parseYaml(readFileSync(file, 'utf8'));
    if (isPlain(doc?.projects)) {
      for (const p of Object.values(doc.projects)) {
        if (isPlain(p) && typeof p.dir === 'string' && p.dir.trim()) dirs.push(p.dir.trim());
      }
    }
  } catch {
    dirs = [];
  }
  if (repoDirsCache.size >= 32) repoDirsCache.clear();
  repoDirsCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, dirs });
  return dirs;
}
