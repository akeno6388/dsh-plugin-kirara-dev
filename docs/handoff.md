# 外部强模型交接（`kirara_handoff`）

分工开发时，同一条需求要在**两个不共享上下文的智能体**之间传两遍：

| 阶段 | 谁做 | 产出 |
| --- | --- | --- |
| 1 | DSH（本插件） | 需求**拆分**、路由判定、检索文档（知识库前置）、产出**交接包**（brief） |
| 2 / 3 | 外部强模型（有 MCP 的编码智能体） | **定位原因**、改代码、跑构建、用 MCP 实时视觉迭代、自验收、产出**回执**（report） |
| 4 | DSH（本插件） | 收回执、文档同步、发布、总结 |

靠聊天记录转述这件事有个必然的衰减：第二次转述和第一次不一样，而外部模型那边**没有任何办法
发现自己少读了一条约束**。所以 `kirara_handoff` 把交接的两端都落成文件，用路径而不是记忆传递。

> ⚠️ 交接交付的是**需求**，不是**结论**。DSH 侧不做代码探查、不做根因分析、不提供改法 ——
> 定位与方案是阶段 2/3 的活。这一条有运行时强制，见[切入点](#切入点交接发生在需求拆分之后)。

## 切入点：交接发生在需求拆分之后

初版（0.4.0–0.4.3）把交接当成「开发到一半可以转交」的动作，`kirara_start` 给出的流程里
根本没有它。后果是可复现的：模型照着内环流程先检索、再读源码、起模拟机定位根因，交接时
交付的已经是**结论**——外部模型只剩「照这份 spec 改代码」，退化成执行层。

一段实测会话（2026-11-28）的数字：`kirara_handoff(open)` 发生在**第 94 步**，
之前有 **73 次**探查调用（pwsh 47 / read_image 17 / read 12 / grep 4 / 模拟机点击 3 / write 3），
`request` 里直接写着「模拟机定位到三条根因」。同一条需求第二轮的 `open` 甚至发生在第 8 轮
第 31 步——前面的交付全是 DSH 自己的分析。

### 三处修正

1. **外协是一条路由信号，不是途中的动作。**
   `HANDOFF_SIGNALS`（外部模型 / 外协 / 交给外部 / 输出提示词 …）命中，或显式传
   `kirara_start(handoff: true)`，`kirara_start` 就**只回交接路线**：
   需求拆分 → 知识库前置 → `kirara_handoff(open)` → STOP → 收尾。
   内环那 8 步（改代码 / UI 内环 / 构建 / 实机验证）在这一分岔里**完全不出现**。

2. **交接窗口内禁止探查（硬拦截）。**
   从 `kirara_start(外协)` 到 `kirara_handoff(open)` 之间，DSH 只要碰过下面任何一类，
   `open` 直接拒绝并点名：

   | 类别 | 命中 |
   | --- | --- |
   | 构建与装包 | `kirara_build` |
   | 设备取证与截图 | `kirara_ui`、`mcp__android-mcp__*`、`mcp__playwright-mcp__*`、`avalonia_*` |
   | 读 / 检索源码 | `read`、`grep`、`glob`、`read_image` |
   | 任意 shell | `pwsh`、`bash` |

   观测走 DSH 的 `tools/result`（observe-only）：插件只记账，裁决发生在 `open`。
   `force: true` 可以放行，但越界事实会写进返回值 `openIssues` 与 brief 第 1 节，
   让外部模型知道「这份需求可能带着 DSH 的结论，请当假设复核」。

3. **open 成功即关闭窗口。**
   close 之后的收尾（`verifyBuild=rerun` 复跑构建、`kirara_verify` 实机清单、`kirara_release`）
   重新放行 —— 收尾本来就要用这些能力。

### 为什么不是只改提示词

因为试过了。0.4.3 的 brief/prompt 措辞本身没有教 DSH 去探查，但它也没有**禁止**，
而流程给了它一条顺路的走法。只改措辞时 `open` 仍在第 94 步。
所以这一条做成「登记表 + open 时拒绝」，措辞只负责解释，不负责执行。

```js
// 分岔：关键词命中即走交接路线
kirara_start({ request: '评论面板底板对不齐，本次交给外部模型' })
// → handoff=true，流程只剩 5 步，第 3 步就是 open

// 窗口内探查过 ⇒ 被拒
kirara_handoff({ action: 'open', request: '…' })
// → ok:false，「交接窗口内 DSH 已经做过具体探查：读/检索源码（read×1）；构建与装包（kirara_build×1）」

// 确实要先在 DSH 里复现时放行，越界事实进 brief
kirara_handoff({ action: 'open', request: '…', force: true })
```


## 流程图

```mermaid
flowchart TD
    A["用户: 一句话需求"] --> B["kirara_start<br/>定路线 + 外协判定（关键词 / handoff:true）"]
    B --> C{"外协？"}
    C -- "否" --> D["DSH 内环<br/>改代码 → kirara_build → kirara_ui → kirara_verify"]
    C -- "是" --> B2["需求拆分 + 知识库前置<br/>kirara_docs / kirara_profile<br/>⛔ 窗口内禁止探查"]
    B2 --> E["kirara_handoff(action=open)<br/>写 brief.md / brief.json / prompt.md + shots/"]

    E --> F["人把 prompt.md 交给外部模型<br/>（返回值里也带粘贴块）"]
    F --> G["外部模型: 读 brief.md → 改代码 →<br/>跑构建 → MCP 截图进 shots/ → 自验收"]
    G --> H["按 brief 第 9 节回执 JSON"]

    H --> I["kirara_handoff(action=close)"]
    I --> J{"校验 status / summary / changed"}
    J -- "缺项" --> K["ok=false + 缺哪项<br/>**不写** report.json"] --> G
    J -- "通过" --> L["写 report.md + report.json<br/>回 status / changed / screenshots / openIssues"]

    L --> M["kirara_docsync({ feature, changes })"]
    M --> N["按清单更新 docs/"]
    N --> O["kirara_summary 收尾<br/>（发布走 kirara_release_notes → kirara_release）"]
    D --> M
```

两条链在文档同步处合流：**谁改的代码不影响文档要不要同步**，但「改了哪些文件」只有回执能提供 ——
这也是 `close` 必须回出 `changed[]` 的原因。

## 交接目录

```text
<workspaceRoot>/.kirara-dev/handoff/<runId>/
├── brief.md      # 人读的交接包（九节）
├── brief.json    # 机读的同一份（targets / docHits / safety / checklist）
├── prompt.md     # 可直接粘贴给外部模型的那段话（约 900 字）
├── shots/        # 外部模型的截图（双方都能看到的唯一证据目录）
├── report.md     # close 时写入（回执原文，一字不改）
├── report.json   # close 时写入（解析 + 校验后的结构）
└── README.txt    # 一行说明：这是交接目录，别删
```

- `runId` 形如 `KH-20261127-1807`（本地时间）；同一分钟内连续 `open` 会补 `-2` / `-3`，
  **不覆盖**旧目录（`scripts/handoff-test.mjs` 有断言）。
- 根目录默认 `<workspaceRoot>/.kirara-dev/handoff`，可用 `handoffDir` 覆盖。
- 插件**不改**用户仓库的 `.gitignore`（那有副作用，而且会出现在别人的 diff 里）：
  需要忽略时由用户自己加，插件只在目录里放 `README.txt` 说明来历。

## brief 的九节

每节都必须是**有内容**的，不允许只留标题（夹具按「节与节之间的正文长度」断言）。

| # | 章节 | 写什么 | 数据来源 |
| --- | --- | --- | --- |
| 1 | 任务卡 | runId、生成时间、需求原文、**需求形态**（需求拆分 / DSH 未做探查）、mode 与判定依据、需人拍板的点、`force` 放行时的越界记录 | `resolveRoute()` + 交接窗口 |
| 2 | 你的边界 | 可做（改代码 / 跑构建 / 截图 / 用 MCP）；不可做（改技术文档 / 发版 / 改版本号 / 改插件 / 扩大范围）；`safetyRules` 原样 | 固定文案 + 项目表（`devloop.yml` 或内置预设）的 `safetyRules` |
| 3 | 涉及端 | key、标题、仓库目录、技术栈、构建命令、产物、iOS 版本锁 | `findProject` / `buildLineFor` |
| 4 | 必读事实 | 该端 `constraints` **全量**；iOS 相关时挑 3 条 `pitfalls`（按需求词命中排序） | 项目表的 `constraints` / `ios.pitfalls` |
| 5 | 代码定位线索 | 建议先读的文档（≤4 篇/端），并明说单篇最大 258 KB、按小节读；**外加**第 6 节命中章 `frontmatter.files` 展开出的源文件线索（≤6 条，仅真实存在的） | `docsForProject()` + `handoffCodeHints()` |
| 6 | 文档片段 | 按需求关键词检索出的命中行（≤5 条、每条 ≤180 字符、带 `文件:行号`） | `searchDocScopes()` |
| 7 | 验收标准 | 构建命令 + 期望 exit 0；UI 改动时的视觉环要求（截哪些状态）；行为验收项 | 由 `mode` / `uiChange` 推导 |
| 8 | MCP 用法 | 按端给：桌面（UI 自动化 MCP / pwsh+截图）、Android（adb）、iOS（Xcode MCP / simctl）、API（不需要截图）；末尾统一写「没有就写不可用，**不要假装**」 | 静态文案 |
| 9 | 回执格式 | 回执 JSON 契约 + 校验规则 + 「截图写进 `shots/`」 | `REPORT_SPEC` |

两条刻意的设计：

- **第 8 节不写具体工具名。** 那台机器上装了什么 MCP 是运行时事实，写死等于教外部模型调用一个
  可能不存在的工具（然后它会在回执里编造截图）。所以只描述**能力**（截图 / 点按 / UI 树）与兜底路径，
  再统一要求「没有就明说」。
- **第 6 节宁缺毋滥。** 命中的是**行**而不是整节；5 条就够定位，多给只会把 brief 撑大。

### 第 5 节的源码线索（0.4.1）

原来第 5 节只说「读哪一篇文档」，外部实现者拿着文档还得自己在仓库里翻目录。分章文档的
`frontmatter.files` 本来就是「这一章在讲哪些源文件」的稳定事实，所以直接抄进第 5 节：

```markdown
## 5. 代码定位线索（先读这几篇，不要整篇读大文档）
- media（`Kirara_Media`）: `app/docs/技术栈文档/09-设置与账号.md`
- 源码线索（第 6 节命中章的 frontmatter.files，已按仓库根校验存在）:
  - Kirara_Media/app/src/main/java/com/akeno/kirara/SettingsScreen.kt（来自 09 章的 files）
```

四条规则（都在 `handoffCodeHints()` 里）：

- 来源是**第 6 节命中行所属章**的 `frontmatter.files`（没命中就没有这一块，不猜路径）；
- 只列 `statSync` 为真的条目 —— **绝不出死链**（一条不存在的路径会让外部模型去改一个不存在的文件）；
- 去重、最多 6 条、整块 ≤450 字符（brief 的增长是硬预算，夹具按 500 字符断言）；
- 基准是**工作区根**（`<仓库目录>/<entry>`），与回执 `changed[]` 的写法一致。
  `{A,B}.kt` 这种花括号展开无法定位到具体文件，直接跳过；目录条目按目录存在性判断并保留尾斜杠。

## 回执契约

`close` 接受两种形态：整段就是 JSON，或包在 ` ```json ` 围栏里。

```json
{
  "runId": "KH-20261127-1807",
  "status": "done | partial | blocked",
  "summary": "一句话说清做了什么",
  "changed": [{ "file": "Kirara_Media/app/src/main/java/.../SettingsScreen.kt", "why": "为什么改" }],
  "commands": [{ "cmd": "gradlew assembleDebug", "exit": 0, "note": "48s" }],
  "screenshots": [{ "path": "shots/shot-01.png", "state": "设置页-深色", "note": "改后" }],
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

校验规则（`handoffCheckReport()`）：

| 规则 | 行为 |
| --- | --- |
| `status` 不在 `done` / `partial` / `blocked` | 拒收，`ok:false`，`missing` 里点名 |
| `summary` 为空 | 拒收 |
| `changed` 不是数组 | 拒收 |
| 拒收时 | **不写** `report.json`（半份结构写下去，下一步的文档同步会拿它当事实） |
| `changed[].file` | 原样保留（不改斜杠、不加前缀），直接作为 `close` 返回值的 `changed[]` 喂 `kirara_docsync` |
| `screenshots[].path` | 相对 `shots/` 解析并 `stat`；不存在的列进 `missingScreenshots`；越界标 `outside`（不 stat 到目录外） |
| `commands[].exit` | 只在真的是数字时保留（字符串 `"0"` 会让「退出码 0」看起来通过而实际没跑） |

`close` 的返回值里，`changed[]` 是**字符串数组**（文件路径），不是对象数组——
因为它的下一个消费者是 `kirara_docsync({ changes })`，那里要的就是路径。

## 投递形态：`executor`（`open`，0.4.1）

外部模型分两种，交接包得按能读到什么来投递：

| `executor` | `prompt.md` | 返回值 | 适用 |
| --- | --- | --- | --- |
| `file`（默认） | 给交接目录 + `brief.md` 的绝对路径，正文在文件里 | 路径 + 可粘贴的 prompt（≤2400） | 有文件系统的编码智能体（IDE / CLI） |
| `chat` | 顶部改成「以下是**完整 brief 正文**，直接读」，并写明「如内容被截断，请向用户索取 `brief.md` 全文」 | **brief 正文整段嵌入**（≤ `handoffBudgetChars`） | 纯聊天框里的模型，读不到任何本地文件 |

`chat` 等价于 `inline=true` 的预算形态，区别只在**措辞**：`inline` 是「让我在上下文里看一遍」，
`chat` 是「这就是投递物本身」—— 所以它额外带那句「截断就索取全文」，否则外部模型会以为
自己看到的是删节版而反复去找文件。

```js
kirara_handoff({ action: 'open', request: '设置页加暗色开关', executor: 'chat' })
```

## 回执校验：`verifyBuild`（`close`，0.4.1）

回执是**外部输入**，而「我改了 A.kt 且构建通过」在纯文本上永远成立。`verifyBuild` 让 DSH 侧
自己去看一眼，默认 `off`（与 0.4.0 完全一致）：

| 值 | 做什么 | 写进 `report.json` |
| --- | --- | --- |
| `off`（默认） | 只做结构校验（status / summary / changed） | —— |
| `stat` | 校验 `changed[].file` 与 `screenshots[].path` 是否真实存在（越界标 `outside`，不去 stat 目录外） | `verification.dshStat` |
| `rerun` | `stat` + 对 `changed[]` 涉及的端**真跑一次构建** | `verification.dshStat` + `verification.dshRerun` |

三条边界：

- `rerun` 复用 `runRealBuild()` —— 也就是 `kirara_build` 的唯一执行路径（target 归一、日志截断、
  错误提取都是同一份），**不递归调用工具注册表**，否则一次工具调用会变成两次；
- 选端只看 `changed[]` 落在哪个子项目目录下（`changeBelongsToProject`），不猜需求；路径没写成
  `<仓库目录>/…` 时复跑会明确告诉你「没落在任何一个子项目下」；
- **构建失败不让 `close` 失败**：回执照账，`ok` 仍然是 `true`，差异写进 `openIssues` 与 `nextStep`，
  `verification.dshRerunMismatch` 记明细。只在**真的矛盾**时算不一致（回执 `ok` 而复跑失败、
  回执 `failed` 而复跑通过）；回执写 `skipped` 只是「没跑过」，DSH 代跑一次不算矛盾。

`report.md` 永远是回执原文（一字不改）——`dshStat` / `dshRerun` 只进 `report.json`。

```js
kirara_handoff({ action: 'close', runId: 'KH-20261127-1807', report, verifyBuild: 'rerun' })
// → verification: {
//     dshStat: { changedMissing: [], screenshotsMissing: [] },
//     dshRerun: [{ project: 'media', ok: true, exitCode: 0, durationMs: 41200 }],
//     dshRerunMismatch: ['media 回执写 ok，DSH 复跑失败'],   // 只在矛盾时出现
//   }
```

## 画像的死链自检（`kirara_profile`，0.4.1）

项目表里 `docs[]` / `techDocs` 登记了、但磁盘上不存在的路径，会在画像末尾追加一行：

```text
⚠️ 失效文档路径（2）：media: app/docs/xxx.md、api: docs/yyy.md —— 请更新 devloop.yml
```

没有 `devloop.yml`（回落内置预设）时，末尾指向真正持有清单的地方：`—— 请更新 内置预设 core/presets/kirara.json`。

- **没有失效路径时不输出这一行**（零成本，正常情况下的返回值与 0.4.0 一致）；
- 目录形态（如 `docs/技术栈文档`）按**目录存在性**判断 —— 目录里的章节是自动发现的，
  展开后的某一章缺失不算死链；
- 为什么要有它：项目表里写错一条路径不会报错，只会让 `kirara_start` 把模型送去读一篇
  读不到的文件。这个错误在长周期里一定会出现（文档拆分/改名），而它自己不会喊。

## 失败处理：外部模型只回了一半怎么办

这是最常见的失败，而且**不能靠「再问它一次」解决**（那等于把同一个不确定性再赌一遍）。
按回执的形态分四种处理：

| 现象 | 判定 | 处理 |
| --- | --- | --- |
| 一整个糊在 Markdown 里、没有 JSON | 解析失败 | `close` 返回 `ok:false` + 「没有可解析的 JSON 对象」。把 brief 第 9 节的契约片段贴回去，让它**只补 JSON**，不要重做实现 |
| 有 JSON 但缺 `status` / `summary` / `changed` | 结构不合格 | `ok:false` + `missing` 点名。`report.json` 不会写，所以不会污染后续链路 |
| 结构齐但 `status: "partial"` | 合法的半成品 | 照收。`close` 会把 `openIssues` / `blockedBy` 带出来，`nextStep` 明说「别把半成品当完成」；文档同步只按**真实改动**走 |
| 结构齐但 `status: "blocked"` | 合法但没做完 | 照收。先处理 `blockedBy`（通常是缺设备 / 缺 MCP / 缺权限），决定是补环境重开一轮还是改由 DSH 内环做 |
| 声称 `done` 但截图不存在 | 证据不足 | 照收（不静默丢），`missingScreenshots` 列出缺的那几张，`nextStep` 明写「视觉证据不完整」。**不要**替它补一张图 |
| 声称 `done` 但改了哪些文件对不上 | 可疑 | `close({ verifyBuild: 'stat' })`：`report.json.verification.dshStat.changedMissing` 点名不存在的路径，差异进 `openIssues` |
| 声称 `verification.build: "ok"` 但怀疑没跑 | 可疑 | `close({ verifyBuild: 'rerun' })`：DSH 自己复跑一次，`dshRerun` 与 `dshRerunMismatch` 给结论；复跑失败不会让 close 失败 |

三种「必须重开一轮」的情况（不要在旧 run 上硬改）：

1. 需求本身变了（`mode` 或涉及端变了）⇒ 重新 `open`，拿新的 brief；
2. 外部模型改了 brief 之外的东西（越界改 `docs/`、改版本号）⇒ 回执保持原样，但 `openIssues` 里
   必须写清越界内容，由 DSH 侧决定是否回滚；
3. 交接目录被删了 ⇒ `close` 会明确报「run 目录不存在」，不要凭空造一份 report.json。

## 方案 A 零粘贴状态机（`latest.json` / `meta.json` / `receipt.json`）

除了兼容旧版手动粘贴 `report` 字符串的用法外，现在支持通过工作区交接目录（默认 `<workspaceRoot>/.kirara-dev/handoff/`，读侧兼容 `<workspaceRoot>/.kirara-handoff/`）下的状态机实现零粘贴接力：

1. **`open`**：`kirara_handoff(open)` 在写出 `brief.md` / `brief.json` / `prompt.md` / `README.txt` / `shots/` 的同时，原子写入 `<runId>/meta.json`（`status: "open"`、`openedOn`）并更新根目录 `latest.json`。
2. **`/kirara-pickup`**：Antigravity 通过 MCP 工具 `kirara_handoff_pickup` 读取当前 `status="open"` 的任务（若最新任务非 `open` 则拒绝接取，防止误读旧单）。
3. **提交回执**：Antigravity 完成修改与构建/截图后，调用 `kirara_handoff_submit_receipt`（或按 schema 直接原子写入 `<runId>/receipt.json` 并更新 `meta.json` / `latest.json`），将状态推进为 `ready_to_close`，并记录 `executedOn`（`win32` / `darwin`）与工作区 POSIX 相对路径。
4. **零粘贴 `close`**：DSH 调用 `kirara_handoff(close)` 且省略 `report` 参数时，自动读取 `<runId>/receipt.json` 进行校验与落盘，并将 `meta.json` 与 `latest.json` 状态推进为 `closed`（已关闭任务再次 `close` 会被拦截，除非显式传 `force: true`）。
5. **跨平台 `verifyBuild="rerun"`**：当回执改动涉及当前平台不支持构建的目标（例如在 macOS 上校验 Windows 侧 `desktop` 改动，或在 Windows 上校验 `ios`）时，`dshRerun` 记录 `status: "skipped_unsupported_platform"`，不误判为构建失败或回执不一致。

## 与既有链路的关系

- `kirara_start`：`kirara_route` 已并入它（`detail="route"`），两者与 `kirara_handoff(open)` 共用
  `resolveRoute()` —— **同一个需求在任何入口得到同一个 mode**，这是删掉 `kirara_route` 的真正理由
  （两个入口 = 两套判定 = 必然漂移）。
- `kirara_docsync({ feature, changes })`：`close` 回出的 `changed[]` 直接喂它；
  回执里的 `docsHint` 是一句「哪里要同步」的人话提示，**不是**文档改动本身。
- `kirara_summary`：`close` 的 `nextStep` 固定写成「先 docsync 定文档，再写，最后 summary」。
- `kirara_release` / `kirara_release_notes`：发版仍在 DSH 侧 —— 外部模型不碰版本号与产物。
- 不新增任何「外部模型管理」工具：没有轮询、没有网络请求、没有任务队列。
  文件在磁盘上，人和工具都能看，这就是全部机制。

## 预算与安全

- `open` 的返回值：`inline=false` 时只有路径 + 可粘贴的 prompt（**≤2400 字符**）；
  `inline=true` 或 `executor=chat` 时再加 brief 正文（**≤ `handoffBudgetChars`**，默认 6000，
  截断提示也计入预算）。
- 工具名 / `description` / `parameters` 是启动即固定的字面量：`runId`、时间、目录只出现在返回值里。
  `kirara_handoff` 占 889 字节常驻前缀，0.4.1 加 `executor` / `verifyBuild` 两个参数后是 **1169**
  （+280），0.5.0 压缩描述后实测是 **1258**（声明层那轮 `project` 去掉枚举后仍是 1258）；
  11 个工具合计 **11952 / 12000**，余量 48（见 README 与
  `scripts/cache-budget.mjs` 文件头）。`kirara_profile` 的 `docIssues` 在 output schema 里，
  不计入这份 parameters 预算。
- `report` 是**外部输入**：只做结构校验与落盘，里面的任何字符串都不会被拼进命令行执行。
  `verifyBuild=rerun` 的构建命令来自项目表（`devloop.yml` 或内置预设）的固定画像，**不是**回执里的 `commands[]`。
- 落盘路径 `resolve` 后必须仍在 `handoffDir` 之内；`runId` 用严格正则 + 二次校验，
  `../../x` 这种形态连目录都不会被创建。
