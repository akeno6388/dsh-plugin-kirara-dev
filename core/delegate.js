import { resolveWorkspaceRoot } from './workspace.js';
import { resolveDshExecutable, resolveDshHome, resolveNodeScriptLaunch, spawnSafe } from './platform.js';
import { handoffRoot, readLatestHandoff } from './handoff.js';
import { clampText } from './budget.js';
import { acquireWriterLock, checkWorkspaceWriteConflict, releaseWriterLock } from './writer-lock.js';

export const ALLOWED_DELEGATE_PROFILES = new Set(['headless-ro', 'headless-docs']);

/**
 * C2: Delegate a bounded read-only review or batch docs-sync task to headless DSH.
 * Never invokes `agy` or `agy acp`; sets KIRARA_CALLER=antigravity to prevent re-entrancy.
 */
export async function executeDelegateDsh(args = {}, opts = {}) {
  if (process.env.KIRARA_CALLER === 'antigravity') {
    return {
      ok: false,
      error:
        '防重入拦截：当前已处于 Antigravity 委派的 DSH 子进程中（KIRARA_CALLER=antigravity），禁止再次调用 kirara_delegate_dsh。',
    };
  }

  const profile = String(args.profile || 'headless-ro').trim();
  if (!ALLOWED_DELEGATE_PROFILES.has(profile)) {
    return {
      ok: false,
      profile,
      error: `不支持的 DSH profile：${profile}（仅允许 headless-ro 或 headless-docs）。`,
    };
  }

  const task = String(args.task || '').trim();
  if (!task) {
    return {
      ok: false,
      profile,
      error: 'task 不能为空：请提供要委派给 DeepSeek Harness 的具体任务描述。',
    };
  }

  const base = resolveWorkspaceRoot(opts);
  let lockNonce = '';
  if (profile === 'headless-docs') {
    const conflict = checkWorkspaceWriteConflict(base, opts);
    if (conflict.blocked) {
      return {
        ok: false,
        profile,
        error: conflict.error,
      };
    }
    const lockRes = acquireWriterLock(
      base,
      {
        ownerType: 'scheme_c2',
        ownerId: `headless-docs-${Date.now()}`,
        executor: 'headless-docs',
        pid: process.pid,
      },
      opts,
    );
    if (!lockRes.ok) {
      return {
        ok: false,
        profile,
        error: lockRes.error,
      };
    }
    lockNonce = lockRes.lock.nonce;
  }

  const dshInfo = resolveDshExecutable(opts);
  if (!dshInfo.found) {
    if (lockNonce) releaseWriterLock(base, { nonce: lockNonce }, opts);
    return {
      ok: false,
      profile,
      error:
        '未在本机找到 dsh 可执行文件。请确认已安装 DeepSeek Harness，或通过环境变量 DSH_BIN 指定路径。',
    };
  }

  const permissionMode = profile === 'headless-ro' ? 'read-only' : 'workspace-write';
  const dshArgs = [
    '--profile',
    profile,
    '--permission-mode',
    permissionMode,
    '--approval-policy',
    'never',
    '-',
  ];

  const timeoutMs = Math.max(10000, Math.min(Number(args.timeoutMs) || 300000, 900000));
  const budgetChars = opts.delegateBudgetChars ?? 6000;
  const launch = resolveNodeScriptLaunch(dshInfo.path, dshArgs);
  // DSH_HOME 的优先级统一交给 resolveDshHome()：显式 opts.dshHome > opts.env.DSH_HOME >
  // process.env.DSH_HOME > 探测（EduWork-ECNU 数据目录 / %APPDATA% / ~/.dsh）。
  // 这里不再单独读 process.env.DSH_HOME —— 那会让宿主会话里的环境变量盖掉调用方显式指定的 dshHome。
  const dshHome = resolveDshHome(opts);

  let r;
  try {
    r = await spawnSafe(launch.cmd, launch.args, {
      cwd: base,
      timeoutMs,
      stdinText: task,
      env: {
        ...(opts.env || {}),
        DSH_HOME: opts.env?.DSH_HOME || dshHome,
        KIRARA_CALLER: 'antigravity',
        DSH_WORKSPACE: base,
      },
    });
  } finally {
    if (lockNonce) releaseWriterLock(base, { nonce: lockNonce }, opts);
  }

  const stdout = String(r.stdout || '').trim();
  const stderr = String(r.stderr || '').trim();
  const output = clampText(stdout || stderr, budgetChars);

  return {
    ok: r.ok,
    profile,
    permissionMode,
    workspaceRoot: base,
    ...(r.code == null ? {} : { exitCode: r.code }),
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    output,
    ...(stderr && !r.ok ? { stderr: clampText(stderr, 1500) } : {}),
  };
}
