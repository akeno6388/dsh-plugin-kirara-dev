/**
 * @kirara/dsh-plugin-kirara-dev
 *
 * Kirara 多端项目的 DSH 开发流程编排插件。项目清单（构建命令 / 路由信号 / 平台矩阵 / 文档清单）
 * 来自工作区根的 `devloop.yml`；没有这份合同时回落到内置的 Kirara 预设（core/presets/kirara.json）。
 *
 * 作者契约（对照 DSH 内置插件 @deepseek-ai/dsh-tool-todo 实测确认）：
 *   - ESM 模块，具名导出 `name` / `inject` / `Config` / `apply`
 *   - `Config` 用 @deepseek-ai/schemastery 声明
 *   - 工具经 `ctx.tools.register(defineTool({...}))` 注册（defineTool 来自 @deepseek-ai/dsh-tools）
 *
 * 设计取舍：
 *   本插件只做「编排 + 让模型少读大文件」两件事。真正的构建跑在 DSH 宿主进程里
 *   （child_process），因此不受 pwsh 工具沙箱的 stdio 限制，也不会占用工具超时。
 *   需要用户拍板时，插件不自己造 UI，而是产出结构化 decision 交回模型，
 *   由模型用内置的 ask_user_question 工具挂起提问。
 *
 * 三类改动的不同流程（2026-10 修订）：
 *   - 纯文档变更（mode=docs）：只写/同步 .md，**不构建、不实机验证** —— 编译产物
 *     与文档之间没有因果关系，为改一篇 md 跑一次 dotnet/gradle 是纯浪费。
 *   - 代码变更（small / full）：构建 → （full）实机清单 → **文档同步**（kirara_docsync）
 *     → 总结。新功能 / BUG 修复会改变对外行为，所以文档同步是流程的一部分，
 *     而不是「想起来才做」的附属动作。
 *   - UI 改动：截图复核是**必经环节**。kirara_verify 的 purpose=ui-design 产出的是
 *     「怎么改」的设计复核协议（P0/P1/P2 + 重截复核循环），不是「过没过」的验收表。
 *
 * 分章文档（2026-11 起，见 docs/doc-conventions.md）：
 *   `docs/技术栈文档/NN-标题.md` 是新的 AI 检索单元 —— frontmatter.files 把源文件映射到章，
 *   `## NN.M` + 显式 `<a id>` 把稳定结论映射到节。kirara_docs 因此提供 map/search/section
 *   三种模式；kirara_docsync 按改动路径选章、按标题选节，并给出「在第几行新增 NN.M / 改哪一节 /
 *   99 变更记录插哪」的插入计划，而不是一句「更新技术栈文档」。结构审计（断链/编号/缺 frontmatter）
 *   随 map 返回，防止自动写文档在长周期里把结构写散。发现规则不写死目录名：任何项目下
 *   docs/ 或 app/docs/ 里含 ≥2 个 01–89 的 NN-标题.md，就自动当成分章集。
 *
 * ── 前缀缓存契约（2026-10 修订，务必遵守）────────────────────────────────────
 *   DSH 的请求前缀缓存按「最长相同前缀」计费，插件能踩坏它的地方只有两类：
 *
 *   1) 工具目录抖动。DSH 把 `request/header`（config + tools 的 JSON 快照）记进会话；
 *      一旦装配出的工具集合与已记录的快照不等，dsh-agent-loop 会判定
 *      `toolsChanged === true` 并开启**新的 request series**，而
 *      `SystemPromptProjection.project()` 在 startsSeries 时是**原地改写系统节点 0**
 *      （对话最前面那条 system 消息），而不是在尾部追加 —— 整段历史的前缀缓存当场作废。
 *      因此：**工具名、description、parameters 必须是随进程启动就固定的字面量**，
 *      不得包含时间戳、文件状态、环境变量、随机 id 或任何运行时探测结果；
 *      也不得在运行期增删工具（`ctx.tools.register()` 在 DSH 内部已是 scope 化的
 *      effect，apply 里调用一次即绑定到插件 fiber，不要再包一层 ctx.effect）。
 *
 *   2) 上下文膨胀。上下文越大越早触发 compaction，而每次 compaction 都会改写历史头部
 *      —— 同样是一次整段前缀作废。实测（见 .dsh-debug/cache-probe3.mjs、cache-probe5.mjs）：
 *      开启本插件的历史里，单次 `kirara_docs` 曾一次塞进 12.9–15.1 KB、
 *      单次 `kirara_build` 曾一次塞进 16.8 KB；一次 compaction 在 69 万 token 的
 *      对话上会让下一条请求的 cacheRead 从 ~67 万掉到 ~8.5 千，即约 67 万 token 重算。
 *      因此：**每个工具的返回值都必须有硬预算**（见 clampText/budgetLines），
 *      宁可让模型多调一次窄查询，也不要一次灌进几 KB。
 *
 * @module @kirara/dsh-plugin-kirara-dev
 */

import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';

import { resolveWorkspaceRoot } from '../core/workspace.js';
import { budgetLines, clampLine, clampText, clampTextHard } from '../core/budget.js';
import { VISION_MODEL, VISION_PROVIDER } from '../core/projects.js';
import { executeStart } from '../core/route.js';
import { docIssuesHint, executeProfile } from '../core/profile.js';
import { executeDocs } from '../core/docs.js';
import { executeBuild } from '../core/build.js';
import { executeVerify } from '../core/verify.js';
import { executeSummary } from '../core/summary.js';
import { executeDocsync } from '../core/docsync.js';
import { executeRelease, executeReleaseNotes } from '../core/release.js';
import { executeUi } from '../core/ui.js';
import { executeHandoff } from '../core/handoff.js';
import { executePlanAction } from '../core/plan.js';
import {
  armHandoffWindow,
  clearHandoffWindow,
  readHandoffViolations,
  recordHandoffToolResult,
} from '../core/handoff-window.js';

export const name = 'kirara-dev';

/** DSH 服务依赖：工具注册表。 */
export const inject = ['tools'];

/**
 * 部署侧配置。
 *
 * 这些「预算类」键存在的唯一理由就是前缀缓存：每个工具的返回值都会永久留在会话里，
 * 而上下文一旦触到压缩阈值就会触发 compaction —— compaction 会重写历史头部，
 * 让整段前缀缓存作废。所以默认值一律偏小，宁可让模型多调一次窄查询。
 */
export const Config = z.object({
  workspaceRoot: z.string().default(''),
  buildTimeoutMs: z.number().default(1200000),
  /** 构建日志尾部行数（默认 25，原为 60）。 */
  buildLogTailLines: z.number().default(25),
  /** 单条构建日志行的字符上限（默认 300）。构建日志里的 NuGet/Gradle 行可以极长。 */
  buildLogLineChars: z.number().default(300),
  /** kirara_build 单次返回的字符总预算（默认 5000）；超出时先保 errors，再保日志尾部。 */
  buildBudgetChars: z.number().default(5000),
  /** kirara_docs 默认返回的命中行数（默认 12，原为 40）。 */
  docsMaxHits: z.number().default(12),
  /** kirara_docs 命中行的正文字符上限（默认 200，原为 400）。 */
  docsLineChars: z.number().default(200),
  /** kirara_docs 单次返回的字符总预算（默认 4000）。 */
  docsBudgetChars: z.number().default(4000),
  /**
   * 叙述型工具（kirara_start / kirara_route / kirara_profile / kirara_verify / kirara_summary）
   * 单次返回的字符总预算。默认 2400（原 1600）。这几个工具的自然输出本来就不大，
   * 这把锁是兜底：万一入参异常大（比如把整篇文档塞进 summary），也不至于一次灌进十几 KB。
   *
   * 为什么从 1600 抬到 2400：kirara_verify 的 UI 设计复核协议是**要原样执行**的提示词，
   * 被截断等于协议不可用；而完整一条 full+UI+文档同步的流程说明也要 1500 字符上下。
   * 2400 仍然远小于「省下一次 compaction」的量级（实测一次 compaction ≈ 67 万 token 重算）。
   */
  textBudgetChars: z.number().default(2400),
  /** kirara_docsync 单次返回的字符总预算（默认 2400）：文档清单 + 逐篇改什么。 */
  docsyncBudgetChars: z.number().default(2400),
  /** kirara_docsync 最多推荐几篇文档（默认 4，按端各自收口后整体再收口）。 */
  docsyncMaxTargets: z.number().default(4),
  /**
   * 发布打包的超时（默认 40 分钟）。
   * 为什么比 buildTimeoutMs 还长：一次发布是**串行多步**的重活 ——
   * desktop 要跑两次 dotnet publish + 原生启动器编译 + Inno Setup 编译，
   * api 要跑 docker build（多阶段：前端 npm 构建 + API 发布）再 docker save 出一个 GB 级 tar。
   * 用构建超时去卡发布，会在「差最后一步」时被杀掉并留下半成品。
   */
  releaseTimeoutMs: z.number().default(2400000),
  /** kirara_release 单次返回的字符总预算（默认 3000）。 */
  releaseBudgetChars: z.number().default(3000),
  /** kirara_release_notes 最多回传多少条提交（默认 40；超出部分只报数量）。 */
  releaseNotesMaxCommits: z.number().default(40),
  /** kirara_release_notes 最多回传多少个改动文件路径（默认 25）。 */
  releaseNotesMaxFiles: z.number().default(25),
  /** kirara_release_notes 单次返回的字符总预算（默认 3200）。 */
  releaseNotesBudgetChars: z.number().default(3200),
  /**
   * 发布产物的输出目录。默认空字符串 = 当前用户**桌面**。
   * 走 shell 文件夹 API 解析而不是拼 %USERPROFILE%\Desktop —— 桌面被 OneDrive 接管时后者会指错。
   */
  releaseOutputDir: z.string().default(''),
  /**
   * 实时视觉迭代环（kirara_ui）的证据/状态目录。默认空 = `<media>/iosApp/.tmp/ui-loop`。
   * 为什么默认落在 iosApp/.tmp：那份目录在 kirara_media 的 .gitignore 里被整棵忽略
   * （AGENTS.md 明令「截图不入库」），而 `gradlew clean` 不会动它 ——
   * 换成 app/build 下的路径会在一次 clean 之后把证据链清空，环就「看起来没跑过」。
   */
  uiLoopDir: z.string().default(''),
  /** kirara_ui 单次返回的字符总预算（默认 2600）。 */
  uiLoopBudgetChars: z.number().default(2600),
  /** kirara_ui 一次最多采纳多少张截图（默认 6）：超过就是「一次塞进一屏截图」，反而看不清。 */
  uiLoopMaxShots: z.number().default(6),
  /** 设备动作（截图 / 装包 / 启动 / UI 树）的超时（默认 120 秒）。 */
  uiLoopTimeoutMs: z.number().default(120000),
  /**
   * 可选：由本插件代为注册的设备控制 MCP 服务器（三项都空 = 只用 profile 里已配置的）。
   *
   * 只走「已配置就注册、没配置就什么也不做」这一条路，不做自动下载：
   * 本机没有 npm/npx，装第三方 MCP 是人的决定，插件只负责把它接上线。
   * 名字必须与服务器自己的 serverName 一致（工具名会是 `mcp__<这个名字>__*`）。
   */
  uiMcpServer: z.string().default(''),
  /** 对应的可执行文件（绝对路径更稳：Finder 启动的 GUI 进程 PATH 与交互式 shell 不同）。 */
  uiMcpCommand: z.string().default(''),
  /** 命令行参数，空格分隔（例如 `--sdk /Users/you/Library/Android/sdk`）。 */
  uiMcpArgs: z.string().default(''),
  /**
   * 外部强模型交接目录。默认空 = `<workspaceRoot>/.kirara-dev/handoff`。
   *
   * 为什么默认落在工作区根的 `.kirara-dev/`：交接包是「跨两个智能体传递事实」的媒介，
   * 必须两边都能写到同一个物理目录；放进某个子仓库里，外部实现者一旦只拿到子仓库就看不见。
   * 同时**不**去改用户仓库的 .gitignore（那有副作用），只在目录里放一个 README.txt 说明来历。
   */
  handoffDir: z.string().default(''),
  /** `inline=true` 时 brief 正文的字符上限（默认 6000；inline=false 的返回值另有 2400 的硬预算）。 */
  handoffBudgetChars: z.number().default(6000),
  /** brief 第 6 节最多列几条文档命中（默认 5）。 */
  handoffDocHits: z.number().default(5),
  /** brief 第 6 节每条命中行的字符上限（默认 180）。 */
  handoffDocLineChars: z.number().default(180),
  /** Scheme D 计划目录（默认 `<workspaceRoot>/.kirara-dev/plans`）。 */
  plansDir: z.string().default(''),
  /** 共享单写者锁目录（默认 `<workspaceRoot>/.kirara-dev/locks`）。 */
  locksDir: z.string().default(''),
});

export function apply(ctx, config) {
  const coreOpts = {
    workspaceRoot: config.workspaceRoot,
    buildTimeoutMs: config.buildTimeoutMs,
    buildLogTailLines: config.buildLogTailLines,
    buildLogLineChars: config.buildLogLineChars,
    buildBudgetChars: config.buildBudgetChars,
    docsMaxHits: config.docsMaxHits,
    docsLineChars: config.docsLineChars,
    docsBudgetChars: config.docsBudgetChars,
    textBudgetChars: config.textBudgetChars,
    docsyncBudgetChars: config.docsyncBudgetChars,
    docsyncMaxTargets: config.docsyncMaxTargets,
    releaseTimeoutMs: config.releaseTimeoutMs,
    releaseBudgetChars: config.releaseBudgetChars,
    releaseNotesMaxCommits: config.releaseNotesMaxCommits,
    releaseNotesMaxFiles: config.releaseNotesMaxFiles,
    releaseNotesBudgetChars: config.releaseNotesBudgetChars,
    releaseOutputDir: config.releaseOutputDir,
    uiLoopDir: config.uiLoopDir,
    uiLoopBudgetChars: config.uiLoopBudgetChars,
    uiLoopMaxShots: config.uiLoopMaxShots,
    uiLoopTimeoutMs: config.uiLoopTimeoutMs,
    handoffDir: config.handoffDir,
    handoffBudgetChars: config.handoffBudgetChars,
    handoffDocHits: config.handoffDocHits,
    handoffDocLineChars: config.handoffDocLineChars,
    plansDir: config.plansDir,
    locksDir: config.locksDir,
  };
  const root = () => resolveWorkspaceRoot(coreOpts);
  // 全部用 `?? 默认值`：夹具/测试常只传部分 config，schemastery 的默认值不会补上。
  const logTail = config.buildLogTailLines ?? 25;
  const buildLineChars = config.buildLogLineChars ?? 300;
  const buildBudget = config.buildBudgetChars ?? 5000;
  const docsMaxHits = config.docsMaxHits ?? 12;
  const docsLineChars = config.docsLineChars ?? 200;
  const docsBudget = config.docsBudgetChars ?? 4000;
  const textBudget = config.textBudgetChars ?? 2400;
  const docsyncBudget = config.docsyncBudgetChars ?? 2400;
  const docsyncMaxTargets = config.docsyncMaxTargets ?? 4;
  const timeoutMs = config.buildTimeoutMs ?? 1200000;
  const releaseTimeout = config.releaseTimeoutMs ?? 2400000;
  const releaseBudget = config.releaseBudgetChars ?? 3000;
  const notesMaxCommits = config.releaseNotesMaxCommits ?? 40;
  const notesMaxFiles = config.releaseNotesMaxFiles ?? 25;
  const notesBudget = config.releaseNotesBudgetChars ?? 3200;
  const configuredOutputDir = config.releaseOutputDir ?? '';
  const uiBudget = config.uiLoopBudgetChars ?? 2600;
  const maxShots = Math.max(1, config.uiLoopMaxShots ?? 6);
  // 交接包预算：brief 第 6 节的命中条数/行宽与 inline 时的正文字符上限。
  // 与其余预算同样的取向 —— 宁可让模型多调一次窄查询，也不要一次灌进几 KB。
  const handoffBudget = Math.max(600, config.handoffBudgetChars ?? 6000);
  const handoffDocHits = Math.max(1, config.handoffDocHits ?? 5);
  const handoffDocLineChars = Math.max(40, config.handoffDocLineChars ?? 180);

  // ── 交接窗口登记表 ─────────────────────────────────────────────────────────
  // agent.id → { armedAt, violations: [{ name, why, n }] }，账本在 core/handoff-window.js：
  // 内存 + `<handoffRoot>/window.json` 双写（跨热更新 / 重启不丢），6 小时 TTL。
  // 由 kirara_start(外协) 置位、kirara_handoff(open) 检查后清除。
  //
  // 观测走 `tools/result`（observe-only，DSH 的 dsh-tools 公开事件）：它给出**已完成**的
  // 每一次调用（name / arguments / agent），且不会影响任何调用的执行 —— 插件只记账，
  // 真正的裁决发生在 open。
  const windowBase = () => root();
  try {
    // 精简夹具（只给 ctx.tools）没有事件总线：跳过观测即可，不必当成错误。
    if (typeof ctx.on === 'function') {
      ctx.on('tools/result', (exec) => {
        try {
          recordHandoffToolResult(windowBase(), coreOpts, exec);
        } catch (error) {
          console.error('[kirara-dev] 交接窗口记账失败：', error);
        }
      });
      // Scheme D 执行期防护：在无头计划会话中拦截递归委派、重新外协、发布与自验收越权调用。
      ctx.on('tools/pre-execute', (exec, next) => {
        const activePlanId = String(process.env.KIRARA_PLAN_ID || '').trim();
        if (!activePlanId) return next();
        const tName = String(exec?.name || '');
        if (
          /(?:^|__)kirara_delegate_dsh$/.test(tName) ||
          /(?:^|__)kirara_release$/.test(tName) ||
          /(?:^|__)kirara_handoff$/.test(tName) ||
          /(?:^|__)kirara_handoff_(?:pickup|submit_receipt)$/.test(tName) ||
          /(?:^|__)kirara_plan_(?:dispatch|review|submit)$/.test(tName)
        ) {
          return Promise.resolve({
            kind: 'deny',
            reason: `Scheme D 执行边界拦截：正在执行计划 ${activePlanId}，禁止调用 ${tName}（严禁递归委派、重新外协、发布或绕过验收）。`,
          });
        }
        return next();
      });
    }
  } catch (error) {
    // 观测注册失败不该让整套工具挂不上：退化成「只剩提示词」，并明确说出来。
    console.error('[kirara-dev] 交接窗口观测注册失败（越界检测不可用，仅剩提示词）：', error);
  }

  // 可选：把配置里指定的设备控制 MCP 交给宿主托管（ctx.mcpManager.register）。
  //
  // 三条刻意的边界：
  //   ① 没配 command 就**什么都不做**：本机没有 npm/npx，自动下载第三方服务器不是插件的职责；
  //   ② 用 ctx.inject(['mcpManager'], …) 而不是把 mcpManager 写进 inject 数组 ——
  //      后者在没挂 mcp-manager 的 profile 上会让整个插件挂不上，而视觉环只是其中一项能力；
  //   ③ 注册是 effect：插件卸载即摘除，不会在 profile 里留下一个孤儿服务器。
  const uiMcpServer = String(config.uiMcpServer || '').trim();
  const uiMcpCommand = String(config.uiMcpCommand || '').trim();
  if (uiMcpServer && uiMcpCommand) {
    const uiMcpArgs = String(config.uiMcpArgs || '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      ctx.inject(['mcpManager'], (child) => {
        child.effect(
          () => child.mcpManager.register(uiMcpServer, { transport: 'stdio', command: uiMcpCommand, args: uiMcpArgs }),
          'kirara-dev:ui-mcp',
        );
      });
    } catch (error) {
      // 注册失败不影响视觉环：simctl / adb 兜底桥仍在，发现逻辑也会自己找出真实可用的服务。
      console.error('[kirara-dev] 注册设备控制 MCP 失败（视觉环仍可用 simctl/adb 兜底）：', error);
    }
  }

  /**
   * 名义工具集合，仅用于启动后自检。
   * 为什么需要它：工具集合一旦与上次启动不同（新增/删除/改名/改描述/换顺序都算），
   * DSH 会记一条 `request/header` reason=change 并开启新的 request series，
   * 而 SystemPromptProjection 在 startsSeries 时是**原地改写**系统提示节点（对话第一条
   * system 消息）——整段前缀缓存当场作废。所以要能一眼看出集合是否走样。
   */
  const NOMINAL_TOOLS = [
    'kirara_start',
    'kirara_profile',
    'kirara_docs',
    'kirara_build',
    'kirara_verify',
    'kirara_summary',
    // 追加在末尾是有意的：注册顺序 = DSH 记进 request/header 的工具顺序，
    // 插在中间会让快照变动更多（反正新增工具本就会换一次快照，见文件头的前缀缓存契约）。
    'kirara_docsync',
    // 发布链路（2026-10 新增）：先出素材 → 写 README → 再打包发布。
    // 同样追加在末尾：注册顺序就是 DSH 记进 request/header 的工具顺序。
    'kirara_release_notes',
    'kirara_release',
    // 实时视觉迭代环（2026-11 新增，随 MCP 服务器更新而来）：把「改界面」从
    // 「构建 → 全量自检截图 → 返工」改成「看一眼 → 改 → 再看一眼」。
    'kirara_ui',
    // 外部强模型交接（2026-11 新增）：把「改代码 + 跑构建 + 视觉迭代」整段交给外部实现者，
    // brief / report 都落成文件靠路径交接。它**接手了已删除的 kirara_route 的位置** ——
    // 工具总数因此仍是 11（route 的能力并进 kirara_start(detail='route')）。
    'kirara_handoff',
    // 方案 D 计划驱动执行（2026-12 新增）：单工具承载 pickup/status/next/report/finish/pause/resume。
    'kirara_plan',
  ];
  const registered = [];

  // 逐个隔离注册：defineTool() 会**立即**编译参数 schema 并校验视图形状，
  // 任何 DSL 违规都在这里抛出。若让它一口气跑完，一个写错的工具会让 8 个全丢，
  // 而插件整体 apply() 失败还会被宿主当成挂载错误。所以失败者只记日志、不扩散。
  const failed = [];
  const guard = (toolName, factory) => {
    try {
      // ctx.tools.register() 在 DSH 内部已经是 scope 化的 effect（注册即绑定到本插件
      // 的 fiber，插件卸载时自动注销），所以这里不需要再包一层 ctx.effect。
      ctx.tools.register(factory());
      registered.push(toolName);
    } catch (error) {
      failed.push(toolName);
      console.error(`[kirara-dev] 注册 ${toolName} 失败，其余工具继续注册：`, error);
    }
  };

  // ── 0. kirara_start ────────────────────────────────────────────────────────
  // 一句话启动开发：这是整个流程的自然入口，也是「小功能一句话启动」的代码级落实。
  // 它只做第 1+2 阶段（解读 + 定路线）并把第 3 阶段该读什么、该建什么端到端串好；
  // 真正的代码修改仍由模型完成 —— 工具不臆造业务代码。
  guard('kirara_start', () =>
    defineTool({
      name: 'kirara_start',
      description:
        'Dev entry point. Returns involved projects, docs, build commands, device check flag, and blockers (ask_user_question if blocked=true).',
      parameters: {
        request: {
          type: 'string',
          required: true,
          description: 'User request verbatim.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'docs', 'small', 'full'],
          description: 'docs=md only; small=build only; full=device check.',
        },
        detail: {
          type: 'string',
          enum: ['full', 'route'],
          description: 'route=route only (mode required).',
        },
        handoff: {
          type: 'boolean',
          description: 'Delegate via Scheme A handoff.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            request: { type: 'string' },
            mode: { type: 'string', required: true },
            modeWhy: { type: 'string' },
            reasons: { type: 'array', items: { type: 'string' } },
            targets: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            docsToRead: { type: 'array', items: { type: 'object', additionalProperties: true } },
            blocked: { type: 'boolean' },
            docsOnly: { type: 'boolean' },
            handoff: { type: 'boolean' },
            decisions: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            steps: { type: 'array', items: { type: 'string' } },
            nextAction: { type: 'string' },
            // detail=route 的分支（与已合并的 kirara_route 保持字段名一致：
            // 老调用方读 .plan / .requiresDeviceVerification / .nextStep，迁移时不必改代码）。
            plan: { type: 'array', items: { type: 'string' } },
            requiresDeviceVerification: { type: 'boolean' },
            nextStep: { type: 'string' },
          },
        },
        render: (args, v) => {
          // detail=route：与原 kirara_route 的渲染逐字一致（老调用方看到的就是这段）。
          if (args.detail === 'route') {
            const routeBody =
              `mode=${v.mode}  实机验证=${v.requiresDeviceVerification ? '需要' : '不需要'}\n` +
              (v.handoff
                ? '⛔ 外协：DSH 不做实现与探查（需求拆分 + 知识库前置 → 立刻 open）\n'
                : '') +
              `计划:\n${(v.plan || []).map((s) => `  - ${s}`).join('\n')}\n` +
              `目标端: ${v.targets.map((t) => t.key).join(', ') || '(未识别)'}\n` +
              (v.decisions?.length
                ? `⚠️ 需要用户拍板 ${v.decisions.length} 项 —— 必须先 ask_user_question 挂起:\n` +
                  v.decisions.map((d) => `  - ${d.question}`).join('\n')
                : '无需拍板，可直接开发') +
              `\n下一步: ${v.nextStep}`;
            return [{ type: 'text', text: clampText(routeBody, textBudget) }];
          }
          const body =
            // 不再回显整条需求：模型刚把 request 传进来，原样重放只是重复占上下文。
            `🚀 ${v.request.length > 60 ? `${v.request.slice(0, 60)}…` : v.request}\n` +
            `mode=${v.mode}（${v.modeWhy}）\n` +
            (v.handoff
              ? '⛔ 外协：DSH 不做实现与探查 —— 需求拆分 + 知识库前置后立刻 kirara_handoff(open)\n'
              : '') +
            (v.reasons?.length ? `判定依据: ${v.reasons.join('；')}\n` : '') +
            `涉及端: ${v.targets.map((t) => `${t.key}(${t.title})`).join(', ')}\n` +
            `先读文档:\n` +
            v.docsToRead.map((d) => `  - ${d.project}: ${d.docs.join(' , ')}`).join('\n') +
            (v.docsOnly
              ? `\n构建命令: （纯文档变更，本轮不构建）\n`
              : `\n构建命令:\n` +
                v.targets
                  .map(
                    (t) =>
                      `  - ${t.key}: ${t.buildLine}` +
                      // 多目标项目：合法 target 名随构建命令一起给（schema 不再枚举目标名）。
                      (t.buildTargets?.length > 1 ? `（kirara_build target: ${t.buildTargets.join(' / ')}）` : ''),
                  )
                  .join('\n')) +
            `\n流程:\n` +
            v.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n') +
            (v.blocked
              ? `\n⛔ 阻塞项 —— 必须先 ask_user_question 挂起:\n` +
                v.decisions.filter((d) => d.blocking).map((d) => `  - ${d.question}`).join('\n')
              : '');
          return [{ type: 'text', text: clampText(body, textBudget) }];
        },
      },
      execute(args, exec) {
        return executeStart(args, {
          ...coreOpts,
          onArmWindow: () => armHandoffWindow(windowBase(), coreOpts, exec?.agent),
        });
      },
      presentCall: (args) => ({ card: 'generic', title: '🚀 一句话启动开发', kind: 'other', rawInput: args.request }),
    }),
  );

  // ── 1. kirara_profile ──────────────────────────────────────────────────────
  guard('kirara_profile', () =>
    defineTool({
      name: 'kirara_profile',
      description:
        'Workspace profile from devloop.yml or preset: project keys, build commands, constraints, safety rules. Prefer over reading huge docs.',
      parameters: {
        project: {
          type: 'string',
          description: 'Optional project key.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            workspaceRoot: { type: 'string', required: true },
            contractSource: { type: 'string' },
            contractFile: { type: 'string' },
            projects: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            safetyRules: { type: 'array', required: true, items: { type: 'string' } },
            workflow: { type: 'array', required: true, items: { type: 'string' } },
            missing: { type: 'array', required: true, items: { type: 'string' } },
            docIssues: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => {
          const body =
            `项目画像 @ ${value.workspaceRoot}${value.contractSource === 'contract' ? '（devloop.yml）' : '（内置预设）'}\n` +
            value.projects
              .map(
                (p) =>
                  `- [${p.key}] ${p.title}\n    build: ${p.buildLine}\n` +
                  // 双端项目：iOS 那三条事实（只能在哪跑 / 版本锁 / 怎么取证）必须随画像一起给，
                  // 否则模型会拿 Android 的验证方式去验 iOS 界面。
                  (p.ios
                    ? `    ios: ${p.ios.klibLine}\n` +
                      `         ${p.ios.macLine}\n` +
                      `         ${p.ios.versionLock}\n`
                    : '') +
                  // 界面迭代入口：画像常被当成本轮第一份事实，写在这里模型才不必靠猜
                  // （具体怎么转由 kirara_ui(action="plan") 现场给，因为设备与 MCP 是运行时事实）。
                  (p.uiLoop ? '    ui:     改界面先走 kirara_ui 实时视觉环（plan → shot → 看图改 → review）\n' : '') +
                  `    docs:  ${(p.docs || []).join(', ')}`,
              )
              .join('\n') +
            (value.missing.length ? `\n缺失目录: ${value.missing.join(', ')}` : '') +
            // 死链自检：只在**真有**失效路径时追加这一行（零成本时不占预算）。
            // 合同里写了一个不存在的文档，kirara_start 会把模型送去读一篇读不到的文件 ——
            // 这种错误自己不会报错，所以由画像每次顺手体检一次。
            // 下一步指向**真正持有这份清单的地方**：有合同改 devloop.yml，没有合同改内置预设。
            (Array.isArray(value.docIssues) && value.docIssues.length
              ? `\n⚠️ 失效文档路径（${value.docIssues.length}）：${value.docIssues.join('、')} —— 请更新 ${docIssuesHint(value.contractSource)}`
              : '');
          return [{ type: 'text', text: clampText(body, textBudget) }];
        },
      },
      execute(args) {
        return executeProfile(args, coreOpts);
      },
      presentCall: () => ({ card: 'generic', title: '读取项目画像', kind: 'read' }),
    }),
  );

  // ── 2. kirara_docs ─────────────────────────────────────────────────────────
  guard('kirara_docs', () =>
    defineTool({
      name: 'kirara_docs',
      description:
        'Chapter-aware doc search: search (default), map (directory), section ("NN.M"/anchor/title). Prefer over reading whole files.',
      parameters: {
        mode: {
          type: 'string',
          enum: ['search', 'map', 'section'],
          description: 'search/map/section.',
        },
        keywords: {
          type: 'array',
          description: 'OR-matched keywords.',
          items: { type: 'string' },
        },
        project: {
          type: 'string',
          description: 'Optional project key.',
        },
        chapter: {
          type: 'string',
          description: 'Chapter filter.',
        },
        section: {
          type: 'string',
          description: '"03.2", anchor, or title.',
        },
        file: {
          type: 'string',
          description: 'File path filter.',
        },
        maxHits: {
          type: 'integer',
          description: 'Max hits (default 12).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', required: true },
            hits: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            scannedFiles: { type: 'integer', required: true },
            truncated: { type: 'boolean', required: true },
            chapters: { type: 'array', items: { type: 'object', additionalProperties: true } },
            section: { type: 'object', additionalProperties: true },
            warnings: { type: 'array', items: { type: 'string' } },
            next: { type: 'string' },
          },
        },
        render: (args, value) => {
          if (value.mode === 'map') {
            if (!value.chapters?.length) {
              return [{ type: 'text', text: value.next || '未找到分章文档集或单篇文档：检查 workspaceRoot / project。' }];
            }
            const lines = [`📚 文档结构（扫描 ${value.scannedFiles} 个文件）`];
            for (const g of value.chapters || []) {
              if (g.loose) {
                lines.push(`  [${g.project}] ${g.rel}（单篇 · ${g.sections} 节）`);
                continue;
              }
              lines.push(`[${g.project}] ${g.rel} —— ${g.chapters.length} 章`);
              for (const c of g.chapters) {
                const head = `  ${c.num || '·'} ${c.title}${c.module && c.module !== c.title ? ` [${c.module}]` : ''} · ${c.sections.length} 节`;
                lines.push(head);
                const secs = c.sections.map(
                  (s) => `${s.num ? `${s.num} ` : ''}${s.title}${s.anchor ? ` #${s.anchor}` : ''}`,
                );
                if (args.chapter) {
                  for (const s of c.sections) {
                    lines.push(
                      `    ${s.num ? `${s.num} ` : ''}${s.title}${s.anchor ? ` #${s.anchor}` : ''}  (L${s.line})`,
                    );
                  }
                } else if (secs.length) {
                  const preview = secs.slice(0, 3);
                  if (secs.length > 3) preview.push(`…+${secs.length - 3}`);
                  lines.push(`    ${preview.join(' | ')}`);
                }
              }
              if (g.changelog) {
                const cl = g.changelog;
                lines.push(
                  cl.volumes > 1
                    ? `  ${cl.num} ${cl.title} —— ${cl.volumes} 卷 / ${cl.entries} 条（最新卷 ${cl.latestVolume}）`
                    : `  ${cl.num} ${cl.title} —— ${cl.entries} 条（最新 ${cl.latestEntry}）`,
                );
              }
              if (g.meta?.length) lines.push(`  规范/其他: ${g.meta.join(', ')}`);
            }
            if (value.warnings?.length) {
              lines.push(`审计: ${value.warnings.length} 处结构问题 —— ${value.warnings.slice(0, 3).join('；')}`);
            }
            lines.push('用法: mode=search 关键词；mode=section section="03.2"（或 #anchor）读单节；chapter 可收窄。');
            const budgeted = budgetLines(lines, docsBudget);
            return [
              {
                type: 'text',
                text:
                  budgeted.lines.join('\n') +
                  (budgeted.truncated ? `\n… 结构过长已截断（${budgeted.omitted} 行）：传 project 或 chapter 收窄。` : ''),
              },
            ];
          }
          if (value.mode === 'section') {
            const s = value.section;
            if (!s) return [{ type: 'text', text: value.next || '未找到该小节。先 mode=map 看目录。' }];
            return [
              {
                type: 'text',
                text:
                  `${s.num ? `## ${s.num} ${s.title}` : `## ${s.title}`}\n` +
                  `${s.file}:${s.line}-${s.endLine}${s.anchor ? ` · #${s.anchor}` : ''}\n\n` +
                  (s.body || '（空节）') +
                  (value.next ? `\n\n${value.next}` : ''),
              },
            ];
          }
          if (!value.hits.length) {
            return [{ type: 'text', text: value.next || `无命中（扫描 ${value.scannedFiles} 个文件）` }];
          }
          // 命中行会永久留在会话上下文里。超预算就地停手，并明确告诉模型怎么收窄 ——
          // 这比一次灌进十几 KB、把上下文推向 compaction 便宜得多。
          const all = value.hits.map(
            (h) =>
              `${h.file}:${h.line}  [${h.chapter} › ${h.section}]${h.anchor ? ` #${h.anchor}` : ''}\n    ${h.text}`,
          );
          const { lines, truncated, omitted } = budgetLines(all, docsBudget);
          const cut = truncated || value.truncated;
          return [
            {
              type: 'text',
              text:
                lines.join('\n') +
                (cut
                  ? `\n… 结果被截断${omitted > 0 ? `（本次仍有 ${omitted} 行未回传）` : ''}：` +
                    `受 ${docsBudget} 字符预算限制。收窄查询 —— 传 project / chapter / file，或先 mode=map 再 mode=section。`
                  : ''),
            },
          ];
        },
      },
      execute(args) {
        return executeDocs(args, coreOpts);
      },
      presentCall: (args) => ({
        card: 'generic',
        title:
          args.mode === 'map'
            ? '文档结构地图'
            : args.mode === 'section'
              ? `读取小节: ${args.section || ''}`
              : `检索文档: ${(args.keywords || []).join(' / ')}`,
        kind: 'read',
      }),
    }),
  );

  // ── 3. kirara_route（2026-11 并入 kirara_start）──────────────────────────────
  // 为什么删掉这个工具：它与 kirara_start 的差别只有「要不要顺带给文档清单与构建命令」，
  // 而工具目录是**常驻前缀**（每个 request 都带上 11 份 schema）。两条路由入口同时存在时，
  // 模型会随机挑一条，而判定逻辑必须永远一致 —— 这是一处必然漂移的重复。
  // 现在统一走 kirara_start(detail="route")：路线、涉及端、待拍板项与老 kirara_route 完全一致，
  // 只有两处刻意的差异：detail="route" 时 mode 必须显式给（不再接受 auto，避免同一句需求
  // 在两个入口得到不同 mode），且这条路径不返回文档清单与构建命令。
  // 判定逻辑本身抽在 resolveRoute() 里，与 detail="full"、kirara_handoff 同源。
  // ── 4. kirara_build ────────────────────────────────────────────────────────
  guard('kirara_build', () =>
    defineTool({
      name: 'kirara_build',
      description:
        'Run a project build in the DSH host; returns ok, exitCode, duration, errors, logTail. Unsupported targets return skipped_unsupported_platform.',
      parameters: {
        project: {
          type: 'string',
          required: true,
          description: 'Project key.',
        },
        target: {
          type: 'string',
          description: 'auto or declared target.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            project: { type: 'string', required: true },
            target: { type: 'string', required: true },
            command: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            // 可选字段也不能声明 required（dsh-tools 要求 required 为 true 时该键必须在 properties 里）；
            // 这里直接省略 required 表示可选。
            exitCode: { type: 'integer' },
            timedOut: { type: 'boolean', required: true },
            durationMs: { type: 'integer', required: true },
            errors: { type: 'array', required: true, items: { type: 'string' } },
            logTail: { type: 'string', required: true },
            artifact: { type: 'string' },
            screenshots: { type: 'array', items: { type: 'string' } },
            verdicts: { type: 'array', items: { type: 'string' } },
            macCommands: { type: 'array', items: { type: 'string' } },
            note: { type: 'string' },
            status: { type: 'string' },
            skipped: { type: 'boolean' },
            hostPlatform: { type: 'string' },
            supportedPlatforms: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => [
          {
            type: 'text',
            text:
              `${value.skipped || value.status === 'skipped_unsupported_platform' ? '⏭️ 跳过构建（平台不支持）' : value.ok ? '✅ 构建成功' : value.timedOut ? '⏱️ 构建超时' : '❌ 构建失败'} — ` +
              `${value.project}${value.target && value.target !== 'default' ? `(${value.target})` : ''}  ` +
              `(${(value.durationMs / 1000).toFixed(1)}s, exit=${value.exitCode ?? 'n/a'})\n` +
              `$ ${value.command}\n` +
              (value.note ? `说明: ${value.note}\n` : '') +
              (value.artifact ? `产物: ${value.artifact}\n` : '') +
              (value.screenshots?.length ? `截图(${value.screenshots.length}):\n${value.screenshots.map((s) => `  - ${s}`).join('\n')}\n` : '') +
              (value.verdicts?.length ? `脚本判定:\n${value.verdicts.map((v) => `  ${v}`).join('\n')}\n` : '') +
              (value.macCommands?.length
                ? `需在 macOS 上执行:\n${value.macCommands.map((c) => `  $ ${c}`).join('\n')}\n`
                : '') +
              (value.errors.length ? `错误:\n${value.errors.map((e) => `  - ${e}`).join('\n')}\n` : '') +
              `日志尾部:\n${value.logTail}`,
          },
        ],
      },
      execute(args) {
        return executeBuild(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: `构建 ${args.project}${args.target && args.target !== 'auto' ? ` (${args.target})` : ''}`, kind: 'execute' }),
    }),
  );

  // ── 5. kirara_verify ───────────────────────────────────────────────────────
  guard('kirara_verify', () =>
    defineTool({
      name: 'kirara_verify',
      description:
        'Generate real-device verification checklist. UI work uses purpose=ui-design + screenshots for P0/P1 redesign review.',
      parameters: {
        summary: {
          type: 'string',
          required: true,
          description: 'What changed.',
        },
        project: {
          type: 'string',
          required: true,
          description: 'Project key.',
        },
        mode: {
          type: 'string',
          required: true,
          enum: ['docs', 'small', 'full'],
          description: 'docs/small skip; full generates.',
        },
        purpose: {
          type: 'string',
          enum: ['acceptance', 'ui-design'],
          description: 'acceptance or ui-design.',
        },
        screenshots: {
          type: 'array',
          description: `Screenshot paths (${VISION_PROVIDER}/${VISION_MODEL}).`,
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            skipped: { type: 'boolean', required: true },
            reason: { type: 'string' },
            steps: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            howToInstall: { type: 'string' },
            needScreenshots: { type: 'string' },
            screenshotReview: { type: 'object', additionalProperties: true },
          },
        },
        render: (renderArgs, value) => {
          const body = value.skipped
            ? `跳过实机验证（mode=${renderArgs.mode}）。${value.reason || ''}`
            : `实机验证清单（共 ${value.steps.length} 步）:\n` +
              (value.howToInstall ? `${value.howToInstall}\n` : '') +
              value.steps
                .map((s, i) => `${i + 1}. ${s.action}\n   期望: ${s.expected}`)
                .join('\n') +
              (value.needScreenshots ? `\n\n⚠️ 截图缺失（UI 改动必经）: ${value.needScreenshots}\n` : '') +
              (value.screenshotReview
                ? `\n\n📷 截图复核协议 [${value.screenshotReview.purpose}]（${value.screenshotReview.provider}/${value.screenshotReview.model}）:\n` +
                  `   待复核 ${value.screenshotReview.screenshots.length} 张：\n` +
                  value.screenshotReview.screenshots
                    .map((s) => `     - ${s.path}${s.exists ? '' : '  ⚠️ 文件不存在'}`)
                    .join('\n') +
                  `\n   下一步：${value.screenshotReview.instruction}`
                : '');
          return [{ type: 'text', text: clampText(body, textBudget) }];
        },
      },
      execute(args) {
        return executeVerify(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: `生成实机测试清单 (${args.project})`, kind: 'other' }),
    }),
  );

  // ── 6. kirara_summary ──────────────────────────────────────────────────────
  guard('kirara_summary', () =>
    defineTool({
      name: 'kirara_summary',
      description:
        'Render closing summary for a dev round (changes, builds, docs, risks).',
      parameters: {
        feature: { type: 'string', required: true, description: 'Feature summary.' },
        mode: { type: 'string', required: true, enum: ['docs', 'small', 'full'] },
        changes: {
          type: 'array',
          required: true,
          description: 'Changed files.',
          items: { type: 'string' },
        },
        docs: {
          type: 'array',
          description: 'Updated docs.',
          items: { type: 'string' },
        },
        builds: {
          type: 'array',
          description: 'Build verdicts.',
          items: { type: 'string' },
        },
        risks: {
          type: 'array',
          description: 'Remaining risks.',
          items: { type: 'string' },
        },
        openIssues: {
          type: 'array',
          description: 'Open issues.',
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            markdown: { type: 'string', required: true },
            deviceVerificationRequired: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: clampText(value.markdown, textBudget) }],
      },
      execute(args) {
        return executeSummary(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: `总结：${args.feature}`, kind: 'other' }),
    }),
  );

  // ── 7. kirara_docsync ──────────────────────────────────────────────────────
  // 流程里的「收尾前半步」：代码改了 → 测试过了 → 判断该同步哪几篇文档。
  // 为什么不是可选项：README / docs 下的 md 是**下一个会话的作业依据**，
  // 文档与代码的偏差是静默的 —— 没人报错，但后来者会照着过期事实写代码。
  guard('kirara_docsync', () =>
    defineTool({
      name: 'kirara_docsync',
      description:
        'Plan which docs to update with chapter/section, insertion point, anchor, frontmatter, and 99 changelog checklist.',
      parameters: {
        feature: {
          type: 'string',
          required: true,
          description: 'One-line change summary.',
        },
        changes: {
          type: 'array',
          description: 'Changed file paths.',
          items: { type: 'string' },
        },
        kind: {
          type: 'string',
          enum: ['auto', 'feature', 'fix', 'ui', 'docs', 'chore'],
          description: 'Change kind (default auto).',
        },
        project: {
          type: 'string',
          description: 'Optional project key.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            required: { type: 'boolean', required: true },
            kind: { type: 'string', required: true },
            reason: { type: 'string', required: true },
            targets: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            checklist: { type: 'array', required: true, items: { type: 'string' } },
            missing: { type: 'array', required: true, items: { type: 'string' } },
            writingRules: { type: 'array', items: { type: 'string' } },
            nextAction: { type: 'string', required: true },
          },
        },
        render: (_args, v) => {
          const targetLines = v.targets.map((t) => {
            if (t.role === 'changelog') {
              return `  - ${t.rel}\n      ${t.edit.action}\n      为什么: ${t.why}`;
            }
            const edit = t.edit || {};
            const action =
              edit.mode === 'new'
                ? edit.action
                : edit.mode === 'existing'
                  ? `改「${edit.section}」`
                  : edit.mode === 'chapter'
                    ? edit.action
                    : (t.sections || []).join(' / ');
            return (
              `  - ${t.rel}${t.chapter ? `  [${t.chapter} ${t.chapterTitle}]` : ''}\n` +
              `      ${action}` +
              (t.addFiles?.length ? `\n      frontmatter.files 补: ${t.addFiles.join(', ')}` : '') +
              `\n      为什么: ${t.why}`
            );
          });
          const body =
            `📄 文档同步 [${v.kind}] —— ` +
            (v.targets.length ? `需更新 ${v.targets.length} 篇\n` : '无需更新正文\n') +
            `判定: ${v.reason}\n` +
            (v.targets.length ? `目标:\n${targetLines.join('\n')}\n` : '') +
            '清单:\n' +
            v.checklist.map((c) => `  - ${c}`).join('\n') +
            (v.writingRules?.length ? `\n写法:\n${v.writingRules.map((r) => `  - ${r}`).join('\n')}` : '') +
            (v.missing.length ? `\n注意: 规则指向但**不存在**的文档 — ${v.missing.join(', ')}` : '') +
            `\n下一步: ${v.nextAction}`;
          return [{ type: 'text', text: clampText(body, docsyncBudget) }];
        },
      },
      execute(args) {
        return executeDocsync(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: `文档同步: ${args.feature}`, kind: 'read' }),
    }),
  );


  // ── 8. kirara_release_notes ────────────────────────────────────────────────
  // 发布流程的第 0 步：把「上个版本 → 本次」的提交摊开，挑出**新增功能**。
  //
  // 存在的理由就是用户那条硬要求：README 里只能出现新功能，不能出现 BUG 与修复。
  // 但分类必然是启发式的 —— 所以这个工具回的是**分桶素材 + 写作规则**，
  // 最终「哪几条算用户能感知的功能」由模型判断，工具不替模型写 README。
  guard('kirara_release_notes', () =>
    defineTool({
      name: 'kirara_release_notes',
      description:
        'Collect git commits since last version tag split into features/fixes/internal/ambiguous for README updates (read-only).',
      parameters: {
        project: {
          type: 'string',
          required: true,
          description: 'Project key.',
        },
        version: {
          type: 'string',
          description: 'Target version.',
        },
        from: {
          type: 'string',
          description: 'Base ref (tag/sha).',
        },
        bump: {
          type: 'string',
          enum: ['none', 'patch', 'minor', 'major'],
          description: 'Version bump rule.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            project: { type: 'string', required: true },
            version: { type: 'string', required: true },
            previousVersion: { type: 'string', required: true },
            from: { type: 'string', required: true },
            fromKind: { type: 'string', required: true },
            to: { type: 'string', required: true },
            commitCount: { type: 'integer', required: true },
            features: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            fixes: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            internal: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            ambiguous: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            // 各桶的**真实**条数：列表可能被截断/限量，但量级必须始终可见 ——
            // 否则人没法判断「这一桶真的只有 5 条」还是「后面还有 30 条没显示」。
            counts: { type: 'object', required: true, additionalProperties: true },
            changedFiles: { type: 'array', required: true, items: { type: 'string' } },
            changedFileTotal: { type: 'integer', required: true },
            readme: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            docsToRead: { type: 'array', required: true, items: { type: 'string' } },
            instruction: { type: 'string', required: true },
            warnings: { type: 'array', required: true, items: { type: 'string' } },
            nextAction: { type: 'string', required: true },
          },
        },
        render: (_args, v) => {
          const fmt = (c) => '  - [' + c.sha + '] ' + c.date + '  ' + clampLine(c.subject, docsLineChars);
          const bucket = (title, key) => {
            const arr = v[key] ?? [];
            const total = v.counts?.[key] ?? arr.length;
            const head = title + ': ' + total + ' 条' + (arr.length < total ? '（仅列前 ' + arr.length + ' 条）' : '');
            return arr.length ? head + '\n' + arr.map(fmt).join('\n') : head;
          };
          const body =
            '📝 发布说明素材 —— ' + v.project + '\n' +
            '版本: ' + (v.previousVersion || '(未知)') + ' → ' + (v.version || '(未定)') + '\n' +
            '区间: ' + (v.from || '(未定)') + '（' + v.fromKind + '）..' + v.to + '   共 ' + v.commitCount + ' 条提交\n' +
            bucket('✅ 新增功能（可写进 README）', 'features') + '\n' +
            bucket('🚫 修复 / BUG（禁止写进 README）', 'fixes') + '\n' +
            bucket('⏭ 内部整理（README 不需要）', 'internal') + '\n' +
            bucket('❓ 需人工判断', 'ambiguous') + '\n' +
            '改动文件: ' + v.changedFileTotal + ' 个\n' +
            v.changedFiles.map((f) => '  - ' + f).join('\n') + '\n' +
            'README 目标:\n' +
            (v.readme.length
              ? v.readme
                  .map((t) => '  - ' + t.rel + '  存在=' + t.exists + '  门禁=' + t.gate + '\n      章节: ' + (t.headings.join(' / ') || '(无)'))
                  .join('\n')
              : '  - （该仓库没有 README ⇒ 跳过这一步）') + '\n' +
            '先读文档: ' + (v.docsToRead.join(', ') || '(无)') + '\n' +
            (v.warnings.length ? '注意:\n' + v.warnings.map((w) => '  - ' + w).join('\n') + '\n' : '') +
            '规则:\n' + v.instruction + '\n' +
            '下一步: ' + v.nextAction;
          return [{ type: 'text', text: clampText(body, notesBudget) }];
        },
      },
      execute(args) {
        return executeReleaseNotes(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: '发布说明素材: ' + args.project, kind: 'read' }),
    }),
  );

  // ── 9. kirara_release ──────────────────────────────────────────────────────
  // 本插件里**唯一有外部副作用**的一段流程：跑真实发布脚本、把产物搬到桌面、给后端打镜像标签。
  // 因此三条是硬要求：
  //   ① 计划与执行共用同一条步骤表（见 buildReleasePlan）—— 人看到的就是会跑的；
  //   ② 一切能提前判定的失败都**先**失败（版本冲突 / 签名缺失 / Docker 没起 / README 没更新），
  //      绝不先跑二十分钟再报「少个 keystore.properties」；
  //   ③ dryRun 可单独跑，把版本号与完整步骤先摆到人面前再决定。
  guard('kirara_release', () =>
    defineTool({
      name: 'kirara_release',
      description:
        'Package a project to Desktop with _v<version> and SHA256. Requires updated README unless force=true; dryRun previews.',
      parameters: {
        project: {
          type: 'string',
          required: true,
          description: 'Project key.',
        },
        version: {
          type: 'string',
          description: 'Target version.',
        },
        bump: {
          type: 'string',
          enum: ['none', 'patch', 'minor', 'major'],
          description: 'Version bump.',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview only.',
        },
        force: {
          type: 'boolean',
          description: 'Bypass README gate.',
        },
        outputDir: {
          type: 'string',
          description: 'Output dir (default Desktop).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            project: { type: 'string', required: true },
            version: { type: 'string', required: true },
            previousVersion: { type: 'string', required: true },
            bump: { type: 'string', required: true },
            dryRun: { type: 'boolean', required: true },
            blocked: { type: 'boolean', required: true },
            blockers: { type: 'array', required: true, items: { type: 'string' } },
            warnings: { type: 'array', required: true, items: { type: 'string' } },
            steps: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            ok: { type: 'boolean', required: true },
            errors: { type: 'array', required: true, items: { type: 'string' } },
            outputDir: { type: 'string', required: true },
            notes: { type: 'object', required: true, additionalProperties: true },
            nextAction: { type: 'string', required: true },
            logTail: { type: 'string' },
            artifact: { type: 'object', additionalProperties: true },
            sha256: { type: 'string' },
            checksumFile: { type: 'string' },
          },
        },
        render: (_args, v) => {
          const head = v.blocked
            ? '⛔ 发布被前置条件拦下'
            : v.dryRun
              ? '🧪 发布计划（dryRun，什么都没跑）'
              : v.ok
                ? '✅ 发布完成'
                : '❌ 发布失败';
          const body =
            head + ' —— ' + v.project + '  v' + v.version + '\n' +
            '版本: ' + (v.previousVersion || '(未知)') + ' → ' + v.version + '（bump=' + v.bump + '）\n' +
            '输出目录: ' + (v.outputDir || '(未定)') + '\n' +
            (v.blockers.length ? '阻断项:\n' + v.blockers.map((b) => '  - ' + b).join('\n') + '\n' : '') +
            (v.warnings.length ? '提醒:\n' + v.warnings.map((w) => '  - ' + w).join('\n') + '\n' : '') +
            (v.steps.length
              ? '步骤:\n' +
                v.steps.map((s, i) => '  ' + (i + 1) + '. [' + s.status + '] ' + s.title + '\n      $ ' + s.command + (s.detail ? '\n      → ' + s.detail : '')).join('\n') +
                '\n'
              : '') +
            (v.artifact ? '产物: ' + v.artifact.name + '（' + v.artifact.sizeMB + ' MB）\n      ' + v.artifact.path + '\n' : '') +
            (v.sha256 ? 'SHA256: ' + v.sha256 + '\n' : '') +
            (v.checksumFile ? '校验文件: ' + v.checksumFile + '\n' : '') +
            (v.errors.length ? '错误:\n' + v.errors.map((e) => '  - ' + e).join('\n') + '\n' : '') +
            (v.logTail ? '日志尾部:\n' + v.logTail + '\n' : '') +
            '下一步: ' + v.nextAction;
          return [{ type: 'text', text: clampText(body, releaseBudget) }];
        },
      },
      execute(args) {
        return executeRelease(args, coreOpts);
      },
      presentCall: (args) => ({ card: 'generic', title: '发布 ' + args.project, kind: 'execute' }),
    }),
  );

  // ── 11. kirara_ui ──────────────────────────────────────────────────────────
  // 追加在末尾（与既有约定一致：注册顺序就是 DSH 记进 request/header 的工具顺序，
  // 新增工具本来就换一次快照，不再额外打乱已有工具的位置）。
  //
  // 它**不是**又一个「构建 + 截图」工具：kirara_build(target=ios) 那条路是一次性的
  // 全量自检（约 4 分钟、4 张固定截图）。这里要的是**内环** —— 想看一眼就看一眼，
  // 想看哪屏就把屏幕开过去再截，每轮只等一次增量构建。
  guard('kirara_ui', () =>
    defineTool({
      name: 'kirara_ui',
      description:
        'Live UI visual loop: plan (discover MCP/device), shot (capture/adopt PNG), review (P0/P1 issues), status.',
      parameters: {
        action: {
          type: 'string',
          enum: ['plan', 'shot', 'review', 'status'],
          description: 'plan/shot/review/status.',
        },
        platform: {
          type: 'string',
          enum: ['auto', 'ios', 'android'],
          description: 'auto/ios/android.',
        },
        paths: {
          type: 'array',
          description: 'Existing PNG paths to adopt.',
          items: { type: 'string' },
        },
        note: {
          type: 'string',
          description: 'Round note.',
        },
        issues: {
          type: 'array',
          description: 'Open P0/P1 issues (empty=closed).',
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            platform: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            text: { type: 'string', required: true },
            loopDir: { type: 'string', required: true },
            device: { type: 'string', required: true },
            mcp: { type: 'array', required: true, items: { type: 'string' } },
            shots: { type: 'array', required: true, items: { type: 'string' } },
            iterations: { type: 'integer', required: true },
            shotCount: { type: 'integer', required: true },
            openIssues: { type: 'integer', required: true },
            closed: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      execute(args) {
        return executeUi(args, coreOpts);
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `实时视觉环 (${args.action || 'plan'})`,
        kind: 'other',
        rawInput: args.platform,
      }),
    }),
  );

  // ── 12. kirara_handoff ─────────────────────────────────────────────────────
  guard('kirara_handoff', () =>
    defineTool({
      name: 'kirara_handoff',
      description:
        'Scheme A handoff: open writes brief/prompt under .kirara-dev/handoff/<runId>/; close validates JSON receipt and writes report.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['open', 'close'],
          description: 'open or close.',
        },
        request: {
          type: 'string',
          description: 'open: request.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'docs', 'small', 'full'],
          description: 'open: override mode.',
        },
        inline: {
          type: 'boolean',
          description: 'open: include brief.',
        },
        executor: {
          type: 'string',
          enum: ['file', 'chat'],
          description: 'open: file or chat.',
        },
        runId: {
          type: 'string',
          description: 'close: runId.',
        },
        report: {
          type: 'string',
          description: 'close: JSON receipt.',
        },
        verifyBuild: {
          type: 'string',
          enum: ['off', 'stat', 'rerun'],
          description: 'close: off/stat/rerun.',
        },
        force: {
          type: 'boolean',
          description: 'Bypass gates.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            runId: { type: 'string' },
            // ── open ──
            dir: { type: 'string' },
            briefPath: { type: 'string' },
            promptPath: { type: 'string' },
            prompt: { type: 'string' },
            mode: { type: 'string' },
            targets: { type: 'array', items: { type: 'object', additionalProperties: true } },
            checklist: { type: 'array', items: { type: 'string' } },
            safety: { type: 'array', items: { type: 'string' } },
            brief: { type: 'string' },
            // ── close ──
            status: { type: 'string' },
            summary: { type: 'string' },
            changed: { type: 'array', items: { type: 'string' } },
            commands: { type: 'array', items: { type: 'object', additionalProperties: true } },
            screenshots: { type: 'array', items: { type: 'object', additionalProperties: true } },
            verification: { type: 'object', additionalProperties: true },
            docsHint: { type: 'array', items: { type: 'string' } },
            openIssues: { type: 'array', items: { type: 'string' } },
            missingScreenshots: { type: 'array', items: { type: 'string' } },
            blockedBy: { type: 'string' },
            reportPath: { type: 'string' },
            reportJsonPath: { type: 'string' },
            // ── 两种 action 共用 ──
            error: { type: 'string' },
            missing: { type: 'array', items: { type: 'string' } },
            nextStep: { type: 'string' },
          },
        },
        render: (args, v) => {
          if (!v.ok) {
            // open 的 ok:false 有两种来源：需求为空（真是「缺」）与交接窗口越界（是「越界」）。
            // 混着一个「缺:」会把越界读成漏参数。
            const listLabel = v.action === 'open' && v.missing?.length ? '越界' : '缺';
            const body =
              `❌ kirara_handoff(${v.action}) 未完成\n` +
              (v.error ? `${v.error}\n` : '') +
              (v.missing?.length ? `${listLabel}: ${v.missing.join(' / ')}\n` : '') +
              (v.nextStep ? `下一步: ${v.nextStep}` : '');
            return [{ type: 'text', text: clampText(body, textBudget) }];
          }

          if (v.action === 'open') {
            const head =
              `📦 外部交接包 ${v.runId}  mode=${v.mode}\n` +
              `目录: ${v.dir}\n` +
              `  brief:  ${v.briefPath}\n` +
              `  prompt: ${v.promptPath}\n` +
              `涉及端: ${(v.targets || []).map((t) => `${t.key}(${t.title})`).join(', ')}\n` +
              (v.openIssues?.length ? `⚠️ 越界放行（force）: ${v.openIssues.join('；')}\n` : '') +
              `清单:\n${(v.checklist || []).map((s) => `  - ${s}`).join('\n')}\n`;
            // 粘贴块是 open 的核心产出：默认就把 prompt 原文放进上下文，
            // 模型可以直接转述给人，不必再 read 一次文件（那会多一次往返与一份工具结果）。
            const paste = `—— 把下面这段原样粘给外部实现者 ——\n${v.prompt}\n—— 粘贴块结束 ——\n`;
            const tail = `\n下一步: ${v.nextStep}`;
            const chat = args.executor === 'chat';
            if (chat && v.brief) {
              // executor=chat：外部模型读不到任何本地文件，brief 正文就是**全部**上下文。
              // 所以这里既不放清单也不放粘贴块（prompt.md 里那份是给「有文件系统的人」留的备份），
              // 省下的字符全部给 brief 正文 —— 截断时优先保住前置的任务卡与边界。
              const compactHead =
                `📦 交接包 ${v.runId}  mode=${v.mode}（executor=chat：正文直接贴给外部模型）\n` +
                `目录: ${v.dir}\n`;
              const body = `${compactHead}\n—— brief 正文 ——\n${v.brief}\n${tail}`;
              return [{ type: 'text', text: clampTextHard(body, handoffBudget, v.briefPath) }];
            }
            if (args.inline === true && v.brief) {
              // inline 的语义是「让我在上下文里看一遍 brief」：这里**不再重复**清单与涉及端
              // （它们就是 brief 的第 3、7 节），只留一行定位信息 —— 省下的字符全给 brief 正文，
              // 否则一份 5.8 KB 的 brief 会因为头部多写了两行而在末尾被截掉。
              const compactHead =
                `📦 交接包 ${v.runId}  mode=${v.mode}\n` +
                `目录: ${v.dir}（brief.md / brief.json / prompt.md / shots/ 都在这里）\n`;
              const briefBlock = `\n—— brief.md 正文 ——\n${v.brief}`;
              const compactTail = `\n下一步: 交给外部实现者后，用 kirara_handoff({ action: 'close', runId }) 收回执。`;
              const full = `${compactHead}${briefBlock}\n${paste}${compactTail}`;
              const body =
                full.length <= handoffBudget
                  ? full
                  : `${compactHead}${briefBlock}\n（粘贴块省略：见 ${v.promptPath}；这里优先保 brief 完整）${compactTail}`;
              return [{ type: 'text', text: clampTextHard(body, handoffBudget, v.briefPath) }];
            }
            // 非 inline 同样要卡硬预算：prompt 里含需求原文，超长需求会把这段撑过 2400。
            return [{ type: 'text', text: clampTextHard(`${head}${paste}${tail}`, textBudget, v.promptPath) }];
          }

          const shots = v.screenshots || [];
          const okShots = shots.filter((s) => s.exists).length;
          const acc = v.verification?.acceptance || [];
          const failed = acc.filter((a) => /fail/i.test(a.result)).length;
          const changed = v.changed || [];
          // verifyBuild 的结果单独一行：它来自**磁盘与进程**，不是回执自述，
          // 所以即使 openIssues 被预算截断，这一行也必须在渲染里留得住。
          const stat = v.verification?.dshStat;
          const rerun = v.verification?.dshRerun;
          const verifyLine = stat
            ? `校验: changed ${stat.changedMissing?.length ? `⚠️ 缺 ${stat.changedMissing.length}（${stat.changedMissing.slice(0, 2).join(', ')}）` : `${stat.files?.length || 0} 项全在`}` +
              `｜截图 ${stat.screenshotsMissing?.length ? `⚠️ 缺 ${stat.screenshotsMissing.length}` : `${stat.screenshots?.length || 0} 张全在`}\n` +
              (rerun
                ? `复跑: ${rerun.length ? rerun.map((r) => `${r.project} ${r.ok ? 'ok' : '❌'} ${((r.durationMs || 0) / 1000).toFixed(1)}s${r.exitCode == null ? '' : ` exit=${r.exitCode}`}`).join(' · ') : '（无可复跑的端）'}` +
                  `${v.verification?.dshRerunMismatch?.length ? ' ⚠️ 与回执自述不一致' : '（与回执自述一致）'}` +
                  `${v.verification?.dshRerunNote ? `｜${v.verification.dshRerunNote}` : ''}\n`
                : '')
            : '';
          const body =
            `📥 外部回执 ${v.runId}  status=${v.status}\n` +
            `summary: ${v.summary}\n` +
            `改动 (${changed.length}): ${changed.slice(0, 6).join(', ') || '(空)'}${
              changed.length > 6 ? ` …(+${changed.length - 6})` : ''
            }\n` +
            `构建: ${v.verification?.build ?? 'skipped'} · 视觉环: ${v.verification?.uiLoop ?? 'n/a'} · ` +
            `验收 ${acc.length} 项（fail ${failed}）\n` +
            `截图: ${okShots}/${shots.length} 张存在` +
            (v.missingScreenshots?.length ? `｜缺失: ${v.missingScreenshots.slice(0, 4).join(', ')}` : '') +
            '\n' +
            verifyLine +
            (v.commands?.length ? `命令: ${v.commands.slice(0, 4).map((c) => `${c.cmd}(exit=${c.exit ?? 'n/a'})`).join(' ; ')}\n` : '') +
            (v.docsHint?.length ? `文档提示: ${v.docsHint.slice(0, 3).join('；')}\n` : '') +
            (v.openIssues?.length ? `遗留问题: ${v.openIssues.slice(0, 4).join('；')}\n` : '') +
            (v.blockedBy ? `阻塞于: ${v.blockedBy}\n` : '') +
            `回执已落盘: ${v.reportJsonPath}\n` +
            `下一步: ${v.nextStep}`;
          return [{ type: 'text', text: clampText(body, textBudget) }];
        },
      },
      // async：verifyBuild="rerun" 要真的跑一次构建（复用 runRealBuild），必须能 await。
      execute(args, exec) {
        return executeHandoff(args, {
          ...coreOpts,
          violations: readHandoffViolations(windowBase(), coreOpts, exec?.agent),
          onClearWindow: () => clearHandoffWindow(windowBase(), coreOpts, exec?.agent),
        });
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args.action === 'close' ? '收回外部回执' : '生成外部交接包',
        kind: args.action === 'close' ? 'read' : 'other',
        rawInput: args.request,
      }),
    }),
  );

  // ── 13. kirara_plan ────────────────────────────────────────────────────────
  guard('kirara_plan', () =>
    defineTool({
      name: 'kirara_plan',
      description:
        'Scheme D plan executor: pickup, status, next, report, finish, pause, resume.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['pickup', 'status', 'next', 'report', 'finish', 'pause', 'resume'],
        },
        planId: { type: 'string' },
        round: { type: 'integer' },
        taskId: { type: 'string' },
        status: { type: 'string', enum: ['done', 'failed', 'blocked', 'skipped', 'partial'] },
        summary: { type: 'string' },
        changed: { type: 'array', items: { type: 'string' } },
        commands: { type: 'array', items: { type: 'object', additionalProperties: true } },
        acceptance: { type: 'array', items: { type: 'object', additionalProperties: true } },
        screenshots: { type: 'array', items: { type: 'object', additionalProperties: true } },
        openIssues: { type: 'array', items: { type: 'string' } },
        risks: { type: 'array', items: { type: 'string' } },
        blockedBy: { type: 'string' },
        note: { type: 'string' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string' },
            planId: { type: 'string' },
            round: { type: 'integer' },
            title: { type: 'string' },
            status: { type: 'string' },
            error: { type: 'string' },
            nextAction: { type: 'string' },
          },
        },
        render: (args, v) => {
          if (!v.ok) {
            const errBody =
              `❌ kirara_plan(${args.action || v.action || '?'}) 失败\n` +
              (v.error ? `${v.error}\n` : '') +
              (Array.isArray(v.candidates) && v.candidates.length
                ? `候选: ${v.candidates.map((c) => `${c.planId}(${c.title})`).join(', ')}\n`
                : '') +
              (Array.isArray(v.errors) && v.errors.length ? `明细: ${v.errors.slice(0, 6).join('；')}\n` : '') +
              (v.nextAction ? `下一步: ${v.nextAction}` : '');
            return [{ type: 'text', text: clampText(errBody, textBudget) }];
          }
          const act = args.action || v.action;
          const p = v.progress;
          const progLine = p
            ? `进度: ${p.done}/${p.total} done · ${p.inProgress} in_progress · ${p.pending} pending` +
              (p.failed ? ` · ${p.failed} failed` : '') +
              (p.blocked ? ` · ${p.blocked} blocked` : '') +
              (p.skipped ? ` · ${p.skipped} skipped` : '')
            : '';
          let body = `📋 ${v.planId || '(plan)'}${v.round ? ` R${v.round}` : ''} [${v.status || act}]\n`;
          if (progLine) body += `${progLine}\n`;
          if (act === 'pickup') {
            body += (v.protocol ? `${v.protocol}\n` : '') +
              (Array.isArray(v.todoList) ? `\n待办项(${v.todoList.length}):\n${v.todoList.map((t) => `  - [${t.taskStatus}] ${t.content}`).join('\n')}\n` : '');
          } else if (act === 'next') {
            if (v.done) {
              body += `可执行任务已全部完成。\n`;
              if (Array.isArray(v.blockedByDeps) && v.blockedByDeps.length) {
                body += `前置失败阻塞: ${v.blockedByDeps.map((b) => `${b.id}(<-${b.failedDeps.join(',')})`).join(', ')}\n`;
              }
            } else if (v.task) {
              body +=
                `任务 ${v.task.id}: ${v.task.title}\n` +
                `说明: ${v.task.instructions}\n` +
                `范围: ${(v.task.scope || []).join(', ')}\n` +
                `验收:\n${(v.task.acceptance || []).map((a) => `  - ${a}`).join('\n')}\n` +
                `验证: build=[${(v.task.verification?.build || []).join(', ')}] ui=${Boolean(v.task.verification?.ui)}\n` +
                (v.planPath ? `计划: ${v.planPath} | 轮次目录: ${v.roundDir}\n` : '');
            }
          } else if (act === 'report') {
            body += `已记录 ${v.taskId} → ${v.status}\n`;
            if (Array.isArray(v.warnings) && v.warnings.length) {
              body += `⚠️ ${v.warnings.join('；')}\n`;
            }
          } else if (act === 'finish') {
            body += `回执状态: ${v.receiptStatus}\n回执文件: ${v.receiptPath}\n`;
            if (Array.isArray(v.outOfScopeChanges) && v.outOfScopeChanges.length) {
              body += `⚠️ 越界改动: ${v.outOfScopeChanges.slice(0, 6).join(', ')}\n`;
            }
          } else if (act === 'resume') {
            if (Array.isArray(v.driftWarnings) && v.driftWarnings.length) {
              body += `⚠️ 文件漂移: ${v.driftWarnings.slice(0, 4).join('；')}\n`;
            }
          }
          if (v.nextAction) body += `下一步: ${v.nextAction}`;
          return [{ type: 'text', text: clampText(body, textBudget) }];
        },
      },
      execute(args) {
        return executePlanAction(args, coreOpts);
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `计划执行 (${args.action || 'status'})`,
        kind: args.action === 'status' ? 'read' : 'other',
        rawInput: args.planId || args.taskId,
      }),
    }),
  );

  if (failed.length > 0 || registered.length !== NOMINAL_TOOLS.length) {
    console.error(
      `[kirara-dev] 工具集合与预期不一致：已注册 ${registered.length}/${NOMINAL_TOOLS.length}` +
        `（${registered.join(', ') || '无'}）` +
        (failed.length > 0 ? `；注册失败：${failed.join(', ')}` : '') +
        '。\n  为什么这会影响缓存命中率：DSH 会把 request/header（config + tools 的 JSON 快照）' +
        '记进会话，工具集合一旦与上次启动不一致，就会开一条新的 request series，' +
        '并原地改写对话最前面的系统提示节点 —— 整段前缀缓存作废。' +
        '\n  修复定义后跑 node scripts/deploy.mjs 重新部署并完全重启 DSH。',
    );
  }
}
