#!/usr/bin/env node
/**
 * Independent detached worker process for Scheme D headless development.
 * Usage: node core/plan-worker.js <worker-job.json>
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ensureNodeInPath,
  killProcessTree,
  resolveNodeScriptLaunch,
} from './platform.js';
import { buildHeadlessTaskPrompt } from './plan-prompts.js';
import { sanitizeEventForLog } from './plan-runner.js';
import {
  appendPlanEvent,
  planDirOf,
  readPlanMeta,
  updatePlanMeta,
} from './plan-store.js';
import {
  acquireWriterLock,
  heartbeatWriterLock,
  releaseWriterLock,
} from './writer-lock.js';

function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(sk-|ghp_|xoxb-|AIza)[A-Za-z0-9_-]{10,}\b/g, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, 'Bearer [REDACTED]');
}

function appendLine(filePath, text) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, text, 'utf8');
  } catch {
    /* ignore log write failure */
  }
}

async function runJob(jobPath) {
  const job = JSON.parse(readFileSync(jobPath, 'utf8'));
  const {
    workspaceRoot,
    planId,
    round,
    title,
    planPath,
    roundDir,
    isRepair,
    repairPlanPath,
    timeoutMs,
    dshBin,
    dshHome,
    profile = 'headless-dev',
    logPath,
    stderrPath,
  } = job;

  const storeOpts = {
    ...(job.locksDir ? { locksDir: job.locksDir } : {}),
    ...(job.plansDir ? { plansDir: job.plansDir } : {}),
    ...(job.handoffDir ? { handoffDir: job.handoffDir } : {}),
  };

  const pDir = planDirOf(workspaceRoot, planId, storeOpts);
  if (!pDir || !existsSync(pDir)) {
    appendLine(stderrPath, `[plan-worker] plan dir missing: ${planId}\n`);
    process.exitCode = 1;
    return;
  }

  const nonce = randomBytes(12).toString('hex');
  const lockRes = acquireWriterLock(
    workspaceRoot,
    {
      ownerType: 'scheme_d',
      ownerId: planId,
      executor: 'headless-dev',
      round,
      pid: process.pid,
      nonce,
    },
    storeOpts,
  );
  if (!lockRes.ok) {
    appendPlanEvent(pDir, { type: 'worker_lock_failed', round, error: lockRes.error });
    updatePlanMeta(workspaceRoot, pDir, (m) => ({
      ...m,
      status: m.status === 'ready' ? 'paused' : m.status,
      pauseReason: `worker_lock_failed: ${lockRes.error}`,
    }), { opts: storeOpts });
    process.exitCode = 1;
    return;
  }

  const dshArgs = [
    '--profile',
    profile,
    '--permission-mode',
    'workspace-write',
    '--approval-policy',
    'never',
    '--json',
    '-',
  ];
  const launch = resolveNodeScriptLaunch(dshBin, dshArgs);
  const childEnv = ensureNodeInPath(
    {
      ...process.env,
      DSH_HOME: dshHome || process.env.DSH_HOME || '',
      DSH_WORKSPACE: workspaceRoot,
      KIRARA_CALLER: 'antigravity',
      KIRARA_PLAN_ID: planId,
      KIRARA_PLAN_ROUND: String(round),
      KIRARA_PLAN_LOCK_NONCE: nonce,
      ...(job.locksDir ? { KIRARA_LOCKS_DIR: job.locksDir } : {}),
      ...(job.plansDir ? { KIRARA_PLANS_DIR: job.plansDir } : {}),
      ...(job.handoffDir ? { KIRARA_HANDOFF_DIR: job.handoffDir } : {}),
    },
    process.execPath,
    process.platform,
  );

  const prompt = buildHeadlessTaskPrompt({
    planId,
    round,
    title,
    planPath,
    roundDir,
    isRepair,
    repairPlanPath,
  });

  let timedOut = false;
  let cancelled = false;
  let child = null;
  let heartbeatTimer = null;
  let timeoutTimer = null;

  const stopChild = () => {
    if (child && child.pid) {
      killProcessTree(child, process.platform, 1500);
    }
  };

  const onTerm = () => {
    cancelled = true;
    appendLine(logPath, `${JSON.stringify({ ts: new Date().toISOString(), type: 'worker_signal_term' })}\n`);
    stopChild();
  };
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);

  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(launch.cmd);
  const useDetached = process.platform !== 'win32';

  let exitCode = null;
  let spawnError = '';
  let sessionId = '';
  let stdoutBuf = '';

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      appendLine(logPath, `${JSON.stringify({ ts: new Date().toISOString(), type: 'raw_non_json', line: redactSecrets(line.slice(0, 300)) })}\n`);
      return;
    }
    const clean = sanitizeEventForLog(parsed);
    if (!clean) return; // Drops thinking/reasoning events!
    if (clean.sessionId && !sessionId) sessionId = clean.sessionId;
    if (clean.textPreview) clean.textPreview = redactSecrets(clean.textPreview);
    if (clean.error) clean.error = redactSecrets(clean.error);
    appendLine(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...clean })}\n`);
  };

  try {
    child = spawn(launch.cmd, launch.args, {
      cwd: workspaceRoot,
      shell: useShell,
      detached: useDetached,
      windowsHide: true,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (child.pid) {
      heartbeatWriterLock(workspaceRoot, { nonce }, { childPid: child.pid }, storeOpts);
      updatePlanMeta(workspaceRoot, pDir, (m) => ({
        ...m,
        worker: {
          ...(m.worker || {}),
          pid: process.pid,
          childPid: child.pid,
          logPath,
          timeoutMs,
        },
      }), { opts: storeOpts });
    }

    appendPlanEvent(pDir, {
      type: 'worker_started',
      round,
      workerPid: process.pid,
      childPid: child.pid || null,
      profile,
      timeoutMs,
    });

    heartbeatTimer = setInterval(() => {
      heartbeatWriterLock(workspaceRoot, { nonce }, { childPid: child?.pid }, storeOpts);
    }, 10000);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      appendLine(logPath, `${JSON.stringify({ ts: new Date().toISOString(), type: 'worker_timeout', timeoutMs })}\n`);
      stopChild();
    }, timeoutMs);

    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        processLine(line);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      appendLine(stderrPath, redactSecrets(chunk));
    });

    exitCode = await new Promise((resolveExit) => {
      child.on('error', (err) => {
        spawnError = String(err?.message ?? err);
        appendLine(stderrPath, `[plan-worker] spawn error: ${redactSecrets(spawnError)}\n`);
        resolveExit(null);
      });
      child.on('close', (code) => {
        resolveExit(code);
      });
    });

    if (stdoutBuf.trim()) processLine(stdoutBuf);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onTerm);
  }

  const receiptExists = existsSync(join(roundDir, 'receipt.json'));
  const latestMetaRes = readPlanMeta(pDir);
  const currentStatus = latestMetaRes.ok ? latestMetaRes.value.status : '';

  // Never mark a plan done if DSH exited without a valid receipt!
  if (!receiptExists && currentStatus !== 'cancelled' && currentStatus !== 'awaiting_review' && currentStatus !== 'closed' && currentStatus !== 'accepted') {
    const pauseReason = timedOut
      ? 'headless_timeout'
      : cancelled
        ? 'headless_cancelled'
        : spawnError
          ? `headless_spawn_error: ${spawnError}`
          : exitCode === 0
            ? 'headless_exited_without_receipt'
            : `headless_abnormal_exit (code=${exitCode ?? 'null'})`;

    updatePlanMeta(workspaceRoot, pDir, (m) => ({
      ...m,
      status: m.status === 'cancelled' ? 'cancelled' : 'paused',
      pauseReason: m.status === 'paused' && m.pauseReason ? m.pauseReason : pauseReason,
      worker: {
        ...(m.worker || {}),
        pid: process.pid,
        exitCode,
        timedOut,
        cancelled,
        ...(sessionId ? { sessionId } : {}),
        exitedAt: new Date().toISOString(),
        abnormalExit: !cancelled && m.status !== 'paused',
      },
    }), { opts: storeOpts });

    appendPlanEvent(pDir, {
      type: timedOut ? 'worker_timeout' : cancelled ? 'worker_cancelled' : 'worker_exited_without_receipt',
      round,
      exitCode,
      sessionId: sessionId || null,
      pauseReason,
    });
  } else {
    updatePlanMeta(workspaceRoot, pDir, (m) => ({
      ...m,
      worker: {
        ...(m.worker || {}),
        pid: process.pid,
        exitCode,
        timedOut,
        cancelled,
        ...(sessionId ? { sessionId } : {}),
        exitedAt: new Date().toISOString(),
        abnormalExit: false,
      },
    }), { opts: storeOpts });

    appendPlanEvent(pDir, {
      type: 'worker_finished',
      round,
      exitCode,
      sessionId: sessionId || null,
      receiptExists,
    });
  }

  releaseWriterLock(workspaceRoot, { nonce }, storeOpts);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const jobPath = process.argv[2];
  if (!jobPath) {
    console.error('Usage: node core/plan-worker.js <worker-job.json>');
    process.exitCode = 2;
  } else {
    runJob(jobPath).catch((err) => {
      console.error('[plan-worker] fatal:', err?.stack || err);
      process.exitCode = 1;
    });
  }
}
