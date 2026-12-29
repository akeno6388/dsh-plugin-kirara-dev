---
name: kirara-dsh
description: 在 Antigravity 中按方案 C2 将只读代码审查或批量文档同步任务委派给本地无头 DeepSeek Harness（DSH）。当用户输入 /kirara-dsh 或需要 DeepSeek 执行只读审查/文档同步时触发。
---

# Kirara 无头 DSH 委派（方案 C2）

## 适用场景
当你在 Antigravity 中主控开发，需要借助 DeepSeek Harness（DSH）的 `kirara-dev` 上下文执行以下两类受控任务时使用：
1. **只读代码审查 / 影响面排查**（`profile="headless-ro"`，默认）：只读沙箱，零写入风险。
2. **批量技术栈文档同步**（`profile="headless-docs"`）：可写工作区，仅用于批量更新 `docs/技术栈文档/*.md` 或 `README.md`。

## 硬约束
- **严禁重入**：该工具已内置 `KIRARA_CALLER=antigravity` 防重入锁；若处于被委派的 DSH 子进程中会直接拦截。
- **单写者锁**：当存在 `status="open"` 的 Scheme A 交接任务时，`headless-docs` 会被拦截，请先完成并提交当前 handoff 回执。
- **禁止循环调用**：绝不尝试让 DSH 反向拉起 `agy`。

## 模型路由与凭据前置条件
- 运行 `node bin/kirara-setup.js` 时会自动从本机桌面 DSH profile（如 `desktop-017`）继承非密钥模型路由（`llm-*` / `agent-default-model`）到本机 `headless-ro` / `headless-docs`，绝不修改 Git 模板或写入明文密钥。
- 认证支持两种方式（二选一，不可入库）：
  1. 通过 DSH credentials 服务将对应凭据保存到 `$DSH_HOME/.credentials.yaml`（无头 profile 已启用 `credentials`）；
  2. 在 Antigravity 的 `mcp_config.json` 中 `mcpServers.kirara-dev.env` 配置路由所需的环境变量（如 `OPENCODE_GO_API_KEY` 或 `DEEPSEEK_API_KEY`），`kirara_delegate_dsh` 会自动透传至子进程。
- 可用 `node bin/kirara-setup.js --doctor` 第 5 项检查当前解析的模型路由与凭据是否就绪。

## 执行步骤
1. 先用 `kirara_docs` / `kirara_profile` 明确范围与目标仓库。
2. 调用 `kirara-dev` MCP 的 `kirara_delegate_dsh`：
   - 只读审查：`{ "profile": "headless-ro", "task": "<明确的审查范围与输出要求>" }`
   - 文档同步：`{ "profile": "headless-docs", "task": "<明确改动文件清单与章节要求>" }`
3. 汇总 DSH 返回的 `output` 并向用户报告结果；如为 `headless-docs`，提醒复核文档 diff。

## `kirara-dev` MCP 工具清单（共 15 个）
- **C1 直调核心（9 个，含纯只读发布素材工具）**：`kirara_profile`、`kirara_docs`、`kirara_start`、`kirara_build`、`kirara_docsync`、`kirara_release_notes`、`kirara_handoff_pickup`、`kirara_handoff_submit_receipt`、`kirara_handoff_status`。
- **C2 无头委派（1 个）**：`kirara_delegate_dsh`（白名单仅限 `headless-ro` / `headless-docs`，不允许 `headless-dev`）。
- **Scheme D 计划驱动（5 个）**：`kirara_plan_submit`、`kirara_plan_dispatch`、`kirara_plan_status`、`kirara_plan_review`、`kirara_plan_control`。
- **安全边界**：具有不可逆打包与发布副作用的 `kirara_release` 仅限 DSH 侧保留，不向 MCP 暴露。
