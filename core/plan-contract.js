/**
 * Deterministic validation and canonicalization for Scheme D plan-driven
 * development contracts (plan input, receipt input, review input).
 * Zero LLM calls; pure structural and filesystem safety checks.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getProjects, targetStep } from './projects.js';
import {
  fromWorkspaceRelPath,
  normalizeLf,
  stripBom,
  toPosix,
} from './workspace.js';

export const PLAN_SCHEMA_VERSION = 1;
export const PLAN_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const PLAN_PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const PLAN_RECEIPT_STATUSES = ['done', 'partial', 'blocked'];
export const PLAN_TASK_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'blocked', 'skipped'];
export const PLAN_REVIEW_VERDICTS = ['accepted', 'changes_requested', 'inconclusive'];
export const MAX_PLAN_MARKDOWN_BYTES = 5 * 1024 * 1024;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function isInsideRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !rel.includes(`${sep}..`) && !isAbsolute(rel));
}

function findNearestExistingPath(absPath) {
  let cur = resolve(absPath);
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(cur)) return cur;
    const parent = dirname(cur);
    if (!parent || parent === cur) return null;
    cur = parent;
  }
  return null;
}

/**
 * Validate a workspace-relative path against traversal, absolute paths, NUL bytes,
 * and symlink escapes (even if the leaf file does not exist yet).
 */
export function validateSafeWorkspacePath(root, relPath, { mustExist = false, mustBeDir = false } = {}) {
  const raw = String(relPath ?? '').trim();
  if (!raw) return { ok: false, error: '路径不能为空' };
  let abs;
  try {
    abs = fromWorkspaceRelPath(root, raw);
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }

  let rootReal;
  try {
    rootReal = realpathSync(root);
  } catch {
    rootReal = resolve(root);
  }

  if (existsSync(abs)) {
    let targetReal;
    try {
      targetReal = realpathSync(abs);
    } catch (err) {
      return { ok: false, error: `无法解析路径真实位置：${raw}（${String(err?.message ?? err)}）` };
    }
    if (!isInsideRoot(rootReal, targetReal)) {
      return { ok: false, error: `符号链接逃逸工作区：${raw}` };
    }
    if (mustBeDir) {
      try {
        if (!statSync(targetReal).isDirectory()) {
          return { ok: false, error: `项目路径不是目录：${raw}` };
        }
      } catch (err) {
        return { ok: false, error: `无法读取目录状态：${raw}（${String(err?.message ?? err)}）` };
      }
    }
    const relPosix = toPosix(relative(rootReal, targetReal)).replace(/^\.\//, '') || '.';
    return { ok: true, rel: relPosix, abs: targetReal, exists: true };
  }

  if (mustExist) {
    return { ok: false, error: `路径不存在：${raw}` };
  }

  const ancestor = findNearestExistingPath(abs);
  if (ancestor) {
    try {
      const ancestorReal = realpathSync(ancestor);
      if (!isInsideRoot(rootReal, ancestorReal)) {
        return { ok: false, error: `父路径通过符号链接逃逸工作区：${raw}` };
      }
    } catch {
      /* ignore */
    }
  }
  const normalized = toPosix(raw).replace(/^\.?\//, '').replace(/\/+$/, '');
  return { ok: true, rel: normalized || '.', abs, exists: false };
}

/**
 * Validate a relative path stays strictly inside `baseDir` (e.g. a round directory),
 * rejecting absolute paths, traversal, and symlink escapes.
 */
export function validateSafeSubpath(baseDir, relPath, { mustExist = true } = {}) {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.includes('\0')) return { ok: false, error: '证据路径不能为空或包含 NUL 字节' };
  let abs;
  try {
    abs = fromWorkspaceRelPath(baseDir, raw);
  } catch (err) {
    return { ok: false, error: `证据路径越界或非法：${raw}（${String(err?.message ?? err)}）` };
  }
  let baseReal;
  try {
    baseReal = realpathSync(baseDir);
  } catch {
    baseReal = resolve(baseDir);
  }
  if (!existsSync(abs)) {
    if (mustExist) return { ok: false, error: `证据文件不存在：${raw}` };
    const ancestor = findNearestExistingPath(abs);
    if (ancestor) {
      try {
        if (!isInsideRoot(baseReal, realpathSync(ancestor))) {
          return { ok: false, error: `证据父路径通过符号链接逃逸：${raw}` };
        }
      } catch {
        /* ignore */
      }
    }
    return { ok: true, rel: toPosix(raw).replace(/^\.?\//, ''), abs, exists: false };
  }
  let targetReal;
  try {
    targetReal = realpathSync(abs);
  } catch (err) {
    return { ok: false, error: `无法解析证据路径：${raw}（${String(err?.message ?? err)}）` };
  }
  if (!isInsideRoot(baseReal, targetReal)) {
    return { ok: false, error: `证据文件通过符号链接逃逸轮次目录：${raw}` };
  }
  try {
    if (!statSync(targetReal).isFile()) {
      return { ok: false, error: `证据路径不是普通文件：${raw}` };
    }
  } catch (err) {
    return { ok: false, error: `无法读取证据文件：${raw}（${String(err?.message ?? err)}）` };
  }
  return { ok: true, rel: toPosix(relative(baseReal, targetReal)), abs: targetReal, exists: true };
}

/**
 * Deterministic canonical JSON string (sorted object keys recursively).
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * Compute deterministic SHA-256 digest of a normalized markdown + structured plan pair.
 */
export function computePlanDigest(markdown, normalizedPlan) {
  const md = normalizeLf(stripBom(markdown ?? ''));
  return sha256Hex(`${md}\n---\n${canonicalJson(normalizedPlan)}`);
}

/**
 * Topologically sort tasks preserving original order among ready peers.
 * Detects missing dependencies, self-dependencies, and cycles.
 */
export function topologicalSortTasks(tasks) {
  const byId = new Map();
  const orderIndex = new Map();
  tasks.forEach((t, idx) => {
    byId.set(t.id, t);
    orderIndex.set(t.id, idx);
  });

  const errors = [];
  const inDegree = new Map();
  const dependents = new Map();
  for (const t of tasks) {
    inDegree.set(t.id, 0);
    dependents.set(t.id, []);
  }

  for (const t of tasks) {
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    const seen = new Set();
    for (const dep of deps) {
      if (dep === t.id) {
        errors.push(`任务 ${t.id} 不能依赖自身`);
        continue;
      }
      if (!byId.has(dep)) {
        errors.push(`任务 ${t.id} 的前置依赖不存在：${dep}`);
        continue;
      }
      if (seen.has(dep)) continue;
      seen.add(dep);
      dependents.get(dep).push(t.id);
      inDegree.set(t.id, inDegree.get(t.id) + 1);
    }
  }
  if (errors.length) return { ok: false, errors, order: [] };

  const ready = [];
  for (const t of tasks) {
    if (inDegree.get(t.id) === 0) ready.push(t.id);
  }
  ready.sort((a, b) => orderIndex.get(a) - orderIndex.get(b));

  const sorted = [];
  while (ready.length > 0) {
    const cur = ready.shift();
    sorted.push(byId.get(cur));
    for (const nextId of dependents.get(cur)) {
      const d = inDegree.get(nextId) - 1;
      inDegree.set(nextId, d);
      if (d === 0) {
        ready.push(nextId);
        ready.sort((a, b) => orderIndex.get(a) - orderIndex.get(b));
      }
    }
  }

  if (sorted.length !== tasks.length) {
    const remaining = new Set(tasks.filter((t) => !sorted.some((s) => s.id === t.id)).map((t) => t.id));
    const cycle = findCyclePath(tasks, remaining);
    errors.push(
      cycle.length
        ? `任务依赖存在循环：${cycle.join(' -> ')}`
        : `任务依赖存在循环，涉及：${[...remaining].join(', ')}`,
    );
    return { ok: false, errors, order: [] };
  }

  return { ok: true, errors: [], order: sorted };
}

function findCyclePath(tasks, remaining) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map();
  const stack = [];
  const dfs = (id) => {
    state.set(id, 1);
    stack.push(id);
    const deps = (byId.get(id)?.dependsOn || []).filter((d) => remaining.has(d));
    for (const dep of deps) {
      const st = state.get(dep) || 0;
      if (st === 1) {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (st === 0) {
        const found = dfs(dep);
        if (found.length) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return [];
  };
  for (const id of remaining) {
    if (!state.get(id)) {
      const found = dfs(id);
      if (found.length) return found;
    }
  }
  return [];
}

function normalizeStringArray(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * Validate a raw markdown + structured plan object against the workspace root.
 * Returns `{ ok, errors, warnings, normalizedPlan, markdown, resolvedProjects, order, digest }`.
 */
export function validatePlanInput({ markdown, plan }, workspaceRoot) {
  const errors = [];
  const warnings = [];
  const root = resolve(String(workspaceRoot || ''));

  const normalizedMarkdown = normalizeLf(stripBom(markdown ?? ''));
  if (!normalizedMarkdown.trim()) {
    errors.push('markdown 计划正文不能为空');
  } else if (Buffer.byteLength(normalizedMarkdown, 'utf8') > MAX_PLAN_MARKDOWN_BYTES) {
    errors.push(`markdown 计划正文超过上限（${MAX_PLAN_MARKDOWN_BYTES} 字节）`);
  }

  if (!isPlainObject(plan)) {
    errors.push('plan 必须是 JSON 对象');
    return { ok: false, errors, warnings };
  }

  if (plan.schemaVersion !== PLAN_SCHEMA_VERSION) {
    errors.push(`plan.schemaVersion 必须为 ${PLAN_SCHEMA_VERSION}，实际是 ${JSON.stringify(plan.schemaVersion)}`);
  }

  const title = typeof plan.title === 'string' ? plan.title.trim() : '';
  if (!title) errors.push('plan.title 必填且不能为空');

  const source = typeof plan.source === 'string' && plan.source.trim() ? plan.source.trim() : 'other';
  const objective = typeof plan.objective === 'string' ? plan.objective.trim() : '';
  const documentation = typeof plan.documentation === 'string' ? plan.documentation.trim() : '';

  let constraints = [];
  if (plan.constraints !== undefined) {
    const parsed = normalizeStringArray(plan.constraints);
    if (!parsed) errors.push('plan.constraints 必须是字符串数组');
    else constraints = parsed;
  }

  // Load workspace contract projects (may fail if devloop.yml is malformed)
  let contractProjects = [];
  try {
    contractProjects = getProjects(root);
  } catch (err) {
    errors.push(`读取工作区项目合同失败：${String(err?.message ?? err)}`);
    return { ok: false, errors, warnings };
  }
  const projectByKey = new Map(contractProjects.map((p) => [p.key, p]));

  // Validate projects[]
  const resolvedProjects = [];
  const normalizedProjects = [];
  const seenProjectIds = new Set();
  if (!Array.isArray(plan.projects) || plan.projects.length === 0) {
    errors.push('plan.projects 必须是非空数组（支持 { key } 或 { path }）');
  } else {
    plan.projects.forEach((entry, idx) => {
      if (!isPlainObject(entry)) {
        errors.push(`plan.projects[${idx}] 必须是对象（{ key } 或 { path }）`);
        return;
      }
      const hasKey = typeof entry.key === 'string' && entry.key.trim() !== '';
      const hasPath = typeof entry.path === 'string' && entry.path.trim() !== '';
      if (hasKey === hasPath) {
        errors.push(`plan.projects[${idx}] 必须且只能指定 key 或 path 其中之一`);
        return;
      }
      if (hasKey) {
        const key = entry.key.trim();
        const proj = projectByKey.get(key);
        if (!proj) {
          errors.push(`plan.projects[${idx}].key 未在工作区合同中登记：${key}（可选：${contractProjects.map((p) => p.key).join(', ')}）`);
          return;
        }
        const checked = validateSafeWorkspacePath(root, proj.dir, { mustExist: true, mustBeDir: true });
        if (!checked.ok) {
          errors.push(`plan.projects[${idx}] (${key}) 目录无效：${checked.error}`);
          return;
        }
        if (seenProjectIds.has(`key:${key}`)) return;
        seenProjectIds.add(`key:${key}`);
        const targets = Object.keys(proj.platforms || {});
        normalizedProjects.push({ key });
        resolvedProjects.push({
          id: key,
          kind: 'contract',
          key,
          path: checked.rel,
          absDir: checked.abs,
          title: proj.title,
          buildTargets: targets,
        });
      } else {
        const rawPath = entry.path.trim();
        const checked = validateSafeWorkspacePath(root, rawPath, { mustExist: true, mustBeDir: true });
        if (!checked.ok) {
          errors.push(`plan.projects[${idx}].path 无效：${checked.error}`);
          return;
        }
        if (seenProjectIds.has(`path:${checked.rel}`)) return;
        seenProjectIds.add(`path:${checked.rel}`);
        normalizedProjects.push({ path: checked.rel });
        resolvedProjects.push({
          id: checked.rel,
          kind: 'path',
          path: checked.rel,
          absDir: checked.abs,
          title: checked.rel,
          buildTargets: [],
        });
      }
    });
  }

  // Validate tasks[]
  const normalizedTasks = [];
  const seenTaskIds = new Set();
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    errors.push('plan.tasks 必须是非空数组');
  } else {
    plan.tasks.forEach((rawTask, idx) => {
      const label = `plan.tasks[${idx}]`;
      if (!isPlainObject(rawTask)) {
        errors.push(`${label} 必须是对象`);
        return;
      }
      const id = typeof rawTask.id === 'string' ? rawTask.id.trim() : '';
      if (!id) {
        errors.push(`${label}.id 必填`);
      } else if (!PLAN_TASK_ID_RE.test(id)) {
        errors.push(`${label}.id 格式非法（仅允许字母数字开头及 - / _，最长 32 字符）：${id}`);
      } else if (seenTaskIds.has(id)) {
        errors.push(`任务 ID 重复：${id}`);
      } else {
        seenTaskIds.add(id);
      }

      const taskTitle = typeof rawTask.title === 'string' ? rawTask.title.trim() : '';
      if (!taskTitle) errors.push(`${label} (${id || '?'}) title 必填`);

      const instructions = typeof rawTask.instructions === 'string' ? rawTask.instructions.trim() : '';
      if (!instructions) errors.push(`${label} (${id || '?'}) instructions 必填`);

      let dependsOn = [];
      if (rawTask.dependsOn !== undefined) {
        const parsedDeps = normalizeStringArray(rawTask.dependsOn);
        if (!parsedDeps) errors.push(`${label} (${id || '?'}) dependsOn 必须是字符串数组`);
        else dependsOn = [...new Set(parsedDeps)];
      }

      let scope = [];
      if (!Array.isArray(rawTask.scope) || rawTask.scope.length === 0) {
        errors.push(`${label} (${id || '?'}) scope 必须是非空数组`);
      } else {
        for (const s of rawTask.scope) {
          if (typeof s !== 'string' || !s.trim()) {
            errors.push(`${label} (${id || '?'}) scope 项必须是非空字符串`);
            continue;
          }
          const checked = validateSafeWorkspacePath(root, s, { mustExist: false });
          if (!checked.ok) {
            errors.push(`${label} (${id || '?'}) scope 路径非法：${checked.error}`);
            continue;
          }
          const withSlash = checked.exists && existsSync(checked.abs) && statSync(checked.abs).isDirectory() && !checked.rel.endsWith('/')
            ? `${checked.rel}/`
            : checked.rel;
          if (!scope.includes(withSlash)) scope.push(withSlash);
        }
      }

      let acceptance = [];
      if (!Array.isArray(rawTask.acceptance) || rawTask.acceptance.length === 0) {
        errors.push(`${label} (${id || '?'}) acceptance 必须是非空验收条件数组`);
      } else {
        const parsedAcc = normalizeStringArray(rawTask.acceptance);
        if (!parsedAcc || parsedAcc.length === 0) {
          errors.push(`${label} (${id || '?'}) acceptance 项必须是非空字符串`);
        } else {
          acceptance = parsedAcc;
        }
      }

      let verification = { build: [], ui: false };
      if (rawTask.verification !== undefined) {
        if (!isPlainObject(rawTask.verification)) {
          errors.push(`${label} (${id || '?'}) verification 必须是对象`);
        } else {
          const build = rawTask.verification.build === undefined ? [] : normalizeStringArray(rawTask.verification.build);
          if (!build) {
            errors.push(`${label} (${id || '?'}) verification.build 必须是字符串数组`);
          } else {
            for (const b of build) {
              if (b.includes(':')) {
                const [projKey, targetName] = b.split(':', 2);
                const proj = projectByKey.get(projKey);
                if (proj) {
                  const declared = Object.keys(proj.platforms || {});
                  if (!declared.includes(targetName)) {
                    errors.push(
                      `${label} (${id || '?'}) verification.build 未知目标：${b}（${projKey} 可选：${declared.join(', ')}）`,
                    );
                  }
                }
              }
            }
            verification.build = build;
          }
          if (rawTask.verification.ui !== undefined && typeof rawTask.verification.ui !== 'boolean') {
            errors.push(`${label} (${id || '?'}) verification.ui 必须是布尔值`);
          } else {
            verification.ui = rawTask.verification.ui === true;
          }
          if (rawTask.verification.commands !== undefined) {
            const cmds = normalizeStringArray(rawTask.verification.commands);
            if (!cmds) errors.push(`${label} (${id || '?'}) verification.commands 必须是字符串数组`);
            else if (cmds.length) verification.commands = cmds;
          }
        }
      }

      // Optional traceability fields for repair tasks
      const extra = {};
      if (typeof rawTask.sourceFindingId === 'string' && rawTask.sourceFindingId.trim()) {
        extra.sourceFindingId = rawTask.sourceFindingId.trim();
      }
      if (typeof rawTask.priority === 'string' && PLAN_PRIORITIES.includes(rawTask.priority.trim())) {
        extra.priority = rawTask.priority.trim();
      }
      if (typeof rawTask.relatedTaskId === 'string' && rawTask.relatedTaskId.trim()) {
        extra.relatedTaskId = rawTask.relatedTaskId.trim();
      }

      normalizedTasks.push({
        id,
        title: taskTitle,
        instructions: normalizeLf(instructions),
        dependsOn,
        scope,
        acceptance,
        verification,
        ...extra,
      });
    });
  }

  let order = [];
  if (errors.length === 0) {
    const topo = topologicalSortTasks(normalizedTasks);
    if (!topo.ok) errors.push(...topo.errors);
    else order = topo.order;
  }

  // Warn if declared scope doesn't overlap any listed project dir
  if (resolvedProjects.length > 0 && normalizedTasks.length > 0) {
    const projPrefixes = resolvedProjects.map((p) => (p.path === '.' ? '' : `${p.path.replace(/\/+$/, '')}/`));
    for (const t of normalizedTasks) {
      for (const s of t.scope) {
        const sn = s.replace(/\/+$/, '');
        const matched = projPrefixes.some((pref) => pref === '' || `${sn}/`.startsWith(pref) || sn === pref.slice(0, -1));
        if (!matched) {
          warnings.push(`任务 ${t.id} 的 scope "${s}" 不在 plan.projects 声明的项目目录内`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const normalizedPlan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    title,
    source,
    ...(objective ? { objective } : {}),
    projects: normalizedProjects,
    constraints,
    tasks: normalizedTasks,
    ...(documentation ? { documentation } : {}),
  };

  const digest = computePlanDigest(normalizedMarkdown, normalizedPlan);

  return {
    ok: true,
    errors: [],
    warnings,
    markdown: normalizedMarkdown,
    plan: normalizedPlan,
    resolvedProjects,
    order,
    digest,
  };
}

/**
 * Determine if a workspace-relative path falls within a task/round scope prefix list.
 */
export function isPathInScope(relPath, scopes = []) {
  const norm = toPosix(String(relPath || '')).replace(/^\.?\//, '');
  if (!norm) return false;
  return scopes.some((rawScope) => {
    const s = toPosix(String(rawScope || '')).replace(/^\.?\//, '');
    if (!s || s === '.') return true;
    const clean = s.replace(/\/+$/, '');
    if (s.endsWith('/')) {
      return norm === clean || norm.startsWith(`${clean}/`);
    }
    return norm === clean || norm.startsWith(`${clean}/`);
  });
}

/**
 * Check whether a contract project has a build target whose step is supported here.
 * Helper for receipt verification context.
 */
export function resolveBuildSpec(spec, contractProjects = []) {
  const raw = String(spec || '').trim();
  const [key, target] = raw.includes(':') ? raw.split(':', 2) : [raw, 'auto'];
  const proj = contractProjects.find((p) => p.key === key);
  if (!proj) return { key, target, found: false };
  const resolvedTarget = target === 'auto' ? Object.keys(proj.platforms || {})[0] || 'default' : target;
  return {
    key,
    target: resolvedTarget,
    found: true,
    step: targetStep(proj, resolvedTarget),
    supportedPlatforms: proj.platforms?.[resolvedTarget]?.platforms || [],
  };
}

/**
 * Validate a Scheme D round receipt against the round's task list and on-disk evidence.
 */
export function validateReceiptInput(receipt, { planId, round, tasks = [], roundDir = '' } = {}) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(receipt)) {
    return { ok: false, errors: ['回执必须是 JSON 对象'], warnings: [] };
  }
  const status = typeof receipt.status === 'string' ? receipt.status.trim().toLowerCase() : '';
  if (!PLAN_RECEIPT_STATUSES.includes(status)) {
    errors.push(`status 必须是 ${PLAN_RECEIPT_STATUSES.join(' / ')}，实际是 ${JSON.stringify(receipt.status)}`);
  }
  const summary = typeof receipt.summary === 'string' ? receipt.summary.trim() : '';
  if (!summary) errors.push('summary 必填且不能为空');

  const executor = typeof receipt.executor === 'string' && receipt.executor.trim() ? receipt.executor.trim() : 'desktop';
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const rawTasks = Array.isArray(receipt.tasks) ? receipt.tasks : [];
  const seenIds = new Set();
  const normalizedTasks = [];

  for (let i = 0; i < rawTasks.length; i += 1) {
    const rt = rawTasks[i];
    if (!isPlainObject(rt)) {
      errors.push(`tasks[${i}] 必须是对象`);
      continue;
    }
    const id = typeof rt.id === 'string' ? rt.id.trim() : '';
    if (!id || !taskById.has(id)) {
      errors.push(`tasks[${i}].id 不属于本轮任务清单：${id || '(空)'}`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`tasks 中出现重复任务 ID：${id}`);
      continue;
    }
    seenIds.add(id);

    const tStatus = typeof rt.status === 'string' ? rt.status.trim().toLowerCase() : '';
    if (!['done', 'failed', 'blocked', 'skipped', 'pending', 'in_progress'].includes(tStatus)) {
      errors.push(`任务 ${id} 的 status 非法：${JSON.stringify(rt.status)}`);
    }

    const changed = Array.isArray(rt.changed)
      ? rt.changed
          .map((c) => (typeof c === 'string' ? toPosix(c.trim()) : isPlainObject(c) && typeof c.file === 'string' ? toPosix(c.file.trim()) : ''))
          .filter(Boolean)
      : [];

    const commands = Array.isArray(rt.commands)
      ? rt.commands
          .filter((c) => isPlainObject(c) && typeof c.cmd === 'string' && c.cmd.trim())
          .map((c) => ({
            cmd: c.cmd.trim(),
            ...(typeof c.exit === 'number' ? { exit: c.exit } : {}),
            ...(typeof c.note === 'string' && c.note.trim() ? { note: c.note.trim() } : {}),
          }))
      : [];

    const acceptance = Array.isArray(rt.acceptance)
      ? rt.acceptance
          .filter((a) => isPlainObject(a) && typeof a.item === 'string' && a.item.trim())
          .map((a) => {
            const result = typeof a.result === 'string' ? a.result.trim().toLowerCase() : '';
            const evidence = typeof a.evidence === 'string' ? a.evidence.trim() : '';
            return { item: a.item.trim(), result, ...(evidence ? { evidence } : {}) };
          })
      : [];

    const note = typeof rt.note === 'string' ? rt.note.trim() : '';
    const blockedBy = typeof rt.blockedBy === 'string' ? rt.blockedBy.trim() : '';

    normalizedTasks.push({
      id,
      status: tStatus,
      changed,
      commands,
      acceptance,
      ...(note ? { note } : {}),
      ...(blockedBy ? { blockedBy } : {}),
    });
  }

  // Screenshots check (exists + inside roundDir + SHA-256 duplicate detection)
  const rawShots = Array.isArray(receipt.screenshots) ? receipt.screenshots : [];
  const normalizedShots = [];
  const missingScreenshots = [];
  const shotHashes = new Map();
  for (const s of rawShots) {
    const rawPath = typeof s === 'string' ? s.trim() : isPlainObject(s) && typeof s.path === 'string' ? s.path.trim() : '';
    if (!rawPath) continue;
    const normalizedPath = toPosix(rawPath).replace(/^\.?\//, '');
    const note = isPlainObject(s) && typeof s.note === 'string' ? s.note.trim() : '';
    const state = isPlainObject(s) && typeof s.state === 'string' ? s.state.trim() : '';
    const taskId = isPlainObject(s) && typeof s.taskId === 'string' ? s.taskId.trim() : '';
    let exists = false;
    let sha256 = '';
    let shotErr = '';
    if (roundDir) {
      const check = validateSafeSubpath(roundDir, normalizedPath, { mustExist: true });
      if (check.ok) {
        exists = true;
        try {
          sha256 = sha256Hex(readFileSync(check.abs));
        } catch {
          sha256 = '';
        }
      } else {
        shotErr = check.error;
      }
    }
    if (!exists) missingScreenshots.push(normalizedPath);
    if (sha256) {
      const arr = shotHashes.get(sha256) || [];
      arr.push(normalizedPath);
      shotHashes.set(sha256, arr);
    }
    normalizedShots.push({
      path: normalizedPath,
      exists,
      ...(sha256 ? { sha256 } : {}),
      ...(state ? { state } : {}),
      ...(note ? { note } : {}),
      ...(taskId ? { taskId } : {}),
      ...(shotErr ? { error: shotErr } : {}),
    });
  }
  const duplicateScreenshots = [...shotHashes.values()].filter((group) => group.length > 1);
  if (duplicateScreenshots.length > 0) {
    warnings.push(`检测到逐字节重复截图：${duplicateScreenshots.map((g) => g.join(' = ')).join('；')}`);
  }

  // Evidence verification per task acceptance item
  const missingEvidence = [];
  for (const nt of normalizedTasks) {
    for (const acc of nt.acceptance) {
      if (!['pass', 'fail', 'skipped'].includes(acc.result)) {
        errors.push(`任务 ${nt.id} 的验收项「${acc.item}」result 必须是 pass / fail / skipped`);
        continue;
      }
      if (acc.result === 'pass') {
        if (!acc.evidence) {
          missingEvidence.push(`${nt.id}: 「${acc.item}」缺少 evidence`);
        } else if (roundDir) {
          const evCheck = validateSafeSubpath(roundDir, acc.evidence, { mustExist: true });
          if (!evCheck.ok) {
            missingEvidence.push(`${nt.id}: 「${acc.item}」${evCheck.error}`);
          }
        }
      }
    }
  }

  // Strict `done` gate
  const uncovered = tasks.filter((t) => !seenIds.has(t.id)).map((t) => t.id);
  if (status === 'done') {
    if (uncovered.length > 0) {
      errors.push(`status=done 被拒：以下任务未出现在回执中：${uncovered.join(', ')}`);
    }
    const nonDone = normalizedTasks.filter((t) => t.status !== 'done').map((t) => `${t.id}(${t.status})`);
    if (nonDone.length > 0) {
      errors.push(`status=done 被拒：存在未完成或跳过的任务：${nonDone.join(', ')}`);
    }
    if (missingEvidence.length > 0) {
      errors.push(`status=done 被拒：存在缺失或非法证据：${missingEvidence.join('；')}`);
    }
    if (missingScreenshots.length > 0) {
      errors.push(`status=done 被拒：以下截图文件不存在或越界：${missingScreenshots.join(', ')}`);
    }
    for (const nt of normalizedTasks) {
      const def = taskById.get(nt.id);
      const hasSkippedAcc = nt.acceptance.some((a) => a.result === 'skipped' || a.result === 'fail');
      if (hasSkippedAcc) {
        errors.push(`status=done 被拒：任务 ${nt.id} 存在未通过或 skipped 的验收项`);
      }
      const requiredAcc = Array.isArray(def?.acceptance) ? def.acceptance : [];
      if (requiredAcc.length > 0) {
        const coveredItems = new Set(nt.acceptance.map((a) => a.item));
        const missed = requiredAcc.filter((item) => !coveredItems.has(item));
        if (missed.length > 0) {
          errors.push(`status=done 被拒：任务 ${nt.id} 缺少验收项结果：${missed.join(' / ')}`);
        }
      }
      const requiredBuilds = Array.isArray(def?.verification?.build) ? def.verification.build : [];
      if (requiredBuilds.length > 0) {
        const hasPassingCmd = nt.commands.some((c) => c.exit === 0);
        if (!hasPassingCmd) {
          errors.push(`status=done 被拒：任务 ${nt.id} 要求构建验证（${requiredBuilds.join(', ')}），但未记录 exit=0 命令`);
        }
      }
      if (def?.verification?.ui === true) {
        const taskShots = normalizedShots.filter((s) => s.exists && (!s.taskId || s.taskId === nt.id));
        if (taskShots.length === 0) {
          errors.push(`status=done 被拒：任务 ${nt.id} 要求 UI 验证截图，但缺少有效截图文件`);
        }
      }
    }
  } else {
    if (missingEvidence.length > 0) warnings.push(`部分验收证据缺失：${missingEvidence.join('；')}`);
    if (missingScreenshots.length > 0) warnings.push(`缺失截图：${missingScreenshots.join(', ')}`);
  }

  const openIssues = normalizeStringArray(receipt.openIssues ?? []) || [];
  const risks = normalizeStringArray(receipt.risks ?? []) || [];
  const blockedBy = typeof receipt.blockedBy === 'string' ? receipt.blockedBy.trim() : '';
  if (status === 'blocked' && !blockedBy) {
    warnings.push('status=blocked 但未填写 blockedBy 原因');
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    receipt: {
      schemaVersion: PLAN_SCHEMA_VERSION,
      planId,
      round,
      executor,
      status,
      summary,
      tasks: normalizedTasks,
      screenshots: normalizedShots,
      ...(duplicateScreenshots.length ? { duplicateScreenshots } : {}),
      openIssues,
      risks,
      ...(blockedBy ? { blockedBy } : {}),
    },
  };
}

/**
 * Validate a Scheme D independent review submission.
 */
export function validateReviewInput(review, { knownTaskIds = new Set() } = {}) {
  const errors = [];
  if (!isPlainObject(review)) {
    return { ok: false, errors: ['review 必须是 JSON 对象'] };
  }
  const verdict = typeof review.verdict === 'string' ? review.verdict.trim().toLowerCase() : '';
  if (!PLAN_REVIEW_VERDICTS.includes(verdict)) {
    errors.push(`verdict 必须是 ${PLAN_REVIEW_VERDICTS.join(' / ')}，实际是 ${JSON.stringify(review.verdict)}`);
  }
  const summary = typeof review.summary === 'string' ? review.summary.trim() : '';
  if (!summary) errors.push('review.summary 必填');

  const rawFindings = Array.isArray(review.findings) ? review.findings : [];
  const findings = [];
  const seenFindingIds = new Set();

  for (let i = 0; i < rawFindings.length; i += 1) {
    const f = rawFindings[i];
    if (!isPlainObject(f)) {
      errors.push(`findings[${i}] 必须是对象`);
      continue;
    }
    const id = typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `F${String(i + 1).padStart(2, '0')}`;
    if (!PLAN_TASK_ID_RE.test(id)) {
      errors.push(`findings[${i}].id 格式非法：${id}`);
    } else if (seenFindingIds.has(id)) {
      errors.push(`findings ID 重复：${id}`);
    } else {
      seenFindingIds.add(id);
    }

    const priority = typeof f.priority === 'string' ? f.priority.trim().toUpperCase() : '';
    if (!PLAN_PRIORITIES.includes(priority)) {
      errors.push(`finding ${id} priority 必须是 P0/P1/P2/P3，实际是 ${JSON.stringify(f.priority)}`);
    }

    const taskId = typeof f.taskId === 'string' ? f.taskId.trim() : '';
    if (taskId && knownTaskIds.size > 0 && !knownTaskIds.has(taskId)) {
      errors.push(`finding ${id} 关联的 taskId 不存在：${taskId}`);
    }

    const issue = typeof f.issue === 'string' ? f.issue.trim() : typeof f.title === 'string' ? f.title.trim() : '';
    if (!issue) errors.push(`finding ${id} 缺少 issue 描述`);

    const fixRequirement = typeof f.fixRequirement === 'string' ? f.fixRequirement.trim() : '';
    if (!fixRequirement) errors.push(`finding ${id} 缺少 fixRequirement 修复要求`);

    let acceptance = [];
    if (typeof f.acceptance === 'string' && f.acceptance.trim()) {
      acceptance = [f.acceptance.trim()];
    } else if (Array.isArray(f.acceptance)) {
      acceptance = normalizeStringArray(f.acceptance) || [];
    }
    if (acceptance.length === 0) errors.push(`finding ${id} 缺少 acceptance 验收条件`);

    const scope = Array.isArray(f.scope) ? normalizeStringArray(f.scope) || [] : [];
    findings.push({
      id,
      priority,
      ...(taskId ? { taskId } : {}),
      issue,
      fixRequirement,
      acceptance,
      ...(scope.length ? { scope } : {}),
      ...(typeof f.evidence === 'string' && f.evidence.trim() ? { evidence: f.evidence.trim() } : {}),
      ...(typeof f.repro === 'string' && f.repro.trim() ? { repro: f.repro.trim() } : {}),
      ...(typeof f.expected === 'string' && f.expected.trim() ? { expected: f.expected.trim() } : {}),
      ...(typeof f.actual === 'string' && f.actual.trim() ? { actual: f.actual.trim() } : {}),
      ...(typeof f.build === 'string' && f.build.trim() ? { build: f.build.trim() } : {}),
      ...(f.ui === true ? { ui: true } : {}),
    });
  }

  if (verdict === 'changes_requested' && findings.length === 0) {
    errors.push('verdict=changes_requested 必须提供至少一条 findings');
  }
  if (verdict === 'accepted') {
    const blocking = findings.filter((f) => f.priority === 'P0' || f.priority === 'P1');
    if (blocking.length > 0) {
      errors.push(`verdict=accepted 不能包含未解决的 P0/P1 问题：${blocking.map((f) => `${f.id}(${f.priority})`).join(', ')}`);
    }
  }

  const categories = isPlainObject(review.categories) ? review.categories : {};
  const reviewer = typeof review.reviewer === 'string' && review.reviewer.trim() ? review.reviewer.trim() : 'plan-agent';
  const notes = typeof review.notes === 'string' ? review.notes.trim() : '';

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    errors: [],
    review: {
      schemaVersion: PLAN_SCHEMA_VERSION,
      reviewer,
      verdict,
      summary,
      categories,
      findings,
      ...(notes ? { notes } : {}),
    },
  };
}
