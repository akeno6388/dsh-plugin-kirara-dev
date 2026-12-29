/**
 * Detached headless DSH worker runner for Scheme D (`headless-dev`).
 *
 * Manages an independent Node.js worker process (`core/plan-worker.js`) so
 * long-running development plans outlive the initiating MCP request.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDshExecutable, resolveDshHome } from './platform.js';
import { atomicWriteJson } from './workspace.js';

export const HEADLESS_DEV_PROFILE = 'headless-dev';
export const DEFAULT_PLAN_TIMEOUT_MS = 120 * 60 * 1000;

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(__dirname, 'plan-worker.js');

/**
 * Strip sensitive secret-like environment variables when recording diagnostics,
 * while passing required runtime env vars (e.g. API keys) solely to the child process.
 */
export function sanitizeEventForLog(event) {
  if (!event || typeof event !== 'object') return null;
  // Drop model reasoning / thinking completely per Scheme D privacy boundary.
  if (event.type === 'thinking' || event.type === 'reasoning') return null;
  const out = { type: String(event.type || 'unknown') };
  if (event.phase) out.phase = String(event.phase);
  if (event.turn !== undefined) out.turn = event.turn;
  if (event.step !== undefined) out.step = event.step;
  if (event.reason !== undefined) out.reason = event.reason;
  if (event.tool) out.tool = String(event.tool);
  if (event.callId) out.callId = String(event.callId);
  if (event.status) out.status = String(event.status);
  if (event.sessionId) out.sessionId = String(event.sessionId);
  if (typeof event.text === 'string') {
    out.textPreview = event.text.length > 400 ? `${event.text.slice(0, 400)}…` : event.text;
  }
  if (event.error) {
    out.error = typeof event.error === 'string'
      ? event.error.slice(0, 500)
      : String(event.error?.message || '').slice(0, 500);
  }
  if (event.usage && typeof event.usage === 'object') {
    out.usage = event.usage;
  }
  return out;
}

/**
 * Launch the detached headless-dev worker process for a confirmed Scheme D plan round.
 * Never silently falls back to desktop mode if DSH or the profile is unavailable.
 */
export async function startHeadlessPlanWorker(spec, opts = {}) {
  const {
    workspaceRoot,
    planId,
    round,
    title,
    planPath,
    roundDir,
    isRepair = false,
    repairPlanPath = '',
    timeoutMs = DEFAULT_PLAN_TIMEOUT_MS,
  } = spec;

  if (!planId || !round || !workspaceRoot || !roundDir) {
    return { ok: false, error: '启动无头 Worker 缺少必要参数（planId / round / workspaceRoot / roundDir）。' };
  }

  const dshInfo = resolveDshExecutable(opts);
  if (!dshInfo.found) {
    return {
      ok: false,
      code: 'DSH_NOT_FOUND',
      error: '未在本机找到 dsh 可执行文件。请确认已安装 DeepSeek Harness，或设置环境变量 DSH_BIN。',
    };
  }

  const dshHome = resolveDshHome(opts);
  const profilePatch = join(dshHome, 'profiles', HEADLESS_DEV_PROFILE, 'cordis.patch.yml');
  if (!opts.skipProfileCheck && !existsSync(profilePatch)) {
    return {
      ok: false,
      code: 'PROFILE_MISSING',
      error:
        `未找到 headless-dev profile：${profilePatch}。` +
        '请先运行 `npm run setup`（或 `node bin/kirara-setup.js`）部署 headless-dev profile。',
    };
  }

  const logsDir = join(roundDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const jobPath = join(logsDir, 'worker-job.json');
  const logPath = join(logsDir, 'worker-events.jsonl');
  const stderrPath = join(logsDir, 'worker-stderr.log');
  const workerOutPath = join(logsDir, 'worker-stdout.log');

  const safeTimeoutMs = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_PLAN_TIMEOUT_MS, 6 * 60 * 60 * 1000));

  atomicWriteJson(jobPath, {
    schemaVersion: 1,
    workspaceRoot,
    planId,
    round,
    title,
    planPath,
    roundDir,
    isRepair,
    repairPlanPath,
    timeoutMs: safeTimeoutMs,
    dshBin: dshInfo.path,
    dshHome,
    profile: HEADLESS_DEV_PROFILE,
    locksDir: opts.locksDir || '',
    plansDir: opts.plansDir || '',
    handoffDir: opts.handoffDir || '',
    logPath,
    stderrPath,
    requestedAt: new Date().toISOString(),
  });

  const outFd = openSync(workerOutPath, 'a');
  const errFd = openSync(stderrPath, 'a');
  let child;
  try {
    child = spawn(process.execPath, [WORKER_SCRIPT, jobPath], {
      cwd: workspaceRoot,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: {
        ...process.env,
        ...(opts.env || {}),
        DSH_HOME: opts.env?.DSH_HOME || dshHome,
        DSH_WORKSPACE: workspaceRoot,
        KIRARA_CALLER: 'antigravity',
      },
    });
    child.unref();
  } catch (err) {
    closeSync(outFd);
    closeSync(errFd);
    return { ok: false, code: 'WORKER_SPAWN_FAILED', error: `启动无头 Worker 失败：${String(err?.message ?? err)}` };
  }
  closeSync(outFd);
  closeSync(errFd);

  if (!child.pid) {
    return { ok: false, code: 'WORKER_NO_PID', error: '无头 Worker 启动后未返回有效 PID。' };
  }

  return {
    ok: true,
    workerPid: child.pid,
    jobPath,
    logPath,
    stderrPath,
    profile: HEADLESS_DEV_PROFILE,
    timeoutMs: safeTimeoutMs,
  };
}
