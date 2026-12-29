/**
 * On-demand execution protocol prompts for Scheme D (Plan-driven Development).
 * Kept out of tool schema descriptions to protect the 12000-byte prefix cache budget.
 */

export function desktopPickupPrompt({ planId, round, title }) {
  return (
    `已派发开发计划 ${planId}（第 ${round} 轮：${title}）到桌面 DSH。\n` +
    `在桌面 DSH 中发送：「接取开发计划 ${planId} 并执行」` +
    `（或仅一个待领计划时说「接取最新开发计划并执行」）。`
  );
}

export function buildExecutionProtocol({ planId, round, title, planPath, roundDir, executor = 'desktop' }) {
  return [
    `【Scheme D 执行协议 · ${planId} · 第 ${round} 轮】`,
    `计划标题：${title}`,
    `执行角色：${executor}（负责按计划编码、测试、构建、UI 自验及计划要求的文档更新）`,
    `计划原文：${planPath}（长文件请按需分段读取，勿一次塞满上下文）`,
    `本轮证据目录：${roundDir}（日志放 logs/，截图放 shots/）`,
    '',
    '标准循环：',
    '1. 若宿主提供 todo_write 工具，先将返回的 tasks 同步为待办清单，便于实时查看进度。',
    '2. 调用 kirara_plan({ action: "next" }) 获取下一项可执行任务及验收要求。',
    '3. 仅在任务 scope 范围内阅读与修改代码；按计划执行测试、构建（优先 kirara_build）、UI 截图自验与计划要求的文档更新。',
    '4. 将命令输出日志保存到本轮 logs/，UI 截图保存到本轮 shots/。',
    '5. 立即调用 kirara_plan({ action: "report", ... }) 提交该项结果、changed[]、commands[] 与 acceptance[] 证据。',
    '6. 重复 2–5 直到 next 返回 done=true。',
    '7. 调用 kirara_plan({ action: "finish", status, summary }) 提交本轮回执。',
    '',
    '硬性边界：',
    '- 严禁执行 git commit / push / tag / 发布、数据库迁移或擅自安装系统工具链。',
    '- 保留所有未提交改动，交由 Plan Agent 独立验收。',
    '- 禁止调用 kirara_handoff(open) 或递归委派其他无头 DSH。',
    '- 遇到环境不支持的验证标记 skipped，不得伪造 pass 或 done；遇到架构/范围阻塞时提交 blocked 并在原因中说明。',
  ].join('\n');
}

export function buildHeadlessTaskPrompt({ planId, round, title, planPath, roundDir, isRepair = false, repairPlanPath = '' }) {
  const lines = [
    `你是 DeepSeek Harness (headless-dev) 执行者，正在执行已由用户确认的 Scheme D 开发计划。`,
    `planId: ${planId}`,
    `round: ${round}${isRepair ? '（修复轮次）' : ''}`,
    `title: ${title}`,
    `planPath: ${planPath}`,
    ...(isRepair && repairPlanPath ? [`repairPlanPath: ${repairPlanPath}`] : []),
    `roundDir: ${roundDir}`,
    '',
    '请严格按以下顺序执行，不要停在规划或解释阶段：',
    `1. 立即调用 kirara_plan({ action: "pickup", planId: "${planId}", round: ${round} }) 领取本轮任务。`,
    '2. 若有 todo_write，同步任务列表并随进度更新。',
    '3. 循环调用 kirara_plan({ action: "next", planId: "' + planId + '" })，逐项完成代码实现、测试、构建、UI 自验（如适用）和计划要求的文档更新。',
    '4. 把关键测试/构建日志写入本轮 logs/ 目录，把截图写入本轮 shots/ 目录；每完成一项立刻调用 kirara_plan({ action: "report", ... })。',
    '5. 所有可执行任务结束后，必须调用 kirara_plan({ action: "finish", planId: "' + planId + '", ... }) 汇总并落盘本轮回执。',
    '6. 严禁执行 git commit / push / tag / 发布、递归委派或修改与本计划无关的文件。',
    '7. 若遇到阻塞或环境不支持项，诚实记录为 blocked / partial / skipped，禁止伪造 done 或 pass。',
  ];
  return lines.join('\n');
}

export function buildTodoList(tasks = [], taskStates = {}) {
  return tasks.map((t) => {
    const st = taskStates[t.id]?.status || 'pending';
    const mapped =
      st === 'done'
        ? 'completed'
        : st === 'in_progress'
          ? 'in_progress'
          : st === 'failed' || st === 'blocked'
            ? 'pending'
            : 'pending';
    return {
      id: t.id,
      content: `${t.id}: ${t.title}${st === 'failed' ? ' [failed]' : st === 'blocked' ? ' [blocked]' : st === 'skipped' ? ' [skipped]' : ''}`,
      status: mapped,
      taskStatus: st,
    };
  });
}

export function renderReceiptMarkdown({ planId, round, receipt, baselineDiff }) {
  const lines = [
    `# 开发回执 · ${planId} · Round ${String(round).padStart(3, '0')}`,
    '',
    '| 字段 | 值 |',
    '| --- | --- |',
    `| 计划 ID | \`${planId}\` |`,
    `| 轮次 | ${round} |`,
    `| 执行者 | \`${receipt.executor}\` |`,
    `| 状态 | \`${receipt.status}\` |`,
    `| 提交时间 | ${receipt.submittedAt || new Date().toISOString()} |`,
    '',
    '## 执行摘要',
    '',
    receipt.summary,
  ];
  if (receipt.blockedBy) {
    lines.push('', `> **阻塞原因**：${receipt.blockedBy}`);
  }
  lines.push('', '## 任务明细', '');
  for (const t of receipt.tasks || []) {
    lines.push(`### ${t.id} — \`${t.status}\``);
    if (t.note) lines.push(`- 备注：${t.note}`);
    if (t.blockedBy) lines.push(`- 阻塞：${t.blockedBy}`);
    lines.push(`- 改动文件（${t.changed.length}）：${t.changed.length ? t.changed.map((f) => `\`${f}\``).join(', ') : '无'}`);
    if (t.commands.length) {
      lines.push('- 命令：');
      for (const c of t.commands) {
        lines.push(`  - \`${c.cmd}\` (exit=${c.exit ?? 'n/a'}${c.note ? `, ${c.note}` : ''})`);
      }
    }
    if (t.acceptance.length) {
      lines.push('- 验收项：');
      for (const a of t.acceptance) {
        lines.push(`  - ${a.item}：**${a.result}**${a.evidence ? `（证据：\`${a.evidence}\`）` : ''}`);
      }
    }
    lines.push('');
  }
  if (receipt.screenshots?.length) {
    lines.push('## 截图证据', '');
    for (const s of receipt.screenshots) {
      lines.push(`- \`${s.path}\` [${s.exists ? '存在' : '缺失'}]${s.state ? `（${s.state}）` : ''}${s.note ? ` — ${s.note}` : ''}`);
    }
    lines.push('');
  }
  if (baselineDiff?.changedByRound?.length || baselineDiff?.outOfScopeChanges?.length) {
    lines.push('## 基线差异检查', '');
    lines.push(`- 本轮新增/变化文件：${baselineDiff.changedByRound?.length || 0} 个`);
    if (baselineDiff.outOfScopeChanges?.length) {
      lines.push(`- ⚠️ **越界改动（${baselineDiff.outOfScopeChanges.length}）**：${baselineDiff.outOfScopeChanges.map((p) => `\`${p}\``).join(', ')}`);
    }
    lines.push('');
  }
  if (receipt.openIssues?.length) {
    lines.push('## 遗留问题', '');
    for (const item of receipt.openIssues) lines.push(`- ${item}`);
    lines.push('');
  }
  if (receipt.risks?.length) {
    lines.push('## 风险提示', '');
    for (const item of receipt.risks) lines.push(`- ${item}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
