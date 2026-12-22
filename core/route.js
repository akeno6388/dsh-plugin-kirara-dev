/**
 * Request routing (kirara_start / resolveRoute) with KIRARA_CALLER anti-reentrancy guard.
 */

import { docsForProject } from './docs.js';
import { pickDocTargets } from './docsync.js';
import { buildLineFor, findProject, IOS_SIGNALS, PROJECTS } from './projects.js';

export { IOS_SIGNALS };

export const EXPLICIT_REPO_SIGNALS = [
  { key: 'desktop', re: /kirara[_\s-]*(?:server[_\s-]*)?studio/i },
  { key: 'api', re: /kirara[_\s-]*(?:server[_\s-]*)?api/i },
  { key: 'media', re: /kirara[_\s-]*media/i },
];

export const ROUTE_SIGNALS = [
  {
    re: /winui|桌面|客户端|方案|令牌|实例|webview2|rdp|openvpn|jellyfin|界面|xaml|首页|评论|任务栏|托盘/i,
    key: 'desktop',
    ui: /评论|首页|界面|xaml|托盘|任务栏/i,
  },
  {
    re: /api|接口|服务端|后端|数据库|postgres|controller|signalr|minio|redis|aspire|迁移|sql|jwt|鉴权/i,
    key: 'api',
  },
  {
    re: /android|安卓|手机|apk|compose|kotlin|gradle|\bios\b|iphone|ipad|xcode|swiftui|simctl|wkwebview|模拟器|双端/i,
    key: 'media',
    ui: IOS_SIGNALS,
  },
];

export const UI_HINTS =
  /界面|视觉|渲染|布局|样式|配色|颜色|主题|暗色|深色|亮色|夜间|外观|字体|图标|动画|过渡|交互|开关|弹窗|按钮|菜单|页面|设置页|首页|详情页|标签页|列表页|截图|xaml|theme|dark|light|appearance/i;

export const INTERACTION_SIGNALS =
  /@|提醒|通知|提及|评论|回复|点赞|收藏|分享|私信|聊天|消息|弹幕|关注|粉丝|好友|订阅|推送|收件箱|对话/i;

export const DESTRUCTIVE_SIGNALS = /破坏性|删除|移除|下线|停用|重命名|重构|重写|替换|更换|回滚|架构调整/i;

export const HANDOFF_SIGNALS =
  /外协|外援|交给外部|让外部|改用外部|外部[^，。；\n]{0,6}(?:模型|agent|智能体|实现者|接手)|输出提示词/i;

export const DB_ACTION = /迁移|migration|改表|加表|建表|删表|加列|删列|改列|加索引|建索引|schema|ddl/i;
export const DB_OBJECT = /表|库|sql|字段|列|索引|实体|entity|ef\b|upgrade_v/i;

export const DOC_TARGET = /文档|readme|\.md\b|markdown|changelog|更新记录/i;
export const DOC_ACTION = /更新|同步|补充|补齐|编写|撰写|修订|整理|校对|完善|追加|翻译|归档/i;
export const DOC_STRUCTURE = /章节|段落|目录|条目|措辞|文案|标题|说明|描述|表格|示例|链接|错别字|排版|正文|注释/i;
export const DOC_CODE_OBJECT = /功能|页面|接口|端点|组件|按钮|逻辑|方法|函数|类\b|表结构|字段|索引|上传|下载|控件/i;

export function isDocsOnlyText(s) {
  const structure = DOC_STRUCTURE.test(s);
  return DOC_TARGET.test(s) && (DOC_ACTION.test(s) || structure) && (!DOC_CODE_OBJECT.test(s) || structure);
}

/**
 * 阻塞性决策（破坏性 / 数据库结构变更）。
 *
 * 必须在 docs-only 早退**之前**跑：2026-12-22 修的正是「早退把它们一起吞掉」——
 * 「删除旧的文档章节并同步 README」这类请求当时既不 blocked 也不带任何 decision，
 * brief 里只写一句「免构建、免实机验证」。
 */
function collectBlocking(s) {
  const reasons = [];
  const decisions = [];
  if (DESTRUCTIVE_SIGNALS.test(s)) {
    reasons.push('命中破坏性/不可逆操作关键词');
    decisions.push({
      id: 'scope',
      blocking: true,
      question:
        `该请求「${s.slice(0, 60)}」命中破坏性/不可逆操作。推进前请补齐两点：` +
        '① 具体改动对象与范围（哪个文件/类/接口/表，改成什么）；② 是否接受不可逆。',
      options: ['补充上述细节后确认', '只做最小改动', '只出方案不改代码'],
      recommend: '补充上述细节后确认',
    });
  }
  const dbChange = DB_ACTION.test(s) && DB_OBJECT.test(s);
  if (dbChange) {
    reasons.push('命中数据库结构变更（变更动作 + 数据对象同时出现）');
    decisions.push({
      id: 'schema',
      blocking: true,
      question:
        '涉及数据库结构变更。已核实（1.8.6 起）：启动自动迁移已移除（不再调用 MigrateAsync），' +
        '生产库 __EFMigrationsHistory 已删除；生效路径只有手动幂等 SQL —— ' +
        'docs/sql/init.sql（新库）+ 根目录 upgrade_vN_*.sql（旧库），Infrastructure/Migrations/ 仅作历史参考。' +
        '请补齐：① 改哪张表、哪些列（列名/类型/可空/默认值）？ ② init.sql 与 upgrade_vN_*.sql 是否都要同步更新？',
      options: [
        '确认：init.sql + upgrade_vN_*.sql 两份都改（新库/旧库都覆盖）',
        '只要 upgrade_vN_*.sql（生产库已存在）',
        '暂不改表结构',
      ],
      recommend: '确认：init.sql + upgrade_vN_*.sql 两份都改（新库/旧库都覆盖）',
    });
  }
  return { reasons, decisions, dbChange };
}

export function routeRequest(text, opts = {}) {
  const small = opts.small === true;
  const s = String(text || '');
  const keys = new Set();
  const interactionKeys = new Set();
  for (const sig of EXPLICIT_REPO_SIGNALS) {
    if (sig.re.test(s)) keys.add(sig.key);
  }
  if (keys.size > 0) {
    for (const sig of ROUTE_SIGNALS) {
      if (keys.has(sig.key) && sig.ui?.test(s)) interactionKeys.add(sig.key);
    }
  } else {
    for (const sig of ROUTE_SIGNALS) {
      if (!sig.re.test(s)) continue;
      keys.add(sig.key);
      if (sig.ui?.test(s)) interactionKeys.add(sig.key);
    }
  }
  const signalMatched = keys.size > 0;
  if (keys.size === 0) keys.add('desktop');

  const reasons = [];
  const decisions = [];
  const blocking = collectBlocking(s);
  if (blocking.dbChange) keys.add('api');

  const uiByHints = UI_HINTS.test(s);
  const uiBySignals = interactionKeys.size > 0;
  const uiByInteraction = !uiByHints && (uiBySignals || INTERACTION_SIGNALS.test(s));
  const uiChange = uiByHints || uiBySignals || uiByInteraction;

  const docsOnly = opts.docs === true || isDocsOnlyText(s);
  if (docsOnly) {
    const docReasons = [
      opts.docs
        ? '显式声明为纯文档变更（mode=docs）'
        : '命中纯文档变更（文档对象 ∧（文档动作 ∨ 文档结构词）∧ 无代码对象）—— 不产生代码变更 ⇒ 免构建、免实机验证',
    ];
    const docKeys = signalMatched ? [...keys] : PROJECTS.map((p) => p.key);
    return {
      keys: docKeys,
      decisions: blocking.decisions,
      deviceRequired: false,
      reasons: [docReasons[0], ...blocking.reasons],
      uiChange,
      iosFocus: IOS_SIGNALS.test(s),
      docsOnly: true,
      /** 文本命中的（不是 mode=docs 显式声明的）—— 显式 mode 覆盖时要靠它改写判定依据。 */
      docsOnlyByText: opts.docs !== true,
      handoffIntent: HANDOFF_SIGNALS.test(s),
    };
  }

  if (uiChange) {
    reasons.push(
      uiByHints
        ? '命中界面/视觉关键词（构建通过 ≠ 效果正确）'
        : uiBySignals
          ? `命中 ${[...interactionKeys].join('/')} 端的交互功能关键词（${s.match(INTERACTION_SIGNALS)?.[0] ?? '@/评论类'}）—— 构建通过 ≠ 业务正确`
          : '命中交互/社交功能关键词（构建通过 ≠ 效果正确）',
    );
  }

  reasons.push(...blocking.reasons);
  decisions.push(...blocking.decisions);

  const deviceRequired = uiChange || keys.has('media');
  const iosFocus = keys.has('media') && IOS_SIGNALS.test(s);

  if (uiChange && !small) {
    decisions.push({
      id: 'ui-verify',
      blocking: false,
      question: '本次是用户可见的界面变更，实机验收要点由谁定？',
      options: ['按 kirara_verify 的默认清单', '我来补充验收要点（哪些界面状态/主题/分辨率）'],
      recommend: '按 kirara_verify 的默认清单',
    });
  }
  if (!small && iosFocus) {
    decisions.push({
      id: 'ios-verify',
      blocking: false,
      question:
        '本次 iOS 侧改动怎么验？内环走 kirara_ui（截图 + 可选的 MCP 点按/输入），' +
        '全量自检（kirara_build target=ios）留给收敛后的验收；键盘/IME/手动登录这类仍要 DeviceHub 人肉复核。',
      options: [
        '先用实时视觉环（kirara_ui：plan → shot → 改 → review），收敛后再跑一次全量自检',
        '直接跑全量自检（kirara_build target=ios，约 4 分钟出 4 张图）',
        '只出清单，我在 Mac 上手动跑',
        '本轮不碰 iOS（只改 Android）',
      ],
      recommend: '先用实时视觉环（kirara_ui：plan → shot → 改 → review），收敛后再跑一次全量自检',
    });
  }
  if (!small && keys.has('media') && !iosFocus) {
    decisions.push({
      id: 'device',
      blocking: false,
      question: 'Android 端改动需要真机验证，本次是现在跑真机还是先出测试清单等你方便时跑？',
      options: ['先出测试清单', '现在就实机验证'],
      recommend: '先出测试清单',
    });
  }
  return { keys: [...keys], decisions, deviceRequired, reasons, uiChange, iosFocus, docsOnly: false, handoffIntent: HANDOFF_SIGNALS.test(s) };
}

export function resolveRoute(request, modeArg) {
  const wanted = String(modeArg || 'auto').trim() || 'auto';
  const wantAuto = wanted === 'auto';
  const probe = routeRequest(request, { docs: wanted === 'docs' });
  const blocked = probe.decisions.some((d) => d.blocking);
  const mode = wantAuto
    ? probe.docsOnly
      ? 'docs'
      : blocked || probe.deviceRequired
        ? 'full'
        : 'small'
    : ['docs', 'small', 'full'].includes(wanted)
      ? wanted
      : 'full';
  const small = mode === 'small';
  const docsOnly = mode === 'docs';
  const final = small ? routeRequest(request, { small: true }) : probe;
  const keys = final.keys;
  const iosFocus = final.iosFocus === true && keys.includes('media');
  const modeWhy = wantAuto
    ? docsOnly
      ? '自动判定：请求只涉及文档编写/同步（文档动作 ∧ 文档对象，且无代码对象）⇒ 免构建、免实机验证。'
      : blocked
        ? '自动判定：检测到阻塞性决策，按 full 处理（需实机验证 + 先拍板）。'
        : probe.deviceRequired
          ? '自动判定：请求涉及用户可见效果，不能按 small 处理（构建通过 ≠ 效果正确）。'
          : '自动判定：无阻塞项、未命中界面/交互信号，按 small 处理（构建成功即完成）。' +
            '⚠️ 自动判定可能漏判：若本次改动实际有用户可见效果，显式传 mode=full 覆盖。'
    : `显式指定 mode=${mode}（${docsOnly ? '纯文档变更，免构建' : small ? '构建成功即完成' : '需实机验证'}）。`;
  // 显式 mode 覆盖了「文本命中纯文档」的自动判定时，判定依据不能再写「免构建、免实机验证」：
  // 4 次真实外协的 brief 4/4 出现 mode=full / small 却写免构建的矛盾，外部实现者照着做就错了。
  const overriddenDocs = !wantAuto && !docsOnly && final.docsOnly === true && final.docsOnlyByText === true;
  const reasons = overriddenDocs
    ? [
        `显式 mode=${mode} 覆盖了自动判定（请求文本命中纯文档信号，但本轮按 ${mode} 执行）`,
        ...final.reasons.filter((r) => !r.includes('免构建、免实机验证')),
      ]
    : final.reasons;
  return {
    wantAuto,
    mode,
    modeWhy,
    small,
    docsOnly,
    blocked,
    keys,
    decisions: final.decisions,
    reasons,
    uiChange: final.uiChange,
    iosFocus,
    deviceRequired: final.deviceRequired,
    handoffIntent: final.handoffIntent === true,
  };
}

/**
 * Execute `kirara_start` (both `detail='full'` and `detail='route'`).
 * Enforces `KIRARA_CALLER=antigravity` anti-reentrancy by forcing `handoff=false`.
 */
export function executeStart(args = {}, opts = {}) {
  const base = opts.workspaceRoot;
  const docsyncMaxTargets = opts.docsyncMaxTargets ?? 4;
  const platform = opts.platform || process.platform;
  const caller = String(opts.caller ?? process.env.KIRARA_CALLER ?? '').trim().toLowerCase();
  const fromAntigravity = caller === 'antigravity';
  const request = String(args.request || '').trim();

  if (args.detail === 'route') {
    if (!args.mode || args.mode === 'auto') {
      return {
        mode: 'full',
        targets: [],
        decisions: [],
        plan: [],
        requiresDeviceVerification: false,
        nextStep:
          'STOP：detail="route" 需要显式传 mode —— 给 mode=docs / small / full（这条路径不做 auto 判定）。' +
          ' 需要自动判定时用 detail="full"（默认）。',
      };
    }
    const route = resolveRoute(request, args.mode);
    const smallRoute = args.mode === 'small';
    const docsRoute = args.mode === 'docs';
    const keys = route.keys;
    const decisions = route.decisions;
    const smallButNeedsDevice = smallRoute && route.deviceRequired;
    const handoffRequested = args.handoff === true || route.handoffIntent === true;
    const handoffRoute = !fromAntigravity && !route.docsOnly && handoffRequested;
    // 布窗：与 detail='full' 同口径。少了这一句，detail='route' 走外协时窗口永远不会 armed
    // （2026-12-01 重构把布窗从 impl.js 挪成 onArmWindow 回调却没接上，detail='full' 也一样漏）。
    if (handoffRoute && typeof opts.onArmWindow === 'function') opts.onArmWindow();

    const handoffPlan = [
      '需求拆分：把需求原文拆成可验收子项（每条「要什么 + 怎么算对」；禁止写文件路径、行号、根因、数值参数表）',
      decisions.some((d) => d.blocking)
        ? '先 ask_user_question 挂起拍板，拿到答复后再做知识库前置与 open'
        : `知识库前置：kirara_docs 检索目标文档 + kirara_profile 取端与约束（端：${keys.join(', ')}）`,
      'kirara_handoff(open)：request 传**拆分后的需求**，不是设计说明 / 根因 / 改法',
      'STOP（交接窗口）：等外部回执；期间读源码 / 构建 / 设备取证都会被 open 直接拒绝',
      '收尾：close 收回执 → kirara_docsync → kirara_verify → 需要时 kirara_release → kirara_summary',
    ];

    const routeTargets = keys.map((k) => {
      const p = findProject(k);
      return {
        key: p.key,
        title: p.title,
        dir: p.dir,
        buildLine: buildLineFor(p, platform),
        apk: p.apk ?? null,
        constraints: p.constraints,
        ...(p.ios ? { platforms: ['android', 'ios'], iosTargets: p.ios.targets } : {}),
      };
    });

    const plan = docsRoute
      ? [
          `解读：用 kirara_docs 检索目标文档现状（端：${keys.join(', ')}）`,
          '写作：直接编辑 .md —— 纯文档变更，不构建、不实机验证',
          '同步：kirara_docsync 判断该同步哪几篇 + 每篇改哪些章节',
          '总结：kirara_summary(mode=docs) 汇总',
        ]
      : handoffRoute
        ? handoffPlan
        : [
            `解读：用 kirara_docs 检索相关文档，确认现状与影响面（端：${keys.join(', ')}）`,
            decisions.length ? '定路线：先 ask_user_question 挂起拍板，得到答复后再继续' : '定路线：无需拍板，直接进入开发',
            '开发：按各端约束改代码（约束见 kirara_profile）',
            ...(route.uiChange && keys.includes('media')
              ? [
                  route.iosFocus
                    ? 'UI 内环（先做）：kirara_ui(action="plan") 发现 MCP/设备 → shot → 看图改 → review；每版 kirara_build(target="ios") 增量后回 shot'
                    : 'UI 内环（先做）：kirara_ui(action="plan") → shot → 看图改 → review；每版 kirara_build(target="android") 后回 shot',
                ]
              : []),
            `构建验证：逐端执行 kirara_build（${routeTargets.map((t) => t.key).join(', ')}）` +
              (route.uiChange && keys.includes('media') ? '（收敛后当验收跑一次）' : ''),
            ...(route.iosFocus
              ? [
                  'iOS 构建/验证：target=ios-klib 是 Windows 也能跑的门禁；target=ios-framework / ios 只能在 macOS 跑，' +
                    '其中 target=ios 一条命令出「构建 + 模拟器截图 + ✅/❌ 判定」',
                ]
              : []),
            smallRoute && !smallButNeedsDevice
              ? '完成：mode=small —— 构建成功即结束，不做实机验证'
              : '实机验证：kirara_verify 产出分步测试清单，交用户手动执行',
            '文档同步：kirara_docsync 判断该同步哪几篇 docs/ 下的 md，并按清单更新',
            '总结：kirara_summary 汇总（零变更轮次可跳过）',
          ];

    if (smallButNeedsDevice) {
      plan.splice(
        1,
        0,
        `⚠️ 提醒：本次请求命中「界面/交互」关键词（${route.reasons.join('；')}），构建通过 ≠ 效果正确，mode=small 仅代表你选择免实机验证，不代表可以跳过用户验收`,
      );
    }

    return {
      mode: args.mode,
      plan,
      targets: routeTargets,
      decisions,
      requiresDeviceVerification: docsRoute ? false : route.deviceRequired || !smallRoute,
      handoff: handoffRoute,
      nextStep: decisions.some((d) => d.blocking)
        ? 'STOP：存在阻塞性决策，必须先调用 ask_user_question 挂起，禁止先写代码。'
        : handoffRoute
          ? 'STOP（外协）：不要在 DSH 内探查或实现。需求拆分 + 知识库前置之后立刻 kirara_handoff(open)。'
          : fromAntigravity && handoffRequested
            ? '检测到 KIRARA_CALLER=antigravity（无头委派调用），已禁用 handoff 外协分支以防止循环委派；按常规内环执行。'
            : docsRoute
              ? '可以开始写文档；纯文档变更不需要 kirara_build。'
              : '可以开始开发；改完调用 kirara_build 验证，再用 kirara_docsync 定文档。',
    };
  }

  if (!request) {
    return {
      request: '',
      mode: 'small',
      modeWhy: '请求为空，无从路由。',
      reasons: [],
      targets: [],
      docsToRead: [],
      blocked: true,
      docsOnly: false,
      decisions: [
        {
          id: 'empty-request',
          blocking: true,
          question: '没有收到具体需求描述，请补充一句话说明要做什么。',
          options: [],
          recommend: '',
        },
      ],
      steps: [],
      nextAction: 'STOP：先向用户追问具体需求。',
    };
  }

  const { mode, modeWhy, reasons, docsOnly, blocked, keys, decisions, uiChange, iosFocus, small, handoffIntent } =
    resolveRoute(request, args.mode);

  const targets = keys.map((k) => {
    const p = findProject(k);
    return {
      key: p.key,
      title: p.title,
      dir: p.dir,
      buildLine: buildLineFor(p, platform),
      apk: p.apk ?? null,
      ...(p.ios
        ? {
            platforms: ['android', 'ios'],
            iosTargets: p.ios.targets,
            versionLock: p.ios.versionLock,
          }
        : {}),
    };
  });

  let docsToRead = [];
  if (docsOnly) {
    const { picked } = pickDocTargets(base, keys, request, [], docsyncMaxTargets);
    const grouped = new Map();
    for (const t of picked) {
      if (!grouped.has(t.project)) grouped.set(t.project, []);
      grouped.get(t.project).push(t.rel);
    }
    docsToRead = [...grouped].map(([k, docs]) => ({
      project: k,
      dir: findProject(k).dir,
      docs,
    }));
  }
  if (docsToRead.length === 0) {
    docsToRead = keys
      .map((k) => findProject(k))
      .map((p) => ({
        project: p.key,
        dir: p.dir,
        docs: docsForProject(base, p, iosFocus, request).slice(0, 4),
      }));
  }

  const uiLoop = uiChange && keys.includes('media');
  const handoffRequested = !docsOnly && (args.handoff === true || handoffIntent === true);
  const handoff = !fromAntigravity && handoffRequested;
  // 布窗（硬门禁的入口）：只有真的走外协分支才 armed；open 成功时由 handoff.js 清窗。
  if (handoff && typeof opts.onArmWindow === 'function') opts.onArmWindow();
  const finalReasons =
    fromAntigravity && handoffRequested
      ? [...reasons, '检测到 KIRARA_CALLER=antigravity（无头委派调用），已强制禁用 handoff 外协分支以防止循环委派']
      : reasons;

  const handoffSteps = [
    '需求拆分：把需求原文拆成可验收子项（每条「要什么 + 怎么算对」；禁止写文件路径、行号、根因、数值参数表）',
    blocked
      ? '先 ask_user_question 挂起拍板，拿到答复再做知识库前置与 open'
      : `知识库前置：kirara_docs 检索上面列出的文档（${keys.join(', ')}）+ kirara_profile 取端与约束`,
    'kirara_handoff(open)：request 传**拆分后的需求**，不是设计说明 / 根因 / 改法',
    'STOP（交接窗口）：等外部回执；期间读源码 / 构建 / 设备取证都会被 open 直接拒绝',
    '收尾：close 收回执 → kirara_docsync → kirara_verify → 需要时 kirara_release → kirara_summary',
  ];

  const steps = docsOnly
    ? [
        'kirara_docs 检索上面列出的目标文档现状（不要整篇读）',
        '直接编辑 .md —— 纯文档变更：不构建、不实机验证',
        'kirara_docsync 判断该同步哪几篇 + 每篇改哪些章节',
        'kirara_summary(mode=docs) 收尾',
      ]
    : handoff
      ? handoffSteps
      : [
          'kirara_docs 按关键词检索上面列出的文档（不要整篇读）',
          blocked ? '先 ask_user_question 挂起，拿到答复再动手' : '无阻塞项，直接开发',
          '按各端约束改代码（约束用 kirara_profile 取）',
          ...(uiLoop
            ? [
                iosFocus
                  ? 'UI 内环（先做，别等构建）：kirara_ui(action="plan") 发现 MCP/设备 → shot → 看图改 → review；每改一版 kirara_build(target="ios") 增量后回 shot'
                  : 'UI 内环（先做，别等构建）：kirara_ui(action="plan") → shot → 看图改 → review；每改一版 kirara_build(target="android") 后回 shot',
              ]
            : []),
          uiLoop
            ? `kirara_build 逐端验证：${keys.join(' → ')}（收敛后跑一次，作为验收而非迭代）`
            : `kirara_build 逐端验证：${keys.join(' → ')}`,
          ...(iosFocus
            ? [
                'iOS: 先 kirara_build({project:"media",target:"ios-klib"}) 编 klib（Windows 也能跑）；' +
                  '链接/出包/模拟器自检必须在 macOS 上 target=ios（一条命令出构建+截图+✅/❌）',
              ]
            : []),
          small
            ? 'mode=small：构建成功即结束，不做实机验证'
            : 'kirara_verify 产出分步实机测试清单交用户执行',
          'kirara_docsync 判断该同步哪几篇 docs/ 下的 md，并按它的清单更新',
          'kirara_summary 收尾（把改过的文档一并记上）',
        ];

  return {
    request,
    mode,
    modeWhy,
    docsOnly,
    reasons: finalReasons,
    targets,
    docsToRead,
    blocked,
    decisions,
    steps,
    handoff,
    nextAction: blocked
      ? 'STOP：调用 ask_user_question 挂起，禁止先写代码。'
      : handoff
        ? 'STOP（外协）：先做需求拆分 + kirara_docs 知识库前置，然后立刻 kirara_handoff(open)；' +
          '窗口内读源码 / 构建 / 设备取证都会被拒绝（那些是外部实现者的活）。'
        : fromAntigravity && handoffRequested
          ? '检测到 KIRARA_CALLER=antigravity，已强制禁用 handoff 外协分支以防止循环委派；按常规步骤在当前会话完成。'
          : docsOnly
            ? '按 docsToRead 逐篇编辑；纯文档变更不需要 kirara_build。'
            : iosFocus
              ? `先改代码；Windows 侧用 kirara_build({project:'media',target:'ios-klib'}) 当门禁，` +
                `链接/出包/模拟器截图与 ${keys.join('/')} 的其余验证按上面的步骤走。`
              : `开始改代码；改完用 kirara_build 验证 ${keys.join('/')}，再用 kirara_docsync 定文档。`,
  };
}
