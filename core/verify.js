/**
 * Verification checklist & screenshot review protocol generator (kirara_verify).
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  fillPlaceholders,
  findProject,
  placeholderVars,
  resolveBase,
  unknownProjectMessage,
  VISION_MODEL,
  VISION_PROVIDER,
} from './projects.js';
import { INTERACTION_SIGNALS, IOS_SIGNALS, UI_HINTS } from './route.js';
import { readUiLoopSummary } from './ui.js';

export function executeVerify(args = {}, opts = {}) {
  const base = resolveBase(opts);
  const platform = opts.platform || process.platform;
  const isMac = platform === 'darwin';

  if (args.mode === 'docs') {
    return {
      skipped: true,
      reason:
        '纯文档变更（mode=docs）：没有代码变更 ⇒ 不构建、也不产出实机清单。' +
        '如果需要的是文档同步，见 kirara_docsync。',
      steps: [],
    };
  }
  if (args.mode === 'small') {
    return {
      skipped: true,
      reason: '小功能按约定免实机验证，仅需构建成功。如需真机确认，用 mode=full 重新调用。',
      steps: [],
    };
  }

  const p = findProject(args.project, base);
  if (!p) {
    return { skipped: true, reason: unknownProjectMessage(args.project, base), steps: [] };
  }
  const vars = placeholderVars(p);
  const purpose = args.purpose === 'ui-design' ? 'ui-design' : 'acceptance';
  const summary = String(args.summary || '');
  const saysAndroid = /\bandroid|安卓|apk|adb\b/i.test(summary);
  const iosFocus = Boolean(p.ios) && (IOS_SIGNALS.test(summary) || (isMac && !saysAndroid));
  const uiWork = purpose === 'ui-design' || UI_HINTS.test(summary) || INTERACTION_SIGNALS.test(summary);

  const stepsBase = [
    { action: '构建产物就绪，确认无错误输出', expected: 'kirara_build 返回 ok=true' },
  ];
  if (uiWork) {
    if (p.uiLoop) {
      const loop = readUiLoopSummary(base, p, opts.uiLoopDir);
      if (!loop.closed) {
        stepsBase.push({
          action:
            '（视觉环未闭环）先 kirara_ui(action="status") 看差什么：闭环 = ≥1 张截图 + ≥1 轮 review + 无未修 P0/P1',
          expected: `closed=true（当前 ${loop.shots} 张 / ${loop.iterations} 轮 / 未修 ${loop.openIssues.length} 条）`,
        });
      }
    }
    stepsBase.push({
      action: iosFocus
        ? '（UI 必经）截图走 kirara_ui(action="shot")；Xcode MCP 回传的 PNG 用 action="shot", paths=[...] 采纳进编号证据，再把路径传给本工具'
        : '（UI 必经）截取本次改动涉及的界面：同一窗口尺寸/主题下各状态一张，' +
          '存成 png 后把绝对路径传给 kirara_verify({ purpose: "ui-design", screenshots: [...] })',
      expected: iosFocus
        ? '每张截图（01-login / 02-logged-in / 03-wkwebview）都能看清改动区域；看不到的界面明确写「没截图」'
        : '每张截图都能看清改动区域；看不到的界面明确写「没截图」，不要用「应该没问题」代替',
    });
  }

  // 分步清单来自合同：`verify.steps`（默认）与 `verify.stepsIos`（iOS 侧）；留空的 action / expected 由调用方按本次改动补写。
  const rawSteps = (iosFocus && p.verify?.stepsIos?.length ? p.verify.stepsIos : p.verify?.steps) ?? [];
  const steps = [...stepsBase, ...rawSteps].map((s) => ({
    action: typeof s.action === 'string' ? fillPlaceholders(s.action, vars) : `按本次改动补写：${args.summary}`,
    expected: typeof s.expected === 'string' ? fillPlaceholders(s.expected, vars) : '按本次改动补写具体期望',
  }));
  if (uiWork) {
    steps.push({
      action: '按复核建议改完 UI 后，在同一状态下重新截图并再跑一次本工具（purpose=ui-design）',
      expected: '复核对齐：上一轮的 P0/P1 全部消失；没有「改了但没人看过」的样式改动',
    });
  }

  const howToInstall = fillPlaceholders(
    iosFocus && p.verify?.howToInstallIos
      ? p.verify.howToInstallIos
      : (p.verify?.howToInstall ?? (p.run ? '运行：cd {dir} && {run}' : '运行：{dir} 下按 {build} 产出的构建产物启动。')),
    vars,
  );

  const shots = args.screenshots || [];
  const visionNote =
    `\n   注意：${VISION_MODEL} 是当前唯一吃图的模型（ecnu-max 只吃文本）；` +
    '截图 exists=false 时先确认路径，别凭文件名猜内容。';
  const visionHead =
    `用 llm 服务以 provider=${VISION_PROVIDER} / model=${VISION_MODEL} 发起一次多模态请求：` +
    '把上面每张截图作为 ImageBlock（attachment）连同下面的提示一起发送 —— 「';
  const shotKind = iosFocus ? ' iOS 模拟器（iPhone）' : ' 实机';
  const uiDesignPrompt =
    `这是${shotKind.trim()}上的界面截图，本轮改动：${args.summary}。` +
    '请按「接下来要改什么代码」来评审，不要只给审美评价。逐条给出：' +
    '① 视觉层级与对齐：哪些元素的间距/字号/圆角/对齐与同屏其他元素不一致 —— 指名控件并给建议数值；' +
    '② 与改动目标的一致性：本次改动在截图里是否真的可见，是否挤压或破坏了原本正常的区域；' +
    '③ 明显缺陷：截断/溢出/对比度不足/缺失图标/缺空态与加载态/深色主题下不可读；' +
    '④ 每条按 P0/P1/P2 标注，写成「改哪个文件或控件 → 改成什么」；最后给可直接执行的修改清单。看不到就说看不到，不要臆测。」';
  const acceptancePrompt =
    `这是本轮改动的截图（${shotKind.trim()}），改动内容：${args.summary}。` +
    '请逐张判断：① 界面是否正常渲染（无白屏/错位/乱码/占位图）；' +
    '② 是否可见本次改动对应的 UI；③ 有无明显异常（错误弹窗、缺失图标、对比度问题）。' +
    '逐条给出「通过 / 不通过 + 依据」，最后给一句总体结论。不要臆测看不到的内容。」';
  const uiDesignTail =
    '\n   → 拿到清单后：先改 P0/P1，再按同一状态重新截图，重跑本工具复核，直到没有 P0/P1 为止。';
  const acceptanceTail = '\n   → 只要有一条「不通过」，修完必须重截复核，不要在没看图的情况下宣称完成。';

  let screenshotReview;
  if (shots.length) {
    screenshotReview = {
      provider: VISION_PROVIDER,
      model: VISION_MODEL,
      purpose,
      task: args.summary,
      screenshots: shots.map((s) => {
        const abs = resolve(String(s));
        return { path: abs, exists: existsSync(abs) };
      }),
      instruction:
        visionHead +
        (purpose === 'ui-design' ? uiDesignPrompt : acceptancePrompt) +
        (purpose === 'ui-design' ? uiDesignTail : acceptanceTail) +
        visionNote,
    };
  }

  let needScreenshots;
  if (uiWork && shots.length === 0) {
    needScreenshots = iosFocus
      ? '本轮是 iOS 侧 UI/界面改动，但没有传 screenshots。正确流程（**不要**改成向用户要图）：' +
        "① kirara_ui({ action: 'shot', platform: 'ios' }) 截一张（没装设备控制 MCP 也能用，走 simctl 兜底）；" +
        "若是 Xcode MCP 的 DeviceInteractionSynthesize 回传的 PNG，用 kirara_ui({ action: 'shot', paths: [...] }) 采纳进编号证据；" +
        '② 用 read_image 真正看图；③ 把路径传给 ' +
        `kirara_verify({ summary, project: '${p.key}', mode: 'full', purpose: 'ui-design', screenshots: [...] }) 复核。` +
        '在拿到并真正看过截图之前，不要宣称样式「已经对齐/和设计一致」；' +
        '在 Windows 上这一步无法本地完成，必须交接给 Mac，不能拿「构建通过」代替看图。'
      : '本轮是 UI/界面改动（summary 命中界面或交互词族，或 purpose=ui-design），但没有传 screenshots。' +
        `正确流程：${p.uiLoop ? "kirara_ui({ action: 'shot' }) 抓一张（或 action: 'shot', paths:[...] 采纳已有截图），用 read_image 看过之后，" : '先请用户提供实机截图（绝对路径），'}` +
        `再用 kirara_verify({ summary, project: '${p.key}', mode: 'full', purpose: 'ui-design', screenshots: [...] }) 复核；` +
        '在拿到截图之前，不要宣称样式「已经对齐/和设计一致」。';
  }

  return {
    skipped: false,
    steps,
    howToInstall,
    ...(needScreenshots === undefined ? {} : { needScreenshots }),
    ...(screenshotReview ? { screenshotReview } : {}),
  };
}
