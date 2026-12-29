# Plan-driven Development（Scheme D）

> 外部高推理能力模型（Codex / Antigravity / 其他支持 MCP 或 CLI 的 Agent）负责需求分析、技术方案、任务拆解与独立验收；DeepSeek Harness（DSH）负责实际编码、构建、测试、UI 自验与计划指定的文档更新。

---

## 1. 协作方案总览

| 方案 | 主控方 | 执行方 | 典型用途 |
| --- | --- | --- | --- |
| A | DSH | 外部 Agent | 现有外协开发（`kirara_handoff` / `/kirara-pickup`） |
| C1 | 外部 Agent | Kirara MCP | 直接调用开发工具 |
| C2 | 外部 Agent | 无头 DSH | 只读审查（`headless-ro`）、文档同步（`headless-docs`） |
| **D** | **外部 Plan Agent** | **桌面或无头 DSH** | **计划驱动开发、独立验收与多轮修复闭环** |

---

## 2. 安装与自检

```bash
# Antigravity（默认）
npm run setup

# Codex（Skills 安装到 $CODEX_HOME/skills 或 ~/.codex/skills）
npm run setup -- --client codex

# 同时安装 Antigravity 与 Codex
npm run setup -- --client all

# 预览变更（不写入）
npm run setup -- --client all --dry-run

# 自检（含项目合同、15 个 MCP 工具握手、headless-dev profile、写锁与未完成计划）
npm run doctor
```

> 插件热更新仅同步 `lib/`、`core/`、`locale/`。升级到 `v0.7.0` 后必须重新运行 `setup`、重载 MCP 客户端并完全重启 DSH。

---

## 3. 目录与文件契约

```text
.kirara-dev/
├── handoff/                    # Scheme A
├── locks/
│   └── writer.lock             # A / C2 / D 共享跨进程写锁
└── plans/
    ├── latest.json             # 便捷定位指针
    └── KP-20261229-001/
        ├── meta.json           # 状态、轮次、摘要值、乐观锁版本号
        ├── plan.md             # 原始 Markdown 计划全文（支持 <proposed_plan>）
        ├── plan.json           # 结构化任务清单（schemaVersion: 1）
        ├── progress.json       # 可恢复执行进度
        ├── events.jsonl        # 仅追加生命周期事件
        ├── rounds/
        │   ├── 001/
        │   │   ├── tasks.json
        │   │   ├── baseline.json
        │   │   ├── baseline-diff.json
        │   │   ├── receipt.json
        │   │   ├── receipt.md
        │   │   ├── review.json
        │   │   ├── review.md
        │   │   ├── logs/
        │   │   └── shots/
        │   └── 002/
        │       ├── repair-plan.md
        │       ├── tasks.json
        │       └── ...
        └── final.md            # 验收归档报告
```

- 每轮回执、验收报告、任务清单和基线均独立落盘，历史轮次禁止覆盖。
- 长计划和证据文件支持分页读取（`detail: "plan" | "receipt" | "review" | "history"`, `offset`, `limit`）。
- 全部文本采用 UTF-8（无 BOM）、LF 换行和原子写入。

---

## 4. 接口一览

### MCP 控制工具（新增 5 个，共 15 个）

| 工具 | 用途 |
| --- | --- |
| `kirara_plan_submit` | 导入 Markdown + 结构化 JSON，支持 `preview=true` 校验预览或正式创建草稿 |
| `kirara_plan_dispatch` | 校验 `expectedDigest` 后派发至 `desktop` 或 `headless`（`headless-dev` Worker） |
| `kirara_plan_status` | 查询 `summary` / `progress` / `receipt` / `review` / `history` / `plan`，支持有限 `waitMs` |
| `kirara_plan_review` | 提交验收结论（`accepted` / `changes_requested` / `inconclusive`）、确认修复（`confirm_repair`）或归档（`archive`） |
| `kirara_plan_control` | `pause` / `resume` / `unblock` / `cancel` / `recover`（取消不回滚用户工作区） |

### DSH 原生工具（新增 1 个，共 12 个）

- `kirara_plan`：`action` 支持 `pickup` / `status` / `next` / `report` / `finish` / `pause` / `resume`。
- 通过精简既有工具描述，12 个工具的 canonical Schema 总字节保持在 12,000 上限以内（约 7.6 KB）。
- 执行协议与 `todo_write` 同步指令在 `pickup` 时按需返回。

### 通用 CLI（`kirara-plan`）

```bash
kirara-plan preview --file plan.json --markdown plan.md --json
kirara-plan submit  --file plan.json --markdown plan.md --json
kirara-plan dispatch KP-20261229-001 --mode headless --digest <digest>
kirara-plan status KP-20261229-001 --watch
kirara-plan review KP-20261229-001 --file review.json
kirara-plan confirm KP-20261229-001 --priorities P0,P1
kirara-plan dispatch KP-20261229-001 --round 2 --mode headless --digest <roundDigest>
kirara-plan archive KP-20261229-001
kirara-plan pause KP-20261229-001
kirara-plan resume KP-20261229-001
```

---

## 5. 双模式实战流程

### 场景 A：无头自动执行

1. Plan Agent 使用 `$kirara-plan` 生成计划并预览校验。
2. 用户确认后调用 `kirara_plan_submit(preview=false)` 与 `kirara_plan_dispatch(mode="headless", expectedDigest)`。
3. 独立 Node.js Worker 以 `dsh --profile headless-dev --permission-mode workspace-write --approval-policy never --json -` 启动执行。
4. Worker 仅记录脱敏后的运行状态事件（丢弃 `thinking` 推理内容）；正常退出但缺合法回执、异常退出或超时（默认 120 分钟）均转入 `paused`，绝不误标完成。
5. Plan Agent 使用 `$kirara-review` 独立验收，按 P0–P3 输出修复表并等待用户确认。
6. 用户确认范围后调用 `confirm_repair` 生成新轮次任务（如 `R02-F01`）与新的 `roundDigest`，重新派发直至通过归档。

### 场景 B：外部规划 + 桌面 DSH 接力

1. Plan Agent 调用 `kirara_plan_dispatch(mode="desktop", expectedDigest)`。
2. 用户在桌面 DSH 发送：「接取开发计划 KP-xxxx 并执行」（或唯一 `ready` 计划时说「接取最新开发计划并执行」）。
3. 桌面 DSH 调用 `kirara_plan(pickup → next → report → ... → finish)`，配合 `todo_write` 展示实时任务进度。
4. Plan Agent 使用 `$kirara-review` 读取实际 `git diff`、`baselineDiff`、日志与截图完成独立验收。

---

## 6. 并发与安全边界

- **共享单写者锁（`.kirara-dev/locks/writer.lock`）**：跨 Scheme A / C2 可写委派 / Scheme D 互斥；只读审查（`headless-ro`）与状态查询不受阻塞。
- **不抢占存活进程**：仅当确认持锁 PID 已在同主机退出后才允许自动/显式恢复锁。
- **Profile 隔离**：`headless-dev` 仅供 `kirara_plan_dispatch` 调用，`kirara_delegate_dsh` 白名单仍仅允许 `headless-ro` / `headless-docs`。
- **执行期防护**：在 `KIRARA_PLAN_ID` 会话内通过 `tools/pre-execute` 拦截递归委派、重新外协、发布与绕过验收操作。
- **范围检查说明**：工作区级 `workspace-write` 沙箱无法在操作系统层面保证任意 shell 命令只修改任务声明的子目录；插件通过任务 `scope` 校验与 `baseline-diff.json` 执行前后差异审计暴露越界修改。
- **不自动执行破坏性外部操作**：禁止自动 `git commit / push / tag`、发布、数据库迁移或安装系统工具链。
