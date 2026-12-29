/**
 * Scheme D lifecycle, task dependency scheduler, progress persistence,
 * and native `kirara_plan` execution actions.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  isPathInScope,
  validatePlanInput,
  validateReceiptInput,
} from './plan-contract.js';
import {
  allocatePlanId,
  appendPlanEvent,
  captureWorkspaceBaseline,
  diffWorkspaceBaseline,
  ensureRoundSubdirs,
  listPlanIds,
  planDirOf,
  readFilePage,
  readLatestPlan,
  readPlanEvents,
  readPlanMeta,
  readPlanProgress,
  readPlanSpec,
  readRoundArtifactJson,
  readRoundArtifactText,
  roundDirOf,
  updatePlanMeta,
  workspaceRelOrPosix,
  writeLatestPlan,
  writeRoundImmutableFile,
  writeRoundImmutableJson,
} from './plan-store.js';
import {
  buildExecutionProtocol,
  buildTodoList,
  desktopPickupPrompt,
  renderReceiptMarkdown,
} from './plan-prompts.js';
import {
  acquireWriterLock,
  checkWorkspaceWriteConflict,
  isPidAlive,
  readWriterLock,
  recoverStaleWriterLock,
  releaseWriterLock,
} from './writer-lock.js';
import {
  atomicWriteFile,
  atomicWriteJson,
  fromWorkspaceRelPath,
  resolveWorkspaceRoot,
  toPosix,
} from './workspace.js';
import { killProcessTree } from './platform.js';

export const TERMINAL_STATUSES = new Set(['closed', 'cancelled']);
export const WAIT_STOP_STATUSES = new Set([
  'awaiting_review',
  'repair_pending',
  'paused',
  'blocked',
  'accepted',
  'closed',
  'cancelled',
]);

const ALLOWED_TRANSITIONS = {
  draft: new Set(['ready', 'cancelled']),
  ready: new Set(['running', 'paused', 'cancelled']),
  running: new Set(['paused', 'blocked', 'awaiting_review', 'cancelled']),
  paused: new Set(['running', 'ready', 'cancelled']),
  blocked: new Set(['ready', 'paused', 'running', 'cancelled']),
  awaiting_review: new Set(['accepted', 'repair_pending', 'cancelled']),
  repair_pending: new Set(['ready', 'cancelled']),
  accepted: new Set(['closed', 'cancelled']),
  closed: new Set([]),
  cancelled: new Set([]),
};

function canTransition(from, to) {
  return Boolean(ALLOWED_TRANSITIONS[from]?.has(to));
}

function hashFileIfExists(workspaceRoot, relPath) {
  try {
    const abs = fromWorkspaceRelPath(workspaceRoot, relPath);
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
    return createHash('sha256').update(readFileSync(abs)).digest('hex');
  } catch {
    return null;
  }
}

function computeProgressCounts(tasks = [], taskStates = {}) {
  const counts = { total: tasks.length, done: 0, inProgress: 0, pending: 0, failed: 0, blocked: 0, skipped: 0 };
  for (const t of tasks) {
    const st = taskStates[t.id]?.status || 'pending';
    if (st === 'done') counts.done += 1;
    else if (st === 'in_progress') counts.inProgress += 1;
    else if (st === 'failed') counts.failed += 1;
    else if (st === 'blocked') counts.blocked += 1;
    else if (st === 'skipped') counts.skipped += 1;
    else counts.pending += 1;
  }
  return counts;
}

function findNextExecutableTask(tasks = [], taskStates = {}) {
  const blockedByDeps = [];
  for (const t of tasks) {
    const st = taskStates[t.id]?.status || 'pending';
    if (st !== 'pending') continue;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    const unmet = deps.filter((d) => (taskStates[d]?.status || 'pending') !== 'done');
    if (unmet.length === 0) {
      return { task: t, blockedByDeps };
    }
    const hardFailed = unmet.filter((d) => {
      const dst = taskStates[d]?.status;
      return dst === 'failed' || dst === 'blocked' || dst === 'skipped';
    });
    if (hardFailed.length > 0) {
      blockedByDeps.push({ id: t.id, title: t.title, failedDeps: hardFailed });
    }
  }
  return { task: null, blockedByDeps };
}

function getLockMatchFromEnv(planId, round) {
  const envNonce = String(process.env.KIRARA_PLAN_LOCK_NONCE || '').trim();
  if (envNonce) return { nonce: envNonce };
  return { ownerType: 'scheme_d', ownerId: planId, round };
}

function resolveCandidatePlanId(base, opts, explicitPlanId, requiredStatus = null) {
  const wanted = String(explicitPlanId || '').trim();
  if (wanted) return { ok: true, planId: wanted };
  const ids = listPlanIds(base, opts);
  if (ids.length === 0) {
    return { ok: false, error: '当前工作区没有任何 Scheme D 开发计划。' };
  }
  if (requiredStatus) {
    const matches = [];
    for (const id of ids) {
      const pDir = planDirOf(base, id, opts);
      const metaRes = readPlanMeta(pDir);
      if (metaRes.ok && metaRes.value.status === requiredStatus) {
        matches.push({ planId: id, title: metaRes.value.title, round: metaRes.value.currentRound, mode: metaRes.value.mode });
      }
    }
    if (matches.length === 0) {
      return {
        ok: false,
        error: `当前没有 status="${requiredStatus}" 的开发计划。`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        candidates: matches,
        error: `存在多个 status="${requiredStatus}" 的开发计划，请显式指定 planId：${matches.map((m) => m.planId).join(', ')}`,
      };
    }
    return { ok: true, planId: matches[0].planId };
  }
  const latest = readLatestPlan(base, opts);
  if (latest?.planId) return { ok: true, planId: latest.planId };
  return { ok: true, planId: ids[ids.length - 1] };
}

function resolveRoundTasks(pDir, round) {
  return readRoundArtifactJson(pDir, round, 'tasks.json');
}

/**
 * Reconcile a running headless plan whose worker process exited unexpectedly
 * without submitting a receipt. Never marks a plan done without a valid receipt.
 */
export function reconcileHeadlessWorkerState(base, pDir, opts = {}) {
  const metaRes = readPlanMeta(pDir);
  if (!metaRes.ok) return metaRes;
  const meta = metaRes.value;
  if (meta.mode !== 'headless' || !meta.worker) {
    return metaRes;
  }
  if (meta.status !== 'running' && meta.status !== 'ready') {
    return metaRes;
  }
  const workerPid = Number(meta.worker.pid);
  if (Number.isInteger(workerPid) && workerPid > 0 && isPidAlive(workerPid)) {
    return metaRes;
  }
  // Check if receipt exists despite running status
  const receiptPath = join(roundDirOf(pDir, meta.currentRound), 'receipt.json');
  if (existsSync(receiptPath)) return metaRes;

  const reason =
    meta.status === 'ready'
      ? 'headless_worker_exited_before_pickup'
      : 'headless_worker_exited_without_receipt';
  const upd = updatePlanMeta(
    base,
    pDir,
    (m) => ({
      ...m,
      status: 'paused',
      pauseReason: reason,
      worker: {
        ...m.worker,
        exitedAt: new Date().toISOString(),
        abnormalExit: true,
      },
    }),
    { expectedVersion: meta.version, opts },
  );
  if (upd.ok) {
    releaseWriterLock(base, { ownerType: 'scheme_d', ownerId: meta.planId }, opts);
    appendPlanEvent(pDir, {
      type: 'worker_abnormal_exit',
      round: meta.currentRound,
      workerPid,
      reason: '进程已退出但缺少合法回执，已保存进度并转入 paused',
    });
    return { ok: true, value: upd.meta };
  }
  return metaRes;
}

/**
 * Submit / preview a Scheme D development plan.
 */
export function submitPlan(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const preview = args.preview === true;

  const validated = validatePlanInput(
    { markdown: args.markdown, plan: args.plan },
    base,
  );
  if (!validated.ok) {
    return {
      ok: false,
      preview,
      errors: validated.errors,
      warnings: validated.warnings,
      error: `计划校验未通过（${validated.errors.length} 项）：${validated.errors[0]}`,
    };
  }

  const summary = {
    title: validated.plan.title,
    source: validated.plan.source,
    taskCount: validated.plan.tasks.length,
    executionOrder: validated.order.map((t) => t.id),
    projects: validated.resolvedProjects.map((p) => ({
      id: p.id,
      kind: p.kind,
      path: p.path,
    })),
    hasUiTasks: validated.plan.tasks.some((t) => t.verification?.ui === true),
    digest: validated.digest,
  };

  if (preview) {
    return {
      ok: true,
      preview: true,
      ...summary,
      warnings: validated.warnings,
      tasks: validated.order.map((t) => ({
        id: t.id,
        title: t.title,
        dependsOn: t.dependsOn,
        scope: t.scope,
        acceptanceCount: t.acceptance.length,
        verification: t.verification,
      })),
      nextAction: '确认无误后将 preview 设为 false 正式创建草稿并获得 planId。',
    };
  }

  const { planId, dir: pDir } = allocatePlanId(base, opts);
  const nowIso = new Date().toISOString();
  const round = 1;

  atomicWriteFile(join(pDir, 'plan.md'), validated.markdown);
  atomicWriteJson(join(pDir, 'plan.json'), validated.plan);
  ensureRoundSubdirs(pDir, round);
  writeRoundImmutableJson(pDir, round, 'tasks.json', {
    schemaVersion: 1,
    planId,
    round,
    isRepair: false,
    roundDigest: validated.digest,
    tasks: validated.order,
  });

  const progress = {
    schemaVersion: 1,
    planId,
    round,
    status: 'pending',
    currentTask: null,
    tasks: Object.fromEntries(validated.order.map((t) => [t.id, { status: 'pending' }])),
    updatedAt: nowIso,
  };
  atomicWriteJson(join(pDir, 'progress.json'), progress);

  const meta = {
    schemaVersion: 1,
    version: 1,
    planId,
    title: validated.plan.title,
    source: validated.plan.source,
    status: 'draft',
    currentRound: round,
    mode: null,
    digest: validated.digest,
    workspaceRoot: base,
    projects: validated.resolvedProjects.map((p) => ({
      id: p.id,
      kind: p.kind,
      ...(p.key ? { key: p.key } : {}),
      path: p.path,
    })),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  atomicWriteJson(join(pDir, 'meta.json'), meta);
  writeLatestPlan(base, meta, opts);

  appendPlanEvent(pDir, {
    type: 'plan_submitted',
    round,
    title: validated.plan.title,
    taskCount: validated.order.length,
    digest: validated.digest,
  });

  return {
    ok: true,
    preview: false,
    planId,
    status: 'draft',
    round,
    dir: workspaceRelOrPosix(base, pDir),
    ...summary,
    warnings: validated.warnings,
    nextAction: `获得用户授权后，调用 kirara_plan_dispatch({ planId: "${planId}", round: 1, mode: "headless"|"desktop", expectedDigest: "${validated.digest}" })`,
  };
}

/**
 * Confirm and dispatch a draft plan or a confirmed repair round.
 */
export async function dispatchPlan(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const planId = String(args.planId || '').trim();
  const mode = String(args.mode || 'desktop').trim().toLowerCase();
  if (!['desktop', 'headless'].includes(mode)) {
    return { ok: false, error: `mode 必须是 desktop 或 headless，实际是：${mode}` };
  }

  const pDir = planDirOf(base, planId, opts);
  if (!pDir || !existsSync(pDir)) {
    return { ok: false, error: `计划不存在：${planId || '(空)'}` };
  }

  const metaRes = readPlanMeta(pDir);
  if (!metaRes.ok) return metaRes;
  const meta = metaRes.value;
  const round = args.round ? Number(args.round) : meta.currentRound;
  if (round !== meta.currentRound) {
    return { ok: false, planId, error: `轮次不匹配：请求 round=${round}，当前 round=${meta.currentRound}` };
  }

  if (meta.status !== 'draft' && meta.status !== 'repair_pending') {
    return {
      ok: false,
      planId,
      status: meta.status,
      error: `当前状态 "${meta.status}" 不允许派发（仅 draft 或已确认修复轮次的 repair_pending 可派发）。`,
    };
  }

  // Repair round must have confirmed tasks.json prepared first
  if (meta.status === 'repair_pending' && !meta.confirmedRoundDigest) {
    return {
      ok: false,
      planId,
      status: meta.status,
      error: '修复轮次尚未经过用户确认：请先调用 kirara_plan_review(action="confirm_repair", findingIds/priorities) 生成本轮修复任务和 digest。',
    };
  }

  const expectedDigest = String(args.expectedDigest || '').trim();
  const activeDigest = meta.status === 'repair_pending' ? meta.confirmedRoundDigest : meta.digest;
  if (!expectedDigest || expectedDigest !== activeDigest) {
    return {
      ok: false,
      planId,
      round,
      error: `计划摘要确认失效或不匹配：请重新预览并传入当前 digest（expectedDigest）。`,
      currentDigest: activeDigest,
    };
  }

  // Cross-scheme single-writer check
  const conflict = checkWorkspaceWriteConflict(base, opts, { allowPlanId: planId });
  if (conflict.blocked) {
    return { ok: false, planId, round, code: conflict.code, error: conflict.error };
  }

  // Capture pre-execution git baseline (once per round)
  const specRes = readPlanSpec(pDir);
  const resolvedProjects = (meta.projects || []).map((p) => ({
    ...p,
    absDir: fromWorkspaceRelPath(base, p.path),
  }));
  const baselinePath = join(roundDirOf(pDir, round), 'baseline.json');
  if (!existsSync(baselinePath)) {
    const baseline = await captureWorkspaceBaseline(base, resolvedProjects);
    writeRoundImmutableJson(pDir, round, 'baseline.json', baseline);
  }

  const upd = updatePlanMeta(
    base,
    pDir,
    (m) => ({
      ...m,
      status: 'ready',
      mode,
      dispatchedAt: new Date().toISOString(),
    }),
    { expectedVersion: meta.version, opts },
  );
  if (!upd.ok) return upd;

  appendPlanEvent(pDir, {
    type: 'plan_dispatched',
    round,
    mode,
    digest: activeDigest,
  });

  if (mode === 'desktop') {
    return {
      ok: true,
      planId,
      round,
      mode: 'desktop',
      status: 'ready',
      title: meta.title,
      digest: activeDigest,
      desktopPrompt: desktopPickupPrompt({ planId, round, title: meta.title }),
      nextAction: '等待桌面 DSH 接单执行；完成后用 kirara_plan_status 或 $kirara-review 验收。',
    };
  }

  // Headless execution mode
  const startWorker = opts.startWorker || (await import('./plan-runner.js')).startHeadlessPlanWorker;
  const timeoutMs = Number(args.timeoutMs) || opts.planTimeoutMs || 120 * 60 * 1000;
  const launch = await startWorker(
    {
      workspaceRoot: base,
      planId,
      round,
      title: meta.title,
      planPath: join(pDir, 'plan.md'),
      roundDir: roundDirOf(pDir, round),
      isRepair: round > 1,
      repairPlanPath: round > 1 ? join(roundDirOf(pDir, round), 'repair-plan.md') : '',
      timeoutMs,
    },
    opts,
  );

  if (!launch.ok) {
    appendPlanEvent(pDir, {
      type: 'headless_launch_failed',
      round,
      error: launch.error,
    });
    return {
      ok: false,
      planId,
      round,
      mode: 'headless',
      status: 'ready',
      error: launch.error,
      desktopFallbackHint: desktopPickupPrompt({ planId, round, title: meta.title }),
      nextAction: '无头启动失败（未静默切换执行方式）。修复诊断问题后重试，或显式改为 desktop 模式接单。',
    };
  }

  updatePlanMeta(base, pDir, (m) => ({
    ...m,
    worker: {
      pid: launch.workerPid,
      startedAt: new Date().toISOString(),
      logPath: launch.logPath,
      timeoutMs,
    },
  }), { opts });

  return {
    ok: true,
    planId,
    round,
    mode: 'headless',
    status: 'ready',
    workerPid: launch.workerPid,
    logPath: workspaceRelOrPosix(base, launch.logPath),
    timeoutMs,
    nextAction: `无头开发 Worker 已启动（pid=${launch.workerPid}）。请用 kirara_plan_status({ planId: "${planId}", detail: "progress", waitMs: 20000 }) 跟踪执行。`,
  };
}

/**
 * Query plan status, progress, receipt, review, history, or paginated plan markdown.
 * Supports bounded waitMs polling (max 30000 ms) for state transitions.
 */
export async function getPlanStatus(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const picked = resolveCandidatePlanId(base, opts, args.planId);
  if (!picked.ok) return { ok: false, error: picked.error };

  const planId = picked.planId;
  const pDir = planDirOf(base, planId, opts);
  if (!pDir || !existsSync(pDir)) {
    return { ok: false, planId, error: `计划不存在：${planId}` };
  }

  const waitMs = Math.max(0, Math.min(Number(args.waitMs) || 0, 30000));
  const detail = String(args.detail || 'summary').trim().toLowerCase();
  const initialMetaRes = reconcileHeadlessWorkerState(base, pDir, opts);
  if (!initialMetaRes.ok) return { ok: false, planId, error: initialMetaRes.error };
  const initialStatus = initialMetaRes.value.status;

  if (waitMs > 0 && !WAIT_STOP_STATUSES.has(initialStatus)) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(400, Math.max(50, deadline - Date.now()))));
      const nextMeta = reconcileHeadlessWorkerState(base, pDir, opts);
      if (!nextMeta.ok) break;
      if (nextMeta.value.status !== initialStatus || WAIT_STOP_STATUSES.has(nextMeta.value.status)) {
        break;
      }
    }
  }

  const metaRes = reconcileHeadlessWorkerState(base, pDir, opts);
  if (!metaRes.ok) return { ok: false, planId, error: metaRes.error };
  const meta = metaRes.value;
  const targetRound = args.round ? Number(args.round) : meta.currentRound;
  const progressRes = readPlanProgress(pDir);
  const tasksRes = resolveRoundTasks(pDir, targetRound);
  const tasks = tasksRes.ok ? tasksRes.value.tasks || [] : [];
  const taskStates = progressRes.ok && progressRes.value.round === targetRound ? progressRes.value.tasks || {} : {};
  const progress = computeProgressCounts(tasks, taskStates);
  const currentTask = progressRes.ok && progressRes.value.round === targetRound ? progressRes.value.currentTask : null;

  const nextAction =
    meta.status === 'draft'
      ? 'dispatch'
      : meta.status === 'ready'
        ? meta.mode === 'headless'
          ? 'wait'
          : 'pickup'
        : meta.status === 'running'
          ? 'wait'
          : meta.status === 'awaiting_review'
            ? 'review'
            : meta.status === 'repair_pending'
              ? meta.confirmedRoundDigest
                ? 'dispatch'
                : 'confirm_repair'
              : meta.status === 'accepted'
                ? 'archive'
                : meta.status === 'paused' || meta.status === 'blocked'
                  ? 'resume_or_cancel'
                  : 'none';

  const baseResp = {
    ok: true,
    planId,
    title: meta.title,
    round: meta.currentRound,
    inspectedRound: targetRound,
    status: meta.status,
    mode: meta.mode,
    progress,
    currentTask,
    digest: meta.status === 'repair_pending' && meta.confirmedRoundDigest ? meta.confirmedRoundDigest : meta.digest,
    ...(meta.worker ? { worker: meta.worker } : {}),
    ...(meta.pauseReason ? { pauseReason: meta.pauseReason } : {}),
    nextAction,
  };

  if (detail === 'summary') {
    return baseResp;
  }
  if (detail === 'progress') {
    return {
      ...baseResp,
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        dependsOn: t.dependsOn,
        status: taskStates[t.id]?.status || 'pending',
        ...(taskStates[t.id]?.note ? { note: taskStates[t.id].note } : {}),
      })),
    };
  }
  if (detail === 'receipt') {
    const recRes = readRoundArtifactJson(pDir, targetRound, 'receipt.json');
    const mdPage = readFilePage(join(roundDirOf(pDir, targetRound), 'receipt.md'), {
      offset: args.offset,
      limit: args.limit,
    });
    const diffRes = readRoundArtifactJson(pDir, targetRound, 'baseline-diff.json');
    if (!recRes.ok) {
      return { ...baseResp, receipt: null, message: recRes.error };
    }
    return {
      ...baseResp,
      receipt: recRes.value,
      ...(diffRes.ok ? { baselineDiff: diffRes.value } : {}),
      ...(mdPage.ok ? { receiptMarkdown: mdPage } : {}),
    };
  }
  if (detail === 'review') {
    const revRes = readRoundArtifactJson(pDir, targetRound, 'review.json');
    const mdPage = readFilePage(join(roundDirOf(pDir, targetRound), 'review.md'), {
      offset: args.offset,
      limit: args.limit,
    });
    if (!revRes.ok) {
      return { ...baseResp, review: null, message: revRes.error };
    }
    return {
      ...baseResp,
      review: revRes.value,
      ...(mdPage.ok ? { reviewMarkdown: mdPage } : {}),
    };
  }
  if (detail === 'history') {
    const events = readPlanEvents(pDir, { offset: args.offset, limit: args.limit });
    const rounds = [];
    for (let r = 1; r <= meta.currentRound; r += 1) {
      const rec = readRoundArtifactJson(pDir, r, 'receipt.json');
      const rev = readRoundArtifactJson(pDir, r, 'review.json');
      rounds.push({
        round: r,
        hasReceipt: rec.ok,
        receiptStatus: rec.ok ? rec.value.status : null,
        hasReview: rev.ok,
        reviewVerdict: rev.ok ? rev.value.verdict : null,
      });
    }
    return { ...baseResp, rounds, events };
  }
  if (detail === 'plan') {
    const page = readFilePage(join(pDir, 'plan.md'), { offset: args.offset, limit: args.limit });
    return { ...baseResp, planMarkdown: page };
  }
  return { ok: false, error: `未知 detail 视图：${detail}（可选：summary / progress / receipt / review / history / plan）` };
}

/**
 * Control plan lifecycle: pause, resume, unblock, cancel, recover.
 * Cancellation never rolls back user workspace edits.
 */
export function controlPlan(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const picked = resolveCandidatePlanId(base, opts, args.planId);
  if (!picked.ok) return { ok: false, error: picked.error };

  const planId = picked.planId;
  const action = String(args.action || '').trim().toLowerCase();
  const reason = String(args.reason || '').trim();
  const pDir = planDirOf(base, planId, opts);
  if (!pDir || !existsSync(pDir)) {
    return { ok: false, planId, error: `计划不存在：${planId}` };
  }
  const metaRes = readPlanMeta(pDir);
  if (!metaRes.ok) return metaRes;
  const meta = metaRes.value;

  if (action === 'pause') {
    if (!canTransition(meta.status, 'paused')) {
      return { ok: false, planId, status: meta.status, error: `状态 ${meta.status} 不允许 pause。` };
    }
    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'paused', ...(reason ? { pauseReason: reason } : {}) }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return upd;
    releaseWriterLock(base, getLockMatchFromEnv(planId, meta.currentRound), opts);
    appendPlanEvent(pDir, { type: 'plan_paused', round: meta.currentRound, ...(reason ? { reason } : {}) });
    return { ok: true, planId, status: 'paused', round: meta.currentRound };
  }

  if (action === 'unblock') {
    if (meta.status !== 'blocked') {
      return { ok: false, planId, status: meta.status, error: `仅 blocked 状态允许 unblock（当前：${meta.status}）。` };
    }
    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'ready', unblockReason: reason || 'manual_unblock' }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return upd;
    appendPlanEvent(pDir, { type: 'plan_unblocked', round: meta.currentRound, ...(reason ? { reason } : {}) });
    return { ok: true, planId, status: 'ready', round: meta.currentRound };
  }

  if (action === 'resume') {
    if (meta.status !== 'paused' && meta.status !== 'blocked') {
      return { ok: false, planId, status: meta.status, error: `仅 paused/blocked 状态允许 resume（当前：${meta.status}）。` };
    }
    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'ready', resumedAt: new Date().toISOString() }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return upd;
    appendPlanEvent(pDir, { type: 'plan_resumed_to_ready', round: meta.currentRound, ...(reason ? { reason } : {}) });
    return {
      ok: true,
      planId,
      status: 'ready',
      round: meta.currentRound,
      nextAction: '已回到 ready，可通过桌面 kirara_plan({ action: "pickup" }) 或重新派发继续执行。',
    };
  }

  if (action === 'cancel') {
    if (TERMINAL_STATUSES.has(meta.status)) {
      return { ok: false, planId, status: meta.status, error: `计划已处于终态 ${meta.status}，无法再次取消。` };
    }
    // Best-effort terminate worker process tree if still alive
    if (meta.worker?.pid && isPidAlive(Number(meta.worker.pid))) {
      const wPid = Number(meta.worker.pid);
      try {
        killProcessTree({ pid: wPid, kill: (sig) => process.kill(wPid, sig) }, process.platform, 1000);
      } catch {
        /* ignore */
      }
    }
    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'cancelled', cancelledAt: new Date().toISOString(), ...(reason ? { cancelReason: reason } : {}) }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return upd;
    releaseWriterLock(base, { ownerType: 'scheme_d', ownerId: planId }, opts);
    appendPlanEvent(pDir, { type: 'plan_cancelled', round: meta.currentRound, ...(reason ? { reason } : {}) });
    return {
      ok: true,
      planId,
      status: 'cancelled',
      round: meta.currentRound,
      note: '已停止后续执行并保留当前工作区成果，未执行任何自动回滚。',
    };
  }

  if (action === 'recover') {
    const holder = readWriterLock(base, opts);
    if (holder && !holder.corrupted && holder.alive && !(holder.ownerType === 'scheme_d' && holder.ownerId === planId && !isPidAlive(Number(holder.pid)))) {
      return {
        ok: false,
        planId,
        error: `拒绝恢复/抢占：写锁进程仍在运行（pid=${holder.pid}, ${holder.ownerType}/${holder.ownerId}）。`,
      };
    }
    if (meta.worker?.pid && isPidAlive(Number(meta.worker.pid))) {
      return {
        ok: false,
        planId,
        error: `拒绝恢复/抢占：原无头 Worker 仍在运行（pid=${meta.worker.pid}）。`,
      };
    }
    const lockRec = recoverStaleWriterLock(base, opts);
    if (!lockRec.ok) return { ok: false, planId, error: lockRec.error };
    if (meta.status === 'running') {
      const upd = updatePlanMeta(
        base,
        pDir,
        (m) => ({ ...m, status: 'paused', pauseReason: reason || 'recovered_after_process_exit' }),
        { expectedVersion: meta.version, opts },
      );
      if (!upd.ok) return upd;
    }
    appendPlanEvent(pDir, { type: 'plan_recovered', round: meta.currentRound, ...(reason ? { reason } : {}) });
    return {
      ok: true,
      planId,
      recoveredLock: lockRec.recovered,
      status: meta.status === 'running' ? 'paused' : meta.status,
      nextAction: '现场已保留且过期写锁已清理；请核查后调用 resume 或 pickup 继续执行。',
    };
  }

  return { ok: false, error: `未知 control action：${action}（可选：pause / resume / unblock / cancel / recover）` };
}

/**
 * Native DSH execution tool entrypoint (`kirara_plan`).
 * Actions: pickup | status | next | report | finish | pause | resume
 */
export async function executePlanAction(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const action = String(args.action || '').trim().toLowerCase();

  if (action === 'pickup') {
    const picked = resolveCandidatePlanId(base, opts, args.planId, 'ready');
    if (!picked.ok) return { ok: false, action, ...picked };
    const planId = picked.planId;
    const pDir = planDirOf(base, planId, opts);
    if (!pDir || !existsSync(pDir)) {
      return { ok: false, action, planId, error: `计划目录不存在：${planId}` };
    }
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return { ok: false, action, planId, error: metaRes.error };
    const meta = metaRes.value;
    if (meta.status !== 'ready') {
      return {
        ok: false,
        action,
        planId,
        status: meta.status,
        error: `仅 status="ready" 的计划可被领取（当前：${meta.status}）。`,
      };
    }

    const round = args.round ? Number(args.round) : meta.currentRound;
    if (round !== meta.currentRound) {
      return { ok: false, action, planId, error: `轮次不匹配：请求 ${round}，当前 ${meta.currentRound}` };
    }

    const envNonce = String(process.env.KIRARA_PLAN_LOCK_NONCE || '').trim();
    const allowOwner = envNonce
      ? { nonce: envNonce }
      : { ownerType: 'scheme_d', ownerId: planId, round };

    const conflict = checkWorkspaceWriteConflict(base, opts, { allowPlanId: planId, allowOwner });
    if (conflict.blocked) {
      return { ok: false, action, planId, code: conflict.code, error: conflict.error };
    }

    const executor = envNonce ? 'headless-dev' : 'desktop';
    const lockRes = acquireWriterLock(
      base,
      {
        ownerType: 'scheme_d',
        ownerId: planId,
        executor,
        round,
        pid: process.pid,
        ...(envNonce ? { nonce: envNonce } : {}),
      },
      { ...opts, allowOwner },
    );
    if (!lockRes.ok) {
      return { ok: false, action, planId, code: lockRes.code, error: lockRes.error };
    }

    const resolvedProjects = (meta.projects || []).map((p) => ({
      ...p,
      absDir: fromWorkspaceRelPath(base, p.path),
    }));
    const rDir = ensureRoundSubdirs(pDir, round);
    const baselinePath = join(rDir, 'baseline.json');
    if (!existsSync(baselinePath)) {
      const baseline = await captureWorkspaceBaseline(base, resolvedProjects);
      writeRoundImmutableJson(pDir, round, 'baseline.json', baseline);
    }

    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({
        ...m,
        status: 'running',
        executor,
        startedAt: m.startedAt || new Date().toISOString(),
      }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) {
      if (!envNonce) releaseWriterLock(base, { nonce: lockRes.lock.nonce }, opts);
      return { ok: false, action, planId, error: upd.error };
    }

    const tasksRes = resolveRoundTasks(pDir, round);
    const tasks = tasksRes.ok ? tasksRes.value.tasks || [] : [];
    const progressRes = readPlanProgress(pDir);
    const taskStates = progressRes.ok && progressRes.value.round === round ? progressRes.value.tasks || {} : {};
    if (!progressRes.ok || progressRes.value.round !== round) {
      atomicWriteJson(join(pDir, 'progress.json'), {
        schemaVersion: 1,
        planId,
        round,
        status: 'running',
        currentTask: null,
        tasks: Object.fromEntries(tasks.map((t) => [t.id, { status: 'pending' }])),
        updatedAt: new Date().toISOString(),
      });
    } else {
      atomicWriteJson(join(pDir, 'progress.json'), {
        ...progressRes.value,
        status: 'running',
        updatedAt: new Date().toISOString(),
      });
    }

    appendPlanEvent(pDir, { type: 'plan_picked_up', round, executor, pid: process.pid });

    const planPath = workspaceRelOrPosix(base, join(pDir, 'plan.md'));
    const roundDirRel = workspaceRelOrPosix(base, rDir);
    return {
      ok: true,
      action,
      planId,
      round,
      title: meta.title,
      status: 'running',
      executor,
      planPath,
      roundDir: roundDirRel,
      progress: computeProgressCounts(tasks, taskStates),
      todoList: buildTodoList(tasks, taskStates),
      protocol: buildExecutionProtocol({
        planId,
        round,
        title: meta.title,
        planPath,
        roundDir: roundDirRel,
        executor,
      }),
      nextAction: 'next',
    };
  }

  if (action === 'status') {
    return getPlanStatus({ planId: args.planId, detail: args.detail || 'progress' }, opts);
  }

  if (action === 'next') {
    const picked = resolveCandidatePlanId(base, opts, args.planId);
    if (!picked.ok) return { ok: false, action, ...picked };
    const planId = picked.planId;
    const pDir = planDirOf(base, planId, opts);
    if (!pDir || !existsSync(pDir)) return { ok: false, action, planId, error: `计划不存在：${planId}` };
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return { ok: false, action, planId, error: metaRes.error };
    const meta = metaRes.value;
    if (meta.status !== 'running') {
      return {
        ok: false,
        action,
        planId,
        status: meta.status,
        error: `当前状态为 "${meta.status}"（需先 pickup 或 resume 进入 running）。`,
      };
    }

    const round = meta.currentRound;
    const tasksRes = resolveRoundTasks(pDir, round);
    if (!tasksRes.ok) return { ok: false, action, planId, error: tasksRes.error };
    const tasks = tasksRes.value.tasks || [];
    const progressRes = readPlanProgress(pDir);
    const progress = progressRes.ok
      ? progressRes.value
      : {
          schemaVersion: 1,
          planId,
          round,
          status: 'running',
          currentTask: null,
          tasks: Object.fromEntries(tasks.map((t) => [t.id, { status: 'pending' }])),
        };
    const taskStates = progress.tasks || {};

    // Single in_progress invariant
    const alreadyActive = tasks.find((t) => taskStates[t.id]?.status === 'in_progress');
    if (alreadyActive) {
      return {
        ok: true,
        action,
        planId,
        round,
        done: false,
        task: alreadyActive,
        resumedCurrent: true,
        progress: computeProgressCounts(tasks, taskStates),
        todoList: buildTodoList(tasks, taskStates),
        planPath: workspaceRelOrPosix(base, join(pDir, 'plan.md')),
        roundDir: workspaceRelOrPosix(base, roundDirOf(pDir, round)),
        nextAction: 'report',
      };
    }

    const { task, blockedByDeps } = findNextExecutableTask(tasks, taskStates);
    if (!task) {
      atomicWriteJson(join(pDir, 'progress.json'), {
        ...progress,
        currentTask: null,
        updatedAt: new Date().toISOString(),
      });
      return {
        ok: true,
        action,
        planId,
        round,
        done: true,
        progress: computeProgressCounts(tasks, taskStates),
        blockedByDeps,
        todoList: buildTodoList(tasks, taskStates),
        nextAction: 'finish',
      };
    }

    const nowIso = new Date().toISOString();
    const nextStates = {
      ...taskStates,
      [task.id]: {
        ...(taskStates[task.id] || {}),
        status: 'in_progress',
        startedAt: nowIso,
      },
    };
    atomicWriteJson(join(pDir, 'progress.json'), {
      ...progress,
      round,
      status: 'running',
      currentTask: task.id,
      tasks: nextStates,
      updatedAt: nowIso,
    });
    appendPlanEvent(pDir, { type: 'task_started', round, taskId: task.id });

    return {
      ok: true,
      action,
      planId,
      round,
      done: false,
      task,
      blockedByDeps,
      progress: computeProgressCounts(tasks, nextStates),
      todoList: buildTodoList(tasks, nextStates),
      planPath: workspaceRelOrPosix(base, join(pDir, 'plan.md')),
      roundDir: workspaceRelOrPosix(base, roundDirOf(pDir, round)),
      nextAction: 'report',
    };
  }

  if (action === 'report') {
    const picked = resolveCandidatePlanId(base, opts, args.planId);
    if (!picked.ok) return { ok: false, action, ...picked };
    const planId = picked.planId;
    const pDir = planDirOf(base, planId, opts);
    if (!pDir || !existsSync(pDir)) return { ok: false, action, planId, error: `计划不存在：${planId}` };
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return { ok: false, action, planId, error: metaRes.error };
    const meta = metaRes.value;
    if (meta.status !== 'running') {
      return { ok: false, action, planId, status: meta.status, error: `仅 running 状态允许提交任务进度（当前：${meta.status}）。` };
    }

    const round = meta.currentRound;
    const tasksRes = resolveRoundTasks(pDir, round);
    if (!tasksRes.ok) return { ok: false, action, planId, error: tasksRes.error };
    const tasks = tasksRes.value.tasks || [];
    const taskId = String(args.taskId || '').trim();
    const taskDef = tasks.find((t) => t.id === taskId);
    if (!taskDef) {
      return { ok: false, action, planId, error: `任务 ID 不属于本轮任务清单：${taskId || '(空)'}` };
    }

    const taskStatus = String(args.status || '').trim().toLowerCase();
    if (!['done', 'failed', 'blocked', 'skipped'].includes(taskStatus)) {
      return { ok: false, action, planId, error: `status 必须是 done / failed / blocked / skipped，实际是：${taskStatus}` };
    }

    const progressRes = readPlanProgress(pDir);
    const progress = progressRes.ok ? progressRes.value : { schemaVersion: 1, planId, round, status: 'running', tasks: {} };
    const taskStates = progress.tasks || {};

    // Prevent completing a task whose prerequisites aren't done
    if (taskStatus === 'done') {
      const unmet = (taskDef.dependsOn || []).filter((d) => taskStates[d]?.status !== 'done');
      if (unmet.length > 0) {
        return {
          ok: false,
          action,
          planId,
          taskId,
          error: `前置依赖未完成（${unmet.join(', ')}），禁止将 ${taskId} 标记为 done。`,
        };
      }
    }

    const changed = Array.isArray(args.changed)
      ? args.changed.map((c) => toPosix(String(typeof c === 'string' ? c : c?.file || '').trim())).filter(Boolean)
      : [];
    const commands = Array.isArray(args.commands)
      ? args.commands
          .filter((c) => c && typeof c.cmd === 'string' && c.cmd.trim())
          .map((c) => ({
            cmd: c.cmd.trim(),
            ...(typeof c.exit === 'number' ? { exit: c.exit } : {}),
            ...(typeof c.note === 'string' && c.note.trim() ? { note: c.note.trim() } : {}),
          }))
      : [];
    const acceptance = Array.isArray(args.acceptance)
      ? args.acceptance
          .filter((a) => a && typeof a.item === 'string' && a.item.trim())
          .map((a) => ({
            item: a.item.trim(),
            result: String(a.result || '').trim().toLowerCase(),
            ...(typeof a.evidence === 'string' && a.evidence.trim() ? { evidence: a.evidence.trim() } : {}),
          }))
      : [];
    const screenshots = Array.isArray(args.screenshots) ? args.screenshots : [];

    const outOfScope = changed.filter((f) => !isPathInScope(f, taskDef.scope));
    const warnings = outOfScope.length
      ? [`以下改动路径超出任务 ${taskId} 声明的 scope：${outOfScope.join(', ')}`]
      : [];

    const fileHashes = {};
    for (const f of changed) {
      const h = hashFileIfExists(base, f);
      if (h) fileHashes[f] = h;
    }

    const nowIso = new Date().toISOString();
    const nextStates = {
      ...taskStates,
      [taskId]: {
        status: taskStatus,
        changed,
        commands,
        acceptance,
        ...(screenshots.length ? { screenshots } : {}),
        ...(Object.keys(fileHashes).length ? { fileHashes } : {}),
        ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
        ...(typeof args.blockedBy === 'string' && args.blockedBy.trim() ? { blockedBy: args.blockedBy.trim() } : {}),
        reportedAt: nowIso,
      },
    };
    const nextCurrent = progress.currentTask === taskId ? null : progress.currentTask;
    atomicWriteJson(join(pDir, 'progress.json'), {
      ...progress,
      round,
      currentTask: nextCurrent,
      tasks: nextStates,
      updatedAt: nowIso,
    });

    appendPlanEvent(pDir, {
      type: 'task_reported',
      round,
      taskId,
      status: taskStatus,
      changedCount: changed.length,
      ...(outOfScope.length ? { outOfScope } : {}),
    });

    const hasNext = Boolean(findNextExecutableTask(tasks, nextStates).task);
    return {
      ok: true,
      action,
      planId,
      round,
      taskId,
      status: taskStatus,
      warnings,
      progress: computeProgressCounts(tasks, nextStates),
      todoList: buildTodoList(tasks, nextStates),
      nextAction: hasNext ? 'next' : 'finish',
    };
  }

  if (action === 'finish') {
    const picked = resolveCandidatePlanId(base, opts, args.planId);
    if (!picked.ok) return { ok: false, action, ...picked };
    const planId = picked.planId;
    const pDir = planDirOf(base, planId, opts);
    if (!pDir || !existsSync(pDir)) return { ok: false, action, planId, error: `计划不存在：${planId}` };
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return { ok: false, action, planId, error: metaRes.error };
    const meta = metaRes.value;
    if (meta.status !== 'running') {
      return { ok: false, action, planId, status: meta.status, error: `仅 running 状态允许提交回执（当前：${meta.status}）。` };
    }

    const round = meta.currentRound;
    const rDir = roundDirOf(pDir, round);
    const tasksRes = resolveRoundTasks(pDir, round);
    if (!tasksRes.ok) return { ok: false, action, planId, error: tasksRes.error };
    const tasks = tasksRes.value.tasks || [];
    const progressRes = readPlanProgress(pDir);
    const taskStates = progressRes.ok && progressRes.value.round === round ? progressRes.value.tasks || {} : {};

    // Aggregate from progress.json unless explicit receipt object provided
    const rawReceipt = args.receipt && typeof args.receipt === 'object' ? args.receipt : {
      schemaVersion: 1,
      planId,
      round,
      executor: meta.executor || 'desktop',
      status: args.status || (tasks.every((t) => taskStates[t.id]?.status === 'done') ? 'done' : 'partial'),
      summary: args.summary || `完成第 ${round} 轮任务执行`,
      tasks: tasks
        .filter((t) => taskStates[t.id] && taskStates[t.id].status !== 'pending')
        .map((t) => {
          const st = taskStates[t.id];
          return {
            id: t.id,
            status: st.status,
            changed: st.changed || [],
            commands: st.commands || [],
            acceptance: st.acceptance || [],
            ...(st.note ? { note: st.note } : {}),
            ...(st.blockedBy ? { blockedBy: st.blockedBy } : {}),
          };
        }),
      screenshots: Array.isArray(args.screenshots)
        ? args.screenshots
        : tasks.flatMap((t) => (Array.isArray(taskStates[t.id]?.screenshots) ? taskStates[t.id].screenshots : [])),
      openIssues: Array.isArray(args.openIssues) ? args.openIssues : [],
      risks: Array.isArray(args.risks) ? args.risks : [],
      ...(typeof args.blockedBy === 'string' && args.blockedBy.trim() ? { blockedBy: args.blockedBy.trim() } : {}),
    };

    const validated = validateReceiptInput(rawReceipt, { planId, round, tasks, roundDir: rDir });
    if (!validated.ok) {
      return {
        ok: false,
        action,
        planId,
        round,
        errors: validated.errors,
        error: `回执校验未通过：${validated.errors.join('；')}`,
        nextAction: '补齐缺失证据/任务，或诚实将 status 设为 partial / blocked 后重新提交。',
      };
    }

    // Compute git baseline diff & out-of-scope check
    const baselineRes = readRoundArtifactJson(pDir, round, 'baseline.json');
    const resolvedProjects = (meta.projects || []).map((p) => ({
      ...p,
      absDir: fromWorkspaceRelPath(base, p.path),
    }));
    const roundScopes = tasks.flatMap((t) => t.scope || []);
    let baselineDiff = null;
    if (baselineRes.ok) {
      const diff = await diffWorkspaceBaseline(base, baselineRes.value, resolvedProjects);
      const outOfScopeChanges = diff.changedByRound
        .map((c) => c.path)
        .filter((p) => !isPathInScope(p, roundScopes));
      baselineDiff = {
        checkedAt: diff.checkedAt,
        headMoved: diff.headMoved,
        preexistingUnchanged: diff.preexistingUnchanged,
        changedByRound: diff.changedByRound,
        outOfScopeChanges,
      };
      atomicWriteJson(join(rDir, 'baseline-diff.json'), baselineDiff);
    }

    const submittedAt = new Date().toISOString();
    const receiptRecord = {
      ...validated.receipt,
      submittedAt,
      ...(baselineDiff?.outOfScopeChanges?.length ? { outOfScopeChanges: baselineDiff.outOfScopeChanges } : {}),
    };
    const receiptMd = renderReceiptMarkdown({ planId, round, receipt: receiptRecord, baselineDiff });
    const receiptJsonPath = writeRoundImmutableJson(pDir, round, 'receipt.json', receiptRecord);
    const receiptMdPath = writeRoundImmutableFile(pDir, round, 'receipt.md', receiptMd);

    atomicWriteJson(join(pDir, 'progress.json'), {
      ...(progressRes.ok ? progressRes.value : {}),
      round,
      status: 'awaiting_review',
      currentTask: null,
      tasks: taskStates,
      updatedAt: submittedAt,
    });

    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({
        ...m,
        status: 'awaiting_review',
        lastReceiptStatus: receiptRecord.status,
        finishedRoundAt: submittedAt,
      }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return { ok: false, action, planId, error: upd.error };

    // Release PID writer lock; awaiting_review still blocks new collaborative dev via ACTIVE_PLAN_STATUSES
    releaseWriterLock(base, getLockMatchFromEnv(planId, round), opts);

    appendPlanEvent(pDir, {
      type: 'receipt_submitted',
      round,
      status: receiptRecord.status,
      outOfScopeCount: baselineDiff?.outOfScopeChanges?.length || 0,
    });

    return {
      ok: true,
      action,
      planId,
      round,
      status: 'awaiting_review',
      receiptStatus: receiptRecord.status,
      receiptPath: workspaceRelOrPosix(base, receiptJsonPath),
      receiptMdPath: workspaceRelOrPosix(base, receiptMdPath),
      warnings: validated.warnings,
      ...(baselineDiff?.outOfScopeChanges?.length ? { outOfScopeChanges: baselineDiff.outOfScopeChanges } : {}),
      nextAction: '已提交回执并进入 awaiting_review，等待 Plan Agent 独立验收（$kirara-review）。',
    };
  }

  if (action === 'pause') {
    const picked = resolveCandidatePlanId(base, opts, args.planId);
    if (!picked.ok) return { ok: false, action, ...picked };
    return controlPlan({ planId: picked.planId, action: 'pause', reason: args.reason || args.note }, opts);
  }

  if (action === 'resume') {
    const picked = resolveCandidatePlanId(base, opts, args.planId);
    if (!picked.ok) return { ok: false, action, ...picked };
    const planId = picked.planId;
    const pDir = planDirOf(base, planId, opts);
    if (!pDir || !existsSync(pDir)) return { ok: false, action, planId, error: `计划不存在：${planId}` };
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return { ok: false, action, planId, error: metaRes.error };
    const meta = metaRes.value;
    if (meta.status !== 'paused') {
      return { ok: false, action, planId, status: meta.status, error: `仅 paused 状态允许 resume（当前：${meta.status}）。` };
    }

    const envNonce = String(process.env.KIRARA_PLAN_LOCK_NONCE || '').trim();
    const allowOwner = envNonce
      ? { nonce: envNonce }
      : { ownerType: 'scheme_d', ownerId: planId, round: meta.currentRound };

    const conflict = checkWorkspaceWriteConflict(base, opts, { allowPlanId: planId, allowOwner });
    if (conflict.blocked) return { ok: false, action, planId, code: conflict.code, error: conflict.error };

    const executor = envNonce ? 'headless-dev' : 'desktop';
    const lockRes = acquireWriterLock(
      base,
      {
        ownerType: 'scheme_d',
        ownerId: planId,
        executor,
        round: meta.currentRound,
        pid: process.pid,
        ...(envNonce ? { nonce: envNonce } : {}),
      },
      { ...opts, allowOwner },
    );
    if (!lockRes.ok) return { ok: false, action, planId, code: lockRes.code, error: lockRes.error };

    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'running', executor, resumedAt: new Date().toISOString() }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) {
      if (!envNonce) releaseWriterLock(base, { nonce: lockRes.lock.nonce }, opts);
      return { ok: false, action, planId, error: upd.error };
    }

    const tasksRes = resolveRoundTasks(pDir, meta.currentRound);
    const tasks = tasksRes.ok ? tasksRes.value.tasks || [] : [];
    const progressRes = readPlanProgress(pDir);
    const taskStates = progressRes.ok ? progressRes.value.tasks || {} : {};

    // Check if files modified by already-done tasks drifted since completion
    const driftWarnings = [];
    for (const t of tasks) {
      const st = taskStates[t.id];
      if (st?.status !== 'done' || !st.fileHashes) continue;
      for (const [relPath, oldHash] of Object.entries(st.fileHashes)) {
        const curHash = hashFileIfExists(base, relPath);
        if (curHash !== oldHash) {
          driftWarnings.push(`已完成任务 ${t.id} 的文件 ${relPath} 自完成以来发生变化`);
        }
      }
    }

    appendPlanEvent(pDir, {
      type: 'plan_resumed',
      round: meta.currentRound,
      executor,
      driftCount: driftWarnings.length,
    });

    return {
      ok: true,
      action,
      planId,
      round: meta.currentRound,
      status: 'running',
      progress: computeProgressCounts(tasks, taskStates),
      todoList: buildTodoList(tasks, taskStates),
      driftWarnings,
      nextAction: 'next',
    };
  }

  return {
    ok: false,
    action: action || '(空)',
    error: 'action 必须是 pickup / status / next / report / finish / pause / resume 之一。',
  };
}
