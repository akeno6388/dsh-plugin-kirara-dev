/**
 * Closing summary generator (kirara_summary).
 */

import { getProjects, resolveBase, uiLoopProject } from './projects.js';
import { UI_HINTS } from './route.js';
import { readUiLoopSummary } from './ui.js';

export function executeSummary(args = {}, opts = {}) {
  const base = resolveBase(opts);
  const full = args.mode === 'full';
  const docsOnly = args.mode === 'docs';
  const modeNote = docsOnly
    ? '纯文档变更，不构建、不实机验证'
    : full
      ? '含实机验证'
      : '小功能，仅构建验证';

  const uiTouched =
    !docsOnly &&
    (UI_HINTS.test(String(args.feature || '')) ||
      UI_HINTS.test((Array.isArray(args.changes) ? args.changes : []).join(' ')));
  const loopRisk = [];
  if (uiTouched) {
    const uiProject = uiLoopProject(getProjects(base));
    if (!uiProject) {
      loopRisk.push(
        '本轮命中界面/交互信号，但当前工作区没有登记 uiLoop 的端：无法检查视觉环证据，' +
          '请用 kirara_verify(purpose="ui-design") 走截图复核',
      );
    } else {
      const loop = readUiLoopSummary(base, uiProject, opts.uiLoopDir);
      if (loop.shots === 0) {
        loopRisk.push('本轮没有任何视觉环证据（kirara_ui）：若确实改到界面，先 shot + review 看过再写总结');
      } else if (!loop.closed) {
        loopRisk.push(
          `视觉环未闭环：截图 ${loop.shots} 张 / 迭代 ${loop.iterations} 轮 / 未修 ${loop.openIssues.length} 条` +
            ' —— 未修项清空之前不要写「已完成」',
        );
      }
    }
  }
  // kirara_handoff(close) 的 openIssues（截图重复 / 回执与复跑不符 / blocked 缺 blockedBy 等）
  // 直接落进「遗留风险」：收尾时看见的未决问题，不该在写总结时丢掉。
  const openIssues = (Array.isArray(args.openIssues) ? args.openIssues : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .slice(0, 20);

  const lines = [
    `## 开发总结：${args.feature}`,
    '',
    `- 模式：\`${args.mode}\`（${modeNote}）`,
    '',
    '### 变更',
    ...(args.changes?.length ? args.changes.map((c) => `- ${c}`) : ['- （未记录）']),
    '',
    '### 构建验证',
    docsOnly
      ? '- 不适用：纯文档变更（.md 不参与编译，跑构建没有意义）'
      : args.builds?.length
        ? args.builds.map((b) => `- ${b}`)
        : ['- （未记录）'],
    '',
    '### 实机验证',
    docsOnly
      ? '- 不适用：纯文档变更'
      : full
        ? '- 已产出分步测试清单，待你手动执行（见 kirara_verify 输出）'
        : '- 按约定跳过：小功能构建成功即完成',
    '',
    '### 文档同步',
    args.docs?.length
      ? args.docs.map((d) => `- ${d}`)
      : docsOnly
        ? '- （本轮就是文档改动，建议把改过的 md 一并记到这里）'
        : '- ⚠️ 未记录：新功能 / BUG 修复请先用 kirara_docsync 判断该同步哪几篇 docs/',
    '',
    '### 遗留风险 / 后续',
    ...(args.risks?.length ? args.risks.map((r) => `- ${r}`) : loopRisk.length || openIssues.length ? [] : ['- 无']),
    ...loopRisk.map((r) => `- ⚠️ ${r}`),
    ...openIssues.map((r) => `- ⚠️ 未决：${r}`),
  ];

  return {
    markdown: lines.join('\n'),
    deviceVerificationRequired: full,
  };
}
