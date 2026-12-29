# dsh-plugin-kirara-dev

> **通用跨 Agent 开发协作插件** —— 安装在 **DeepSeek Harness (DSH)** 中，通过 **MCP**、**Skills** 与本地 **CLI** 串联 Codex、Antigravity 及其他外部 Agent，统一编排规划、编码、构建、视觉验收、文档同步与发布门禁。

项目表不写死在代码里：工作区根放一份 `devloop.yml`，即成为项目、构建命令、平台矩阵、路由信号、文档规则、验证清单与发布流程的**唯一真值**；没有该文件时回落到内置的 Kirara 三端预设。接新项目只写 YAML，零代码改动。

- **DSH 原生插件**：12 个工具（canonical Schema `7619 / 12000` 字节，严控前缀缓存）
- **stdio MCP Server**：15 个零依赖直调与控制工具（`kirara_release` 仅限 DSH 侧保留）
- **配套 Skills**：4 个（Antigravity 全量；Codex 安装 `kirara-plan` / `kirara-review`）
- **通用 CLI**：`kirara-plan`（支持 `--json` / `--watch`，不绑定特定模型客户端）
- **双平台协同**：Windows (`win32`) / macOS (`darwin`)

---

## 四种协作方案

| 方案 | 主控方 | 执行方 | 入口 | 典型场景 |
| --- | --- | --- | --- | --- |
| **A** | DSH | 外部 Agent | `kirara_handoff` / `/kirara-pickup` | DSH 拆分需求并落盘交接包，外部 Agent 接单实现并提交回执 |
| **C1** | 外部 Agent | MCP 直调 | `kirara_profile` / `docs` / `start` / `build` / `docsync` / `release_notes` | 外部 Agent 直接复用工作区工具链 |
| **C2** | 外部 Agent | 无头 DSH | `kirara_delegate_dsh` / `/kirara-dsh` | 受控委派只读审查（`headless-ro`）或批量文档同步（`headless-docs`） |
| **D** | 外部 Plan Agent | 桌面或无头 DSH | `kirara_plan_*` / `kirara-plan` / `$kirara-plan` / `$kirara-review` | 计划预览、摘要确认派发、依赖调度、独立验收与 P0–P3 多轮修复 |

> 方案 A 与方案 D 分工相反：A 由外部模型实现，D 由外部高推理模型规划与验收、DSH 负责编码与验证。

---

## 核心能力

- **声明式工作区合同（`devloop.yml`）**：改完即生效（按 mtime + size 缓存，无需重启）；配置有误时每个工具均带文件名与逐条原因报错，`npm run doctor` 第 0 项同步报红。
- **路由与分章检索**：`kirara_start` 自动判定 `docs`（纯文档免构建）/ `small` / `full` 路线；`kirara_docs` 提供 `map` / `search` / `section` 按章按需读取，避免大文档撑爆上下文。
- **跨平台构建与视觉闭环**：按 `devloop.yml` 执行真实构建并自动跳过当前系统不支持的目标（`skipped_unsupported_platform`）；`kirara_ui` 与 `kirara_verify` 联动设备 MCP（或 `simctl` / `adb` 兜底截图）执行「截图 → P0/P1 清单 → 重截复核」。
- **文档同步与发布门禁**：`kirara_docsync` 输出章节修改位置、`frontmatter.files` 补全与变更记录计划；`kirara_release_notes` 按提交分桶提取素材；`kirara_release` 统一 `_v<版本>` 命名、生成 `sha256sum` 校验文件并检查 README 更新门禁。
- **计划驱动闭环（Scheme D）**：完整保留原始 Markdown（含 Codex `<proposed_plan>`）与结构化 `plan.json`，强制校验任务依赖、路径安全与回执证据；支持无头 Worker（`headless-dev`）与桌面接力双模式，历史轮次不可覆盖，修复轮次须经用户确认后方可派发。

---

## 前置条件

| 组件 | 要求 |
| --- | --- |
| **Node.js** | `>= 20` |
| **DSH** | `^0.3.0-rc.5`（宿主提供 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`，已标为可选 peer） |
| **各端编译工具链** | 仅在执行对应目标构建 / 打包时需要；只做规划、检索、文档同步与交接无需安装 |

> 从 DSH `0.2.x` 升级到 `0.3.0-rc.5` 或升级至 `v0.7.0` 时，必须重新安装插件、执行 `setup`、重载 MCP 客户端并完全重启 DSH。

---

## 安装与配置

### 1. 在 DSH 中安装插件

在 DSH 侧栏 **插件 → 添加插件** 中填入（或使用 `dsh plugin --profile <profile> add <spec>`）：

- 固定版本：`git+https://github.com/akeno6388/dsh-plugin-kirara-dev.git#<commit-sha>`
- 跟随 `main`：`git+https://github.com/akeno6388/dsh-plugin-kirara-dev.git#main`
- 本地开发挂载：`file:<仓库绝对路径>` 或 `link:<仓库绝对路径>`

启用后**完全重启 DSH**。如需显式指定工作区根，在所用 Profile 的 `cordis.patch.yml` 中覆盖（整行替换）：

```yaml
- id: kirara-dev
  config:
    workspaceRoot: '/path/to/your/workspace'
```

### 2. 部署 MCP、Skills 与无头 Profiles

```bash
npm run setup -- --client antigravity   # 默认：配置 Antigravity MCP + 4 个 Skills + 3 个无头 Profiles
npm run setup -- --client codex         # 安装 Codex Skills（$CODEX_HOME/skills 或 ~/.codex/skills）并复用/注册 MCP
npm run setup -- --client all           # 同时部署 Antigravity 与 Codex
npm run setup -- --client all --dry-run # 预览变更，不写文件
npm run doctor                          # 只读自检（合同 / 环境 / 工作区 / MCP 握手与版本 / Profiles 与凭据 / 写锁与未完成计划）
```

常用参数：`--workspace <dir>`、`--source-profile <name>`、`--dsh-home <dir>`、`--node <path>`、`--strict`。

`setup` 会自动从本机桌面 Profile 继承非密钥模型路由（`llm-*` / `agent-default-model`）至三个无头 Profile（不写入明文密钥）。无头执行凭据可通过以下任一方式提供：
1. 写入 `$DSH_HOME/.credentials.yaml`（通过 DSH credentials 服务）。
2. 配置在 MCP 客户端环境变量（如 `mcp_config.json` 中 `mcpServers.kirara-dev.env`）里透传。

> 建议将 `.kirara-dev/` 与 `.kirara-workspace.json` 加入 `.gitignore`。

---

## 工具、Skills 与 Profile 一览

### DSH 原生工具（12 个）

| 阶段 | 工具 | 职责 |
| --- | --- | --- |
| 路由与画像 | `kirara_start` | 入口路由（`docs` / `small` / `full`），支持 `detail=route` 与 `handoff=true` |
| | `kirara_profile` | 返回项目表（标注 `devloop.yml` 或预设）、构建命令、硬约束与文档死链自检 |
| 文档检索 | `kirara_docs` | 分章检索：`map`（目录与审计）/ `search`（加权关键词）/ `section`（单节精读） |
| 构建与视觉 | `kirara_build` | 执行项目声明的构建命令并返回退出码、耗时、错误摘要与有界日志尾部 |
| | `kirara_ui` | 实时视觉环：`plan` → `shot` → `review` → `status` |
| | `kirara_verify` | 分步真机验收清单；传截图与 `purpose=ui-design` 时产出 P0/P1 设计复核协议 |
| 文档与收尾 | `kirara_docsync` | 判定改动类型并生成章节修改与变更记录插入计划 |
| | `kirara_summary` | 汇总改动、构建、验证、文档同步与遗留风险 |
| 发布流水线 | `kirara_release_notes` | 提取上个 tag 至 `HEAD` 的提交并分桶（只读） |
| | `kirara_release` | 执行打包脚本 / 镜像导出、`_v<版本>` 命名、`sha256sum` 与 README 门禁（`dryRun` 可预览） |
| 跨模型交接 | `kirara_handoff` | 方案 A：`action=open` 生成交接包，`action=close` 校验回执并支持 `stat` / `rerun` |
| 计划驱动执行 | `kirara_plan` | 方案 D：`pickup` / `status` / `next` / `report` / `finish` / `pause` / `resume`（配合 `todo_write` 同步待办） |

### MCP 工具（15 个）

- **C1 直调（6）**：`kirara_profile`、`kirara_docs`、`kirara_start`、`kirara_build`、`kirara_docsync`、`kirara_release_notes`
- **方案 A 交接（3）**：`kirara_handoff_pickup`、`kirara_handoff_submit_receipt`、`kirara_handoff_status`
- **方案 C2 委派（1）**：`kirara_delegate_dsh`（白名单仅允许 `headless-ro` / `headless-docs`）
- **方案 D 计划驱动（5）**：`kirara_plan_submit`、`kirara_plan_dispatch`、`kirara_plan_status`、`kirara_plan_review`、`kirara_plan_control`

### Skills（4 个）

| Skill | 适用端 | 用途 |
| --- | --- | --- |
| `kirara-plan` | Codex / Antigravity | 生成 Markdown 计划与结构化任务、预览校验、确认派发（兼容 Codex Plan Mode） |
| `kirara-review` | Codex / Antigravity | 对照实际 diff 与证据独立验收，输出 P0–P3 修复表（用户确认前禁派发） |
| `kirara-pickup` | Antigravity | 接取方案 A `status=open` 交接单并提交 `receipt.json` |
| `kirara-dsh` | Antigravity | 按方案 C2 委派无头只读审查或批量文档同步 |

### 无头 DSH Profiles（3 个）

| Profile | 权限 | 用途 |
| --- | --- | --- |
| `headless-ro` | `read-only` | 只读代码审查与排查（不受写锁阻塞） |
| `headless-docs` | `workspace-write` | 批量文档同步（仅限 `kirara_delegate_dsh`） |
| `headless-dev` | `workspace-write` | 已确认 Scheme D 计划执行（仅限 `kirara_plan_dispatch`） |

### 通用 CLI（`kirara-plan`）

```bash
kirara-plan preview  --file plan.json --markdown plan.md --json
kirara-plan submit   --file plan.json --markdown plan.md --json
kirara-plan dispatch <planId> --mode headless|desktop --digest <digest>
kirara-plan status   [planId] --detail summary|progress|receipt|review|history|plan [--watch]
kirara-plan review   <planId> --file review.json [--archive]
kirara-plan confirm  <planId> --priorities P0,P1   # 或 --findings F01,F02
kirara-plan archive  <planId>
kirara-plan pause|resume|unblock|cancel|recover <planId> [--reason "..."]
```

---

## 典型协作流

### 方案 D：外部规划 + 无头 / 桌面 DSH

```text
Plan Agent ($kirara-plan)
  ├─ kirara_plan_submit(preview=true)            # 校验并预览摘要、依赖与 scope
  ├─ kirara_plan_submit(preview=false)           # 落盘 KP-YYYYMMDD-NNN 草稿，返回 digest
  └─ kirara_plan_dispatch(mode, expectedDigest)  # desktop 等待接单；headless 启动独立 Worker
DSH (桌面接单 / headless-dev)
  └─ kirara_plan(pickup → next → report → … → finish)  # 落盘 receipt.json/md 与 baseline-diff.json
Plan Agent ($kirara-review)
  ├─ 对照实际 diff / 测试 / 截图独立复核
  ├─ 通过 → kirara_plan_review(verdict="accepted", archive=true) → final.md
  └─ 未通过 → changes_requested (P0–P3) → 等待用户确认 → confirm_repair → dispatch(round=2)
```

### 方案 A：DSH 主控 → 外部 Agent

```text
DSH: kirara_handoff(action="open") → .kirara-dev/handoff/<runId>/
外部 Agent (/kirara-pickup): kirara_handoff_pickup → 开发构建 → kirara_handoff_submit_receipt
DSH: kirara_handoff(action="close", verifyBuild="rerun") → kirara_docsync → kirara_summary
```

### 方案 C2：外部 Agent → 无头 DSH

```text
外部 Agent (/kirara-dsh): kirara_delegate_dsh(profile="headless-ro" | "headless-docs", task="...")
```

---

## 并发、安全与边界

- **共享单写者锁（`.kirara-dev/locks/writer.lock`）**：Scheme A `open`、C2 `headless-docs` 与 Scheme D 可写阶段跨进程互斥；`headless-ro` 与状态查询不受阻塞。禁止仅凭超时抢占存活 PID 的锁，仅确认同主机进程退出后可恢复。
- **执行期防护**：`KIRARA_PLAN_ID` 会话内通过 `tools/pre-execute` 拦截递归委派、重新外协、发布与绕过验收操作；`headless-dev` 独立于 `kirara_delegate_dsh` 白名单。
- **隐私与回滚边界**：无头 NDJSON 日志丢弃 `thinking` 推理内容并脱敏常见密钥格式；`cancel` 仅停止后续执行，不自动回滚工作区；不自动执行 `git commit / push / tag`、发布、数据库迁移或系统工具链安装。
- **范围审计说明**：工作区级 `workspace-write` 沙箱无法在操作系统层阻止任意 shell 写入任务 `scope` 以外的子目录，插件通过执行前后 `baseline.json` / `baseline-diff.json` 暴露越界改动。

---

## 用 `devloop.yml` 接入任意项目

工作区根放置 `devloop.yml`（`version: 1`），即可替换内置 Kirara 预设（完整样例见 [`docs/examples/devloop.yml`](docs/examples/devloop.yml)）：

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

未登记在 `devloop.yml` 的工作区内仓库，也可在 Scheme D 计划中直接使用 `{ "path": "<相对路径>" }`。

---

## 关键配置项（`cordis.patch.yml`）

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `''` | 工作区根（留空按 5 级规则探测） |
| `buildTimeoutMs` | `1200000` | 单次构建超时（ms） |
| `buildLogTailLines` / `buildBudgetChars` | `25` / `5000` | 构建日志回传行数与字符硬预算 |
| `docsBudgetChars` / `textBudgetChars` | `4000` / `2400` | 文档检索与叙述型工具字符硬预算 |
| `releaseOutputDir` | `''` | 发布产物目录（留空为系统桌面） |
| `uiLoopDir` | `''` | `kirara_ui` 证据目录 |
| `uiMcpServer` / `Command` / `Args` | `''` | 可选：由插件代为注册的设备控制 MCP |
| `handoffDir` | `''` | Scheme A 交接目录（默认 `<workspaceRoot>/.kirara-dev/handoff`） |
| `plansDir` | `''` | Scheme D 计划目录（默认 `<workspaceRoot>/.kirara-dev/plans`） |
| `locksDir` | `''` | 共享写锁目录（默认 `<workspaceRoot>/.kirara-dev/locks`） |

---

## 自更新、维护与回归测试

- **插件内热更新边界**：DSH 插件详情页的「同步更新」仅覆盖 `lib/`、`core/`、`locale/`（见 `lib/update.js` 的 `SYNCED_DIRS`）。涉及 `package.json`、`mcp/`、`bin/`、`profiles/`、`skills/` 的升级必须重新安装插件（本地开发挂载用 `node scripts/deploy.mjs`）、执行 `npm run setup`、重载 MCP 客户端并完全重启 DSH。
- **回归命令**：
  ```bash
  npm test                                  # 单元测试与 Scheme D 集成测试
  npm run fixtures                          # 全部单测 + handoff/doc-layer/cache-budget/kernel-parity
  npm run doctor                            # 本机环境、MCP 握手、Profiles、写锁与未完成计划自检
  node scripts/host-dispatch.mjs --smoke --from source --host "<DSH宿主node_modules目录>"
  node scripts/contract-test.mjs --from source --host "<DSH宿主node_modules目录>"
  ```

---

## 延伸文档

- [计划驱动开发（Scheme D）](docs/plan-driven-development.md) —— 目录契约、MCP/CLI 接口、双模式实战与安全边界
- [外部强模型交接（Scheme A）](docs/handoff.md) —— `brief.md` 九节规范、回执契约与异常恢复
- [架构与项目画像](docs/architecture.md) —— 工具实现、`devloop.yml` 合同、分章文档层与缓存预算
- [`devloop.yml` 合同样例](docs/examples/devloop.yml) —— 可直接复制删改的四项目样例
- [分章文档写作规范](docs/doc-conventions.md) —— 编号、`frontmatter`、锚点与审计规则
- [自更新机制说明](docs/self-update.md) —— 热重载状态机与同步边界
- [DSH 插件契约](docs/plugin-contract.md) —— 加载规范与声明要求
- [本地开发指南](docs/local-development.md) —— Profile 挂载、部署脚本与真宿主自检
- [故障排查](docs/troubleshooting.md) —— 加载诊断与常见问题

---

## 许可

[MIT](LICENSE)
