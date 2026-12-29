# dsh-plugin-kirara-dev

> **Kirara 多端开发流程编排插件** —— 为 `Kirara_Server_Studio`（Desktop）、`Kirara_Server-API`（API）、`Kirara_Media`（Android / iOS）提供标准化的开发、构建、UI 视觉验证、文档同步、跨模型交接与打包发布工具链。

项目表不写死在代码里：工作区根放一份 `devloop.yml`，它就是**唯一真值**（项目、构建命令、平台矩阵、路由信号、文档规则、验证清单、发布流程都读它）；没有这份文件时回落到内置的 Kirara 三端预设。接新项目只写 YAML、零代码改动。

同时支持 **DeepSeek Harness (DSH) 插件**（12 个原生工具）、**MCP Server**（15 个直调与控制工具 + 4 个 Skills）与通用 CLI（`kirara-plan`），并支持 Windows (`win32`) 与 macOS (`darwin`) 双平台协同。

---

## 核心特性

- **声明式项目表（`devloop.yml`）**：工作区根的 `devloop.yml` 决定一切项目事实，改完即生效（按 mtime 缓存，不需要重启）；写坏了每个工具都会带着文件名与逐条原因报错，`npm run doctor` 的第 0 项检查也会报红。
- **智能路由与分章检索**：`kirara_start` 自动判定 `docs`（纯文档免构建）/ `small` / `full` 路线；`kirara_docs` 支持 `map` / `search` / `section` 三模式按章按需读取，避免数百 KB 的技术文档撑爆上下文。
- **三端确定性构建**：固化 Desktop（WinUI 3 / .NET 10）、API（.NET 10）、Media（KMP Android + iOS）的实测可用构建命令，自动识别当前操作系统并跳过不支持的目标（`skipped_unsupported_platform`）。
- **UI 实时视觉闭环**：`kirara_ui` 与 `kirara_verify` 联动 Xcode / Android MCP（或 `simctl` / `adb` 兜底截图），强制执行「截图 → P0/P1 修改清单 → 重截复核」闭环。
- **双向跨端协作与计划驱动闭环（DSH ↔ Codex / Antigravity）**：
  - **方案 A（DSH 主控 → 外部 Agent）**：通过文件契约（`brief.md` / `receipt.json`）与 `/kirara-pickup` 零粘贴交接开发任务。
  - **方案 C（外部 Agent 主控 → DSH）**：通过零依赖 stdio MCP 直调核心逻辑（C1），并可通过 `/kirara-dsh` 无头委派只读审查或批量文档同步（C2）。
  - **方案 D（外部 Plan Agent 主控 → 桌面或无头 DSH）**：通过 `$kirara-plan` / `$kirara-review`、5 个 `kirara_plan_*` MCP 工具、`kirara-plan` CLI 与原生 `kirara_plan` 工具，打通计划预览、确认派发、依赖调度、回执证据校验、独立验收与 P0–P3 多轮修复闭环（详见 [Plan-driven Development 文档](docs/plan-driven-development.md)）。
- **文档同步与发布门禁**：`kirara_docsync` 基于改动路径与语义自动规划章节更新与 `99-变更记录`；`kirara_release` 统一 `_v<版本>` 命名、生成 `sha256sum` 校验文件，并在 README 未更新时自动拦截。

---

## 前置条件

| 组件 | 用途 |
| --- | --- |
| **Node.js >= 20** | 运行 MCP Server、安装脚本与测试 |
| **DSH ^0.3.0-rc.5** | 桌面与无头插件宿主 |
| **Kirara 三端仓库** | 被编排的工作区（至少包含你需要开发的那一端）；也可以是任意仓库 + 工作区根的 `devloop.yml` |
| **.NET 10 SDK + WinUI 3** | 构建 `desktop`（仅 Windows）与 `api` |
| **JDK 17 + Android SDK** | 构建 `media` Android 端（`target=android`） |
| **macOS + Xcode (Apple Silicon)** | 构建 `media` iOS 端（`ios-framework` / `ios` 模拟器截图） |
| **Docker Desktop / Inno Setup 6** | 分别用于 `api` 镜像打包与 `desktop` 安装包发布 |

本版以 DSH `0.3.0-rc.5` 为测试基准，`engines.dsh` 为 `^0.3.0-rc.5`。宿主提供 DSH 工具服务和 Schemastery，清单将它们标为可选 peer 以避免 pnpm 重复安装。由 0.2 系列升级时，需要重新安装插件并完全重启宿主。插件面板的同步更新不会替换 `package.json`。

> **提示**：仅使用路由、文档检索、文档同步与跨端交接时，无需安装各端编译工具链。

---

## 安装与配置

### 方式一：Antigravity 一键配置（推荐）

在仓库根目录执行安装与自检脚本，自动完成 MCP 注册、Skills 部署与无头 Profile 初始化：

```bash
npm run setup    # 等价于 node bin/kirara-setup.js
npm run doctor   # 7 项只读自检（第 0 项查 devloop.yml 合同；含 MCP stdio 握手与凭据就绪度检查）
```

`setup` 会自动执行以下操作（写入前自动生成 `.bak` 备份）：
1. 合并注册 `kirara-dev` MCP Server 至 Antigravity `mcp_config.json`。
2. 复制 `kirara-pickup` 与 `kirara-dsh` Skills 至 Antigravity Skills 目录。
3. 写入 `~/.kirara-dev/config.json` 工作区路径指针。
4. 部署 `headless-ro` / `headless-docs` DSH Profile（自动从本机最新 `desktop-*` Profile 继承非密钥模型路由）。

常用参数：
- `--workspace <dir>`：显式指定工作区根（各项目仓库的父目录；默认自动探测）。
- `--source-profile <name>`：指定要继承模型路由的 DSH Profile 名称。
- `--dry-run`：仅预览变更，不写入文件。
- `--strict`：配合 `--doctor` 使用，缺失 DSH 或 Profile 时返回非零退出码。

> **建议**：将 `.kirara-dev/` 与 `.kirara-workspace.json` 加入工作区或全局 `.gitignore`，避免临时交接文件入库。

---

### 方式二：在 DSH（DeepSeek Harness）中安装

#### 1. 添加插件

在 DSH 侧栏 **插件 → 添加插件** 中粘贴以下任一地址（或使用 CLI：`dsh plugin --profile <profile> add <spec>`）：

- **固定版本（推荐，无需 git / SSH key）**：
  ```text
  git+https://github.com/akeno6388/dsh-plugin-kirara-dev.git#<40位-commit-sha>
  ```
- **跟随 `main` 分支**：
  ```text
  git+https://github.com/akeno6388/dsh-plugin-kirara-dev.git#main
  ```
  *若本机未配置 GitHub SSH key，需先将 ssh 重写为 https：*
  ```bash
  git config --global --add 'url.https://github.com/.insteadOf' 'git+ssh://git@github.com/'
  git config --global --add 'url.https://github.com/.insteadOf' 'ssh://git@github.com/'
  ```
- **本地开发挂载**：`file:<仓库绝对路径>` 或 `link:<仓库绝对路径>`。

#### 2. 启用并指向仓库

1. 在插件页启用插件后，**完全退出并重启 DSH**（`dsh.profile.bundles` 仅在启动时加载），随后**新建会话**生效。
2. 在所用 Profile 的 `cordis.patch.yml` 中显式指定工作区根（各项目仓库的**父目录**，防止桌面端默认 CWD 指向 profile 目录导致找不到仓库）：

```yaml
- id: kirara-dev
  config:
    workspaceRoot: 'D:\path\to\your\kirara-root'
```

3. 调用 `kirara_profile({})` 验证 `workspaceRoot` 与各端目录状态。

---

## 功能与工具一览

### DSH 插件工具（11 个）

| 阶段 | 工具 | 核心职责 |
| --- | --- | --- |
| **路由与画像** | `kirara_start` | 任务入口。判定 `docs` / `small` / `full` 模式与涉及端，输出文档线索、构建命令与执行路线；支持 `handoff=true` 走外协路线 |
| | `kirara_profile` | 返回工作区各项目的技术栈画像、构建命令、硬约束（并标明读的是 `devloop.yml` 还是内置预设），并自动执行文档路径死链自检 |
| **文档检索** | `kirara_docs` | 分章文档检索引擎：`mode=map`（目录与结构审计）、`mode=search`（加权关键词检索）、`mode=section`（按编号或锚点精读单节） |
| **构建与视觉** | `kirara_build` | 执行真实构建并返回退出码、耗时与错误摘要。`target` 的合法值由项目自己声明（内置预设里 `media` 是 `auto` / `android` / `ios-klib` / `ios-framework` / `ios`，其余项目只有 `auto` / `default`）；`kirara_start` 会列出多目标项目的目标名，未知目标报错并列出合法值 |
| | `kirara_ui` | 实时视觉迭代环：`plan`（探测可用 MCP/设备）→ `shot`（快速截图取证）→ `review`（记录/清空 P0/P1 问题）→ `status` |
| | `kirara_verify` | 生成分步真机验收清单；传入截图路径时生成 `acceptance` 或 `ui-design`（P0/P1 修改建议）视觉复核协议 |
| **文档与收尾** | `kirara_docsync` | 判定改动类型（`feature` / `fix` / `ui` / `docs` / `chore`），给出精确的章节修改位置、`frontmatter.files` 补全与 `99-变更记录` 插入计划 |
| | `kirara_summary` | 汇总本轮代码变更、构建结果、验证状态、已同步文档与遗留风险 |
| **发布流水线** | `kirara_release_notes` | 提取上个版本 tag 至 `HEAD` 的提交，按「新增功能 / 修复 / 内部整理 / 需人工判断」机械分桶并去重 |
| | `kirara_release` | 执行各端打包脚本或 Docker 导出，按 `_v<版本>` 规范命名至桌面并生成 `sha256sum` 校验文件（含 README 更新门禁，`dryRun` 可预览） |
| **跨模型交接** | `kirara_handoff` | `action=open` 生成九节交接包 `brief.md` 与 `prompt.md`；`action=close` 校验外部回执并可选执行 `stat` / `rerun` 构建复核 |
| **计划驱动执行（方案 D）** | `kirara_plan` | 桌面或无头 DSH 执行端：`pickup` / `status` / `next` / `report` / `finish` / `pause` / `resume`，配合 `todo_write` 同步任务进度 |

### MCP 工具（15 个）

`mcp/server.js` 通过 stdio 暴露以下工具（`kirara_release` 因具有不可逆发布副作用，仅在 DSH 侧保留）：

- **直调核心（C1）**：`kirara_profile`、`kirara_docs`、`kirara_start`、`kirara_build`、`kirara_docsync`、`kirara_release_notes`
- **方案 A 交接**：`kirara_handoff_pickup`、`kirara_handoff_submit_receipt`、`kirara_handoff_status`
- **方案 C2 委派**：`kirara_delegate_dsh`（通过 stdin 安全调用本地 `dsh --profile <headless-ro|headless-docs>`）
- **方案 D 计划驱动**：`kirara_plan_submit`、`kirara_plan_dispatch`、`kirara_plan_status`、`kirara_plan_review`、`kirara_plan_control`

另提供通用本地 CLI `kirara-plan`（支持 `--json` / `--watch`）以及 `--client codex|antigravity|all` 安装选项。

---

## 典型工作流

### 1. 日常开发闭环

```text
kirara_start({ request: '为设置页增加暗色模式开关' })
  ├─▶ kirara_docs({ mode: 'map', project: 'media' })          // 1. 查章节地图与相关规范
  ├─▶ [修改代码]
  ├─▶ kirara_build({ project: 'media', target: 'ios' })       // 2. 构建并产出模拟器截图
  ├─▶ kirara_ui({ action: 'shot' }) / kirara_verify(...)      // 3. 视觉复核与 P0/P1 迭代
  ├─▶ kirara_docsync({ feature: '...', changes: [...] })      // 4. 获取文档同步插入计划
  └─▶ kirara_summary({ feature: '...', mode: 'full', ... })   // 5. 生成收尾报告
```

> **纯文档模式（`mode=docs`）**：修改 `.md` 文档时自动跳过构建与真机验证步骤。

### 2. DSH ↔ Antigravity 双向协作

```text
【方案 A：DSH 主控 → Antigravity 开发】
DSH: kirara_handoff({ action: 'open', request: '...' })
  └─▶ 写入 .kirara-dev/handoff/<runId>/ (brief.md, meta.json, shots/)
Antigravity: 输入 /kirara-pickup
  └─▶ kirara_handoff_pickup → 开发与构建 → kirara_handoff_submit_receipt (status: ready_to_close)
DSH: kirara_handoff({ action: 'close', verifyBuild: 'rerun' })
  └─▶ 校验回执并复跑构建 → 喂给 kirara_docsync 收尾

【方案 C2：Antigravity 主控 → 无头 DSH 委派】
Antigravity: 输入 /kirara-dsh
  └─▶ kirara_delegate_dsh({ profile: 'headless-ro' | 'headless-docs', task: '...' })
```

#### Antigravity 接入提示词模板（两种常用分工）

无需修改插件代码，直接通过提示词与 `mode` 参数即可灵活决定 Antigravity 的接入深度。

##### 方式一：思考 + 开发（DSH 负责前置、MCP 验收与文档收尾）

适合复杂逻辑、重构或跨端功能开发：将高推理密度的方案设计与核心编码交给 Antigravity，将前置查文档、运行态 MCP 视觉/功能验收与文档同步留在 DSH。

- **① DSH 前置开单**：
  > 【外协】需求：`<你的具体需求>`。  
  > **本轮分工**：由你先完成需求拆解和 `kirara_docs` 分章文档检索，但**不要改代码、不要跑构建**。请用 `kirara_handoff(action="open", mode="small")` 开单，并在交接要求中写明：外协方**仅负责方案分析、代码实现（及编译通过）**；**MCP 视觉/功能验收与文档同步全部留待回交后由 DSH 执行**。开单后立刻停止。

- **② Antigravity 接单（仅思考 + 开发）**：
  > `/kirara-pickup`  
  > 按活跃外协单执行，但**强制采用精简分工**：  
  > 1. 先基于交接单与相关源码做完整分析，确认方案无隐患后直接完成代码实现；  
  > 2. 仅调用 `kirara_build` 确认编译通过（若需跳过编译请在此处改为「跳过构建」）；  
  > 3. **严禁执行 UI/MCP 视觉验收与截图，也不要修改 `docs/` 文档**；  
  > 4. 调用 `kirara_handoff_submit_receipt` 提交回执（`visual: "n/a"`），在 `summary` 中列出 **DSH 侧需要用 MCP 重点验收的 2–3 个页面路径和交互点**。

- **③ DSH 接管 MCP 验收与收尾**：
  > 外协开发已完成，请按以下顺序接管验收与收尾：  
  > 1. 直接调用 `kirara_handoff(action="close", verifyBuild="rerun")` 自动读取 `receipt.json` 并复核构建与改动文件；  
  > 2. 根据回执里列出的验收点，调用当前已挂载的对应端 MCP（如 `xcode` / `playwright-mcp` / `uiinspect` 等）执行运行态功能与视觉验收；若发现问题先回报我，不要强行闭环；  
  > 3. 验收通过后，将改动文件列表喂给 `kirara_docsync` 完成技术栈文档与 `99-变更记录.md` 同步，最后输出 `kirara_summary`。

##### 方式二：思考 + 开发 + 视觉验收并继续优化（全闭环外协）

适合 UI 复杂度高、需要 Antigravity 边看真机/模拟器截图边多轮微调样式与交互的页面；DSH 仅负责前置拆解与最终复核收尾。

- **① DSH 前置开单**：
  > 【外协】需求：`<你的具体需求>`。  
  > 请先完成需求拆解和 `kirara_docs` 分章文档检索（不要改代码、不要跑构建），然后调用 `kirara_handoff(action="open", mode="full")` 开单，要求外协方完成**方案设计、代码实现、真实构建，以及 MCP 视觉验收与 P0/P1 持续优化闭环**。开单后立刻停止。

- **② Antigravity 接单（思考 + 开发 + 视觉闭环优化）**：
  > `/kirara-pickup`  
  > 按活跃外协单执行全闭环开发：  
  > 1. 先分析交接单与源码，制定实现方案并完成代码开发；  
  > 2. 调用 `kirara_build` 确保目标端构建通过；  
  > 3. 调用当前可用的设备/界面 MCP（如 `xcode` / `playwright-mcp` / `uiinspect` 等）运行并截图，按「截图审查 → 列出 P0/P1 视觉与交互问题 → 修改代码 → 重跑构建与重截复核」持续优化，直至无 P0/P1 问题，并将最终验收截图保存至交接目录的 `shots/` 下；  
  > 4. **不要修改 `docs/` 文档**，调用 `kirara_handoff_submit_receipt` 提交包含截图路径与优化摘要的结构化回执。

- **③ DSH 复核与文档收尾**：
  > 外协全闭环开发与视觉验收已完成。请直接调用 `kirara_handoff(action="close", verifyBuild="rerun")` 自动读取 `receipt.json`、校验 `shots/` 截图并复核构建；通过后将改动列表喂给 `kirara_docsync` 同步技术栈文档与 `99-变更记录.md`，最后输出 `kirara_summary`。

### 3. 版本发布流程

```text
1. kirara_release_notes({ project: 'media' })         // 拉取提交分桶，提取新功能写入 README
2. kirara_release({ project: 'media', dryRun: true }) // 检查版本号、工具链与 README 门禁
3. kirara_release({ project: 'media' })               // 打包 → 重命名 _v<版本> → 生成 .sha256 至桌面
```

---

## 跨平台构建矩阵

| 项目 / Target | Windows (`win32`) | macOS (`darwin`) | 说明 |
| --- | :---: | :---: | --- |
| `desktop` (WinUI 3 / .NET 10) | ✅ | ⏭️ 跳过 | 显式 `-p:Platform=x64` |
| `api` (.NET 10) | ✅ | ✅ | 构建 `Kirara_Server-API.Server.csproj` |
| `media:android` | ✅ | ✅ | 执行 `gradlew assembleDebug`（需 Android SDK） |
| `media:ios-klib` | ✅ | ✅ | 跨平台 KMP iOS klib 编译门禁 |
| `media:ios-framework` / `media:ios` | ⏭️ 跳过 | ✅ | 链接 framework / 运行 `iosApp/run-simulator.sh` 并截图 |

> 上表是**内置预设**的矩阵。工作区根有 `devloop.yml` 时，每个项目自己声明 `platforms`，整表替换它。

---

## 用 `devloop.yml` 接入新项目

工作区根放一份 `devloop.yml`（`version: 1`），它就是**唯一真值**：项目表、构建命令、平台矩阵、路由信号、文档同步规则、验证清单、发布流程全部读它；没有这份文件时才回落到内置的 Kirara 三端预设。

```yaml
version: 1
projects:
  my_app:
    dir: my_app
    title: My App
    build: { cmd: npm, args: [run, build] }
    platforms:
      default: { platforms: [darwin, linux, win32], label: Node 20 }
    route: { repo: 'my[_\s-]*app', signals: 'my_app|前端' }
    docs: [docs/guide.md]
```

- 必填只有 `dir` / `title` / `build` / `platforms`，其余按需写。完整字段、正则写法、占位符与校验规则见[架构文档](docs/architecture.md)；可直接复制的完整样例见 [`docs/examples/devloop.yml`](docs/examples/devloop.yml)。
- 单目标项目用 `default` 键；多目标项目给每个目标起名（`kirara_build` 的 `target` 就取这些名字），再用 `defaultTarget` 指定默认目标（可以按宿主平台分别给）。
- 有 `devloop.yml` 时内置预设**整表被遮蔽** —— 想继续编排 Kirara 三端，把它们也写进合同（样例文件就是这么一份）。
- 改完即生效（按 mtime + 文件大小缓存，不需要重启）。写坏了，每个工具都会带着文件名与逐条原因报错，`npm run doctor` 的第 0 项检查也会报红。
- 工具的 `project` / `target` 参数不再有 schema 枚举，合法值由合同决定；填错会在运行期报错并列出合法值。

---

## 配置项（`cordis.patch.yml`）

在 Profile 的 `cordis.patch.yml` 中按 `id: kirara-dev` 覆盖（**整行替换**，未列出的字段回落默认值）：

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `''` | 工作区根（各项目仓库的父目录；留空依次回退 `DSH_WORKSPACE`、CWD） |
| `buildTimeoutMs` | `1200000` | 单次构建超时（毫秒，默认 20 分钟） |
| `buildLogTailLines` | `25` | 构建日志回传尾部行数 |
| `buildBudgetChars` | `5000` | `kirara_build` 返回总字符预算（优先保留 `errors`） |
| `docsBudgetChars` | `4000` | `kirara_docs` 返回总字符预算（默认命中 12 行，每行 200 字符） |
| `textBudgetChars` | `2400` | 叙述型工具（`start` / `profile` / `verify` / `summary` / `handoff`）字符预算 |
| `releaseOutputDir` | `''` | 发布产物输出目录（留空则输出至系统桌面） |
| `uiLoopDir` | `''` | `kirara_ui` 截图与状态目录（默认 `<声明 uiLoop 的项目目录>/<uiLoop.dir>`；内置预设里是 `<Kirara_Media>/iosApp/.tmp/ui-loop`） |
| `uiMcpServer` / `Command` / `Args` | `''` | 可选：由插件代为注册的设备控制 MCP 配置 |
| `handoffDir` | `''` | 交接目录（默认 `<workspaceRoot>/.kirara-dev/handoff`） |

> 完整配置项（日志行宽、文档同步预算、自更新通道等）参见 `lib/impl.js` 与 `lib/index.js` 中的 `Config` 定义。

---

## 升级与维护

- **插件内热更新**：在 DSH 插件详情页点击 **「同步更新」** 即可从 GitHub 拉取最新提交并热重载（支持 **「回滚到上一版」**），无需重装或重启 DSH。
- **运行自检与测试**：
  ```bash
  npm test                     # 运行单元测试
  npm run doctor               # 检查 MCP、Skills 与工作区就绪状态
  node scripts/cache-budget.mjs # 校验工具 Schema 与前缀缓存预算
  ```

---

## 延伸文档

- [架构与项目画像](docs/architecture.md) —— 11 个工具的实现细节、`devloop.yml` 合同、分章文档层、路由信号与前缀缓存预算设计
- [`devloop.yml` 合同样例](docs/examples/devloop.yml) —— 四项目完整合同（desktop / api / media / server_app），可整份复制后按需删改
- [外部强模型交接](docs/handoff.md) —— `brief.md` 九节规范、回执契约与异常恢复机制
- [计划驱动开发（Scheme D）](docs/plan-driven-development.md) —— 外部规划 + 桌面/无头 DSH 执行、独立验收与 P0–P3 修复闭环
- [分章文档写作规范](docs/doc-conventions.md) —— 目录编号、`frontmatter`、锚点与结构审计规则
- [自更新机制说明](docs/self-update.md) —— 热重载状态机、产物存储与回滚边界
- [DSH 插件契约](docs/plugin-contract.md) —— DSH 插件加载规范与声明要求
- [本地开发指南](docs/local-development.md) —— Profile 挂载、`deploy.mjs` 部署脚本与真宿主派发自检
- [故障排查](docs/troubleshooting.md) —— 插件加载诊断与常见环境问题

---

## 许可

[MIT](LICENSE)