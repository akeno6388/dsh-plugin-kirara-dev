/**
 * Cross-platform real build runner with platform capability matrix enforcement.
 *
 * 目标解析、流水线步骤（build / klib / link / script）、gradle 调用形态、iOS 自检脚本的环境变量
 * 全部来自合同（devloop.yml / 内置预设），这里不再出现任何具体项目名。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { clampLine, clampText, extractErrors, extractVerdicts } from './budget.js';
import { isTargetSupported, runProcess } from './platform.js';
import {
  buildTargets,
  expandHome,
  fillPlaceholders,
  findProject,
  gradleStep,
  iosPlan,
  listScreenshots,
  placeholderVars,
  projectDir,
  resolveBase,
  resolveDefaultTarget,
  targetStep,
  unknownProjectMessage,
} from './projects.js';

const isGradle = (p) => /(^|[\\/])gradlew(\.bat)?$/i.test(String(p.build?.cmd ?? ''));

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
  const names = buildTargets(p);
  const valid = names.length ? names : ['default'];
  // 工具 schema 不再枚举目标名（目标名来自合同），点名了不存在的目标就在这里报错并列出合法值，
  // 而不是静默回落到默认目标 —— 那会让「构建过了」变成一句与请求无关的假话。
  // 单目标项目没有具名目标，合法值只有 auto / default。
  if (requested !== 'auto' && !valid.includes(requested)) {
    return {
      project: p.key,
      target: requested,
      status: 'failed',
      command: '',
      ok: false,
      timedOut: false,
      durationMs: 0,
      errors: [`未知构建目标：${requested}（${p.key} 可选：auto, ${valid.join(', ')}）`],
      logTail: '',
    };
  }
  // 单目标项目恒为 'default'；多目标项目：点名了就用点名的，否则走合同声明的默认目标（可按宿主平台给）。
  const target = names.length ? (names.includes(requested) ? requested : resolveDefaultTarget(p, platform)) : 'default';
  const kind = targetStep(p, target);

  const cap = isTargetSupported(p.key, target, platform, [p]);
  const plan = p.ios ? iosPlan(p.ios, dir, platform) : null;
  const vars = placeholderVars(p);
  const scriptEnv = Object.entries(p.ios?.env ?? {}).map(([k, v]) => [k, process.env[k] ?? fillPlaceholders(v, vars)]);

  if (!cap.supported) {
    const macCommands = [];
    if (p.ios && plan) {
      const cd = `cd <${p.dir} 在 Mac 上的路径> && `;
      if (kind === 'link') {
        macCommands.push(`${cd}${plan.link.macLine}`);
      } else if (kind === 'script') {
        macCommands.push(
          `${cd}${plan.link.macLine}`,
          `${cd}${scriptEnv.map(([k, v]) => `${k}=${v}`).join(' ')} ${plan.script.macLine}   # 构建+装模拟器+截图+判定`,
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

  if (kind === 'klib') {
    step = plan.klib;
    notes.push('klib 门禁：Windows / macOS 都能跑，证明 iOS 侧的 Kotlin 代码能编过；不证明能链接、也不证明界面渲染正确。');
  } else if (kind === 'link') {
    step = plan.link;
    notes.push('只链接 framework（真机 + 模拟器两个 target）；要跑界面还得跑全量自检目标。');
  } else if (kind === 'script') {
    step = plan.script;
    extraEnv = {
      JAVA_HOME: process.env.JAVA_HOME || expandHome(p.ios.javaHome),
      ...Object.fromEntries(scriptEnv),
    };
    notes.push(
      `一条命令 = 构建 → 装模拟器(${p.ios.device}) → 启动 → 截图 → ✅/❌ 判定；` +
        '截图可直接传给 kirara_verify(purpose=ui-design)。' +
        '但**做界面迭代时不要走这条全量自检**：kirara_ui(action="shot") 一张图只要几秒，' +
        '这条脚本留给收敛后的验收。首次全量约 4 分钟（konan 工具链 + 链接）。',
    );
  } else if (isGradle(p)) {
    step = isWin
      ? { cmd: p.build.cmd, args: p.build.args, line: `${p.build.cmd} ${p.build.args.join(' ')}` }
      : gradleStep(p.build.args, platform);
    notes.push(
      isMac && p.apk
        ? 'Android 主线：这台 Mac 若没装 Android SDK 会失败，Android 回归建议回 Windows。'
        : `Gradle 主线${p.apk ? `（产物 ${p.apk}）` : ''}。` +
            (p.ios ? `iOS 侧见 target=${names.filter((t) => targetStep(p, t) !== 'build').join(' / ')}。` : ''),
    );
  } else {
    step = { cmd: p.build.cmd, args: p.build.args, line: `${p.build.cmd} ${p.build.args.join(' ')}` };
  }

  const r = await runProcess(step.cmd, step.args, dir, timeoutMs, extraEnv);
  const combined = `${r.stdout}\n${r.stderr}`;
  let artifact;
  if (p.apk && kind === 'build') {
    const apk = join(dir, p.apk);
    if (existsSync(apk)) artifact = apk;
  }
  const screenshots = kind === 'script' && isMac && plan ? listScreenshots(plan.evidence) : [];
  const verdicts = kind === 'script' && isMac ? extractVerdicts(combined) : [];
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
  const base = resolveBase(opts);
  const p = findProject(args.project, base);
  if (!p) {
    return {
      project: String(args.project ?? ''),
      target: String(args.target || 'auto'),
      status: 'failed',
      command: '',
      ok: false,
      timedOut: false,
      durationMs: 0,
      errors: [unknownProjectMessage(args.project, base)],
      logTail: '',
    };
  }
  return runRealBuild(base, p, args.target, opts);
}
