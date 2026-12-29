/**
 * Scheme D review rounds, repair plan generation, and archival.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalJson,
  computePlanDigest,
  validateReviewInput,
} from './plan-contract.js';
import {
  appendPlanEvent,
  ensureRoundSubdirs,
  formatRound,
  planDirOf,
  readPlanMeta,
  readPlanSpec,
  readRoundArtifactJson,
  roundDirOf,
  updatePlanMeta,
  workspaceRelOrPosix,
  writeRoundImmutableFile,
  writeRoundImmutableJson,
} from './plan-store.js';
import { atomicWriteFile, atomicWriteJson, resolveWorkspaceRoot } from './workspace.js';

function renderReviewMarkdown({ planId, round, review }) {
  const lines = [
    `# 第 ${round} 轮验收报告 · ${planId}`,
    '',
    '| 字段 | 值 |',
    '| --- | --- |',
    `| 结论 | \`${review.verdict}\` |`,
    `| 验收方 | \`${review.reviewer}\` |`,
    `| 时间 | ${review.reviewedAt} |`,
    '',
    '## 验收摘要',
    '',
    review.summary,
  ];
  const catEntries = Object.entries(review.categories || {});
  if (catEntries.length) {
    lines.push('', '## 分项验收结果', '', '| 类别 | 结果 |', '| --- | --- |');
    for (const [k, v] of catEntries) {
      lines.push(`| ${k} | ${typeof v === 'string' ? v : JSON.stringify(v)} |`);
    }
  }
  if (review.findings?.length) {
    lines.push('', '## 问题与修复优先级', '', '| ID | 优先级 | 关联任务 | 问题 | 修复要求 | 验收条件 |');
    lines.push('|---|---|---|---|---|---|');
    for (const f of review.findings) {
      lines.push(
        `| ${f.id} | ${f.priority} | ${f.taskId || '—'} | ${f.issue.replace(/\|/g, '\\|')} | ` +
          `${f.fixRequirement.replace(/\|/g, '\\|')} | ${f.acceptance.join('；').replace(/\|/g, '\\|')} |`,
      );
    }
    lines.push('', '### 证据与复现明细', '');
    for (const f of review.findings) {
      lines.push(`#### ${f.id} (${f.priority})`);
      if (f.repro) lines.push(`- 复现：${f.repro}`);
      if (f.expected) lines.push(`- 预期：${f.expected}`);
      if (f.actual) lines.push(`- 实际：${f.actual}`);
      if (f.evidence) lines.push(`- 证据：${f.evidence}`);
      lines.push('');
    }
  }
  if (review.notes) {
    lines.push('', '## 补充说明', '', review.notes);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function renderRepairPlanMarkdown({ planId, round, fromRound, findings, sourceReviewSummary }) {
  const rLabel = formatRound(round);
  const lines = [
    `# 修复计划 · ${planId} · Round ${rLabel}（源自 Round ${formatRound(fromRound)} 验收）`,
    '',
    sourceReviewSummary ? `> 验收摘要：${sourceReviewSummary}` : '',
    '',
    '| 任务 ID | 优先级 | 来源问题 | 关联原任务 | 修复要求 | 验收条件 |',
    '|---|---|---|---|---|---|',
  ].filter((l) => l !== '');

  for (const f of findings) {
    const taskId = `R${String(round).padStart(2, '0')}-${f.id}`;
    lines.push(
      `| ${taskId} | ${f.priority} | ${f.id} | ${f.taskId || '—'} | ` +
        `${f.fixRequirement.replace(/\|/g, '\\|')} | ${f.acceptance.join('；').replace(/\|/g, '\\|')} |`,
    );
  }
  lines.push('', '确认范围后，通过 `kirara_plan_dispatch` 携带 `expectedDigest` 派发本轮修复。', '');
  return lines.join('\n');
}

function renderFinalReportMarkdown({ meta, planSpec, roundsSummary }) {
  const lines = [
    `# 最终交付报告 · ${meta.planId}`,
    '',
    `- 标题：${meta.title}`,
    `- 来源：${planSpec?.source || meta.source || 'unknown'}`,
    `- 最终状态：\`${meta.status}\``,
    `- 总轮次：${meta.currentRound}`,
    `- 归档时间：${meta.closedAt || new Date().toISOString()}`,
    '',
    '## 轮次记录',
    '',
  ];
  for (const r of roundsSummary) {
    lines.push(`### Round ${formatRound(r.round)}`);
    lines.push(`- 回执状态：\`${r.receiptStatus || 'none'}\``);
    lines.push(`- 验收结论：\`${r.reviewVerdict || 'none'}\``);
    if (r.reviewSummary) lines.push(`- 验收摘要：${r.reviewSummary}`);
    if (r.findingsCount) lines.push(`- 发现问题数：${r.findingsCount}`);
    lines.push('');
  }
  lines.push('## 代码变更说明', '', '所有代码改动保留在工作区未提交状态，由用户决定 Git 提交与发布。', '');
  return lines.join('\n');
}

/**
 * Prepare a new repair round directory (`rounds/NNN/`) from confirmed review findings.
 * Never modifies original `plan.json`, `plan.md`, or prior round records.
 */
export function prepareRepairRound({ planId, findingIds, priorities, round }, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const pDir = planDirOf(base, planId, opts);
  if (!pDir || !existsSync(pDir)) {
    return { ok: false, error: `计划不存在：${planId}` };
  }
  const metaRes = readPlanMeta(pDir);
  if (!metaRes.ok) return metaRes;
  const meta = metaRes.value;
  if (meta.status !== 'repair_pending') {
    return {
      ok: false,
      planId,
      status: meta.status,
      error: `只有 status="repair_pending" 才能创建修复轮次（当前：${meta.status}）。`,
    };
  }

  const fromRound = round ? Number(round) : meta.currentRound;
  const reviewRes = readRoundArtifactJson(pDir, fromRound, 'review.json');
  if (!reviewRes.ok) {
    return { ok: false, planId, error: `未找到第 ${fromRound} 轮验收记录：${reviewRes.error}` };
  }
  const review = reviewRes.value;
  const allFindings = Array.isArray(review.findings) ? review.findings : [];
  if (allFindings.length === 0) {
    return { ok: false, planId, error: `第 ${fromRound} 轮验收没有可修复的 findings。` };
  }

  const idSet = Array.isArray(findingIds) && findingIds.length
    ? new Set(findingIds.map((x) => String(x).trim()).filter(Boolean))
    : null;
  const prioSet = Array.isArray(priorities) && priorities.length
    ? new Set(priorities.map((x) => String(x).trim().toUpperCase()).filter(Boolean))
    : null;

  if (!idSet && !prioSet) {
    return {
      ok: false,
      planId,
      error: '必须显式指定要修复的 findingIds 或 priorities，禁止未经用户确认自动派发全部问题。',
      availableFindings: allFindings.map((f) => ({ id: f.id, priority: f.priority, issue: f.issue })),
    };
  }

  const selected = allFindings.filter((f) => {
    const byId = idSet ? idSet.has(f.id) : false;
    const byPrio = prioSet ? prioSet.has(f.priority) : false;
    if (idSet && prioSet) return byId || byPrio;
    return idSet ? byId : byPrio;
  });

  if (idSet) {
    const known = new Set(allFindings.map((f) => f.id));
    const unknown = [...idSet].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      return { ok: false, planId, error: `存在未知的 findingId：${unknown.join(', ')}` };
    }
  }
  if (selected.length === 0) {
    return { ok: false, planId, error: '所选条件未匹配到任何修复项。' };
  }

  const specRes = readPlanSpec(pDir);
  const originalTasks = specRes.ok ? specRes.value.tasks || [] : [];
  const origById = new Map(originalTasks.map((t) => [t.id, t]));
  const nextRound = meta.currentRound + 1;

  // Prevent overwriting if next round already prepared
  const nextTasksPath = join(roundDirOf(pDir, nextRound), 'tasks.json');
  if (existsSync(nextTasksPath)) {
    return {
      ok: false,
      planId,
      round: nextRound,
      error: `第 ${nextRound} 轮修复任务已准备完成，不能重复覆盖。`,
    };
  }

  const tasks = selected.map((f) => {
    const orig = f.taskId ? origById.get(f.taskId) : null;
    const taskId = `R${String(nextRound).padStart(2, '0')}-${f.id}`;
    const scope = f.scope?.length ? f.scope : orig?.scope?.length ? orig.scope : ['.'];
    const regressionCriteria = orig?.acceptance?.slice(0, 2).map((a) => `[回归] ${a}`) || [];
    const buildList = f.build ? [f.build] : orig?.verification?.build || [];
    return {
      id: taskId,
      title: `[${f.priority}] 修复 ${f.id}: ${f.issue}`,
      instructions:
        `关联原任务：${f.taskId || '无'}\n` +
        `问题描述：${f.issue}\n` +
        `修复要求：${f.fixRequirement}` +
        (f.repro ? `\n复现方式：${f.repro}` : '') +
        (f.expected ? `\n预期行为：${f.expected}` : '') +
        (f.actual ? `\n实际行为：${f.actual}` : ''),
      dependsOn: [],
      scope,
      acceptance: [...f.acceptance, ...regressionCriteria],
      verification: {
        build: buildList,
        ui: Boolean(f.ui || orig?.verification?.ui),
      },
      sourceFindingId: f.id,
      priority: f.priority,
      ...(f.taskId ? { relatedTaskId: f.taskId } : {}),
    };
  });

  const repairPlanMd = renderRepairPlanMarkdown({
    planId,
    round: nextRound,
    fromRound,
    findings: selected,
    sourceReviewSummary: review.summary,
  });

  const roundDigest = computePlanDigest(repairPlanMd, {
    planId,
    round: nextRound,
    fromRound,
    confirmedFindings: selected.map((f) => f.id),
    tasks,
  });

  ensureRoundSubdirs(pDir, nextRound);
  writeRoundImmutableFile(pDir, nextRound, 'repair-plan.md', repairPlanMd);
  writeRoundImmutableJson(pDir, nextRound, 'tasks.json', {
    schemaVersion: 1,
    planId,
    round: nextRound,
    fromRound,
    isRepair: true,
    confirmedFindingIds: selected.map((f) => f.id),
    deferredFindingIds: allFindings.filter((f) => !selected.some((s) => s.id === f.id)).map((f) => f.id),
    roundDigest,
    tasks,
  });

  // Reset progress.json for the new round (keeping round history in events.jsonl & rounds/)
  atomicWriteJson(join(pDir, 'progress.json'), {
    schemaVersion: 1,
    planId,
    round: nextRound,
    status: 'pending',
    currentTask: null,
    tasks: Object.fromEntries(tasks.map((t) => [t.id, { status: 'pending' }])),
    updatedAt: new Date().toISOString(),
  });

  const upd = updatePlanMeta(
    base,
    pDir,
    (m) => ({
      ...m,
      currentRound: nextRound,
      status: 'repair_pending',
      confirmedRound: nextRound,
      confirmedRoundDigest: roundDigest,
      confirmedFindingIds: selected.map((f) => f.id),
      deferredFindingIds: allFindings.filter((f) => !selected.some((s) => s.id === f.id)).map((f) => f.id),
    }),
    { expectedVersion: meta.version, opts },
  );
  if (!upd.ok) return upd;

  appendPlanEvent(pDir, {
    type: 'repair_confirmed',
    round: nextRound,
    fromRound,
    confirmedFindingIds: selected.map((f) => f.id),
    deferredFindingIds: allFindings.filter((f) => !selected.some((s) => s.id === f.id)).map((f) => f.id),
    roundDigest,
  });

  return {
    ok: true,
    planId,
    round: nextRound,
    fromRound,
    status: 'repair_pending',
    confirmedFindingIds: selected.map((f) => f.id),
    deferredFindingIds: allFindings.filter((f) => !selected.some((s) => s.id === f.id)).map((f) => f.id),
    taskIds: tasks.map((t) => t.id),
    roundDigest,
    expectedDigest: roundDigest,
    repairPlanPath: workspaceRelOrPosix(base, join(roundDirOf(pDir, nextRound), 'repair-plan.md')),
    nextAction: `用户确认后调用 kirara_plan_dispatch({ planId: "${planId}", round: ${nextRound}, mode: "headless"|"desktop", expectedDigest: "${roundDigest}" })`,
  };
}

/**
 * Submit an independent review, archive an accepted plan, or prepare a confirmed repair round.
 */
export function submitPlanReview(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const planId = String(args.planId || '').trim();
  const pDir = planDirOf(base, planId, opts);
  if (!pDir || !existsSync(pDir)) {
    return { ok: false, error: `计划不存在：${planId || '(空)'}` };
  }

  const action = String(args.action || 'review').trim();

  if (action === 'confirm_repair' || action === 'confirm') {
    return prepareRepairRound(
      {
        planId,
        findingIds: args.findingIds || args.confirmFindings,
        priorities: args.priorities || args.confirmPriorities,
        round: args.round,
      },
      opts,
    );
  }

  if (action === 'archive' || action === 'close') {
    const metaRes = readPlanMeta(pDir);
    if (!metaRes.ok) return metaRes;
    const meta = metaRes.value;
    if (meta.status !== 'accepted') {
      return {
        ok: false,
        planId,
        status: meta.status,
        error: `仅 accepted 状态允许归档为 closed（当前：${meta.status}）。`,
      };
    }
    const specRes = readPlanSpec(pDir);
    const roundsSummary = [];
    for (let r = 1; r <= meta.currentRound; r += 1) {
      const rec = readRoundArtifactJson(pDir, r, 'receipt.json');
      const rev = readRoundArtifactJson(pDir, r, 'review.json');
      roundsSummary.push({
        round: r,
        receiptStatus: rec.ok ? rec.value.status : null,
        reviewVerdict: rev.ok ? rev.value.verdict : null,
        reviewSummary: rev.ok ? rev.value.summary : '',
        findingsCount: rev.ok ? (rev.value.findings || []).length : 0,
      });
    }
    const closedAt = new Date().toISOString();
    const upd = updatePlanMeta(
      base,
      pDir,
      (m) => ({ ...m, status: 'closed', closedAt }),
      { expectedVersion: meta.version, opts },
    );
    if (!upd.ok) return upd;

    const finalMd = renderFinalReportMarkdown({
      meta: upd.meta,
      planSpec: specRes.ok ? specRes.value : null,
      roundsSummary,
    });
    const finalPath = join(pDir, 'final.md');
    atomicWriteFile(finalPath, finalMd);
    appendPlanEvent(pDir, { type: 'plan_closed', round: meta.currentRound });
    return {
      ok: true,
      planId,
      status: 'closed',
      finalReportPath: workspaceRelOrPosix(base, finalPath),
    };
  }

  // Standard review submission
  const metaRes = readPlanMeta(pDir);
  if (!metaRes.ok) return metaRes;
  const meta = metaRes.value;
  const targetRound = args.round ? Number(args.round) : meta.currentRound;
  if (targetRound !== meta.currentRound) {
    return {
      ok: false,
      planId,
      error: `历史轮次保护：不能修改历史轮次 ${targetRound} 的验收记录（当前轮次：${meta.currentRound}）。`,
    };
  }
  if (meta.status !== 'awaiting_review') {
    return {
      ok: false,
      planId,
      status: meta.status,
      error: `仅 awaiting_review 状态允许提交验收（当前：${meta.status}）。`,
    };
  }
  const existingReviewPath = join(roundDirOf(pDir, targetRound), 'review.json');
  if (existsSync(existingReviewPath)) {
    return {
      ok: false,
      planId,
      round: targetRound,
      error: `第 ${targetRound} 轮验收报告已存在，不允许覆盖历史验收记录。`,
    };
  }

  const specRes = readPlanSpec(pDir);
  const tasksRes = readRoundArtifactJson(pDir, targetRound, 'tasks.json');
  const knownTaskIds = new Set([
    ...(specRes.ok ? (specRes.value.tasks || []).map((t) => t.id) : []),
    ...(tasksRes.ok ? (tasksRes.value.tasks || []).map((t) => t.id) : []),
  ]);

  const rawReview = args.review && typeof args.review === 'object' ? args.review : args;
  const validated = validateReviewInput(rawReview, { knownTaskIds });
  if (!validated.ok) {
    return { ok: false, planId, round: targetRound, errors: validated.errors, error: validated.errors.join('；') };
  }

  const reviewedAt = new Date().toISOString();
  const reviewRecord = {
    ...validated.review,
    planId,
    round: targetRound,
    reviewedAt,
  };
  const reviewMd = renderReviewMarkdown({ planId, round: targetRound, review: reviewRecord });
  const reviewJsonPath = writeRoundImmutableJson(pDir, targetRound, 'review.json', reviewRecord);
  const reviewMdPath = writeRoundImmutableFile(pDir, targetRound, 'review.md', reviewMd);

  let nextStatus = meta.status;
  if (reviewRecord.verdict === 'accepted') {
    nextStatus = 'accepted';
  } else if (reviewRecord.verdict === 'changes_requested') {
    nextStatus = 'repair_pending';
  } else {
    // inconclusive stays awaiting_review (wait: allow re-review later? Rename check? No, leave awaiting_review and record note!)
    nextStatus = 'awaiting_review';
  }

  const shouldArchive = reviewRecord.verdict === 'accepted' && args.archive === true;
  const finalStatus = shouldArchive ? 'closed' : nextStatus;
  const closedAt = shouldArchive ? reviewedAt : undefined;

  const upd = updatePlanMeta(
    base,
    pDir,
    (m) => ({
      ...m,
      status: finalStatus,
      lastReviewVerdict: reviewRecord.verdict,
      ...(closedAt ? { closedAt } : {}),
    }),
    { expectedVersion: meta.version, opts },
  );
  if (!upd.ok) return upd;

  let finalReportPath = '';
  if (shouldArchive) {
    const roundsSummary = [];
    for (let r = 1; r <= meta.currentRound; r += 1) {
      const rec = readRoundArtifactJson(pDir, r, 'receipt.json');
      const rev = readRoundArtifactJson(pDir, r, 'review.json');
      roundsSummary.push({
        round: r,
        receiptStatus: rec.ok ? rec.value.status : null,
        reviewVerdict: rev.ok ? rev.value.verdict : null,
        reviewSummary: rev.ok ? rev.value.summary : '',
        findingsCount: rev.ok ? (rev.value.findings || []).length : 0,
      });
    }
    const finalMd = renderFinalReportMarkdown({
      meta: upd.meta,
      planSpec: specRes.ok ? specRes.value : null,
      roundsSummary,
    });
    const fp = join(pDir, 'final.md');
    atomicWriteFile(fp, finalMd);
    finalReportPath = workspaceRelOrPosix(base, fp);
  }

  appendPlanEvent(pDir, {
    type: 'review_submitted',
    round: targetRound,
    verdict: reviewRecord.verdict,
    findingsCount: reviewRecord.findings.length,
    nextStatus: finalStatus,
  });

  // Never auto-prepare/dispatch repair rounds here unless user explicitly confirmed findings via confirm_repair!
  const result = {
    ok: true,
    planId,
    round: targetRound,
    verdict: reviewRecord.verdict,
    status: finalStatus,
    findings: reviewRecord.findings,
    reviewPath: workspaceRelOrPosix(base, reviewJsonPath),
    reviewMdPath: workspaceRelOrPosix(base, reviewMdPath),
    ...(finalReportPath ? { finalReportPath } : {}),
    nextAction:
      reviewRecord.verdict === 'accepted'
        ? shouldArchive
          ? '计划已验收通过并归档。'
          : '验收通过；可调用 kirara_plan_review({ planId, action: "archive" }) 生成 final.md 并归档。'
        : reviewRecord.verdict === 'changes_requested'
          ? '已生成修复表并进入 repair_pending。等待用户确认要修复的 findingIds 或 priorities 后，再调用 action="confirm_repair"。'
          : '验收结论为 inconclusive（缺少必要设备或验证条件），保留 awaiting_review 状态。',
  };
  return result;
}
