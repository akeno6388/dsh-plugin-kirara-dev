/**
 * 项目表与平台感知的命令拼装。
 *
 * 项目事实的**真值**是 `<workspaceRoot>/devloop.yml`（见 core/contract.js）：
 * 有合同就用合同，没有就回落到内置的 Kirara 预设（`core/presets/kirara.json`，0.5.0 的代码事实冻结而成）。
 * 因此这里不再写死任何一条项目记录 —— `PROJECTS` 只是「预设」的别名，供拿不到工作区根的调用点使用。
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getProjects, getSafetyRules, presetProjects, presetSafetyRules } from './contract.js';
import { loadWorkspaceConfig, resolveWorkspaceRoot } from './workspace.js';

export const IOS_SIGNALS = /\bios\b|iphone|ipad|xcode|swiftui|swiftc|simctl|wkwebview|devicehub|模拟器|双端|苹果端/i;

/** 内置 Kirara 预设（无 devloop.yml 时的回落）。拿得到工作区根的调用点请用 `getProjects(root)`。 */
export const PROJECTS = presetProjects();
/** 内置预设的进程清理红线。拿得到工作区根的调用点请用 `getSafetyRules(root)`。 */
export const SAFETY_RULES = presetSafetyRules();

export { getProjects, getSafetyRules };

/**
 * 工具的「工作区根」：显式配置了就原样用（与 0.5.0 一致）；
 * 没配（空串）时按 5 级规则解析，而不是拿空串去拼相对路径 —— 空根从来不是一个有效的工作区。
 */
export function resolveBase(opts = {}) {
  const explicit = String(opts.workspaceRoot || '').trim();
  return explicit || resolveWorkspaceRoot(opts);
}

export function findProject(key, root) {
  return getProjects(root).find((p) => p.key === key);
}

/** 未知项目 key 的统一报错文案（运行时校验用；schema 的 enum 已经去掉，合法 key 取决于当前工作区）。 */
export function unknownProjectMessage(key, root) {
  return `未知子项目：${String(key ?? '')}（可选：${getProjects(root).map((p) => p.key).join(', ')}）`;
}

export function requireProject(key, root) {
  const p = findProject(key, root);
  if (!p) throw new Error(unknownProjectMessage(key, root));
  return p;
}

/** kirara_ui 能驱动的端（真机 / 模拟器）；没有就返回 null。 */
export function uiLoopProject(projects = PROJECTS) {
  return projects.find((p) => p.uiLoop) ?? null;
}

/** 带 iOS 侧的端；没有就返回 null。 */
export function iosProject(projects = PROJECTS) {
  return projects.find((p) => p.ios) ?? null;
}

/** 项目的构建目标名（单目标项目返回空数组）。 */
export function buildTargets(p) {
  return Object.keys(p.platforms ?? {}).filter((t) => t !== 'default');
}

/** 项目的默认构建目标：单目标 → 'default'；多目标 → `defaultTarget`（可按宿主平台给）或第一个。 */
export function resolveDefaultTarget(p, platform = process.platform) {
  const names = buildTargets(p);
  if (!names.length) return 'default';
  const d = p.defaultTarget;
  if (typeof d === 'string' && names.includes(d)) return d;
  if (d && typeof d === 'object' && names.includes(d[platform])) return d[platform];
  return names[0];
}

/** 某个构建目标走哪条流水线：build（默认）/ klib / link / script。 */
export function targetStep(p, target) {
  return p.platforms?.[target]?.step ?? 'build';
}

/**
 * 合同文本里的占位符：`{dir} {run} {build} {apk} {script} {device} {evidenceDir} {simGui} {bundleId} {key} {title} {javaHome}`。
 * 只认这几个名字 —— 文档正文里常有 `{ success, data, timestamp }` 这类花括号，不能当占位符吃掉。
 */
const PLACEHOLDER_RE = /\{(dir|run|build|apk|script|device|evidenceDir|simGui|bundleId|key|title|javaHome)\}/g;

export function fillPlaceholders(text, vars) {
  return String(text ?? '').replace(PLACEHOLDER_RE, (m, name) => (Object.hasOwn(vars, name) ? String(vars[name] ?? '') : m));
}

/** 某个项目可用的占位符取值。 */
export function placeholderVars(p) {
  const ios = p.ios ?? {};
  return {
    key: p.key,
    title: p.title,
    dir: p.dir,
    run: p.run ? `${p.run.cmd} ${p.run.args.join(' ')}` : '',
    build: p.build ? `${p.build.cmd} ${p.build.args.join(' ')}` : '',
    apk: p.apk ?? '',
    script: ios.script ?? '',
    device: ios.device ?? '',
    evidenceDir: ios.evidenceDir ?? '',
    simGui: ios.simGui ?? '',
    bundleId: ios.bundleId ?? '',
    javaHome: expandHome(ios.javaHome ?? ''),
  };
}

export const VISION_PROVIDER = 'chatecnu';
export const VISION_MODEL = 'ecnu-plus';

export function projectDir(root, project) {
  const cfg = loadWorkspaceConfig(root);
  const custom = cfg?.repos?.[project.key];
  if (typeof custom === 'string' && custom.trim()) {
    return join(root, custom.trim());
  }
  const declared = join(root, project.dir);
  if (existsSync(declared)) return declared;
  const lowered = join(root, project.dir.toLowerCase());
  if (existsSync(lowered)) return lowered;
  return declared;
}

export function gradleInvocation(args, platform = process.platform) {
  return platform === 'win32' ? { cmd: 'gradlew.bat', args } : { cmd: 'sh', args: ['./gradlew', ...args] };
}

export function expandHome(p) {
  const s = String(p || '');
  if (!s.startsWith('~')) return s;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return `${home}${s.slice(1)}`;
}

export function gradleStep(args, platform = process.platform) {
  const inv = gradleInvocation(args, platform);
  return { cmd: inv.cmd, args: inv.args, line: `${inv.cmd} ${inv.args.join(' ')}`, macLine: `./gradlew ${args.join(' ')}` };
}

export function iosPlan(ios, repoDir, platform = process.platform) {
  const evidence = join(repoDir, ios.evidenceDir);
  return {
    klib: gradleStep([...ios.klibTasks, '--console=plain'], platform),
    link: gradleStep([...ios.linkTasks, '--console=plain'], platform),
    script: { cmd: 'bash', args: [ios.script], line: `bash ${ios.script}`, macLine: `bash ${ios.script}` },
    evidence,
    screenshots: ios.shots.map((s) => join(evidence, s)),
    logPath: `xcrun simctl get_app_container booted ${ios.bundleId} data/Documents/kirara.log`,
    runnableHere: platform === 'darwin',
    simGui: ios.simGui,
  };
}

/**
 * 平台感知的构建命令行（brief / prompt 的「构建命令」用）。
 *
 * `p.build.cmd` 登记的是 Windows 形态（`gradlew.bat`）；直接拼给外部实现者，
 * macOS 上会照着跑一条不存在的命令（4 次真实外协的 brief 4/4 都是 `gradlew.bat`）。
 * gradle 项目在非 Windows 上走 `gradleInvocation`，其余工具链原样返回。
 */
export function buildCommandLine(p, args = p.build.args, platform = process.platform) {
  if (p.build.cmd === 'gradlew.bat') {
    const inv = gradleInvocation(args, platform);
    return `${inv.cmd} ${inv.args.join(' ')}`;
  }
  return `${p.build.cmd} ${args.join(' ')}`;
}

export function buildLineFor(p, platform = process.platform) {
  const base = `${p.build.cmd} ${p.build.args.join(' ')}`;
  if (!p.ios) return base;
  if (platform === 'darwin') {
    const plan = iosPlan(p.ios, '', platform);
    return (
      `${plan.klib.macLine}（klib 门禁）→ ${plan.link.macLine}（链接）` +
      `→ ${plan.script.macLine}（模拟器自检 + 截图）`
    );
  }
  const def = resolveDefaultTarget(p, platform);
  return (
    `${base}（${p.platforms?.[def]?.label ?? def}） | iOS: ${p.build.cmd} ${p.ios.klibTasks.join(' ')}` +
    '（Windows 只能编 klib）；链接 / Xcode 出包 / 模拟器自检只能在 macOS'
  );
}

export function powershellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  for (const c of [
    join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join(sysRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]) {
    if (existsSync(c)) return c;
  }
  return 'powershell.exe';
}

export function powershellArgs(scriptRel, extra = []) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptRel, ...extra];
}

export function listScreenshots(dir, max = 8) {
  try {
    return readdirSync(dir)
      .filter((n) => /\.(png|jpe?g)$/i.test(n))
      .sort()
      .slice(0, max)
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}
