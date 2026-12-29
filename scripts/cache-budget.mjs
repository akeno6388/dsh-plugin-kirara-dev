/**
 * 前缀缓存回归夹具。
 *
 * 为什么需要它：这个插件对 DSH 前缀缓存的全部影响面只有两处，而且都能被机器检查 ——
 *   ① 工具集合 / description / parameters 必须是**随启动固定的字面量**。DSH 把
 *      request/header（config + tools 的 JSON 快照）记进会话，工具集合或工具描述只要
 *      与已记录的快照不一致，dsh-agent-loop 就会开一条新的 request series，而
 *      SystemPromptProjection 在 startsSeries 时是**原地改写**对话第一条 system 消息
 *      —— 整段前缀缓存作废。
 *   ② 每个工具的返回值必须**有硬预算**。返回值会永久留在会话上下文里，上下文越大越早
 *      触发 compaction，而每次 compaction 同样会重写历史头部、作废整段前缀。
 *
 * 用法：node scripts/cache-budget.mjs
 * 退出码 0 = 全部预算与稳定性断言通过。
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringifyYaml } from '../core/yaml-lite.js';

const pluginPath = new URL('../lib/impl.js', import.meta.url).href;

/**
 * 三端仓库的父目录 —— 也就是插件真正要吃的那棵树。
 * 本文件在 <workspace>/dsh-plugin-kirara-dev/scripts/ 下，所以上两级就是 workspace。
 * 指错地方的代价是 kirara_docs 扫不到任何文档，预算测量会退化成空跑。
 */
const WORKSPACE_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]+$/, '');

/**
 * 预算常量（有意写死在这里，而不是从插件里 import）：
 * 这些是「回归基线」，改动插件默认值时必须显式改这里，否则夹具会替你发现。
 *
 * 实测基线（canonical 形状 = name+description+parameters，与 DSH 记进 request/header 的一致）：
 *   2026-10-10 第一轮：7 个工具合计 6326 → 5061 字节。
 *   2026-10-10 第二轮（新增 kirara_docsync + 文档模式 + UI 设计复核）：8 个工具 6496 字节。
 *     增量 = 新工具 969 + verify 的 purpose/截图描述 + summary 的 docs 参数 + start/route 的
 *     docs 模式枚举。这是**一次性常驻增量**（约 +500 token 的前缀），比每轮多跑一次
 *     「代码改了但没人更新文档」的返工便宜。卡在 6800 是为了抓回归 —— 描述重新写胖就会红。
 *   2026-10-12 第三轮（新增发布链路 kirara_release + kirara_release_notes）：10 个工具 9061 字节。
 *     增量 = 1479 + 1086 = 2565 字节（约 +640 token 的常驻前缀）。这是本插件迄今最大的一次
 *     目录增长，值得说明为什么值：发布原本是「翻技术栈文档找命令 → 手改版本号 → 手动改名 →
 *     手动搬桌面 → 手动算校验码 → 忘记写 README」，每一步都能出错且出错时产物已经发出去了；
 *     把三端各自的发布现实（脚本 / 产物命名 / 校验码 / 前置条件 / README 门禁）固化成工具，
 *     换掉的是一整类不可逆的事故。卡在 9500 是为了抓回归。
 *   2026-11 第四轮（分章文档层）：10 个工具 10156 字节（+903）。增量来自 kirara_docs 的
 *     mode/chapter/section 参数与 kirara_docsync 的章节/插入计划描述。换掉的是「整篇 258 KB
 *     文档塞上下文」与「文档写错位置」——分章集要先 map 再 section，才能既省 token 又能稳定定位。
 *     卡在 10400（仍比一次 compaction 的代价小两个数量级）。
 *   2026-11 第五轮（实时视觉环 kirara_ui，随 MCP 服务器更新而来）：11 个工具 11553 字节（+1397）。
 *     增量是 action/platform/paths/note/issues 五个参数与一段「先发现 MCP、再 shot → 改 → review」
 *     的描述。为什么值：原来 UI 改动的反馈周期是「改代码 → 全量自检脚本(约 4 分钟) → 4 张固定
 *     截图 → 返工」，一次样式返工就是十几分钟；现在内环是「截一张图 → 看图 → 改」，秒级。
 *     卡在 12000：这一轮把「反馈周期」而不是「更多文档」换成了前缀成本，增量是可控的一次性投入。
 *   2026-11 第六轮（外部强模型交接 kirara_handoff，删除 kirara_route）：11 个工具 **11955 字节**
 *     （当时记的数；0.5.0 收口时在 a09bfeb 上实测是 11988，只剩 12 字节余量）。
 *     账目：−620（kirara_route 整个工具）+133（kirara_start 的 detail 参数与其分支）
 *     +889（kirara_handoff），合计 +402。也就是说这一轮**几乎吃满了**第五轮留下的余量：
 *     让出的 620 字节远小于「交接包」这个新能力需要的 889 字节，差额由 start 上合并掉的
 *     路由入口（detail=route）与更短的描述补上。为什么仍值：交接包换掉的是「DSH 自己把
 *     改代码 / 跑构建 / 视觉迭代全做完」这条长链，代价是每次请求多带一份 889 字节的描述。
 *   2026-12-22 第七轮（0.5.0 收口）：11 个工具 **11785 字节**，余量 215。
 *     账目：先裁后加 —— 压缩 kirara_handoff / kirara_release / kirara_docs 的 description 与
 *     参数描述 −308，再加 kirara_summary 的 openIssues 参数 +105。裁出来的余量是为了让
 *     「close 的未决问题能进总结」不必抬基线；toolSchemaBytes 仍是 12000，不放宽。
 *   2026-12-23 第八轮（devloop.yml 合同 / 声明层）：11 个工具 **11952 字节**，余量 48。
 *     账目（对 v0.5.0 逐工具量 canonical 形状）：profile +106、build +57、verify +36、ui +24、
 *     docsync +9、docs +1，summary −18、release_notes −17、release −31，合计 +167。
 *     增量来自「去掉 project / target 枚举」之后必须用文字说清「合法值取决于当前工作区」——
 *     枚举本身是省字节的，通用化换来的是描述变长；裁掉的是 release / release_notes / summary
 *     里写死项目名的句子。toolSchemaBytes 仍是 12000，不放宽。
 *     ⚠️ 余量只剩 48 字节：再动工具目录必须先删后加。
 *     ⚠️ 再往工具目录里加东西，仍然必须先在同一轮里**删掉**别的字数
 *     （而不是把 toolSchemaBytes 基线往上抬 —— 那等于用常驻前缀换临时方便）。
 */
const BUDGET = {
  /** 11 个工具的 name+description+parameters JSON 总字节上限。 */
  toolSchemaBytes: 12000,
  /** kirara_docs 单次 render 的字符上限（插件默认 docsBudgetChars=4000 + 截断提示）。 */
  docsRenderChars: 4400,
  /** kirara_build 单次 render 的字符上限（buildBudgetChars=5000 + 头部状态行）。 */
  buildRenderChars: 5600,
  /** kirara_start 单次 render 的字符上限（实测最坏情况：长需求 + full/auto ≈ 1356）。 */
  startRenderChars: 1400,
  /**
   * kirara_verify full 单次 render 的字符上限（ui-design 复核协议实测 2121）。
   * 2026-11 从 2000 抬到 2200：这一轮加了「视觉环未闭环」那一步与 kirara_ui 取图说明，
   * 协议长了约 100 字符。这条是**要被原样执行**的提示词，宁可抬预算也不截断协议本身。
   */
  verifyRenderChars: 2200,
  /**
   * kirara_ui 单次 render 的字符上限（uiLoopBudgetChars=2600 + clampText 的截断提示）。
   * plan 是三个分支里最长的（设备行 + 每个 MCP 命名空间一行 + 5 步 + 8 条设计轴）。
   */
  uiRenderChars: 2800,
  /**
   * kirara_verify 走 **media 的 iOS 清单**时的上限。
   * 为什么单独一条：iOS 的验收步骤比 Android 多两步（模拟器自检 + DeviceHub 人肉），
   * 而 `screenshotReview.instruction` 是**要被原样执行**的提示词 —— 被 textBudget 截断等于
   * 协议作废。夹具因此必须把这条路径也钉住（Windows 上靠 summary 里的 iOS 词就能走到）。
   */
  verifyIosRenderChars: 2100,
  /** kirara_docsync 单次 render 的字符上限（三端混合、4 篇目标 ≈ 1440；预算 2400 + 头部）。 */
  docsyncRenderChars: 2500,
  /** 叙述型工具（start/route/profile/verify/summary）的硬预算 textBudgetChars（2400，原 1600）。 */
  narrativeHardCap: 2400,
  /** kirara_release_notes 单次 render 上限（releaseNotesBudgetChars=3200 + 头部）。 */
  releaseNotesRenderChars: 3600,
  /** kirara_release 单次 render 上限（releaseBudgetChars=3000 + 头部）。 */
  releaseRenderChars: 3400,
  /** kirara_release_notes 的硬预算（超过就要靠 clampText 截断，且必须说明被截断）。 */
  releaseNotesHardCap: 3200,
  /** kirara_release 的硬预算。 */
  releaseHardCap: 3000,
  /**
   * kirara_handoff(open) 默认返回正文的上限 = textBudgetChars（2400）。
   * 默认只回「路径 + 可直接粘贴的 prompt」；brief 正文只有 inline=true 才带 ——
   * 否则一次 open 就会把 4–6 KB 的交接包灌进上下文。
   */
  handoffRenderChars: 2400,
  /**
   * kirara_handoff(open, inline=true) 的上限 = handoffBudgetChars（6000）。
   * 这条是**硬承诺**：插件侧用 clampTextHard() 把截断提示也计入预算，
   * 所以这里可以直接卡 6000 而不是「6000 + 提示」。
   */
  handoffInlineChars: 6000,
};

/** 不应出现在 description/parameters 里的「每台机器/每次启动都不一样」的东西。 */
const VOLATILE_PATTERNS = [
  [/\b20\d\d-\d\d-\d\d\b/, '日期字面量'],
  [/\b\d\d:\d\d:\d\d\b/, '时刻字面量'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'UUID'],
  [/\b1[6-9]\d{11}\b/, 'epoch 毫秒'],
  [/\$\{?(now|Date\.now|timestamp)/i, '运行时取时间'],
  [/[A-Za-z]:\\/, '绝对盘符路径'],
  [/\bDSH_WORKSPACE\b|\bprocess\.env\b/, '环境变量引用'],
];

const failures = [];
const bad = (msg, detail) => {
  failures.push(msg);
  console.log(`  ✗ ${msg}${detail ? `\n      ${detail}` : ''}`);
};
const ok = (msg, detail) => console.log(`  ✓ ${msg}${detail ? `\n      ${detail}` : ''}`);

/**
 * 用假 ctx 跑一次 apply，拿回注册结果（与 scripts/selftest.mjs 同一套夹具思路）。
 * @param {string} [root] 工作区根（默认真实 workspace）
 * @param {object} [extra] 额外覆盖的配置（例如把 uiLoopDir 挪到临时目录，避免写脏真实仓库）
 */
async function register(root = WORKSPACE_ROOT, extra = {}) {
  const mod = await import(pluginPath);
  const live = new Map();
  const canonical = new Map();
  const ctx = {
    tools: {
      register(tool) {
        if (!tool || typeof tool.name !== 'string') throw new Error('register 收到非法 tool');
        if (live.has(tool.name)) throw new Error(`重复注册: ${tool.name}`);
        live.set(tool.name, tool);
        // DSH 记进 request/header 的 canonical tool schema 只有 name/description/parameters
        // （见 dsh-system-prompt 的 assemble()：schemas.map(({name, description, parameters}) => ...)）。
        // 所以字节预算必须按这个形状度量，而不是按整个 defineTool 对象。
        canonical.set(tool.name, JSON.parse(JSON.stringify({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })));
        // 真实 DSH 里 register 返回 effect disposer；夹具返回同样的形状。
        return () => { live.delete(tool.name); canonical.delete(tool.name); };
      },
    },
  };
  const config = { workspaceRoot: root, buildTimeoutMs: 1200000, ...extra };
  mod.apply(ctx, config);
  return { live, canonical };
}

function exec(live, name, args) {
  const t = live.get(name);
  const value = t.execute(args, { agent: null });
  return Promise.resolve(value).then((v) => ({
    value: v,
    text: (t.output.render ? t.output.render(args, v) : []).map((b) => b.text ?? '').join(''),
  }));
}

console.log('=== 1. 工具集合与 schema 字面量稳定性 ===');
const run1 = await register();
const run2 = await register();
const first = run1.canonical;
const firstLive = run1.live;

const names = [...first.keys()].sort();
console.log(`  已注册 ${names.length} 个工具：${names.join(', ')}`);

const EXPECTED = ['kirara_build', 'kirara_docs', 'kirara_docsync', 'kirara_handoff', 'kirara_plan', 'kirara_profile', 'kirara_release', 'kirara_release_notes', 'kirara_start', 'kirara_summary', 'kirara_ui', 'kirara_verify'];
const missing = EXPECTED.filter((n) => !first.has(n));
const extra = names.filter((n) => !EXPECTED.includes(n));
if (missing.length || extra.length) {
  bad('工具集合与名义集合不一致（会让 DSH 开新 request series 并作废整段前缀缓存）',
    `缺失=[${missing.join(', ')}] 多出=[${extra.join(', ')}]`);
} else {
  ok('工具集合与名义集合一致', `${names.length} 个：${names.join(', ')}`);
}

// 两次独立加载必须逐字节一致：只要描述里有任何「跑起来才知道」的内容，这里就会红。
const snap1 = JSON.stringify(names.map((n) => first.get(n)));
const snap2 = JSON.stringify(names.map((n) => run2.canonical.get(n)));
if (snap1 !== snap2) {
  bad('两次独立加载的 canonical tool schema 快照不一致（工具目录抖动 ⇒ 前缀缓存作废）');
} else {
  ok('两次独立加载的 canonical tool schema 逐字节一致', `${snap1.length} 字节`);
}

const schemaBytes = names.reduce((a, n) => a + JSON.stringify(first.get(n)).length, 0);
const descBytes = names.reduce((a, n) => a + first.get(n).description.length, 0);
if (schemaBytes > BUDGET.toolSchemaBytes) {
  bad(`canonical 工具 schema 总字节 ${schemaBytes} 超出预算 ${BUDGET.toolSchemaBytes}`,
    `description 合计 ${descBytes} 字节。工具 schema 每次请求都在前缀里，且每轮都计入压缩阈值。`);
} else {
  ok(`canonical 工具 schema 总字节 ${schemaBytes} ≤ ${BUDGET.toolSchemaBytes}`, `其中 description 合计 ${descBytes} 字节`);
}

console.log('\n  逐个工具的字节数（canonical 形状 = name+description+parameters）：');
for (const n of names) {
  const t = first.get(n);
  console.log(`    ${n.padEnd(16)} schema=${String(JSON.stringify(t)).length.toString().padStart(5)}  description=${String(t.description.length).padStart(4)}`);
}

console.log('\n=== 2. description / parameters 不含易变内容 ===');
for (const n of names) {
  const t = first.get(n);
  const hay = `${t.description}\n${JSON.stringify(t.parameters)}`;
  const hits = VOLATILE_PATTERNS.filter(([re]) => re.test(hay)).map(([, label]) => label);
  if (hits.length) bad(`${n} 的 description/parameters 含易变内容：${hits.join('、')}`);
}
if (!failures.some((f) => f.includes('易变内容'))) {
  ok('没有发现日期/时刻/UUID/epoch/环境变量/绝对路径等易变内容');
}

console.log('\n=== 3. 各工具单次 render 的字符预算 ===');
const checks = [
  // 关键词故意选宽泛词，逼近最坏情况
  ['kirara_docs（宽泛关键词，最坏情况）', 'kirara_docs', { keywords: ['服务', '接口', '实例', '主题'] }, BUDGET.docsRenderChars],
  ['kirara_docs（maxHits 拉满 40）', 'kirara_docs', { keywords: ['a', 'e', 's'], maxHits: 40 }, BUDGET.docsRenderChars],
  // 分章文档层：map 一次铺 12 章 + 每章前 3 节；section 读一整节（body 上限 docsBudget-300）。
  ['kirara_docs（map，desktop 分章集）', 'kirara_docs', { mode: 'map', project: 'desktop' }, BUDGET.docsRenderChars],
  ['kirara_docs（map，展开 03 章）', 'kirara_docs', { mode: 'map', project: 'desktop', chapter: '03' }, BUDGET.docsRenderChars],
  ['kirara_docs（section，auth 整节）', 'kirara_docs', { mode: 'section', project: 'desktop', section: 'auth' }, BUDGET.docsRenderChars],
  ['kirara_start（长需求 + full）', 'kirara_start', {
    request: '删掉旧的评论表并重构为分表存储，同时把设置页的登录迁移到新 API，需要改表结构与索引，并调整首页与详情页的交互与配色',
    mode: 'full',
  }, BUDGET.startRenderChars],
  ['kirara_verify（full）', 'kirara_verify', { summary: '设置页加暗色开关', project: 'desktop', mode: 'full' }, BUDGET.verifyRenderChars],
  [
    'kirara_verify（ui-design + 截图，协议最长）',
    'kirara_verify',
    {
      summary: '设置页加暗色开关',
      project: 'media',
      mode: 'full',
      purpose: 'ui-design',
      screenshots: [import.meta.filename, 'D:/nope/missing.png'],
    },
    BUDGET.verifyRenderChars,
  ],
  ['kirara_start（纯文档，免构建）', 'kirara_start', { request: '同步一下文档', mode: 'docs' }, 900],
  [
    'kirara_verify（media iOS 模拟器清单 + 截图）',
    'kirara_verify',
    {
      summary: 'iOS 端登录页按钮间距调整',
      project: 'media',
      mode: 'full',
      purpose: 'ui-design',
      screenshots: [import.meta.filename],
    },
    BUDGET.verifyIosRenderChars,
  ],
  [
    'kirara_docsync（三端混合）',
    'kirara_docsync',
    {
      feature: '新增评论 @ 提醒 + 接口鉴权调整 + 发版说明',
      changes: [
        'Kirara_Server-API/Controllers/CommentsController.cs',
        'Kirara_Server_Studio/Views/HomePage.xaml',
        'Kirara_Media/app/build.gradle.kts',
      ],
    },
    BUDGET.docsyncRenderChars,
  ],
  // 原 kirara_route 的用例改挂到 kirara_start(detail=route)：这是同一条返回分支
  // （路线 + 待拍板项，最长的一条是「破坏性改动 ⇒ 阻塞」）。
  ['kirara_start（detail=route + 阻塞）', 'kirara_start', { request: '删除旧的评论表并重构为分表存储，需要改表结构', mode: 'full', detail: 'route' }, 1500],
  ['kirara_summary', 'kirara_summary', { feature: 'x', mode: 'full', changes: ['a', 'b'], builds: ['c'], risks: ['d'] }, 800],
  // 发布链路：notes 取最大区间（后端没有版本 tag ⇒ 退回首个提交，桶最多），release 走 dryRun 计划。
  ['kirara_release_notes（api，无 tag ⇒ 区间最大）', 'kirara_release_notes', { project: 'api' }, BUDGET.releaseNotesRenderChars],
  ['kirara_release（media，dryRun 计划）', 'kirara_release', { project: 'media', dryRun: true }, BUDGET.releaseRenderChars],
];
for (const [label, name, args, budget] of checks) {
  if (!firstLive.has(name)) { bad(`${label}: 工具未注册`); continue; }
  const { value, text } = await exec(firstLive, name, args);
  if (text.length > budget) {
    bad(`${label}: render ${text.length} 字符超出预算 ${budget}`);
  } else {
    ok(`${label}: ${text.length} ≤ ${budget} 字符`);
  }
  // workspaceRoot 指错时 kirara_docs 扫不到任何文档，docs 预算就只是空跑。
  // map/section 的 hits 天然为 0，不适用这条告警。
  if (name === 'kirara_docs' && (args.mode ?? 'search') === 'search' && (value.hits?.length ?? 0) === 0) {
    console.log(`      ⚠️ 本次 0 命中 —— 文档预算未被真正压到（workspaceRoot=${WORKSPACE_ROOT}，扫描 ${value.scannedFiles} 个文件）`);
  }
}

// kirara_profile 的 render 基线必须在**内置预设的三端**上量，而且要在临时根上量：
// 真实工作区现在可能有一份 devloop.yml（合同是唯一真值），多一个项目这份「三端全量」基线
// 就失去意义，而且会随本机工作区的项目数变红变绿 —— 回归夹具不能依赖机器状态。
{
  const tmp = await mkdtemp(join(tmpdir(), 'kirara-profile-budget-'));
  try {
    await writeFile(join(tmp, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }));
    const run = await register(tmp);
    const { value, text } = await exec(run.live, 'kirara_profile', {});
    if (value.contractSource !== 'preset' || value.projects?.length !== 3) {
      bad('kirara_profile: 临时根上应当回落到内置预设的三端', JSON.stringify({ source: value.contractSource, n: value.projects?.length }));
    } else if (text.length > 1200) {
      bad(`kirara_profile（预设三端全量）: render ${text.length} 字符超出预算 1200`);
    } else {
      ok(`kirara_profile（预设三端全量）: ${text.length} ≤ 1200 字符`);
    }

    // 合同里声明多少个项目都行（真实工作区不归夹具管），但 render 必须由 textBudget 收口。
    const many = {
      version: 1,
      projects: Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          `p${String(i).padStart(2, '0')}`,
          {
            dir: `p${String(i).padStart(2, '0')}`,
            title: `第 ${i} 个项目 —— `.repeat(6),
            build: { cmd: 'node', args: [] },
            platforms: { default: { platforms: ['darwin'], label: 'x' } },
            docs: ['docs/a.md', 'docs/b.md'],
            constraints: ['约束一', '约束二'],
          },
        ]),
      ),
    };
    await writeFile(join(tmp, 'devloop.yml'), stringifyYaml(many));
    const big = await exec(run.live, 'kirara_profile', {});
    if (big.value.contractSource !== 'contract' || big.value.projects?.length !== 40) {
      bad('kirara_profile: 40 个项目的合同没有被读成唯一真值', JSON.stringify({ source: big.value.contractSource, n: big.value.projects?.length }));
    } else if (big.text.length > BUDGET.narrativeHardCap + 200) {
      bad(`kirara_profile（合同 40 个项目）: render ${big.text.length} 字符超出硬预算 ${BUDGET.narrativeHardCap} + 截断提示`);
    } else {
      ok(`kirara_profile（合同 40 个项目）: ${big.text.length} ≤ ${BUDGET.narrativeHardCap} + 截断提示`, big.text.endsWith('…') ? '已截断并带提示' : '未截断');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

console.log('\n=== 4. 叙述型工具的硬预算（异常大入参也不许灌爆上下文） ===');
{
  // kirara_summary 的入参完全由模型给：把 200 条变更塞进去，未设预算时 render 会到 ~10 KB。
  const huge = Array.from({ length: 200 }, (_, i) => `变更条目 ${i} —— `.padEnd(60, 'x'));
  // 逐用例带上自己的硬预算：发布链路的两个工具是**故意**做得比其他叙述型工具宽
  // （它们的产出是提交清单与步骤表，压到 2400 会把 ambiguous 桶整个挤掉），
  // 所以不能共用 narrativeHardCap 那一把尺子。
  const cases = [
    ['kirara_summary', { feature: 'x'.repeat(500), mode: 'full', changes: huge, builds: huge, risks: huge }, BUDGET.narrativeHardCap],
    // 原 kirara_route 的这条改挂 detail=route：超长需求在「只出路线」这条分支上同样要被收口。
    // 注意 §4 的元组第一项是**工具名**（不是标签），所以这里两行都叫 kirara_start。
    ['kirara_start', { request: 'x'.repeat(4000), mode: 'full', detail: 'route' }, BUDGET.narrativeHardCap],
    ['kirara_start', { request: 'x'.repeat(4000), mode: 'full' }, BUDGET.narrativeHardCap],
    // kirara_handoff 的超大入参用例放在 §8：它要写盘，必须跑在临时工作区里。
    ['kirara_verify', { summary: 'x'.repeat(4000), project: 'desktop', mode: 'full' }, BUDGET.narrativeHardCap],
    ['kirara_docsync', { feature: 'x'.repeat(4000), changes: huge }, BUDGET.narrativeHardCap],
    // 版本号是这两个工具唯一能塞进超长自由文本的地方（其余入参都有 enum / 短语义）。
    ['kirara_release_notes', { project: 'media', version: 'x'.repeat(4000) }, BUDGET.releaseNotesHardCap],
    ['kirara_release', { project: 'media', version: 'x'.repeat(4000), dryRun: true }, BUDGET.releaseHardCap],
  ];
  for (const [name, args, hardCap] of cases) {
    const { text } = await exec(firstLive, name, args);
    const cap = hardCap + 200; // + 截断提示的固定开销
    if (text.length > cap) {
      bad(`${name}: 超大入参下 render ${text.length} 字符，超出硬预算 ${hardCap}(+提示)`);
    } else {
      ok(`${name}: 超大入参下 render ${text.length} ≤ ${cap} 字符`);
    }
    if (text.length > hardCap && !/截断/.test(text)) {
      bad(`${name}: 被硬预算截断但没有说明`);
    }
  }
}

console.log('\n=== 5. kirara_docs 截断提示必须可操作 ===');
{
  // 不传 maxHits，检查插件自己的默认值（docsMaxHits，默认 12）。
  const { value, text } = await exec(firstLive, 'kirara_docs', { keywords: ['服务', '接口'] });
  if (value.hits.length > 12) {
    bad(`kirara_docs 未按 docsMaxHits=12 收口：返回 ${value.hits.length} 行`);
  } else {
    ok(`kirara_docs 默认命中行数已收口：${value.hits.length} ≤ 12`);
  }
  if (value.truncated && !/收窄/.test(text)) {
    bad('kirara_docs 截断时没有告诉模型怎么收窄查询');
  } else {
    ok('kirara_docs 截断时会给出收窄建议（或本次未截断）');
  }
}

console.log('\n=== 6. kirara_build 的日志硬预算（临时假工程，200 行 × 每行 400 字符） ===');
{
  // 未设预算时这一节会产出 ~80 KB 输出 —— 正是实测里单次 kirara_build 塞进 16.8 KB 的成因。
  const tmp = await mkdtemp(join(tmpdir(), 'kirara-budget-'));
  try {
    const media = join(tmp, 'Kirara_Media');
    await mkdir(media, { recursive: true });
    const noise = 'X'.repeat(400);
    const lines = Array.from({ length: 200 }, (_, i) => `echo ${i}-${noise}`);
    // 两个 wrapper 都要有：macOS/Linux 上插件走 `sh ./gradlew`，Windows 上走 `gradlew.bat`。
    // 只写 .bat 的话，这台机器（macOS）上构建直接「找不到 gradlew」，日志只有一行 ——
    // 于是「截断必须说明」这条断言测的根本不是截断（基线一直是红的，正是这么来的）。
    await writeFile(join(media, 'gradlew'), `#!/bin/sh\n${lines.join('\n')}\nexit 0\n`, { mode: 0o755 });
    await writeFile(join(media, 'gradlew.bat'), `@echo off\r\n${lines.join('\r\n')}\r\nexit /b 0\r\n`);

    const run = await register(tmp);
    // target 必须显式给 android：auto 在 macOS 上会走 iOS 自检脚本（假工程里没有），
    // 那样测到的是「脚本不存在」而不是 gradle 日志的截断行为。
    const { value, text } = await exec(run.live, 'kirara_build', { project: 'media', target: 'android' });

    if (text.length > BUDGET.buildRenderChars) {
      bad(`kirara_build: render ${text.length} 字符超出预算 ${BUDGET.buildRenderChars}`);
    } else {
      ok(`kirara_build: render ${text.length} ≤ ${BUDGET.buildRenderChars} 字符`, '原始输出约 80 KB，已按预算收敛');
    }
    if (value.logTail.length > 5200) {
      bad(`kirara_build: logTail ${value.logTail.length} 字符未被 buildBudgetChars=5000 收口`);
    } else {
      ok(`kirara_build: logTail ${value.logTail.length} ≤ ~5000 字符`);
    }
    const longest = value.logTail.split('\n').reduce((a, l) => Math.max(a, l.length), 0);
    if (longest > 330) {
      bad(`kirara_build: 单行仍有 ${longest} 字符（buildLogLineChars=300 未生效）`);
    } else {
      ok(`kirara_build: 最长行 ${longest} ≤ ~300 字符（逐行截断生效）`);
    }
    if (!/截断/.test(value.logTail)) {
      bad('kirara_build: logTail 被截断但没有说明（模型会以为自己看到了完整日志）');
    } else {
      ok('kirara_build: 截断说明已附在 logTail 里');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

console.log('\n=== 7. kirara_ui 实时视觉环（临时工作区，不碰真实仓库的证据目录） ===');
{
  // 为什么要独立工作区：kirara_ui 会**写**证据与状态（shot/review）。在真实 workspace 上跑，
  // 就会往 kirara_media/iosApp/.tmp/ui-loop 里塞夹具截图，并改掉「这一轮到底看过没有」的事实。
  const tmp = await mkdtemp(join(tmpdir(), 'kirara-ui-'));
  try {
    const media = join(tmp, 'Kirara_Media');
    await mkdir(join(media, 'iosApp', '.tmp'), { recursive: true });
    // 1×1 透明 PNG：夹具要的是「它是一张图并且能被采纳」，不是像素内容。
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const shotA = join(tmp, 'a.png');
    const shotB = join(tmp, 'b.png');
    await writeFile(shotA, pngBytes);
    await writeFile(shotB, pngBytes);

    const loopDir = join(tmp, 'ui-loop');
    const run = await register(tmp, { uiLoopDir: loopDir, uiLoopTimeoutMs: 15000 });

    // (a) plan：没有设备也不许抛；三张预算都要够，最长的是 plan。
    const plan = await exec(run.live, 'kirara_ui', { action: 'plan', platform: 'android' });
    if (plan.text.length > BUDGET.uiRenderChars) {
      bad(`kirara_ui（plan）: render ${plan.text.length} 字符超出预算 ${BUDGET.uiRenderChars}`);
    } else {
      ok(`kirara_ui（plan，最长分支）: ${plan.text.length} ≤ ${BUDGET.uiRenderChars} 字符`);
    }
    if (plan.value.action !== 'plan' || plan.value.platform !== 'android') {
      bad('kirara_ui: action/platform 未原样回显');
    } else {
      ok('kirara_ui: action 与 platform 原样回显', `device="${plan.value.device || '(无设备)'}"`);
    }
    // 没有任何 MCP 时也必须给出兜底路径（否则「少装一个服务」就变成环停摆）。
    if (!/simctl|adb/.test(plan.text)) {
      bad('kirara_ui: 发现不到 MCP 时没有给出 simctl/adb 兜底说明');
    } else {
      ok('kirara_ui: 无 MCP 时给出 simctl / adb 兜底说明');
    }

    // (b) shot 采纳：截图必须被编号进证据目录，且状态里记上。
    const adopt = await exec(run.live, 'kirara_ui', { action: 'shot', platform: 'android', paths: [shotA, shotB], note: '夹具：采纳两张' });
    if (adopt.value.shots.length !== 2 || adopt.value.shotCount !== 2) {
      bad(`kirara_ui（shot 采纳）: 期望接纳 2 张，实际 shots=${adopt.value.shots.length} shotCount=${adopt.value.shotCount}`);
    } else {
      ok('kirara_ui（shot 采纳）: 两张截图进编号证据', adopt.value.shots.map((s) => s.split('/').pop()).join(', '));
    }
    const numbered = adopt.value.shots.every((s) => /shot-\d\d\.png$/.test(s));
    if (!numbered) bad('kirara_ui（shot 采纳）: 证据文件名没有编号（无法回看第几轮）');
    else ok('kirara_ui（shot 采纳）: 证据按 shot-NN.png 编号');

    // (c) 不存在的路径不许静默成功 —— 那会让「看没看」这件事失真。
    const missing = await exec(run.live, 'kirara_ui', { action: 'shot', platform: 'android', paths: [join(tmp, 'nope.png')] });
    if (missing.value.ok || !/不存在/.test(missing.text)) {
      bad('kirara_ui（shot 采纳）: 不存在的路径没有明确报错');
    } else {
      ok('kirara_ui（shot 采纳）: 不存在的路径明确报错且 ok=false');
    }

    // (d) review 带未修项 → 未闭环；清空 → 闭环。这条是「不许蒙眼宣布完成」的机器化落实。
    const withIssues = await exec(run.live, 'kirara_ui', {
      action: 'review',
      platform: 'android',
      issues: ['详情页卡片圆角 18 → 14', '评论抽屉描边深色档不可见'],
    });
    if (withIssues.value.closed || withIssues.value.openIssues !== 2) {
      bad(`kirara_ui（review 带 issues）: 期望未闭环且 2 条未修，实际 closed=${withIssues.value.closed} open=${withIssues.value.openIssues}`);
    } else {
      ok('kirara_ui（review 带 issues）: closed=false 且未修条数=2');
    }
    const clean = await exec(run.live, 'kirara_ui', { action: 'review', platform: 'android' });
    if (!clean.value.closed || clean.value.openIssues !== 0) {
      bad(`kirara_ui（review 清空）: 期望闭环，实际 closed=${clean.value.closed} open=${clean.value.openIssues}`);
    } else {
      ok('kirara_ui（review 清空）: 闭环成立（截图 ≥1 且迭代 ≥1 且无未修）');
    }
    const status = await exec(run.live, 'kirara_ui', { action: 'status' });
    if (!status.value.closed || status.value.iterations < 2) {
      bad(`kirara_ui（status）: 期望读到闭环状态，实际 closed=${status.value.closed} iterations=${status.value.iterations}`);
    } else {
      ok('kirara_ui（status）: 读到闭环状态', `截图 ${status.value.shotCount} 张 / 迭代 ${status.value.iterations} 轮`);
    }
    if (status.text.length > BUDGET.uiRenderChars) {
      bad(`kirara_ui（status）: render ${status.text.length} 字符超出预算 ${BUDGET.uiRenderChars}`);
    } else {
      ok(`kirara_ui（status）: ${status.text.length} ≤ ${BUDGET.uiRenderChars} 字符`);
    }

    // (e) 一轮都没迭代就宣告收敛 —— 必须被点出来，不能当闭环。
    const fresh = join(tmp, 'ui-loop-fresh');
    const run2 = await register(tmp, { uiLoopDir: fresh, uiLoopTimeoutMs: 15000 });
    const premature = await exec(run2.live, 'kirara_ui', { action: 'review', platform: 'android' });
    if (premature.value.closed || !/没有任何截图|没看过/.test(premature.text)) {
      bad('kirara_ui: 零截图直接 review 被判成闭环（等于没看就宣布完成）');
    } else {
      ok('kirara_ui: 零截图直接 review 不算闭环，并明确提示先截图');
    }

    // (f) review 超大 issues 的预算（最坏情况：24 条长文本）。
    const heavy = await exec(run.live, 'kirara_ui', {
      action: 'review',
      platform: 'android',
      issues: Array.from({ length: 24 }, (_, i) => `第 ${i} 条：把详情页卡片的圆角从 18 改成 14，并把描边透明度从 0.08 抬到 0.14`),
    });
    if (heavy.text.length > BUDGET.uiRenderChars) {
      bad(`kirara_ui（review 超大 issues）: render ${heavy.text.length} 字符超出预算 ${BUDGET.uiRenderChars}`);
    } else {
      ok(`kirara_ui（review 超大 issues）: ${heavy.text.length} ≤ ${BUDGET.uiRenderChars} 字符`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

console.log('\n=== 8. kirara_handoff 的返回值预算（临时工作区，不碰真实仓库） ===');
{
  // 这个工具会**写盘**（brief / report），所以必须换一个临时根 + 临时 handoffDir；
  // 在真实工作区跑会在三端仓库旁边留下 .kirara-dev/handoff。
  const tmp = await mkdtemp(join(tmpdir(), 'kirara-handoff-budget-'));
  try {
    // 临时根必须自带工作区标记：显式 workspaceRoot 下没有 .kirara-workspace.json / 已知子仓库时
    // 会被解析器判为「指错地方」而跳过（0.5.0 起），open 也会拒绝悄悄换个根写交接单。
    await writeFile(join(tmp, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }));
    const run = await register(tmp, { handoffDir: join(tmp, 'handoff') });
    const open = await exec(run.live, 'kirara_handoff', { action: 'open', request: '给安卓端设置页加一个暗色模式开关' });
    if (open.text.length > BUDGET.handoffRenderChars) {
      bad(`kirara_handoff(open): render ${open.text.length} 字符超出预算 ${BUDGET.handoffRenderChars}`);
    } else {
      ok(`kirara_handoff(open): ${open.text.length} ≤ ${BUDGET.handoffRenderChars} 字符`, `runId=${open.value.runId}`);
    }
    if (open.value.ok !== true || !open.value.briefPath) {
      bad('kirara_handoff(open): 没有回出 briefPath', JSON.stringify(open.value).slice(0, 200));
    } else {
      ok('kirara_handoff(open): 返回路径与 prompt', `${open.value.prompt.length} 字符的粘贴块`);
    }

    const inline = await exec(run.live, 'kirara_handoff', { action: 'open', request: '给安卓端设置页加一个暗色模式开关', inline: true });
    if (inline.text.length > BUDGET.handoffInlineChars) {
      bad(`kirara_handoff(open, inline): render ${inline.text.length} 字符超出预算 ${BUDGET.handoffInlineChars}`);
    } else {
      ok(`kirara_handoff(open, inline): ${inline.text.length} ≤ ${BUDGET.handoffInlineChars} 字符`);
    }

    // 超大需求 + inline=false：prompt 会带上需求原文，这条路径也要被 2400 收口。
    const hugeOpen = await exec(run.live, 'kirara_handoff', { action: 'open', request: 'x'.repeat(4000) });
    if (hugeOpen.text.length > BUDGET.handoffRenderChars) {
      bad(`kirara_handoff(open, 超大需求): render ${hugeOpen.text.length} 字符超出 ${BUDGET.handoffRenderChars}`);
    } else {
      ok(`kirara_handoff(open, 超大需求): ${hugeOpen.text.length} ≤ ${BUDGET.handoffRenderChars} 字符`);
    }

    // 超大需求 + inline：截断提示必须随正文一起待在预算里（clampTextHard 的硬承诺）。
    const huge = await exec(run.live, 'kirara_handoff', { action: 'open', request: 'x'.repeat(4000), inline: true });
    if (huge.text.length > BUDGET.handoffInlineChars) {
      bad(`kirara_handoff(inline, 超大需求): render ${huge.text.length} 字符超出 ${BUDGET.handoffInlineChars}`);
    } else {
      ok(`kirara_handoff(inline, 超大需求): ${huge.text.length} ≤ ${BUDGET.handoffInlineChars} 字符`);
    }

    // close：回执是外部输入，渲染同样有预算；缺必填项时必须是 ok=false 且不写 report.json。
    const report = JSON.stringify({
      status: 'done',
      summary: '加了暗色开关',
      changed: [{ file: 'Kirara_Media/app/src/main/java/com/akeno/kirara/SettingsScreen.kt', why: '加开关' }],
      commands: [{ cmd: 'gradlew.bat assembleDebug', exit: 0, note: '48s' }],
      verification: { build: 'ok', uiLoop: 'closed', acceptance: [{ item: '开关可切换', result: 'pass', evidence: 'shot-01.png' }] },
      docsHint: ['技术栈文档「设置页」一节要更新'],
    });
    const close = await exec(run.live, 'kirara_handoff', { action: 'close', runId: open.value.runId, report });
    if (close.text.length > BUDGET.handoffRenderChars) {
      bad(`kirara_handoff(close): render ${close.text.length} 字符超出预算 ${BUDGET.handoffRenderChars}`);
    } else {
      ok(`kirara_handoff(close): ${close.text.length} ≤ ${BUDGET.handoffRenderChars} 字符`);
    }
    if (close.value.ok !== true || close.value.status !== 'done') {
      bad('kirara_handoff(close): 合法回执被拒', JSON.stringify(close.value).slice(0, 200));
    } else {
      ok('kirara_handoff(close): 合法回执被接受', `changed=${close.value.changed.join(', ')}`);
    }
    const reject = await exec(run.live, 'kirara_handoff', {
      action: 'close',
      runId: open.value.runId,
      report: JSON.stringify({ summary: '没说状态' }),
    });
    if (reject.value.ok !== false) {
      bad('kirara_handoff(close): 缺 status 的回执没有被拒（会让文档同步拿到半份事实）');
    } else {
      ok('kirara_handoff(close): 缺 status 被拒', reject.value.missing?.join(' / ') || reject.value.error);
    }
    // kirara_plan: 临时 plansDir / locksDir，不碰真实工作区
    const planRun = await register(tmp, {
      plansDir: join(tmp, 'plans'),
      locksDir: join(tmp, 'locks'),
    });
    const planStatus = await exec(planRun.live, 'kirara_plan', { action: 'status' });
    if (planStatus.text.length > BUDGET.narrativeHardCap + 200) {
      bad(`kirara_plan(status): render ${planStatus.text.length} 字符超出预算 ${BUDGET.narrativeHardCap}`);
    } else {
      ok(`kirara_plan(status): ${planStatus.text.length} ≤ ${BUDGET.narrativeHardCap + 200} 字符`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

console.log('');
if (failures.length) {
  console.log(`❌ 缓存预算回归未通过：${failures.length} 项`);
  for (const f of failures) console.log(`   - ${f}`);
  process.exit(1);
}
console.log('✅ 缓存预算回归通过：工具目录稳定，输出都有硬预算');
