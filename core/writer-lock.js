/**
 * Shared cross-process workspace single-writer lock for Scheme A, C2, and D.
 *
 * Key invariant: NEVER steal a lock from a live process solely due to age.
 * A lock may only be automatically reclaimed after confirming its owning PID
 * has exited on the same host.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJson, normalizeLf, readJsonUtf8, stripBom } from './workspace.js';

export const WRITER_LOCK_FILE = 'writer.lock';
export const ACTIVE_PLAN_STATUSES = new Set([
  'ready',
  'running',
  'paused',
  'blocked',
  'awaiting_review',
  'repair_pending',
]);

export function locksDir(workspaceRoot, opts = {}) {
  const explicit = String(opts.locksDir || process.env.KIRARA_LOCKS_DIR || '').trim();
  if (explicit) return resolve(workspaceRoot, explicit);
  return join(resolve(workspaceRoot), '.kirara-dev', 'locks');
}

export function writerLockPath(workspaceRoot, opts = {}) {
  return join(locksDir(workspaceRoot, opts), WRITER_LOCK_FILE);
}

/**
 * Check whether a PID is still alive on the local host.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

export function readWriterLock(workspaceRoot, opts = {}) {
  const lockFile = writerLockPath(workspaceRoot, opts);
  if (!existsSync(lockFile)) return null;
  try {
    const raw = stripBom(readFileSync(lockFile, 'utf8'));
    const data = JSON.parse(normalizeLf(raw));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { corrupted: true, lockFile, error: 'writer.lock 内容不是有效的 JSON 对象' };
    }
    const sameHost = !data.host || data.host === hostname();
    const alive = sameHost ? isPidAlive(Number(data.pid)) : true;
    return { ...data, lockFile, sameHost, alive, corrupted: false };
  } catch (err) {
    return {
      corrupted: true,
      lockFile,
      error: `writer.lock 解析失败：${String(err?.message ?? err)}`,
    };
  }
}

function ownerMatches(holder, allowOwner) {
  if (!holder || !allowOwner) return false;
  if (allowOwner.nonce && holder.nonce && allowOwner.nonce === holder.nonce) return true;
  if (allowOwner.ownerType && holder.ownerType !== allowOwner.ownerType) return false;
  if (allowOwner.ownerId && holder.ownerId !== allowOwner.ownerId) return false;
  if (allowOwner.round !== undefined && holder.round !== allowOwner.round) return false;
  if (allowOwner.pid !== undefined && holder.pid !== allowOwner.pid) return false;
  return Boolean(allowOwner.ownerType || allowOwner.ownerId);
}

function tryCreateExclusive(lockFile, payload) {
  mkdirSync(dirname(lockFile), { recursive: true });
  let fd;
  try {
    fd = openSync(lockFile, 'wx', 0o600);
    const buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    writeSync(fd, buf);
    return { ok: true };
  } catch (err) {
    if (err && err.code === 'EEXIST') return { ok: false, exists: true };
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Atomically acquire the workspace writer lock.
 * Fails closed if held by a live process or corrupted (unless explicitly allowed).
 */
export function acquireWriterLock(workspaceRoot, spec = {}, opts = {}) {
  const lockFile = writerLockPath(workspaceRoot, opts);
  const nowIso = new Date().toISOString();
  const payload = {
    schemaVersion: 1,
    ownerType: String(spec.ownerType || 'scheme_d'),
    ownerId: String(spec.ownerId || ''),
    executor: String(spec.executor || ''),
    ...(spec.round !== undefined ? { round: Number(spec.round) } : {}),
    pid: Number.isInteger(spec.pid) ? spec.pid : process.pid,
    ...(Number.isInteger(spec.childPid) ? { childPid: spec.childPid } : {}),
    host: hostname(),
    nonce: spec.nonce || randomBytes(8).toString('hex'),
    acquiredAt: nowIso,
    heartbeatAt: nowIso,
    status: 'active',
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const created = tryCreateExclusive(lockFile, payload);
    if (created.ok) {
      return { ok: true, lockFile, lock: payload };
    }

    const holder = readWriterLock(workspaceRoot, opts);
    if (!holder) continue;

    if (holder.corrupted) {
      return {
        ok: false,
        code: 'LOCK_CORRUPTED',
        lockFile,
        error: `工作区写锁文件已损坏，拒绝覆盖现场：${holder.error}`,
        holder,
      };
    }

    if (ownerMatches(holder, opts.allowOwner)) {
      const refreshed = {
        ...holder,
        ...payload,
        acquiredAt: holder.acquiredAt || nowIso,
        heartbeatAt: nowIso,
      };
      delete refreshed.lockFile;
      delete refreshed.sameHost;
      delete refreshed.alive;
      delete refreshed.corrupted;
      atomicWriteJson(lockFile, refreshed);
      return { ok: true, lockFile, lock: refreshed, reentered: true };
    }

    if (holder.alive) {
      return {
        ok: false,
        code: 'LOCK_HELD',
        lockFile,
        error:
          `单写者锁冲突：工作区正由 ${holder.ownerType}/${holder.ownerId || '(unknown)'}` +
          `${holder.round ? ` 第 ${holder.round} 轮` : ''}（pid=${holder.pid}${holder.executor ? `, ${holder.executor}` : ''}）持有。`,
        holder,
      };
    }

    // Confirmed dead process on same host -> safe to remove stale lock and retry wx create.
    try {
      const latest = readWriterLock(workspaceRoot, opts);
      if (latest && !latest.corrupted && !latest.alive && latest.nonce === holder.nonce) {
        unlinkSync(lockFile);
      }
    } catch {
      /* retry loop will re-check */
    }
  }

  return {
    ok: false,
    code: 'LOCK_CONTENTION',
    lockFile,
    error: '工作区写锁竞争激烈，未能获取锁，请稍后重试。',
  };
}

/**
 * Update heartbeat and optional childPid/status on a held lock owned by caller.
 */
export function heartbeatWriterLock(workspaceRoot, ownerMatch, patch = {}, opts = {}) {
  const lockFile = writerLockPath(workspaceRoot, opts);
  const holder = readWriterLock(workspaceRoot, opts);
  if (!holder || holder.corrupted) return { ok: false, reason: 'missing_or_corrupted' };
  if (!ownerMatches(holder, ownerMatch)) return { ok: false, reason: 'not_owner' };
  const next = {
    ...holder,
    heartbeatAt: new Date().toISOString(),
    ...(patch.childPid !== undefined ? { childPid: patch.childPid } : {}),
    ...(patch.executor !== undefined ? { executor: patch.executor } : {}),
    ...(patch.pid !== undefined ? { pid: patch.pid } : {}),
  };
  delete next.lockFile;
  delete next.sameHost;
  delete next.alive;
  delete next.corrupted;
  atomicWriteJson(lockFile, next);
  return { ok: true, lock: next };
}

/**
 * Release the workspace writer lock only if held by the matching owner (or dead).
 */
export function releaseWriterLock(workspaceRoot, ownerMatch, opts = {}) {
  const lockFile = writerLockPath(workspaceRoot, opts);
  if (!existsSync(lockFile)) return { ok: true, released: false };
  const holder = readWriterLock(workspaceRoot, opts);
  if (!holder || holder.corrupted) return { ok: false, reason: 'corrupted' };
  if (ownerMatch && !ownerMatches(holder, ownerMatch)) {
    return { ok: false, reason: 'not_owner', holder };
  }
  try {
    unlinkSync(lockFile);
    return { ok: true, released: true };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, released: false };
    return { ok: false, reason: String(err?.message ?? err) };
  }
}

/**
 * Explicitly recover a stale lock only after verifying the owning PID has exited.
 */
export function recoverStaleWriterLock(workspaceRoot, opts = {}) {
  const holder = readWriterLock(workspaceRoot, opts);
  if (!holder) return { ok: true, recovered: false, reason: 'no_lock' };
  if (holder.corrupted) {
    return { ok: false, recovered: false, reason: 'corrupted', error: holder.error };
  }
  if (holder.alive) {
    return {
      ok: false,
      recovered: false,
      reason: 'process_alive',
      error: `原执行者进程仍在运行（pid=${holder.pid}, ${holder.ownerType}/${holder.ownerId}），禁止抢占写锁。`,
      holder,
    };
  }
  try {
    unlinkSync(holder.lockFile);
    return { ok: true, recovered: true, previousHolder: holder };
  } catch (err) {
    return { ok: false, recovered: false, reason: String(err?.message ?? err) };
  }
}

/**
 * Resolve Scheme A handoff root without importing handoff.js (avoids circular imports).
 */
function handoffDirForCheck(workspaceRoot, opts = {}) {
  const configured = String(opts.handoffDir || process.env.KIRARA_HANDOFF_DIR || '').trim();
  if (configured) return resolve(workspaceRoot, configured);
  const primary = join(workspaceRoot, '.kirara-dev', 'handoff');
  if (existsSync(join(primary, 'latest.json'))) return primary;
  const legacyAlt = join(workspaceRoot, '.kirara-handoff');
  if (!existsSync(primary) && existsSync(join(legacyAlt, 'latest.json'))) return legacyAlt;
  return primary;
}

/**
 * Resolve Scheme D plans root without importing plan-store.js (avoids circular imports).
 */
function plansDirForCheck(workspaceRoot, opts = {}) {
  const configured = String(opts.plansDir || process.env.KIRARA_PLANS_DIR || '').trim();
  if (configured) return resolve(workspaceRoot, configured);
  return join(resolve(workspaceRoot), '.kirara-dev', 'plans');
}

function readActivePlanConflicts(workspaceRoot, opts = {}) {
  const root = plansDirForCheck(workspaceRoot, opts);
  if (!existsSync(root)) return [];
  const conflicts = [];
  let entries = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^KP-\d{8}-\d{3,}$/.test(name)) continue;
    const meta = readJsonUtf8(join(root, name, 'meta.json'), null);
    if (!meta || typeof meta !== 'object') continue;
    if (ACTIVE_PLAN_STATUSES.has(meta.status)) {
      conflicts.push({
        ownerType: 'scheme_d',
        ownerId: meta.planId || name,
        status: meta.status,
        round: meta.currentRound,
        mode: meta.mode,
      });
    }
  }
  return conflicts;
}

/**
 * Cross-scheme write conflict check used by Scheme A (handoff open),
 * Scheme C2 (headless-docs delegation), and Scheme D (dispatch/pickup/resume).
 */
export function checkWorkspaceWriteConflict(workspaceRoot, opts = {}, { allowPlanId = '', allowHandoffId = '', checkSchemeA = true, checkSchemeD = true, checkLock = true, allowOwner = null } = {}) {
  if (checkLock) {
    const holder = readWriterLock(workspaceRoot, opts);
    if (holder?.corrupted) {
      return {
        blocked: true,
        code: 'LOCK_CORRUPTED',
        error: `单写者锁文件损坏：${holder.error}`,
        holder,
      };
    }
    if (holder && holder.alive && !ownerMatches(holder, allowOwner)) {
      return {
        blocked: true,
        code: 'LOCK_HELD',
        error:
          `单写者锁拦截：当前工作区正由 ${holder.ownerType}/${holder.ownerId || '(unknown)'}` +
          `${holder.round ? ` 第 ${holder.round} 轮` : ''}（pid=${holder.pid}）占用。`,
        holder,
      };
    }
  }

  if (checkSchemeA) {
    const hRoot = handoffDirForCheck(workspaceRoot, opts);
    const latest = readJsonUtf8(join(hRoot, 'latest.json'), null);
    const runId = latest?.runId || latest?.id || '';
    if (latest && latest.status === 'open' && (!allowHandoffId || runId !== allowHandoffId)) {
      return {
        blocked: true,
        code: 'SCHEME_A_OPEN',
        error:
          `单写者锁拦截：当前工作区存在 status="open" 的 Scheme A 交接任务（${runId}）。` +
          '在外部实现者完成写入并收尾前，禁止并发启动可写协作任务。',
        holder: { ownerType: 'scheme_a', ownerId: runId, status: 'open' },
      };
    }
  }

  if (checkSchemeD) {
    const activePlans = readActivePlanConflicts(workspaceRoot, opts).filter(
      (p) => !allowPlanId || p.ownerId !== allowPlanId,
    );
    if (activePlans.length > 0) {
      const p = activePlans[0];
      return {
        blocked: true,
        code: 'SCHEME_D_ACTIVE',
        error:
          `单写者锁拦截：当前工作区存在未结束的 Scheme D 开发计划（${p.ownerId}，status="${p.status}"` +
          `${p.round ? `，第 ${p.round} 轮` : ''}）。完成验收归档或取消前，禁止启动新的可写协作任务。`,
        holder: p,
      };
    }
  }

  return { blocked: false };
}
