---
name: kirara-plan
description: 制定详细 Markdown 开发计划并提取结构化任务，预览确认后派发给桌面或无头 DeepSeek Harness（DSH）执行（Scheme D）。适用于 Codex、Antigravity 及通用 CLI 客户端。
---

# Kirara 计划生成与派发（Scheme D）

## 角色分工
- **你（Plan Agent）**：需求分析、架构设计、技术方案、任务拆解、风险识别、预览校验与派发；完成后交由 `$kirara-review` 独立验收。
- **DSH（执行方）**：按任务依赖逐项编码、测试、构建、UI 截图自验与计划指定的文档更新，保留未提交改动。
- **用户**：确认方案、授权派发与确认修复范围；决定 Git 提交与发布。

## Codex Plan Mode 兼容性
- 当宿主处于 **仅规划 / Plan Mode** 时，**只能**输出完整 Markdown 计划及结构化任务 JSON 预览，**严禁**调用写文件工具或 `kirara_plan_submit(preview=false)` / `kirara_plan_dispatch`。
- 切换至允许执行的模式并获得用户明确授权后，再正式创建计划并派发。

## 标准工作流

1. **建立上下文**
   - 调用 `kirara_profile` 查看当前工作区项目表（`devloop.yml` 或内置预设）。
   - 使用 `kirara_docs`（优先 `map` → `search` → `section`）定位相关章节，避免整篇读取大文档。
   - 检查相关源码与现有测试，确认依赖、兼容性与影响范围。
2. **与用户对齐方案**
   - 明确需求目标、技术方案、改动范围（`scope`）、不可修改边界（`constraints`）及可核验验收标准。
   - 对未登记在 `devloop.yml` 的仓库，使用 `{ "path": "<工作区相对路径>" }`。
3. **生成完整 Markdown 计划与结构化任务 JSON**
   - 保留自由格式 Markdown 全文（支持 `<proposed_plan>` 原文或普通 Markdown）。
   - 提取 `schemaVersion: 1` 的结构化 `plan` JSON，确保：
     - 每个任务 `id` 唯一（如 `T01`, `T02`）。
     - `dependsOn` 无缺失、无循环依赖。
     - 每项任务具备具体 `instructions`、非空工作区相对 `scope`、非空可核验 `acceptance` 和 `verification`（`build` / `ui`）。
4. **预览校验（零副作用）**
   - MCP：`kirara_plan_submit({ markdown, plan, preview: true })`
   - CLI：`kirara-plan preview --file plan.json --markdown plan.md --json`
   - 向用户展示计划摘要、涉及项目、任务数量、执行顺序与 `warnings`。
5. **确认后创建并派发**
   - 正式创建草稿：`kirara_plan_submit({ markdown, plan, preview: false })` → 记录返回的 `planId` 与 `digest`。
   - 必须经过用户明确确认后，选择执行方式派发：
     - 无头自动执行：`kirara_plan_dispatch({ planId, round: 1, mode: "headless", expectedDigest: digest })`
     - 桌面手动接单：`kirara_plan_dispatch({ planId, round: 1, mode: "desktop", expectedDigest: digest })`
   - 若无头启动失败，向用户汇报诊断信息和桌面接单提示，**禁止静默切换执行方式**。
6. **跟踪进度与交接验收**
   - 无头模式：用 `kirara_plan_status({ planId, detail: "progress", waitMs: 20000 })`（或 CLI `kirara-plan status <planId> --watch`）轮询直至进入 `awaiting_review` / `paused` / `blocked`，随即转入 `$kirara-review` 独立验收。
   - 桌面模式：把 `desktopPrompt` 发给用户（例如“在桌面 DSH 发送：接取开发计划 KP-xxxx 并执行”），会话中断或完成后可用一句话恢复验收。

## 约束
- 计划若发生任何修改，旧 `digest` 失效，必须重新预览并确认。
- 不要在派发阶段自行修改业务代码或执行 `git commit / push / tag`。
