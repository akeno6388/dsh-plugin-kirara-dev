---
name: kirara-review
description: 对 DSH 执行完成的 Scheme D 开发计划轮次进行独立验收、复核实际代码 diff 与证据，并按 P0–P3 生成修复计划（未经用户确认严禁再次派发）。
---

# Kirara 独立验收与修复计划（Scheme D）

## 核心原则
- **独立复核**：默认不自行修复代码，以实际工作区状态、构建/测试输出和截图证据为准，不轻信回执自述。
- **用户确认门禁**：发现问题生成修复表后，必须停下来等待用户明确确认要修复的 `findingIds` 或 `priorities`，**严禁**未经确认自动进入下一轮派发。
- **历史不可变**：每轮回执、验收报告和修复计划独立保存，绝不覆盖上一轮记录。

## 标准验收步骤

1. **读取计划与本轮回执**
   - 调用 `kirara_plan_status({ planId, detail: "receipt" })` 获取回执、`baselineDiff` 与越界改动提示。
   - 用 `kirara_plan_status({ planId, detail: "plan", offset, limit })` 分页核对原始需求与约束。
   - 如有历史轮次，调用 `detail: "history"` 或指定 `round` 查看前轮问题，确保修复项和受影响的回归项均被复核。
2. **检查实际工作区变更**
   - 核查 `git status`、`git diff` 和 `baselineDiff.outOfScopeChanges`，区分用户原有脏文件和本轮新增改动。
   - 对照 8 个验收维度逐项评估：需求覆盖、代码质量、改动范围、测试、构建、UI、回归风险、文档。
3. **独立复跑验证**
   - 对关键构建、测试或 UI 场景按需独立复跑（例如 `kirara_build` 或项目测试命令）。
   - 检查日志证据文件和截图文件是否真实存在、内容是否重复（防重复截图冒充多份证据）。
   - 若缺乏必要设备或验证条件，结论标记为 `inconclusive`（保留 `awaiting_review` 状态）。
4. **输出并提交验收报告**
   - **全部通过**（无未解决 P0/P1）：
     `kirara_plan_review({ planId, action: "review", verdict: "accepted", summary: "...", categories: {...}, archive: true })`
     （或先不传 `archive`，向用户汇报后单独调用 `action: "archive"`）。
   - **发现问题**：按 P0–P3 分类输出结构化修复表（每条含 `id`、`priority`、`taskId`、`issue`、`fixRequirement`、`acceptance`，并尽量附 `repro`/`expected`/`actual`/`evidence`）：
     `kirara_plan_review({ planId, action: "review", verdict: "changes_requested", summary: "...", categories: {...}, findings: [...] })`
     提交后计划进入 `repair_pending`。
   - 向用户展示 Markdown 表格并**立即停止等待用户确认范围**（如：“修复全部 P0 和 P1，P2 一并处理，P3 暂缓”）。
5. **用户确认后创建并派发修复轮次**
   - 调用 `kirara_plan_review({ planId, action: "confirm_repair", findingIds: [...], priorities: [...] })` 生成 `R02-F01` 等独立修复任务及新的 `roundDigest`（不会修改原始 `plan.json` / `plan.md`）。
   - 调用 `kirara_plan_dispatch({ planId, round: <nextRound>, mode: "headless"|"desktop", expectedDigest: roundDigest })` 派发。

## 优先级定义
- **P0**：数据损坏、崩溃、严重安全问题、核心流程不可用（默认必须修复）
- **P1**：核心需求缺失、功能错误、构建失败、重要回归（默认必须修复）
- **P2**：非核心缺陷、边界问题、明显体验问题（由用户确认）
- **P3**：优化建议、轻微视觉问题、可维护性改进（可延期）
