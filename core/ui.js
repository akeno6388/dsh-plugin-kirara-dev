/**
 * Live visual loop (kirara_ui) —— 驱动合同里声明了 `uiLoop` 的那个端（真机 / 模拟器）。
 *
 * 证据目录、debug 包名、评审维度、预览说明都来自 `uiLoop`；iOS 起设备的脚本来自 `ios`。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { asStringList, clampText, tail } from './budget.js';
import { runProcess, runProcessToFile } from './platform.js';
import {
  buildTargets,
  expandHome,
  getProjects,
  iosPlan,
  projectDir,
  resolveBase,
  resolveDefaultTarget,
  targetStep,
  uiLoopProject,
} from './projects.js';

export function uiLoopRoot(base, p, override) {
  const raw = typeof override === 'string' ? override.trim() : '';
  if (raw) return resolve(expandHome(raw));
  const rel = p.uiLoop?.dir ?? join('.tmp', 'ui-loop');
  const declared = projectDir(base, p);
  if (existsSync(declared)) return join(declared, rel);
  const lowered = join(base, p.dir.toLowerCase());
  if (existsSync(lowered)) return join(lowered, rel);
  return join(declared, rel);
}

function uiStatePath(root) {
  return join(root, 'state.json');
}

function readUiState(file, platform) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.shots)) return parsed;
  } catch {
    /* initial or corrupted state */
  }
  return {
    v: 1,
    platform,
    startedAt: new Date().toISOString(),
    iterations: 0,
    shots: [],
    openIssues: [],
    lastReviewAt: '',
  };
}

function writeUiState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

export function readUiLoopSummary(base, p, override) {
  const root = uiLoopRoot(base, p, override);
  const state = readUiState(uiStatePath(root), 'auto');
  const shots = Array.isArray(state.shots) ? state.shots : [];
  const openIssues = Array.isArray(state.openIssues) ? state.openIssues : [];
  const iterations = Number(state.iterations) || 0;
  return {
    root,
    platform: typeof state.platform === 'string' ? state.platform : '',
    shots: shots.length,
    iterations,
    openIssues,
    closed: shots.length > 0 && iterations > 0 && openIssues.length === 0,
  };
}

function pickSimulator(jsonText, preferred) {
  let data;
  try {
    data = JSON.parse(String(jsonText || ''));
  } catch {
    return null;
  }
  const all = [];
  for (const list of Object.values(data?.devices ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const d of list) {
      if (!d || typeof d.udid !== 'string' || d.isAvailable === false) continue;
      all.push({ udid: d.udid, name: String(d.name ?? ''), state: String(d.state ?? '') });
    }
  }
  const iPhones = all.filter((d) => /iphone/i.test(d.name));
  const want = String(preferred || '').trim();
  const picked =
    (want ? all.find((d) => d.name === want) : undefined) ??
    iPhones.find((d) => /booted/i.test(d.state)) ??
    all.find((d) => /booted/i.test(d.state)) ??
    iPhones[0] ??
    all[0];
  return picked ?? null;
}

function parseAdbDevices(text) {
  return String(text || '')
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [serial, state] = line.split(/\s+/);
      return { serial: String(serial || ''), state: String(state || '') };
    })
    .filter((d) => d.serial && d.state);
}

function androidSdkRoot() {
  const fromEnv = String(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '').trim();
  if (fromEnv) return expandHome(fromEnv);
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const candidates = [
    join(home, 'Library', 'Android', 'sdk'),
    join(home, 'Android', 'Sdk'),
    join(home, 'AppData', 'Local', 'Android', 'Sdk'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function adbExe(platform = process.platform) {
  const isWin = platform === 'win32';
  const sdk = androidSdkRoot();
  const candidates = sdk ? [join(sdk, 'platform-tools', isWin ? 'adb.exe' : 'adb')] : [];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return isWin ? 'adb.exe' : 'adb';
}

export function discoverUiMcp(toolNames) {
  const byNamespace = new Map();
  for (const raw of Array.isArray(toolNames) ? toolNames : []) {
    if (typeof raw !== 'string' || !raw.startsWith('mcp__')) continue;
    const rest = raw.slice(5);
    const sep = rest.indexOf('__');
    if (sep <= 0) continue;
    const namespace = rest.slice(0, sep);
    const name = rest.slice(sep + 2);
    if (!namespace || !name) continue;
    if (!byNamespace.has(namespace)) byNamespace.set(namespace, []);
    byNamespace.get(namespace).push({ name, full: raw });
  }
  const pick = (list, re) => list.find((t) => re.test(t.name))?.full;
  const out = [];
  for (const [namespace, list] of byNamespace) {
    const screenshot = pick(list, /screenshot|capture|snapshot/i);
    const driver =
      pick(list, /synthesize/i) ??
      pick(list, /(^|_|-)tap|click|swipe/i) ??
      pick(list, /interaction|gesture/i);
    const uiTree = pick(list, /ui_?tree|hierarchy|describe_ui|elements_on_screen/i);
    const preview = pick(list, /preview/i);
    const app = pick(list, /installandrun/i) ?? pick(list, /install|launch|run_?project/i);
    if (!screenshot && !driver && !uiTree && !preview) continue;
    out.push({
      namespace,
      tools: list.length,
      ...(screenshot ? { screenshot } : {}),
      ...(driver ? { driver } : {}),
      ...(uiTree ? { uiTree } : {}),
      ...(preview ? { preview } : {}),
      ...(app ? { app } : {}),
    });
  }
  return out;
}

function describeUiMcp(entry) {
  const caps = [
    entry.screenshot && `截图=${entry.screenshot}`,
    entry.driver && `点按/输入=${entry.driver}`,
    entry.uiTree && `UI树=${entry.uiTree}`,
    entry.preview && `预览=${entry.preview}`,
    entry.app && `装/启=${entry.app}`,
  ].filter(Boolean);
  return `${entry.namespace}（${entry.tools} 个工具）: ${caps.join(' | ')}`;
}

function shellCwd(dir) {
  return existsSync(dir) ? dir : undefined;
}

async function probeIosDevice(dir, timeoutMs, preferred) {
  const command = 'xcrun simctl list devices -j';
  const listed = await runProcess('xcrun', ['simctl', 'list', 'devices', '-j'], shellCwd(dir), Math.min(timeoutMs, 30000));
  if (!listed.ok) {
    return {
      platform: 'ios',
      ok: false,
      command,
      error: `xcrun 不可用或未装 Xcode：${tail(listed.stderr || listed.stdout, 3).trim() || 'no output'}`,
    };
  }
  const sim = pickSimulator(listed.stdout, preferred);
  if (!sim) {
    return { platform: 'ios', ok: false, command, error: '本机没有可用模拟器：先在 Xcode → Settings → Components 装一个 iOS 运行时' };
  }
  return {
    platform: 'ios',
    ok: true,
    command,
    udid: sim.udid,
    name: sim.name,
    state: sim.state,
    booted: /booted/i.test(sim.state),
  };
}

async function probeAndroidDevice(dir, timeoutMs, platform) {
  const exe = adbExe(platform);
  const command = `${exe} devices`;
  const listed = await runProcess(exe, ['devices'], shellCwd(dir), Math.min(timeoutMs, 30000));
  if (!listed.ok) {
    const detail = (listed.stderr || listed.stdout || '').trim().split(/\r?\n/).slice(0, 1).join('');
    return {
      platform: 'android',
      ok: false,
      command,
      error:
        'adb 不可用：装 Android SDK Platform-Tools，或把 ANDROID_HOME 指到 SDK 根目录' +
        (detail ? `（原始输出：${detail.slice(0, 120)}）` : ''),
    };
  }
  const devices = parseAdbDevices(listed.stdout).filter((d) => /device|offline|unauthorized/i.test(d.state));
  const online = devices.filter((d) => d.state === 'device');
  if (!online.length) {
    return {
      platform: 'android',
      ok: false,
      command,
      adb: exe,
      error: devices.length
        ? `有设备但不可用（${devices.map((d) => `${d.serial}=${d.state}`).join(', ')}）：手机上点「允许 USB 调试」，或换一根数据线`
        : '本机没有在线的 Android 设备：插真机并开 USB 调试，或装 emulator 组件 + 建一台 AVD',
    };
  }
  return { platform: 'android', ok: true, command, adb: exe, serial: online[0].serial, devices: online.map((d) => d.serial) };
}

async function captureShot(device, file, dir, timeoutMs) {
  if (device.platform === 'ios') {
    const res = await runProcess('xcrun', ['simctl', 'io', device.udid, 'screenshot', file], shellCwd(dir), timeoutMs);
    if (res.ok && existsSync(file)) return { ok: true, file };
    return { ok: false, file, error: tail(res.stderr || res.stdout, 3).trim() || 'simctl screenshot 无输出' };
  }
  const res = await runProcessToFile(device.adb, ['-s', device.serial, 'exec-out', 'screencap', '-p'], shellCwd(dir), timeoutMs, file);
  if (res.ok && existsSync(file)) return { ok: true, file };
  return { ok: false, file, error: tail(res.stderr, 3).trim() || `adb screencap 退出码 ${res.code ?? 'n/a'}` };
}

function nextShotIndex(root, existing) {
  let max = Number(existing) || 0;
  try {
    for (const name of readdirSync(root)) {
      const m = /^shot-(\d+)\./i.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch {
    /* dir doesn't exist yet */
  }
  return max + 1;
}

export async function executeUi(args = {}, opts = {}) {
  const base = resolveBase(opts);
  const hostPlatform = opts.platform || process.platform;
  const isMac = hostPlatform === 'darwin';
  const uiBudget = opts.uiLoopBudgetChars ?? 2600;
  const maxShots = Math.max(1, opts.uiLoopMaxShots ?? 6);
  const timeout = opts.uiLoopTimeoutMs ?? 120000;
  const actionRaw = String(args.action || 'plan');
  const action = ['plan', 'shot', 'review', 'status'].includes(actionRaw) ? actionRaw : 'plan';
  const requested = String(args.platform || 'auto');
  const platform = requested === 'ios' || requested === 'android' ? requested : isMac ? 'ios' : 'android';
  const p = uiLoopProject(getProjects(base));
  if (!p) {
    return {
      action,
      platform,
      ok: false,
      text: clampText(
        '当前工作区没有登记 uiLoop 的端：kirara_ui 需要 devloop.yml 里某个项目声明 uiLoop（证据目录 / debug 包名 / 评审维度）。',
        uiBudget,
      ),
      loopDir: '',
      device: '',
      mcp: [],
      shots: [],
      iterations: 0,
      shotCount: 0,
      openIssues: 0,
      closed: false,
    };
  }
  const dir = projectDir(base, p);
  const axes = p.uiLoop.axes ?? [];
  const targetNames = buildTargets(p);
  const fullTarget = targetNames.find((t) => targetStep(p, t) === 'script') ?? targetNames.at(-1) ?? 'default';
  const primaryTarget = resolveDefaultTarget(p, 'win32');
  const loopDir = uiLoopRoot(base, p, opts.uiLoopDir);
  const stateFile = uiStatePath(loopDir);
  const state = readUiState(stateFile, platform);
  const note = String(args.note || '').trim();
  const givenPaths = asStringList(args.paths).slice(0, maxShots);
  const givenIssues = asStringList(args.issues).slice(0, 24);

  const toolNames = Array.isArray(opts.toolNames) ? opts.toolNames : [];
  const discoveryError = opts.discoveryError || '';
  const mcp = discoverUiMcp(toolNames);
  const mcpLines = mcp.length
    ? mcp.map((entry) => `  ${describeUiMcp(entry)}`)
    : [
        discoveryError
          ? `  （读不到宿主工具表：${discoveryError.slice(0, 80)} —— 按没有 MCP 处理，用 simctl / adb 兜底）`
          : '  （没发现设备控制类 MCP：下面用 simctl / adb 兜底，一样能出图）',
      ];

  const respond = (ok, body, extra = {}) => ({
    action,
    platform,
    ok,
    text: clampText(body, uiBudget),
    loopDir,
    device: extra.device ?? '',
    mcp: mcp.map((entry) => describeUiMcp(entry)),
    shots: extra.shots ?? [],
    iterations: Number(state.iterations) || 0,
    shotCount: Array.isArray(state.shots) ? state.shots.length : 0,
    openIssues: Array.isArray(state.openIssues) ? state.openIssues.length : 0,
    closed: Boolean(extra.closed),
  });

  if (!existsSync(dir)) {
    return respond(
      false,
      [
        `找不到 ${p.key} 仓库：${dir}`,
        `workspaceRoot 当前解析成 ${base} —— 这个目录下必须有 ${p.dir}（或同名小写）。`,
        '改法：在 profile 的 cordis.patch.yml 里给 kirara-dev 配 workspaceRoot，或设 DSH_WORKSPACE。',
      ].join('\n'),
    );
  }

  const loopLine = () =>
    `截图 ${(Array.isArray(state.shots) ? state.shots : []).length} 张 / 迭代 ${Number(state.iterations) || 0} 轮 / ` +
    `未修 ${(Array.isArray(state.openIssues) ? state.openIssues : []).length} 条`;

  const axesBlock = () =>
    axes.length
      ? [`看截图时按这 ${axes.length} 条逐条给「改哪个文件/控件 → 改成什么」：`, ...axes.map((a) => `- ${a}`)].join('\n')
      : '';

  if (action === 'status') {
    const summary = readUiLoopSummary(base, p, opts.uiLoopDir);
    const body = [
      `实时视觉环（${p.key} · ${summary.platform || platform}）`,
      `证据目录: ${summary.root}`,
      `状态: 截图 ${summary.shots} 张 / 迭代 ${summary.iterations} 轮 / 未修 P0-P1 ${summary.openIssues.length} 条 → ${summary.closed ? '已闭环 ✅' : '未闭环 ⚠️'}`,
      ...(summary.openIssues.length ? ['未修条目:', ...summary.openIssues.slice(0, 6).map((i) => `  - ${i}`)] : []),
      summary.closed
        ? '可以走 kirara_build + kirara_verify(purpose="ui-design") 收尾。'
        : 'UI 改动未闭环之前不要宣称「已经对齐 / 和设计一致」：先 kirara_ui(action="shot") 看一眼。',
    ].join('\n');
    return respond(true, body, { closed: summary.closed });
  }

  if (action === 'review') {
    state.platform = platform;
    state.iterations = (Number(state.iterations) || 0) + 1;
    state.lastReviewAt = new Date().toISOString();
    const seenShots = (Array.isArray(state.shots) ? state.shots : []).length;
    state.openIssues = givenIssues.length ? givenIssues : [];
    writeUiState(stateFile, state);
    const closed = seenShots > 0 && state.openIssues.length === 0;
    const lines = [`第 ${state.iterations} 轮 review（${p.key} · ${platform}）—— ${loopLine()}`];
    if (givenIssues.length) {
      lines.push(
        '',
        `记下 ${givenIssues.length} 条待改：`,
        ...givenIssues.slice(0, 8).map((i) => `  - ${i}`),
        givenIssues.length > 8 ? `  …（还有 ${givenIssues.length - 8} 条已入状态）` : '',
        '',
        '下一步：改代码 → kirara_build（增量）→ kirara_ui(action="shot") 重截 → 再看一遍。',
        '这些条目没清空之前，本轮 UI 改动算「未收敛」，不要写进总结当已完成。',
      );
    } else if (seenShots === 0) {
      lines.push('', '⚠️ 还没有任何截图就宣告收敛：这等于没看过。先 kirara_ui(action="shot") 截一张再 review。');
    } else {
      lines.push('', '✅ 这一轮无未修项：视觉环闭环。可以 kirara_build + kirara_verify(purpose="ui-design") 收尾。');
    }
    if (note) lines.push('', `本轮说明：${note}`);
    return respond(true, lines.filter((l) => l !== '').join('\n'), { closed });
  }

  const device =
    action === 'plan' || givenPaths.length === 0
      ? platform === 'ios'
        ? await probeIosDevice(dir, timeout, p.ios?.device ?? '')
        : await probeAndroidDevice(dir, timeout, hostPlatform)
      : null;
  const deviceLine = device
    ? device.ok
      ? platform === 'ios'
        ? `${device.name} (${device.udid.slice(0, 8)}…) ${device.booted ? '已启动' : '未启动'}`
        : `${device.serial} 在线`
      : `⚠️ ${device.error}`
    : '';

  if (action === 'shot') {
    const captured = [];
    const failures = [];
    const saved = state;
    const record = (target) => {
      saved.shots = [...(Array.isArray(saved.shots) ? saved.shots : []), { path: target, at: new Date().toISOString(), note }];
      captured.push(target);
    };

    if (givenPaths.length) {
      try {
        mkdirSync(loopDir, { recursive: true });
      } catch {
        /* copyFileSync will surface real errors */
      }
      for (const raw of givenPaths) {
        const abs = resolve(expandHome(raw));
        if (!existsSync(abs)) {
          failures.push(`${raw}（文件不存在：不要凭文件名猜内容，先确认路径）`);
          continue;
        }
        const ext = (/\.(png|jpe?g|webp)$/i.exec(abs)?.[0] ?? '.png').toLowerCase();
        const idx = nextShotIndex(loopDir, (Array.isArray(saved.shots) ? saved.shots : []).length);
        const target = join(loopDir, `shot-${String(idx).padStart(2, '0')}${ext}`);
        try {
          if (resolve(target) !== abs) copyFileSync(abs, target);
          record(target);
        } catch (error) {
          failures.push(`${raw}（复制失败：${String(error?.message ?? error)}）`);
        }
      }
    } else {
      if (!device?.ok) {
        return respond(
          false,
          [
            `抓不到截图（${p.key} · ${platform}）：${device?.error ?? '设备探测失败'}`,
            device ? `命令: ${device.command}` : '',
            'MCP:',
            ...mcpLines,
            '',
            '修好设备后重跑；或在别处拿到截图后用 kirara_ui(action="shot", paths=[...]) 采纳进来。',
          ]
            .filter((l) => l !== '')
            .join('\n'),
          { device: deviceLine },
        );
      }
      try {
        mkdirSync(loopDir, { recursive: true });
      } catch {
        /* ignore */
      }
      const idx = nextShotIndex(loopDir, (Array.isArray(saved.shots) ? saved.shots : []).length);
      const target = join(loopDir, `shot-${String(idx).padStart(2, '0')}.png`);
      const cap = await captureShot(device, target, dir, timeout);
      if (cap.ok) record(target);
      else failures.push(`截图失败：${cap.error}`);
    }

    if (captured.length) {
      saved.platform = platform;
      writeUiState(stateFile, saved);
      state.shots = saved.shots;
      state.platform = platform;
    }
    const body = [
      `${captured.length ? `截了 ${captured.length} 张` : '没拿到截图'}（${p.key} · ${platform}）${deviceLine ? ` · 设备 ${deviceLine}` : ''}`,
      ...captured.map((c) => `  - ${c}`),
      ...(failures.length ? ['失败:', ...failures.map((f) => `  - ${f}`)] : []),
      captured.length
        ? '下一步（顺序别换）：① 用 read_image 逐张看；② 再按下面 8 条给可落地修改项。'
        : '先修上面这些失败项；实在拿不到设备截图时，用 kirara_ui(action="shot", paths=[每张绝对路径]) 采纳别处的截图。',
      captured.length ? axesBlock() : '',
      captured.length ? `当前 ${loopLine()}；改完再 kirara_ui(action="review", issues=[...]) 记一轮。` : '',
    ]
      .filter((l) => l !== '')
      .join('\n');
    return respond(captured.length > 0, body, { shots: captured, device: deviceLine, closed: false });
  }

  const plan = p.ios ? iosPlan(p.ios, dir, hostPlatform) : null;
  const xcode = mcp.find((entry) => /xcode|ios|apple/i.test(entry.namespace));
  const nativeFirst = mcp.filter((entry) => (/xcode|ios|apple/i.test(entry.namespace) ? platform === 'ios' : platform === 'android'));
  const driver = (nativeFirst.find((entry) => entry.driver) ?? mcp.find((entry) => entry.driver))?.driver ?? '';
  const preview = platform === 'ios' ? (nativeFirst.find((entry) => entry.preview) ?? mcp.find((entry) => entry.preview))?.preview ?? '' : '';
  const iosSteps = [
    `1. 起设备并装包：${plan ? plan.script.line : '（合同未登记 iOS 自检脚本）'}` +
      (xcode?.app ? `（或在 Xcode MCP 里走 ${xcode.app}）` : '') +
      ' —— 一次把「构建 + 装模拟器 + 启动」做完；之后每轮只走增量。',
    '2. 看一眼：kirara_ui(action="shot")，拿到路径后用 read_image 真正看图（这一步不能跳）。',
    driver
      ? `3. 走到目标界面：simctl 不能点、不能打字 → 用 ${driver}（tap 传坐标、type 传文本）；点完再 shot 一次。`
      : `3. 走到目标界面：没发现可点按的 MCP → 用 DeviceHub 人肉点，或改 ${plan ? basename(plan.script.args[0]) : '自检脚本'} 的自检开关直达该屏。`,
    `4. 改代码 → kirara_build({ project: '${p.key}', target: '${fullTarget}' })（增量链接）→ 回第 2 步。`,
    '5. 收敛：kirara_ui(action="review", issues=[]) → kirara_build + kirara_verify(purpose="ui-design") 收尾。',
  ];
  const androidSteps = [
    `1. 装包并启动：${adbExe(hostPlatform)} install -r ${p.apk} → ${adbExe(hostPlatform)} shell monkey -p ${p.uiLoop.androidAppId ?? ''} 1` +
      '（debug 变体的包名带 .debug 后缀，装错包会看到旧界面）。',
    '2. 看一眼：kirara_ui(action="shot")，再用 read_image 看图（这一步不能跳）。',
    driver
      ? `3. 走到目标界面：${driver}（或 adb shell input tap X Y / input text ...），到点后再 shot 一次。`
      : `3. 走到目标界面：${adbExe(hostPlatform)} shell input tap X Y / input text ...，到点后再 shot 一次。`,
    `4. 改代码 → kirara_build({ project: '${p.key}', target: '${primaryTarget}' }) → 回第 1 步（重装 debug 包）。`,
    '5. 收敛：kirara_ui(action="review", issues=[]) → kirara_build + kirara_verify(purpose="ui-design") 收尾。',
  ];
  const body = [
    `实时视觉环（${p.key} · ${platform}）`,
    deviceLine ? `设备: ${deviceLine}` : '',
    `证据: ${loopDir}   当前 ${loopLine()}`,
    'MCP:',
    ...mcpLines,
    preview ? `预览快通道: ${preview}（${p.uiLoop.previewNote ?? '只覆盖预览能渲染到的部分'}）` : '',
    '',
    '按这个顺序转（每轮只等一次增量构建 + 一张截图，不再等全量自检）:',
    ...(platform === 'ios' ? iosSteps : androidSteps),
    '',
    axesBlock(),
    '',
    '规则：review 里还有 issues 就不算完成；连着看两张都没发现新问题，才有资格写总结。',
  ]
    .filter((l) => l !== '')
    .join('\n');
  return respond(true, body, { device: deviceLine, closed: false });
}
