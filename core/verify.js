/**
 * Verification checklist & screenshot review protocol generator (kirara_verify).
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { VISION_MODEL, VISION_PROVIDER, findProject } from './projects.js';
import { INTERACTION_SIGNALS, IOS_SIGNALS, UI_HINTS } from './route.js';
import { readUiLoopSummary } from './ui.js';

export function executeVerify(args = {}, opts = {}) {
  const base = opts.workspaceRoot;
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

  const p = findProject(args.project);
  const purpose = args.purpose === 'ui-design' ? 'ui-design' : 'acceptance';
  const summary = String(args.summary || '');
  const saysAndroid = /\bandroid|安卓|apk|adb\b/i.test(summary);
  const iosFocus = Boolean(p.ios) && (IOS_SIGNALS.test(summary) || (isMac && !saysAndroid));
  const uiWork = purpose === 'ui-design' || UI_HINTS.test(summary) || INTERACTION_SIGNALS.test(summary);

  const stepsBase = [
    { action: '构建产物就绪，确认无错误输出', expected: 'kirara_build 返回 ok=true' },
  ];
  if (uiWork) {
    if (p.key === 'media') {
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

  const perProject = {
    desktop: [
      { action: '以 Unpackaged 方式启动 Kirara_Server Core（推荐调试路径）', expected: '主窗口正常出现，无「启动失败」弹窗' },
      { action: '观察启动阶段：字体自查弹窗（仅首次）/ 登录页渲染', expected: '首次启动出现图标自查墙；否则直接进入登录页且无空窗闪帧' },
      { action: '登录 → 确认首页三容器（登录面板/快速开始/通知中心）入场动画', expected: '按序淡入 + 微上浮，通知中心带缩放弹出；遮罩「正在初始化中...」后首帧即有内容' },
      { action: '打开与该改动相关的方案页，触发一次真实交互', expected: { placeholder: '按本次改动补写具体期望' } },
      { action: '切换明暗主题与主题色各一次', expected: '改动涉及的控件即时跟随，无需刷新页面' },
      { action: '（若涉及 WebView2/RDP）打开方案后关闭实例', expected: '无 msedgewebview2 / sdl-freerdp 残留进程' },
    ],
    api: [
      { action: '启动 AppHost：dotnet run --project Kirara_Server-API.AppHost', expected: 'Aspire Dashboard 起来，Server 资源为 Healthy' },
      { action: '访问 /api/health 与 /health', expected: '返回健康状态，统一 ApiResponse 格式 { success, data, timestamp }' },
      { action: { placeholder: '按本次改动调用对应端点（含认证头）' }, expected: '返回结构与文档一致；未认证时返回 401' },
      { action: '（若改了表结构）确认升级脚本已执行', expected: 'docs/sql/init.sql 或 upgrade_vN_*.sql 已应用，EF 模型与库一致' },
    ],
    media: iosFocus
      ? [
          {
            action: `在 macOS 上跑 kirara_build({ project: 'media', target: 'ios' })（= bash ${p.ios.script}，设备 ${p.ios.device}）`,
            expected: '构建 PASS + 模拟器装上并启动；截图写进 iosApp/.tmp/ios-evidence/',
          },
          {
            action: '看脚本判定：`✅ 自检 PASS`（渲染 → Koin → 登录回调）与 `✅ T4 PASS`（WKWebView 跑到 SPA 就绪）',
            expected: '两条 ✅ 都要在；只有 `⚠️ 未见 SPA 就绪` = 网络/凭据/拦截页问题，别当「大概没事」',
          },
          {
            action: '登录 → 自动进媒体页 → WKWebView 加载真实站点',
            expected: '落在媒体页而非登录页；是 Jellyfin 的 SPA，不是 nginx 拦截页或白屏',
          },
          {
            action: '只有 simctl 做不到的事才开 DeviceHub 人肉复核',
            expected: `键盘/IME/手动点「手动登录」：open ${p.ios.simGui}`,
          },
          {
            action: '过一遍 iOS 静默坑（编译期抓不到）',
            expected:
              'Swift 里是 doInitKoinIos()；Run Script 要 export JAVA_HOME；路由钩子 documentStart 且只认最后一个事件；' +
              'setCookie 等回调再 load（完整清单见 P0 清单 §7/§10.3/§11.3）',
          },
          { action: '打开与该改动相关的界面并操作', expected: { placeholder: '按本次改动补写具体期望' } },
        ]
      : [
          { action: '把 app-debug.apk 装到真机（或 adb install -r）', expected: '安装成功；覆盖升级时本地数据保留' },
          { action: '冷启动 App，观察启动背景与进入动画', expected: '手机端专属背景优先，404 时回退通用背景；无白屏' },
          { action: '登录通行证 → 链接令牌 → 进入媒体页', expected: '自动登录成功，落在媒体页而非登录页' },
          { action: '打开与该改动相关的界面并操作', expected: { placeholder: '按本次改动补写具体期望' } },
          { action: '切到后台再切回，旋转屏幕（若涉及视频）', expected: '媒体页不重载；播放保留进度不退回首页' },
        ],
  };

  const steps = [...stepsBase, ...(perProject[p.key] || [])].map((s) => ({
    action: typeof s.action === 'string' ? s.action : `按本次改动补写：${args.summary}`,
    expected: typeof s.expected === 'string' ? s.expected : '按本次改动补写具体期望',
  }));
  if (uiWork) {
    steps.push({
      action: '按复核建议改完 UI 后，在同一状态下重新截图并再跑一次本工具（purpose=ui-design）',
      expected: '复核对齐：上一轮的 P0/P1 全部消失；没有「改了但没人看过」的样式改动',
    });
  }

  const howToInstall =
    p.key === 'media'
      ? iosFocus
        ? `运行：bash ${p.ios.script}（KIRARA_IOS_SELFTEST=1 KIRARA_IOS_T4=1）→ 截图在 ${p.ios.evidenceDir}/；` +
          '日志：`xcrun simctl get_app_container booted <bundleId> data` 下的 Documents/kirara.log。Windows 侧只能跑 klib 门禁。'
        : `安装：产物在 ${p.apk}（相对 ${p.dir}），用 adb install -r 或直接拷到手机安装。`
      : p.key === 'desktop'
        ? `运行：${p.dir} 下 Debug 构建产物（Unpackaged）。注意 app.manifest 要求管理员权限。`
        : `运行：cd ${p.dir} && ${p.run.cmd} ${p.run.args.join(' ')}`;

  const shots = args.screenshots || [];
  const visionNote =
    `\n   注意：${VISION_MODEL} 是当前唯一吃图的模型（ecnu-max 只吃文本）；` +
    '截图 exists=false 时先确认路径，别凭文件名猜内容。';
  const visionHead =
    `用 llm 服务以 provider=${VISION_PROVIDER} / model=${VISION_MODEL} 发起一次多模态请求：` +
    '把上面每张截图作为 ImageBlock（attachment）连同下面的提示一起发送 —— 「';
  const shotKind = iosFocus ? ' iOS 模拟器（iPhone）' : ' 实机';
  const uiDesignPrompt =
    `这是 Kirara 在${shotKind}上的界面截图，本轮改动：${args.summary}。` +
    '请按「接下来要改什么代码」来评审，不要只给审美评价。逐条给出：' +
    '① 视觉层级与对齐：哪些元素的间距/字号/圆角/对齐与同屏其他元素不一致 —— 指名控件并给建议数值；' +
    '② 与改动目标的一致性：本次改动在截图里是否真的可见，是否挤压或破坏了原本正常的区域；' +
    '③ 明显缺陷：截断/溢出/对比度不足/缺失图标/缺空态与加载态/深色主题下不可读；' +
    '④ 每条按 P0/P1/P2 标注，写成「改哪个文件或控件 → 改成什么」；最后给可直接执行的修改清单。看不到就说看不到，不要臆测。」';
  const acceptancePrompt =
    `这是 Kirara 改动的截图（${shotKind.trim()}），改动内容：${args.summary}。` +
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
        "kirara_verify({ summary, project: 'media', mode: 'full', purpose: 'ui-design', screenshots: [...] }) 复核。" +
        '在拿到并真正看过截图之前，不要宣称样式「已经对齐/和设计一致」；' +
        '在 Windows 上这一步无法本地完成，必须交接给 Mac，不能拿「构建通过」代替看图。'
      : '本轮是 UI/界面改动（summary 命中界面或交互词族，或 purpose=ui-design），但没有传 screenshots。' +
        `正确流程：${p.key === 'media' ? "kirara_ui({ action: 'shot' }) 抓一张（或 action: 'shot', paths:[...] 采纳已有截图），用 read_image 看过之后，" : '先请用户提供实机截图（绝对路径），'}` +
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
