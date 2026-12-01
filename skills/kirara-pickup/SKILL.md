---
name: kirara-pickup
description: 接取 DeepSeek Harness (DSH) 通过文件契约交接的 Kirara 多端外协任务，并在完成后提交结构化回执（方案 A）。当用户输入 /kirara-pickup 或“接取最新外协任务”时触发。
---

# Kirara 外协任务接取（方案 A：零粘贴文件接力）

## 适用场景
当用户使用 DeepSeek Harness（DSH）通过 `kirara_handoff(action="open")` 生成了交接任务，并在 Antigravity 中触发 `/kirara-pickup` 或要求“接取最新外协任务”时，严格按以下步骤执行。

## 执行流程

### 1. 读取当前待接取任务（只接 `open`）
1. **优先调用 `kirara-dev` MCP 工具 `kirara_handoff_pickup`**（不传 `runId` 即自动读取最新任务）。
2. 若当前环境未挂载 `kirara-dev` MCP，则手动检查工作区根目录下 `.kirara-dev/handoff/latest.json`（若不存在则检查 `.kirara-handoff/latest.json`），再读取对应 `<dir>/meta.json` 与 `<dir>/prompt.md`。
3. **硬约束**：仅当 `meta.json` 的 `status === "open"` 时才可接取。若状态为 `ready_to_close`、`closed` 或不存在任务，**立即停止并告知用户当前没有待接取的 open 任务**，严禁误读历史旧单！

### 2. 按九节契约执行任务
1. 仔细阅读 `prompt.md` 及关联的 `brief.md`（九节规范）。
2. 严守安全红线（不改 MediaCore/下载器/编解码器/播放器核心/数据库迁移，不执行 git push/tag/线上发布，不自行安装系统工具链）。
3. 完成代码或文档改动后，按当前操作系统支持的目标跑真实构建（优先使用 `kirara_build` MCP 工具，或仓库标准构建命令；若某端在当前 OS 不支持，如 Windows 下的 iOS 链接/模拟器，记录为跳过并按提示跑 klib 或留待 Mac 验收）。
4. 若涉及 UI 改动，按规范完成视觉迭代，并将最终截图存入该任务目录下的 `shots/` 目录。

### 3. 提交回执并推进状态机
1. 完成后**不要只在聊天窗口输出 JSON 文本**，必须落盘结构化回执：
   - **优先调用 `kirara-dev` MCP 工具 `kirara_handoff_submit_receipt`**，传入 `runId`、`status`（`done` / `partial` / `blocked`）、`summary`、`changed`（工作区相对 POSIX 路径列表）、`commands`、`screenshots`/`shots`、`verification`、`openIssues`、`risks` 等字段。
   - 若无 MCP，则使用 UTF-8（无 BOM）+ LF 写入 `<dir>/receipt.json`，并将 `<dir>/meta.json` 与 `latest.json` 的 `status` 原子更新为 `"ready_to_close"`，同时记录 `executedOn`（`win32` 或 `darwin`）。

### 4. 汇报并交回 DSH
向用户简明汇报：
- 任务 ID（`runId`）与完成状态（`done` / `partial` / `blocked`）
- 修改文件列表与构建/截图验证摘要
- 遗留问题或跨平台待办（如有）
- 提示用户：**“回执已写入 `receipt.json` 并标记为 `ready_to_close`，请回到 DSH 对话框说「收尾」。”**
