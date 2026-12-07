# 任务：给 dsh-plugin-kirara-dev 增加「外部强模型交接」能力

> 把本文件整段交给负责改造插件的编码智能体（Claude Code / Codex / Cursor Agent 均可）。
> 工作目录：`C:\Users\lpais\Documents\My Project\Kirara Server Project\dsh-plugin-kirara-dev`
> 当前状态：git 干净，`main` @ `222e8db`，插件版本 0.3.0。

---

## 0. 背景（读这一段就够）

这个插件把 Kirara 三端（Studio / API / Media）的开发流程固化成 11 个 `kirara_*` 工具。现在要支持一种**分工开发**：

| 阶段 | 谁做 | 做什么 |
|---|---|---|
| 1 | **DSH**（本插件） | 需求解读、路由判定、检索文档、产出**交接包** |
| 2 / 3 | **外部强模型**（有 MCP 的编码智能体） | 改代码、跑构建、用 MCP 实时视觉迭代、自验收 |
| 4 | **DSH**（本插件） | 收**回执**、文档同步、发布、总结 |

所以插件要能在两者之间传两样东西：**brief（结构化交接包）** 和 **report（结构化回执）**。两者都落成文件，靠路径交接，不靠聊天记录。

## 1. 动手前（必须做，顺序不能换）

### 1.1 读这四份材料

1. `lib/impl.js`：只看两个范例——`kirara_route`（3959–4083，最小工具）与 `kirara_start`（3371 起，带 routeRequest / docsForProject 的用法）；再看文件头 34–57 行的**前缀缓存契约**。
2. `scripts/cache-budget.mjs`：`EXPECTED`（工具名清单）与 `BUDGET`（字节基线）。
3. `README.md` 的「前缀缓存与上下文预算」一节。
4. `docs/architecture.md` 的 `PROJECTS` 与 `SAFETY_RULES` 两节。

### 1.2 跑基线（全绿再动手）

PowerShell（注意 profile 目录名不是 `desktop`，写错会得到一堆假警报）：

```powershell
cd 'C:\Users\lpais\Documents\My Project\Kirara Server Project\dsh-plugin-kirara-dev'
$env:DSH_PROFILE = 'desktop-017'
$node = $env:DSH_NODE_EXECUTABLE
$host = Join-Path $env:DSH_INSTALL_DIR 'node_modules'

& $node --no-warnings scripts/selftest.mjs
& $node --no-warnings scripts/doc-layer-test.mjs
& $node --no-warnings scripts/cache-budget.mjs
& $node --no-warnings scripts/host-dispatch.mjs --host $host
& $node scripts/deploy.mjs --check
```

任何一条红，**先报告再停**：不要顺手修与本次需求无关的东西。

## 2. 设计规格（按此实现；命名可微调，语义不能变）

### 2.1 工具面：保持净 11 个

- **删除** `kirara_route`，能力并入 `kirara_start`：加参数 `detail: 'full' | 'route'`（默认 `full`）。`detail='route'` 时只返回路线，行为与今天的 `kirara_route` 一致（`mode` 必填、无 auto）。
- 删除工具会连带四处要改：`NOMINAL_TOOLS`（impl.js:3330）、`cache-budget.mjs` 的 `EXPECTED`、`selftest.mjs` 与 `host-dispatch.mjs` 里的工具名/数量断言、README 的工具表。**一个都不能漏**，否则夹具会红。
- **新增** `kirara_handoff`：

```ts
parameters: {
  action:  { type: 'string', required: true, enum: ['open', 'close'] },
  request: { type: 'string' },              // open 必填
  mode:    { type: 'string', enum: ['docs', 'small', 'full'] },  // open 可选，缺省用 auto 判定
  inline:  { type: 'boolean' },             // open 可选，默认 false；true 时把 brief 正文也放进返回值
  runId:   { type: 'string' },              // close 可选，缺省取最新一次
  report:  { type: 'string' },              // close 必填：外部回执（Markdown 或 JSON 均可）
}
```

`action='open'` 返回：`{ runId, dir, briefPath, promptPath, prompt, mode, targets, checklist, safety }`
`action='close'` 返回：`{ runId, status, summary, changed[], commands[], screenshots[], verification, docsHint[], openIssues[], nextStep }`

### 2.2 落盘格式

```text
<workspaceRoot>/.kirara-dev/handoff/<runId>/
├── brief.md          # 人读的交接包
├── brief.json        # 机读的同一份
├── prompt.md         # 可直接粘贴给外部模型的那段话（= brief 的浓缩 + 回执要求）
├── shots/            # 外部模型的截图写这里（双方都能看到）
├── report.md         # close 时写入（原文）
├── report.json       # close 时写入（解析/校验后的结构）
└── README.txt        # 一行说明：这是 DSH 与外部模型之间的交接目录
```

`runId` 形如 `KH-20261127-1807`（本地时间，不重复即可）。`workspaceRoot` 复用现有 `resolveRoot(config)`。
**不要**改用户仓库的 `.gitignore`（有副作用），只在目录里放 README.txt。

### 2.3 `brief.md` 必须包含的 9 节

每节都要有内容，不允许只留标题。数据来源已给出，直接复用现有函数，不要重新实现检索。

| # | 章节 | 内容要求 | 来源 |
|---|---|---|---|
| 1 | 任务卡 | runId、生成时间、需求原文、mode、`reasons` | `routeRequest()` |
| 2 | 你的边界 | 可做：改代码 / 跑构建 / 截图 / 用 MCP；不可做：改技术文档、发版、改插件 | 固定文案 + `SAFETY_RULES` |
| 3 | 涉及端 | key、标题、仓库目录、技术栈、构建命令、产物路径 | `findProject` / `buildLineFor` |
| 4 | 必读事实 | 该端 `constraints` 全量；iOS 相关时挑 3 条 `pitfalls` | `PROJECTS[].constraints` / `.ios.pitfalls` |
| 5 | 代码定位线索 | 建议先读的文档清单（≤4 篇/端） | `docsForProject()` |
| 6 | 文档片段 | 按需求关键词检索出的命中行（≤5 条，每条 ≤180 字符，带 文件:行号） | `searchDocScopes()` |
| 7 | 验收标准 | 构建命令 + 期望；UI 改动时的视觉环要求（截哪些状态）；行为验收项 | 由 mode / uiChange 推导 |
| 8 | MCP 用法 | 按端给：浏览器 / Android(adb) / iOS(simctl+Xcode MCP) / 桌面(Avalonia MCP)；没有就写"不要假装" | `discoverUiMcp()` 仅供参考，**不要**在 brief 里写死工具名 |
| 9 | 回执格式 | 2.4 的 JSON 契约 + "截图写到 shots/" | 固定文案 |

### 2.4 `report` 契约（close 时必须校验）

外部模型回传 JSON，允许两种形态：整段就是 JSON，或包在 json 代码围栏里。字段：

```json
{
  "runId": "KH-20261127-1807",
  "status": "done | partial | blocked",
  "summary": "一句话说清做了什么",
  "changed": [{ "file": "Kirara_Media/app/src/.../SettingsScreen.kt", "why": "..." }],
  "commands": [{ "cmd": "gradlew assembleDebug", "exit": 0, "note": "48s" }],
  "screenshots": [{ "path": "shots/shot-01.png", "state": "设置页-深色", "note": "..." }],
  "verification": {
    "build": "ok | failed | skipped",
    "uiLoop": "closed | open | n/a",
    "acceptance": [{ "item": "...", "result": "pass | fail", "evidence": "..." }]
  },
  "docsHint": ["SettingsScreen 的默认值变了，需更新 11.2 小节"],
  "openIssues": [],
  "blockedBy": null
}
```

校验规则：
- 缺 `status` / `summary` / `changed` 任一 → 返回 `ok:false` + 明确缺哪项，**不要**写 report.json；
- `screenshots[].path` 要相对 `shots/` 解析并 stat，不存在的标出来（不要静默丢）；
- `changed[].file` 原样保留，供下一步 `kirara_docsync({ changes })` 用。

### 2.5 提示词常量：新建 `lib/prompts.js`

纯函数、无 IO、不依赖 cordis，便于单测。至少导出：

- `EXECUTOR_ROLE`：外部实现者的角色与边界（中文）
- `briefMarkdown(ctx)`：拼 2.3 的 9 节
- `handoffPrompt(ctx)`：拼 `prompt.md`（可粘贴版，约 800–1200 字，包含"读 brief.md → 干活 → 按模板回传"）
- `REPORT_SPEC`：2.4 的 JSON 契约文本
- `CLOSE_PROMPT`：DSH 侧收到回执后的一句话指引（给 `nextStep` 用）

### 2.6 配置项（加进 `Config`，全部有默认值）

| 键 | 默认 | 说明 |
|---|---|---|
| `handoffDir` | `''` | 空 = `<workspaceRoot>/.kirara-dev/handoff` |
| `handoffBudgetChars` | `6000` | `inline:true` 时 brief 正文的字符上限 |
| `handoffDocHits` | `5` | brief 第 6 节最多几条命中 |
| `handoffDocLineChars` | `180` | 每条命中行的字符上限 |

### 2.7 预算与返回值铁律（最容易踩死的地方）

- 工具名 / `description` / `parameters` **必须是启动即固定的字面量**：不许含时间戳、路径、环境探测结果。
- `action='open'` 且 `inline=false` 时，返回值只放路径与提示，必须 ≤ 2400 字符；`inline=true` 走 `handoffBudgetChars`。
- 可选键一律**条件展开**，任何自有可枚举键为 `undefined` 会让宿主拒收整次调用（`host-dispatch` 会拦）。
- `cache-budget.mjs` 的 `BUDGET.toolSchemaBytes` 上限 12000：删掉 `kirara_route` 后应腾出约 700–900 字节，新增的 `kirara_handoff` 描述要压在这个额度里。**先跑夹具再定文案**，别写完才发现超。

### 2.8 安全

- brief 里必须原样带上 `SAFETY_RULES`（尤其"禁止批量杀 dotnet.exe""禁止 build-server shutdown"）。
- `report` 是**外部输入**：只做结构校验与落盘，**绝不**把里面的字符串当命令执行。
- 落盘路径要 resolve 后确认在 `handoffDir` 之内（防 `../../` 穿越）。

### 2.9 与现有工具的关系

- `close` 返回的 `changed[]` 直接喂 `kirara_docsync({ feature, changes })`；
- `close` 返回的 `nextStep` 要写清："先 `kirara_docsync` 定文档，再写，最后 `kirara_summary`"；
- **不新增**任何"外部模型管理"工具，不做轮询、不做网络请求。

## 3. 新夹具 `scripts/handoff-test.mjs`（必须写）

假 `ctx.tools`（参考 `selftest.mjs` 的写法），临时 workspaceRoot：

1. `open` 写出 5 个文件，`brief.md` 含 9 个章节标题、含构建命令、含 `SAFETY_RULES` 关键词；
2. `open inline:true` 返回值 ≤ `handoffBudgetChars`，且不带 `undefined`；
3. `close` 吃两种形态：纯 JSON / json 围栏里的 JSON；
4. `close` 缺 `status` → `ok:false` 且不写 report.json；
5. `close` 的 `screenshots` 指向不存在文件 → 结果里明确列出，不崩；
6. 路径穿越（`runId: '../../x'`）被拒；
7. 连续两次 `open` 的 runId 不同、目录互不覆盖。

跑法：`& $node --no-warnings scripts/handoff-test.mjs`。

## 4. 文档与版本

- `README.md` 增一节「与外部强模型交接」：一句话原理 + 一次完整交互示例（open → 外部模型 → close → docsync → summary）。
- 新文件 `docs/handoff.md`：流程图（mermaid）、brief 九节说明、report 契约、失败处理（外部模型只回了一半怎么办）。
- `docs/architecture.md` 增一段：handoff 在整体链路里的位置。
- `package.json` 版本 → `0.4.0`。
- **不要**自动 `git commit` / `git push`（除非用户明确要求）；留在工作区。

## 5. 验收清单（逐条跑，把输出贴进回执）

```powershell
$env:DSH_PROFILE = 'desktop-017'
$node = $env:DSH_NODE_EXECUTABLE
& $node --no-warnings scripts/handoff-test.mjs      # 新夹具
& $node --no-warnings scripts/selftest.mjs
& $node --no-warnings scripts/doc-layer-test.mjs
& $node --no-warnings scripts/cache-budget.mjs       # 必须绿：schema ≤ 12000
& $node --no-warnings scripts/host-dispatch.mjs --host (Join-Path $env:DSH_INSTALL_DIR 'node_modules')
& $node scripts/deploy.mjs --check
```

另做一次人工冒烟：在本机 DSH 里新开一个会话，让模型调 `kirara_handoff({action:'open', request:'设置页加暗色开关'})`，确认文件生成、返回值不超预算。

## 6. 交付回执（你必须这样回复我）

```text
1) 改了什么：文件清单 + 每个文件一句话
2) 工具面：现在几个工具，schema 字节数（夹具报的数）
3) 验收：六条命令的通过/失败，失败项贴前 20 行
4) 未做/风险：明确列出（例如"brief 第 8 节 MCP 说明目前是静态文案"）
5) 下一步建议：部署 + 重启需要做吗
```

## 7. 禁止事项

- 不要改其余 9 个 `kirara_*` 工具的语义（只在 `kirara_start` 上加 `detail` 参数）。
- 不要引入第三方依赖（插件零依赖是硬约束，解包器都是手写的）。
- 不要在任何工具描述里写时间戳、绝对路径、运行期探测结果。
- 不要为了让夹具变绿而放宽 `BUDGET` 基线（除非同时说明理由并同步文档）。
- 不要把外部回执里的字符串拼进命令行执行。
