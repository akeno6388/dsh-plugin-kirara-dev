/**
 * Persistent file store, round immutability, pagination, and git baseline
 * snapshot/diff for Scheme D (.kirara-dev/plans/).
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { spawnSafe } from './platform.js';
import {
  atomicWriteFile,
  atomicWriteJson,
  normalizeLf,
  stripBom,
  toPosix,
  toWorkspaceRelPath,
} from './workspace.js';

export const PLAN_ID_RE = /^KP-\d{8}-\d{3,}$/;
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BASELINE_FILES = 2000;

export function plansRoot(workspaceRoot, opts = {}) {
  const configured = String(opts.plansDir || process.env.KIRARA_PLANS_DIR || '').trim();
  if (configured) return resolve(workspaceRoot, configured);
  return join(resolve(workspaceRoot), '.kirara-dev', 'plans');
}

export function formatRound(round) {
  const n = Number(round);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`轮次编号必须是正整数，实际是：${String(round)}`);
  }
  return String(n).padStart(3, '0');
}

export function planDirOf(workspaceRoot, planId, opts = {}) {
  const id = String(planId || '').trim();
  if (!PLAN_ID_RE.test(id)) return null;
  const root = plansRoot(workspaceRoot, opts);
  const dir = resolve(root, id);
  const rel = relative(root, dir);
  if (!rel || rel.startsWith('..') || rel.includes(`${sep}..`)) return null;
  return dir;
}

export function roundDirOf(planDir, round) {
  return join(planDir, 'rounds', formatRound(round));
}

export function workspaceRelOrPosix(workspaceRoot, targetPath) {
  try {
    return toWorkspaceRelPath(workspaceRoot, targetPath);
  } catch {
    try {
      const rootReal = realpathSync(workspaceRoot);
      const targetReal = existsSync(targetPath) ? realpathSync(targetPath) : targetPath;
      return toWorkspaceRelPath(rootReal, targetReal);
    } catch {
      return toPosix(targetPath);
    }
  }
}

export function readJsonStrict(filePath) {
  if (!existsSync(filePath)) return { ok: false, missing: true, error: `文件不存在：${filePath}` };
  try {
    const raw = normalizeLf(stripBom(readFileSync(filePath, 'utf8')));
    const value = JSON.parse(raw);
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      corrupted: true,
      error: `JSON 文件已损坏：${filePath}（${String(err?.message ?? err)}）`,
    };
  }
}

export function readTextSafe(filePath) {
  if (!existsSync(filePath)) return { ok: false, missing: true, error: `文件不存在：${filePath}` };
  try {
    return { ok: true, text: normalizeLf(stripBom(readFileSync(filePath, 'utf8'))) };
  } catch (err) {
    return { ok: false, error: `读取文件失败：${filePath}（${String(err?.message ?? err)}）` };
  }
}

/**
 * Paginate any long UTF-8 file so tool outputs never dump massive plans or logs.
 */
export function readFilePage(filePath, { offset = 0, limit = 8000 } = {}) {
  const res = readTextSafe(filePath);
  if (!res.ok) return res;
  const text = res.text;
  const safeOffset = Math.max(0, Math.min(Number(offset) || 0, text.length));
  const safeLimit = Math.max(100, Math.min(Number(limit) || 8000, 32000));
  const slice = text.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  return {
    ok: true,
    text: slice,
    offset: safeOffset,
    limit: safeLimit,
    totalChars: text.length,
    nextOffset,
    hasMore: nextOffset < text.length,
  };
}

/**
 * Reserve a fresh plan directory atomically (`KP-YYYYMMDD-NNN`).
 */
export function allocatePlanId(workspaceRoot, opts = {}, now = new Date()) {
  const root = plansRoot(workspaceRoot, opts);
  mkdirSync(root, { recursive: true });
  const p = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const prefix = `KP-${day}-`;

  let maxSeq = 0;
  try {
    for (const name of readdirSync(root)) {
      if (name.startsWith(prefix)) {
        const n = Number(name.slice(prefix.length));
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
    }
  } catch {
    /* ignore */
  }

  for (let i = 1; i <= 500; i += 1) {
    const seq = maxSeq + i;
    const planId = `${prefix}${String(seq).padStart(3, '0')}`;
    const dir = join(root, planId);
    try {
      mkdirSync(dir);
      return { planId, dir };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('无法分配新的 planId（当天序号已满或目录竞争）');
}

export function listPlanIds(workspaceRoot, opts = {}) {
  const root = plansRoot(workspaceRoot, opts);
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root)
      .filter((n) => PLAN_ID_RE.test(n))
      .sort();
  } catch {
    return [];
  }
}

export function readLatestPlan(workspaceRoot, opts = {}) {
  const latestPath = join(plansRoot(workspaceRoot, opts), 'latest.json');
  const res = readJsonStrict(latestPath);
  if (!res.ok) return null;
  return res.value && typeof res.value === 'object' ? res.value : null;
}

export function writeLatestPlan(workspaceRoot, meta, opts = {}) {
  const latestPath = join(plansRoot(workspaceRoot, opts), 'latest.json');
  const relDir = workspaceRelOrPosix(workspaceRoot, planDirOf(workspaceRoot, meta.planId, opts) || '');
  atomicWriteJson(latestPath, {
    schemaVersion: 1,
    planId: meta.planId,
    title: meta.title,
    status: meta.status,
    currentRound: meta.currentRound,
    mode: meta.mode || null,
    dir: relDir,
    updatedAt: meta.updatedAt || new Date().toISOString(),
  });
  return latestPath;
}

/**
 * Append a structured event line to `events.jsonl` (UTF-8 LF, no secrets).
 */
export function appendPlanEvent(planDir, event) {
  const file = join(planDir, 'events.jsonl');
  mkdirSync(planDir, { recursive: true });
  const record = {
    ts: new Date().toISOString(),
    ...event,
  };
  appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8' });
  return record;
}

export function readPlanEvents(planDir, { limit = 50, offset = 0 } = {}) {
  const file = join(planDir, 'events.jsonl');
  const res = readTextSafe(file);
  if (!res.ok) return { ok: true, events: [], total: 0, hasMore: false };
  const lines = res.text.split('\n').filter(Boolean);
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const slice = lines.slice(safeOffset, safeOffset + safeLimit);
  const events = slice.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { corrupted: true, raw: line.slice(0, 200) };
    }
  });
  return {
    ok: true,
    events,
    total: lines.length,
    offset: safeOffset,
    nextOffset: safeOffset + slice.length,
    hasMore: safeOffset + slice.length < lines.length,
  };
}

/**
 * Short cooperative spin lock for atomic read-modify-write on meta.json / progress.json.
 */
function withMetaLock(planDir, fn) {
  const lockPath = join(planDir, '.meta.lock');
  mkdirSync(planDir, { recursive: true });
  let fd;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}\n`);
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10000) unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 + attempt * 5);
      } catch {
        const until = Date.now() + 20;
        while (Date.now() < until) { /* busy */ }
      }
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}

export function readPlanMeta(planDir) {
  return readJsonStrict(join(planDir, 'meta.json'));
}

export function readPlanProgress(planDir) {
  return readJsonStrict(join(planDir, 'progress.json'));
}

export function readPlanSpec(planDir) {
  return readJsonStrict(join(planDir, 'plan.json'));
}

/**
 * Atomically update `meta.json` with monotonic `version` optimistic concurrency check.
 */
export function updatePlanMeta(workspaceRoot, planDir, mutator, { expectedVersion, opts = {} } = {}) {
  return withMetaLock(planDir, () => {
    const metaRes = readPlanMeta(planDir);
    if (!metaRes.ok) return metaRes;
    const current = metaRes.value;
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        error: `计划状态版本冲突：期望 version=${expectedVersion}，实际 version=${current.version}（可能被其他进程修改）。`,
      };
    }
    const nextRaw = mutator({ ...current });
    if (nextRaw && nextRaw.__abort) {
      return { ok: false, code: nextRaw.code || 'ABORTED', error: nextRaw.error };
    }
    const nowIso = new Date().toISOString();
    const next = {
      ...nextRaw,
      version: (Number(current.version) || 0) + 1,
      updatedAt: nowIso,
    };
    atomicWriteJson(join(planDir, 'meta.json'), next);
    writeLatestPlan(workspaceRoot, next, opts);
    return { ok: true, meta: next };
  });
}

/**
 * Write an immutable round file (refuses to overwrite existing historical files).
 */
export function writeRoundImmutableJson(planDir, round, filename, value) {
  const rDir = roundDirOf(planDir, round);
  mkdirSync(rDir, { recursive: true });
  const target = join(rDir, filename);
  if (existsSync(target)) {
    throw new Error(`历史轮次保护：不允许覆盖已存在的 ${filename}（round ${formatRound(round)}）`);
  }
  atomicWriteJson(target, value);
  return target;
}

export function writeRoundImmutableFile(planDir, round, filename, content) {
  const rDir = roundDirOf(planDir, round);
  mkdirSync(rDir, { recursive: true });
  const target = join(rDir, filename);
  if (existsSync(target)) {
    throw new Error(`历史轮次保护：不允许覆盖已存在的 ${filename}（round ${formatRound(round)}）`);
  }
  atomicWriteFile(target, content);
  return target;
}

export function ensureRoundSubdirs(planDir, round) {
  const rDir = roundDirOf(planDir, round);
  mkdirSync(join(rDir, 'logs'), { recursive: true });
  mkdirSync(join(rDir, 'shots'), { recursive: true });
  return rDir;
}

export function readRoundArtifactJson(planDir, round, filename) {
  return readJsonStrict(join(roundDirOf(planDir, round), filename));
}

export function readRoundArtifactText(planDir, round, filename) {
  return readTextSafe(join(roundDirOf(planDir, round), filename));
}

function hashFileSafe(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    if (st.size > MAX_HASH_FILE_BYTES) return `size:${st.size}`;
    return createHash('sha256').update(readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

async function inspectGitRepo(repoAbs, workspaceRoot) {
  const topRes = await spawnSafe('git', ['rev-parse', '--show-toplevel'], { cwd: repoAbs, timeoutMs: 8000 });
  if (!topRes.ok) {
    return { isGitRepo: false, files: {} };
  }
  const gitRoot = resolve(topRes.stdout.trim());
  const headRes = await spawnSafe('git', ['rev-parse', 'HEAD'], { cwd: repoAbs, timeoutMs: 8000 });
  const head = headRes.ok ? headRes.stdout.trim() : null;
  const branchRes = await spawnSafe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoAbs, timeoutMs: 8000 });
  const branch = branchRes.ok ? branchRes.stdout.trim() : null;

  const statusRes = await spawnSafe('git', ['status', '--porcelain=v1', '-uall', '-z'], {
    cwd: gitRoot,
    timeoutMs: 15000,
  });
  const dirty = [];
  const files = {};
  if (statusRes.ok && statusRes.stdout) {
    const entries = statusRes.stdout.split('\0').filter(Boolean);
    for (let i = 0; i < entries.length && dirty.length < MAX_BASELINE_FILES; i += 1) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      let filePath = entry.slice(3);
      if (code.includes('R') || code.includes('C')) {
        // -z rename format puts old path in next NUL entry
        i += 1;
      }
      const abs = join(gitRoot, filePath);
      const wsRel = workspaceRelOrPosix(workspaceRoot, abs);
      const hash = hashFileSafe(abs);
      dirty.push({ path: wsRel, code: code.trim() || code });
      files[wsRel] = { code: code.trim() || code, hash };
    }
  }

  return {
    isGitRepo: true,
    gitRoot: workspaceRelOrPosix(workspaceRoot, gitRoot),
    head,
    branch,
    dirtyCount: dirty.length,
    dirty,
    files,
  };
}

/**
 * Capture pre-execution baseline for every project referenced by the plan.
 */
export async function captureWorkspaceBaseline(workspaceRoot, resolvedProjects = []) {
  const repos = {};
  const seenGitRoots = new Set();
  for (const proj of resolvedProjects) {
    const info = await inspectGitRepo(proj.absDir, workspaceRoot);
    const key = info.isGitRepo ? info.gitRoot : proj.path;
    if (seenGitRoots.has(key)) continue;
    seenGitRoots.add(key);
    repos[key] = info;
  }
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    repos,
  };
}

/**
 * Compare current workspace state against a captured baseline to isolate changes
 * made during this execution round (preserving user's preexisting dirty files).
 */
export async function diffWorkspaceBaseline(workspaceRoot, baseline, resolvedProjects = []) {
  const current = await captureWorkspaceBaseline(workspaceRoot, resolvedProjects);
  const preexistingUnchanged = [];
  const changedByRound = [];
  const headMoved = [];

  const allKeys = new Set([...Object.keys(baseline?.repos || {}), ...Object.keys(current.repos || {})]);
  for (const key of allKeys) {
    const before = baseline?.repos?.[key];
    const after = current.repos?.[key];
    if (!after?.isGitRepo) continue;
    if (before?.isGitRepo && before.head && after.head && before.head !== after.head) {
      headMoved.push({ repo: key, from: before.head, to: after.head });
    }
    const beforeFiles = before?.files || {};
    const afterFiles = after.files || {};

    for (const [relPath, info] of Object.entries(afterFiles)) {
      const prev = beforeFiles[relPath];
      if (!prev) {
        changedByRound.push({ path: relPath, kind: 'new_or_modified', code: info.code });
      } else if (prev.hash !== info.hash || prev.code !== info.code) {
        changedByRound.push({ path: relPath, kind: 'modified_since_baseline', code: info.code });
      } else {
        preexistingUnchanged.push(relPath);
      }
    }
    for (const relPath of Object.keys(beforeFiles)) {
      if (!(relPath in afterFiles)) {
        changedByRound.push({ path: relPath, kind: 'reverted_or_committed_since_baseline' });
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    headMoved,
    preexistingUnchanged: preexistingUnchanged.sort(),
    changedByRound: changedByRound.sort((a, b) => a.path.localeCompare(b.path)),
    current,
  };
}
