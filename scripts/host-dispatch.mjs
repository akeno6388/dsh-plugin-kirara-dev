/**
 * DSH 0.3 宿主原生注册表的跨平台派发回归。
 *
 * 它守的是那个踩过两次的坑：返回值的可选键不能是**显式 undefined**
 * （宿主对返回值做 lossless JSON 快照 + output.schema 校验，一次拒收就是
 * `tool "…" returned invalid output`）。新增可选键（screenshots / verdicts / macCommands…）
 * 的那一轮必须跑它。
 *
 * 用法：
 *   node scripts/host-dispatch.mjs --smoke          # 仅读项目画像和文档
 *   node scripts/host-dispatch.mjs                  # 测 profile 里已部署的副本
 *   node scripts/host-dispatch.mjs --from source    # 测源码树
 *   node scripts/host-dispatch.mjs --host <node_modules 绝对路径>   # 显式指定宿主包目录
 *
 * 退出码 0 = 全部被接受；1 = 有工具被拒。
 */
import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const flagValue = (name) => {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) return args[i + 1];
  const inline = args.find((a) => a.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
};

const wantSource = flagValue('--from') === 'source';
// ⚠️ profile 目录名不一定等于 `desktop`（本机是 desktop-017），优先用宿主导出的 DSH_PROFILE_DIR。
const profileDir =
  process.env.DSH_PROFILE_DIR ||
  join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop');
const deployedDir = join(profileDir, 'node_modules', '@kirara', 'dsh-plugin-kirara-dev');
const useDeployed = !wantSource && existsSync(join(deployedDir, 'lib', 'impl.js'));
const pluginRoot = useDeployed ? deployedDir : pluginDir;
const hostRoot = flagValue('--host') ?? process.env.DSH_HOST_NODE_MODULES ?? join(pluginDir, 'node_modules');

const load = (spec) => import(pathToFileURL(join(hostRoot, ...spec.split('/'))).href);

console.log('=== 被测对象 ===');
console.log(`  插件入口  : ${join(pluginRoot, 'lib', 'impl.js')}（${useDeployed ? 'profile 已部署副本' : '源码树'}）`);
console.log(`  宿主包目录: ${hostRoot}`);

if (!existsSync(join(hostRoot, '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js'))) {
  console.error(`  ✗ 宿主包目录里没有 @deepseek-ai/dsh-tool-registry-native：${hostRoot}`);
  console.error('    用 --host 指向一个含宿主包安装的 node_modules 目录。');
  process.exit(2);
}

const { Context } = await load('@deepseek-ai/cordis/lib/index.js');
const { ToolsService } = await load('@deepseek-ai/dsh-tools/lib/index.js');
const nativeRegistry = await load('@deepseek-ai/dsh-tool-registry-native/lib/index.js');

const ctx = new Context();
// ToolsService 的构造只用到 systemPrompt.tools(cb)（注册投影函数），给个最小 stub 即可。
ctx.provide('systemPrompt', { tools: () => () => {} });
await ctx.plugin(ToolsService);
await ctx.plugin(nativeRegistry);
if (ctx.tools === undefined) {
  console.error('  ✗ ToolsService 未挂载');
  process.exit(2);
}
console.log('  ✓ 真实 cordis Context + ToolsService + native 执行器已就位');

process.env.DSH_HOST_NODE_MODULES = hostRoot;
register('./host-interception.mjs', import.meta.url);
const mod = await import(`${pathToFileURL(join(pluginRoot, 'lib', 'impl.js')).href}?v=${Date.now()}`);
const workspaceRoot = process.env.DSH_WORKSPACE || dirname(pluginDir);
// uiLoopDir 指到临时目录：kirara_ui 的 review 会**写**状态，
// 落在真实仓库里就会改掉「这一轮到底看没看过」的事实（那是给 kirara_verify/summary 读的）。
// handoffDir 同理：kirara_handoff(open) 会写交接包，挂在真实工作区就会在三个仓库旁边留下 .kirara-dev/。
await ctx.plugin(mod, {
  workspaceRoot,
  buildTimeoutMs: 1200000,
  uiLoopDir: join(tmpdir(), 'kirara-ui-loop-dispatch'),
  handoffDir: join(tmpdir(), 'kirara-handoff-dispatch'),
  plansDir: join(tmpdir(), 'kirara-plans-dispatch'),
  locksDir: join(tmpdir(), 'kirara-locks-dispatch'),
});


let failures = 0;
const ok = (m, d) => console.log(`  ✓ ${m}${d ? `\n      ${d}` : ''}`);
const bad = (m, d) => {
  failures += 1;
  console.log(`  ✗ ${m}${d ? `\n      ${d}` : ''}`);
};

let callId = 0;
async function dispatch(name, callArgs) {
  const res = await ctx.tools.execute({
    calls: [{ id: `c${(callId += 1)}`, name, arguments: JSON.stringify(callArgs) }],
    // pipeline 直接读 signal.aborted ⇒ 必须给真实 AbortSignal，缺了会崩在 runGroup 里。
    signal: new AbortController().signal,
  });
  const settled = res.results?.[0]?.result ?? res.results?.[0];
  return { res, settled };
}

// 每一条都对应一种**不同的返回分支**，不是随便挑的参数：
//   - build 的 android / ios-klib / ios（后者在非 macOS 上走 macCommands 分支）
//   - verify 的 media-iOS 清单（steps 最长）与 Android 清单、带截图与不带截图
//   - profile 的 media（带 ios 块）、docsync 的 iOS 规则
//   - start 的 detail=full / detail=route 两条返回形状（后者是原 kirara_route 的分支）
//   - handoff 的 open（写交接包）与 close（读外部回执、写 report.md/report.json）
const cases = args.includes('--smoke') ? [
  ['kirara_profile', { project: 'media' }],
  ['kirara_docs', { project: 'media', mode: 'map' }],
] : [
  ['kirara_profile', { project: 'media' }],
  ['kirara_build', { project: 'media', target: 'ios-klib' }],
  ['kirara_build', { project: 'media', target: 'ios' }],
  ['kirara_verify', { summary: 'iOS 登录页按钮间距', project: 'media', mode: 'full', purpose: 'ui-design' }],
  [
    'kirara_verify',
    {
      summary: '设置页配色',
      project: 'media',
      mode: 'full',
      purpose: 'ui-design',
      screenshots: [fileURLToPath(import.meta.url)],
    },
  ],
  ['kirara_start', { request: '在 Mac 上调整 iOS 登录页的按钮间距' }],
  // 原 kirara_route 的分支现在挂在 detail=route 上：只回路线（可选键最少的那条路）。
  ['kirara_start', { request: 'iOS 模拟器上验证 WKWebView 桥', mode: 'full', detail: 'route' }],
  // 外部交接：open 会写盘（已指到临时 handoffDir），close 读回执并再写两份文件 ——
  // 两条路都要证明宿主接受返回值（可选键分属 inline / screenshots / blockedBy 等不同分支）。
  ['kirara_handoff', { action: 'open', request: '给安卓端设置页加一个暗色模式开关' }],
  [
    'kirara_handoff',
    {
      action: 'close',
      report: JSON.stringify({
        status: 'done',
        summary: '宿主派发回归用的回执',
        changed: [{ file: 'Kirara_Media/app/src/main/java/com/akeno/kirara/SettingsScreen.kt', why: '回归' }],
        commands: [{ cmd: 'gradlew.bat assembleDebug', exit: 0, note: '48s' }],
        screenshots: [{ path: 'shots/shot-01.png', state: '设置页-深色' }],
        verification: { build: 'ok', uiLoop: 'closed', acceptance: [{ item: '开关可切换', result: 'pass' }] },
        docsHint: ['设置页一节要更新'],
        openIssues: [],
      }),
    },
  ],
  // 0.4.1 的两条新分支（close 不带 runId ⇒ 都落在**最新**这次 open 上，所以排在上面那条 close 之后）：
  // executor=chat 的返回值带整段 brief 正文；verifyBuild 把 dshStat / dshRerun 嵌进 verification
  // （嵌套对象 + 数组，最容易被 output.schema 拦）。rerun 只在 changed[] 命中真实子项目时才起进程，
  // 这里指向 api 端：真跑一次 dotnet build（几秒），顺带验证 ok / exitCode / durationMs 三个键的形状。
  ['kirara_handoff', { action: 'open', request: '给安卓端设置页加一个暗色模式开关', executor: 'chat' }],
  [
    'kirara_handoff',
    {
      action: 'close',
      verifyBuild: 'stat',
      report: JSON.stringify({
        status: 'done',
        summary: '宿主派发回归：stat 校验',
        changed: [{ file: 'Kirara_Media/app/src/main/java/com/akeno/kirara/GhostScreen.kt', why: '故意不存在' }],
        screenshots: [{ path: 'shots/ghost.png' }],
        verification: { build: 'ok', uiLoop: 'closed', acceptance: [] },
      }),
    },
  ],
  [
    'kirara_handoff',
    {
      action: 'close',
      verifyBuild: 'rerun',
      force: true,
      report: JSON.stringify({
        status: 'done',
        summary: '宿主派发回归：rerun 校验',
        changed: [{ file: 'Kirara_Server-API/Program.not-there.cs', why: '故意不存在，但落在 api 仓库下' }],
        verification: { build: 'ok', uiLoop: 'n/a', acceptance: [] },
      }),
    },
  ],
  ['kirara_docs', { keywords: ['DeviceHub'], project: 'media', maxHits: 4 }],
  // 分章文档层：map / section / 章节+插入计划三种返回分支（可选键不同）。
  ['kirara_docs', { mode: 'map', project: 'desktop' }],
  ['kirara_docs', { mode: 'section', project: 'desktop', section: 'auth' }],
  ['kirara_docsync', { feature: 'iOS 端 WKWebView 桥接修复', project: 'media' }],
  ['kirara_docsync', {
    feature: '新增扫码登录',
    changes: ['Kirara_Server_Studio/Services/RemoteLoginService.cs'],
  }],
  ['kirara_summary', { feature: '宿主派发回归', mode: 'full', changes: ['lib/impl.js'] }],
  ['kirara_release_notes', { project: 'media' }],
  // 实时视觉环的三个分支：plan（MCP 发现 + 设备探测，最长）、status（只读）、review（会写状态）。
  // shot 不在这里派发：抓图要真设备，采纳路径的写盘行为由 cache-budget 的临时工作区覆盖。
  ['kirara_ui', { action: 'plan', platform: 'ios' }],
  ['kirara_ui', { action: 'status' }],
  ['kirara_ui', { action: 'review', platform: 'ios', issues: ['详情页卡片圆角 18 → 14'] }],
  ['kirara_plan', { action: 'status' }],
];

console.log(`\n=== 真宿主派发 ${cases.length} 次===`);
for (const [name, callArgs] of cases) {
  const label = `${name}(${JSON.stringify(callArgs).slice(0, 56)})`;
  try {
    const { settled } = await dispatch(name, callArgs);
    const text = (settled?.content ?? []).map((b) => b?.text ?? '').join('');
    if ((args.includes('--smoke') && settled?.isError) || /invalid output|not lossless|unsupported JSON schema/i.test(text)) {
      bad(`${label}: 返回值被宿主拒收`, text.slice(0, 240));
      continue;
    }
    if (!text) {
      bad(`${label}: 无正文返回`, JSON.stringify(settled).slice(0, 200));
      continue;
    }
    // isError=true 只说明工具**业务**失败（例如本机没有 JDK，gradle 退出 9009），
    // 与契约无关 —— 契约的判据是有正文、且不是"invalid output"。
    const business = settled?.isError ? '（业务失败，契约仍成立）' : '';
    ok(`${label}: 宿主接受返回值${business}`, text.split('\n')[0].slice(0, 100));
  } catch (error) {
    const cause = error?.cause ? ` | cause=${error.cause?.message ?? error.cause}` : '';
    bad(`${label}: 派发抛异常`, `${String(error?.message ?? error).slice(0, 200)}${cause}`);
  }
}

console.log(`\n${failures === 0 ? '✅ 真宿主全部接受（可选键均按条件展开，无显式 undefined）' : `✗ ${failures} 项被拒`}`);
process.exit(failures === 0 ? 0 : 1);
