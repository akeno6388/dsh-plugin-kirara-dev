# Kirara 交接任务 · {{RUN_ID}}

> 把本文件整段粘贴给**外部实现者**（Claude Opus / GPT / Gemini 等更强模型，带 MCP 的编码智能体）。
> 花括号 {{...}} 是占位符，DSH 侧会替换成真实值；手工使用时按需填写或删掉。
> 本任务只做「改代码 + 跑构建 + 视觉迭代 + 自验收」。**文档同步、发版、总结由 DSH 完成，你不要做。**

---

## 0. 你是谁、边界在哪

你是**实现者**。你可以：

- 读仓库、改代码、跑构建、装/启应用、截图
- 使用 MCP（Playwright / Android / Xcode / Avalonia 等）做实时视觉迭代
- 跑测试、跑静态检查

你不可以：

- 改 `docs/` 下的技术文档、README、99 变更记录（DSH 负责，你改了会与它的计划冲突）
- 打包发版、动版本号、动签名文件
- 修改 DSH 插件本身
- 执行下面「安全红线」里禁止的进程操作

## 1. 任务

- **需求原文**：{{REQUEST}}
- **判定模式**：{{MODE}}（docs / small / full）
- **涉及端**：{{TARGETS}}
- **工作区根**：{{WORKSPACE_ROOT}}

{{REASONS}}

## 2. 项目事实（不要重新猜，以此为准）

### 构建

{{BUILD_LINES}}

### 约束与硬规则

{{CONSTRAINTS}}

### 安全红线（违反会破坏开发者的 IDE，必须遵守）

{{SAFETY_RULES}}

### 建议先读的文档

{{DOCS_TO_READ}}

### 相关文档片段（DSH 已检索，可直接引用）

{{DOC_EXCERPTS}}

## 3. 怎么做（顺序建议）

1. **定位**：先用 `grep/glob` 找到真正要改的文件；不要凭名字猜。把"要改的 3–6 个文件 + 每个文件为什么"写成一行清单。
2. **小步改**：一次只改一个可验证的点；每改完一处跑一次增量构建（别攒到最后）。
3. **能看就看**：界面/交互改动**必须**截图后自己看，再改，再看。判据见 §4。
4. **自验收**：对着 §4 的清单逐条给证据；给不出证据的条目写"未验证"，不要写"应该没问题"。
5. **收尾**：按 §5 回传回执。**不要**顺手改文档、改版本号、提交 git（除非明确要求）。

## 4. 验收标准（逐条给证据）

{{ACCEPTANCE}}

通用要求：

- **构建**：贴命令 + 退出码 + 耗时；失败要贴前 20 行错误。
- **视觉**：至少 1 张截图，覆盖「{{UI_STATES}}」；每张写一句"这张在看什么"。
  截图统一写到 `{{SHOTS_DIR}}/shot-NN.png`（这是双方共享目录，DSH 会去读）。
- **行为**：可观察的结果（点了什么 → 看到什么），不要写"逻辑上应该"。
- **回归**：说清你没碰哪些相邻功能，或碰了但验证过。

## 5. 回执（必须按这个 JSON 回，DSH 要解析）

```json
{
  "runId": "{{RUN_ID}}",
  "status": "done | partial | blocked",
  "summary": "一句话说清做了什么",
  "changed": [{ "file": "相对仓库根的路径", "why": "为什么改它" }],
  "commands": [{ "cmd": "实际跑的命令", "exit": 0, "note": "48s" }],
  "screenshots": [{ "path": "shot-01.png", "state": "设置页-深色", "note": "对比度问题已修" }],
  "verification": {
    "build": "ok | failed | skipped",
    "uiLoop": "closed | open | n/a",
    "acceptance": [{ "item": "把开关切到深色后重启仍保持", "result": "pass", "evidence": "截图 03 + 日志片段" }]
  },
  "docsHint": ["改了默认主题值，需更新 11.2 小节"],
  "openIssues": [],
  "blockedBy": null
}
```

字段说明：

| 字段 | 要求 |
|---|---|
| `status` | `partial` 时必须在 `openIssues` 写清差什么；`blocked` 时 `blockedBy` 必填 |
| `changed` | 路径用仓库相对路径，**不要**绝对路径 |
| `screenshots[].path` | 相对 `shots/` 的文件名 |
| `docsHint` | 你认为 DSH 该更新哪段文档；不确定就写行为变化本身 |
| `uiLoop` | 有 UI 证据且没有未修项才算 `closed`；没看图一律 `open` |

## 6. 失败与降级

- 构建跑不起来（缺 SDK / 平台不对）：**不要假装跑过**。在回执里写 `verification.build = "skipped"` + `blockedBy` 具体缺什么，并给出"在哪台机器上能跑"的命令。
- 没有设备/模拟器：截图改为"无法截图"，`uiLoop: "open"`，并在 `openIssues` 写"需人工复核清单"。
- MCP 不可用：用命令行截图兜底（iOS `xcrun simctl io … screenshot`，Android `adb exec-out screencap -p`）；再不行就交人。

## 7. 一句话

**你负责把东西做出来并且看得见；DSH 负责把它写成文档、发出去、记下来。**
