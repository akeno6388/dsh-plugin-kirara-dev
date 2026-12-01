/**
 * Cross-platform real build runner with platform capability matrix enforcement.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { clampLine, clampText, extractErrors, extractVerdicts, tail } from './budget.js';
import { isTargetSupported, runProcess } from './platform.js';
import { expandHome, findProject, gradleStep, iosPlan, listScreenshots, projectDir } from './projects.js';

export async function runRealBuild(base, p, requestedTarget, opts = {}) {
  const platform = opts.platform || process.platform;
  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  const logTail = opts.logTail ?? 25;
  const buildLineChars = opts.buildLineChars ?? 300;
  const buildBudget = opts.buildBudget ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 1200000;

  if (!p) {
    return {
      project: '',
      target: String(requestedTarget || 'auto'),
      status: 'failed',
      command: '',
      ok: false,
      timedOut: false,
      durationMs: 0,
      errors: ['未知子项目'],
      logTail: '',
    };
  }

  const dir = projectDir(base, p);
  const requested = String(requestedTarget || 'auto');
  const target = !p.ios
    ? 'android'
    : ['android', 'ios-klib', 'ios-framework', 'ios'].includes(requested)
      ? requested
      : isMac
        ? 'ios'
        : 'android';

  const cap = isTargetSupported(p.key, target, platform);
  const plan = p.ios ? iosPlan(p.ios, dir, platform) : null;

  if (!cap.supported) {
    const macCommands = [];
    if (p.ios && plan) {
      const cd = 'cd <Kirara_Media 在 Mac 上的路径> && ';
      if (target === 'ios-framework') {
        macCommands.push(`${cd}${plan.link.macLine}`);
      } else if (target === 'ios') {
        macCommands.push(
          `${cd}${plan.link.macLine}`,
          `${cd}KIRARA_IOS_SELFTEST=1 KIRARA_IOS_T4=1 ${plan.script.macLine}   # 构建+装模拟器+截图+判定`,
        );
      }
    }
    return {
      project: p.key,
      target,
      status: 'skipped_unsupported_platform',
      skipped: true,
      hostPlatform: platform,
      supportedPlatforms: cap.supportedPlatforms,
      command: '',
      ok: true,
      timedOut: false,
      durationMs: 0,
      errors: [],
      logTail: '',
      ...(macCommands.length ? { macCommands } : {}),
      note: `${cap.reason}；已按平台能力矩阵安全跳过（未报错中断）。`,
    };
  }

  if (!existsSync(dir)) {
    return {
      project: p.key,
      target,
      status: 'failed',
      command: '',
      ok: false,
      timedOut: false,
      durationMs: 0,
      errors: [`子项目目录不存在: ${dir}`],
      logTail: '',
    };
  }

  const notes = [];
  let step;
  let extraEnv;

  if (target === 'ios-klib') {
    step = plan.klib;
    notes.push('klib 门禁：Windows / macOS 都能跑，证明 iOS 侧的 Kotlin 代码能编过；不证明能链接、也不证明界面渲染正确。');
  } else if (target === 'ios-framework') {
    step = plan.link;
    notes.push('只链接 framework（真机 + 模拟器两个 target）；要跑界面还得 target=ios。');
  } else if (target === 'ios') {
    step = plan.script;
    extraEnv = {
      JAVA_HOME: process.env.JAVA_HOME || expandHome(p.ios.javaHome),
      KIRARA_DEVICE: p.ios.device,
      KIRARA_OUT: plan.evidence,
      KIRARA_IOS_SELFTEST: process.env.KIRARA_IOS_SELFTEST ?? '1',
      KIRARA_IOS_T4: process.env.KIRARA_IOS_T4 ?? '1',
      KIRARA_IOS_T4_OVERLAY: process.env.KIRARA_IOS_T4_OVERLAY ?? '0',
    };
    notes.push(
      `一条命令 = 构建 → 装模拟器(${p.ios.device}) → 启动 → 截图 → ✅/❌ 判定；` +
        '截图可直接传给 kirara_verify(purpose=ui-design)。' +
        '但**做界面迭代时不要走这条全量自检**：kirara_ui(action="shot") 一张图只要几秒，' +
        '这条脚本留给收敛后的验收。首次全量约 4 分钟（konan 工具链 + 链接）。',
    );
  } else if (p.key === 'media') {
    step = isWin
      ? { cmd: p.build.cmd, args: p.build.args, line: `${p.build.cmd} ${p.build.args.join(' ')}` }
      : gradleStep(p.build.args, platform);
    notes.push(
      isMac
        ? 'Android 主线：这台 Mac 若没装 Android SDK 会失败（P0 清单 §9.2-⑤），Android 回归建议回 Windows。'
        : 'Android 主线（:app debug）。iOS 侧见 target=ios-klib / ios-framework / ios。',
    );
  } else {
    step = { cmd: p.build.cmd, args: p.build.args, line: `${p.build.cmd} ${p.build.args.join(' ')}` };
  }

  const r = await runProcess(step.cmd, step.args, dir, timeoutMs, extraEnv);
  const combined = `${r.stdout}\n${r.stderr}`;
  let artifact;
  if (p.apk && target === 'android') {
    const apk = join(dir, p.apk);
    if (existsSync(apk)) artifact = apk;
  }
  const screenshots = target === 'ios' && isMac && plan ? listScreenshots(plan.evidence) : [];
  const verdicts = target === 'ios' && isMac ? extractVerdicts(combined) : [];
  const verdictFailed = verdicts.some((v) => v.startsWith('❌'));

  const allLines = combined.trim() ? combined.trim().split(/\r?\n/) : [];
  const keptLines = allLines.length > logTail ? allLines.slice(-Math.max(1, logTail)) : allLines;
  const droppedLines = allLines.length - keptLines.length;
  const droppedChars = keptLines.reduce((sum, line) => sum + Math.max(0, line.length - buildLineChars), 0);
  const truncationNote =
    droppedLines > 0 || droppedChars > 0
      ? `… [日志已截断：共 ${allLines.length} 行，只回传最后 ${keptLines.length} 行；` +
        `${droppedChars > 0 ? `单行超 ${buildLineChars} 字符的部分共省略 ${droppedChars} 字符；` : ''}` +
        '完整输出见构建窗口 / kirara_build 的 command]'
      : '';
  const clampedTail = keptLines.map((line) => clampLine(line, buildLineChars)).join('\n');
  const ok = r.ok && !verdictFailed;

  return {
    project: p.key,
    target,
    status: ok ? 'ok' : r.timedOut ? 'timed_out' : 'failed',
    command: step.line,
    ok,
    ...(r.code == null ? {} : { exitCode: r.code }),
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    errors: extractErrors(combined).map((e) => clampLine(e, buildLineChars)),
    logTail: clampText(truncationNote ? `${truncationNote}\n${clampedTail}` : clampedTail, buildBudget),
    ...(artifact === undefined ? {} : { artifact }),
    ...(screenshots.length ? { screenshots } : {}),
    ...(verdicts.length ? { verdicts } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}),
  };
}

export function executeBuild(args = {}, opts = {}) {
  return runRealBuild(opts.workspaceRoot, findProject(args.project), args.target, opts);
}
