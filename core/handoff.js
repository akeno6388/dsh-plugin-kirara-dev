import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { findProject, PROJECTS, buildLineFor, projectDir, SAFETY_RULES } from './projects.js';
import {
  changeBelongsToProject,
  docScopes,
  docsForProject,
  featureTokens,
  searchDocScopes,
} from './docs.js';
import { resolveRoute } from './route.js';
import { runRealBuild } from './build.js';
import { isTargetSupported, availableBuildTargets } from './platform.js';
import {
  atomicWriteFile,
  atomicWriteJson,
  hasKiraraWorkspaceMarker,
  normalizeLf,
  readJsonUtf8,
  resolveWorkspaceRoot,
  toPosix,
  toWorkspaceRelPath,
} from './workspace.js';
import { briefMarkdown, CLOSE_PROMPT, handoffPrompt } from './prompts.js';

export const HANDOFF_RUN_RE = /^KH-\d{8}-\d{4}(?:-\d+)?$/;
export const HANDOFF_SAFE_ID_RE = /^\d{8}-\d{6}-[A-Za-z0-9-]+$/;
export const HANDOFF_STATUS = ['done', 'partial', 'blocked'];

function handoffMetaPath(base, targetPath) {
  try {
    return toWorkspaceRelPath(base, targetPath);
  } catch {
    return toPosix(targetPath);
  }
}

export function handoffRoot(base, opts = {}) {
  const configured = String(opts.handoffDir || process.env.KIRARA_HANDOFF_DIR || '').trim();
  if (configured) return resolve(base, configured);
  const primary = join(base, '.kirara-dev', 'handoff');
  if (existsSync(join(primary, 'latest.json'))) return primary;
  const legacyAlt = join(base, '.kirara-handoff');
  if (!existsSync(primary) && existsSync(join(legacyAlt, 'latest.json'))) {
    return legacyAlt;
  }
  return primary;
}

export function handoffStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const clock = `${p(now.getHours())}${p(now.getMinutes())}`;
  return {
    runId: `KH-${date}-${clock}`,
    display: `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`,
    iso: now.toISOString(),
  };
}

export function handoffNewRunId(root, baseId) {
  let candidate = baseId;
  let n = 2;
  while (existsSync(join(root, candidate))) candidate = `${baseId}-${n++}`;
  return candidate;
}

export function handoffRunDir(root, runId) {
  const id = String(runId || '').trim();
  if (!HANDOFF_RUN_RE.test(id) && !HANDOFF_SAFE_ID_RE.test(id)) return null;
  const dir = resolve(root, id);
  const rel = relative(resolve(root), dir);
  if (!rel || rel.startsWith('..') || rel.includes(`${sep}..`)) return null;
  return dir;
}

export function handoffNewestRun(root) {
  try {
    const names = readdirSync(root)
      .filter((n) => HANDOFF_RUN_RE.test(n))
      .sort();
    return names.length ? names[names.length - 1] : null;
  } catch {
    return null;
  }
}

export function readLatestHandoff(root) {
  const latestPath = join(root, 'latest.json');
  if (!existsSync(latestPath)) return null;
  try {
    const data = readJsonUtf8(latestPath);
    if (data && typeof data === 'object' && (data.runId || data.id)) {
      return data;
    }
  } catch {
    return null;
  }
  return null;
}

export function handoffExtractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return {
      ok: false,
      error: '回执为空：close 需要外部实现者按 brief 第 9 节的 JSON 模板回传。',
    };
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const fenced = fence ? fence[1].trim() : '';
  const candidates = [
    ...(fenced ? [{ text: fenced, shape: 'fenced' }] : []),
    { text: raw, shape: 'bare' },
  ];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate.text);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return { ok: true, value, shape: candidate.shape };
      }
    } catch {
      /* try next candidate */
    }
  }
  return {
    ok: false,
    error: '回执里没有可解析的 JSON 对象：整段 JSON 或 ```json 围栏都可以，但必须是对象。',
  };
}

export function handoffStringList(value, max = 20) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim())
    .slice(0, max);
}

export function handoffCodeHints(base, docHits, opt = {}) {
  const max = Math.max(1, opt.max ?? 6);
  const budgetChars = Math.max(120, opt.budgetChars ?? 450);
  const hints = [];
  const seen = new Set();
  const scopes = docScopes(base, null);
  let used = 0;
  for (const hit of Array.isArray(docHits) ? docHits : []) {
    if (hints.length >= max) break;
    const scope = scopes.find((s) => s.p.key === hit.project);
    if (!scope) continue;
    const rec = scope.idx.files.find((f) => f.rel === hit.file);
    if (!rec || !rec.frontmatterFiles?.length) continue;
    for (const entry of rec.frontmatterFiles) {
      if (hints.length >= max) break;
      const relEntry = toPosix(String(entry || ''))
        .replace(/^\.?\//, '')
        .trim();
      if (!relEntry || /[{}*?]/.test(relEntry)) continue;
      const abs = join(projectDir(base, scope.p), ...relEntry.split('/').filter(Boolean));
      let isDir = false;
      try {
        isDir = statSync(abs).isDirectory();
      } catch {
        continue;
      }
      const shown = `${scope.p.dir}/${relEntry}${isDir && !relEntry.endsWith('/') ? '/' : ''}`;
      if (seen.has(shown)) continue;
      const lineChars = 4 + shown.length + 16;
      if (used + lineChars > budgetChars && hints.length) break;
      seen.add(shown);
      used += lineChars + 1;
      hints.push({ path: shown, from: String(rec.num || '') });
    }
  }
  return hints;
}

export function handoffCheckReport(runDir, textOrObj, runId) {
  let raw;
  let shape = 'object';
  if (textOrObj && typeof textOrObj === 'object' && !Array.isArray(textOrObj)) {
    raw = textOrObj;
  } else {
    const parsed = handoffExtractJson(textOrObj);
    if (!parsed.ok) return { ok: false, missing: [], error: parsed.error };
    raw = parsed.value;
    shape = parsed.shape;
  }

  const missing = [];
  const status = String(raw.status || '')
    .trim()
    .toLowerCase();
  if (!HANDOFF_STATUS.includes(status)) missing.push('status（必须是 done / partial / blocked）');
  const summary = String(raw.summary || '').trim();
  if (!summary) missing.push('summary（一句话说清做了什么）');
  if (!Array.isArray(raw.changed)) missing.push('changed（数组；每项至少要有 file）');
  if (missing.length) {
    return { ok: false, missing, error: '回执不符合契约，未写入 report.json' };
  }

  const changed = raw.changed
    .map((c) =>
      typeof c === 'string'
        ? { file: c.trim(), why: '' }
        : { file: String(c?.file ?? '').trim(), why: String(c?.why ?? '').trim() },
    )
    .filter((c) => c.file);

  const commands = (Array.isArray(raw.commands) ? raw.commands : [])
    .map((c) => ({
      cmd: String(c?.cmd ?? '').trim(),
      ...(typeof c?.exit === 'number' ? { exit: c.exit } : {}),
      ...(c?.note == null || c.note === '' ? {} : { note: String(c.note) }),
    }))
    .filter((c) => c.cmd);

  const rawShots = Array.isArray(raw.screenshots)
    ? raw.screenshots
    : Array.isArray(raw.shots)
      ? raw.shots
      : [];
  const shotsDir = resolve(runDir, 'shots');
  const shotsPrefix = `${shotsDir}${sep}`.toLowerCase();
  const screenshots = rawShots.map((s) => {
    const original = String(typeof s === 'string' ? s : (s?.path ?? '')).trim();
    const rel = original.replace(/^\.?[\\/]/, '').replace(/^shots[\\/]/i, '');
    const abs = rel ? resolve(shotsDir, rel) : '';
    const inside = Boolean(abs) && abs.toLowerCase().startsWith(shotsPrefix);
    let exists = false;
    if (inside) {
      try {
        exists = statSync(abs).isFile();
      } catch {
        exists = false;
      }
    }
    return {
      path: original || '(空路径)',
      exists,
      ...(inside ? {} : { outside: true }),
      ...(typeof s?.state === 'string' && s.state ? { state: s.state } : {}),
      ...(typeof s?.note === 'string' && s.note ? { note: s.note } : {}),
    };
  });

  const v = raw.verification && typeof raw.verification === 'object' ? raw.verification : {};
  const buildState = String(v.build || '')
    .trim()
    .toLowerCase();
  const uiState = String(v.uiLoop || '').trim();
  const verification = {
    build: ['ok', 'failed', 'skipped'].includes(buildState) ? buildState : 'skipped',
    uiLoop: ['closed', 'open', 'n/a'].includes(uiState) ? uiState : 'n/a',
    acceptance: (Array.isArray(v.acceptance) ? v.acceptance : [])
      .map((a) => ({
        item: String(a?.item ?? '').trim(),
        result: String(a?.result ?? '').trim(),
        ...(a?.evidence == null || a.evidence === '' ? {} : { evidence: String(a.evidence) }),
      }))
      .filter((a) => a.item),
  };

  const openIssues = handoffStringList(raw.openIssues);
  const risks = handoffStringList(raw.risks);
  const blockedBy = typeof raw.blockedBy === 'string' ? raw.blockedBy.trim() : '';
  const executedOn = typeof raw.executedOn === 'string' ? raw.executedOn.trim() : '';
  const missingScreenshots = screenshots.filter((s) => !s.exists).map((s) => s.path);

  const value = {
    runId,
    status,
    summary,
    changed,
    commands,
    screenshots,
    verification,
    docsHint: handoffStringList(raw.docsHint),
    openIssues,
    missingScreenshots,
    ...(risks.length ? { risks } : {}),
    ...(executedOn ? { executedOn } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(raw.buildResults && typeof raw.buildResults === 'object' ? { buildResults: raw.buildResults } : {}),
  };
  return { ok: true, missing: [], value, shape };
}

export function handoffStatVerification(base, v) {
  const files = (v.changed || []).map((c) => {
    const raw = String(c.file || '').trim();
    let exists = false;
    let outside = false;
    if (raw) {
      const abs = resolve(base, raw);
      const rel = relative(base, abs);
      outside = !rel || rel.startsWith('..') || rel.includes(`${sep}..`);
      if (!outside) {
        try {
          exists = statSync(abs).isFile();
        } catch {
          exists = false;
        }
      }
    }
    return { file: raw, exists, ...(outside ? { outside: true } : {}) };
  });
  const screenshots = (v.screenshots || []).map((s) => ({
    path: s.path,
    exists: s.exists === true,
    ...(s.outside ? { outside: true } : {}),
  }));
  return {
    files,
    screenshots,
    changedMissing: files.filter((f) => !f.exists).map((f) => f.file),
    screenshotsMissing: screenshots.filter((s) => !s.exists).map((s) => s.path),
  };
}

export async function handoffRerunVerification(base, v, opts = {}) {
  const changedFiles = (v.changed || []).map((c) => String(c.file || '').trim()).filter(Boolean);
  const keys = PROJECTS.filter((p) => changedFiles.some((f) => changeBelongsToProject(f, p))).map(
    (p) => p.key,
  );
  if (!keys.length) {
    return {
      runs: [],
      mismatches: [],
      note: changedFiles.length
        ? 'changed[] 没有落在任何一个子项目目录下（路径要写成 <仓库目录>/… 才能据此选端复跑）'
        : 'changed 为空，没有可复跑的端',
    };
  }
  const reported = String(v.verification?.build || 'skipped');
  const runs = [];
  const mismatches = [];
  for (const key of keys) {
    const p = findProject(key);
    const projectFiles = changedFiles.filter((f) => changeBelongsToProject(f, p));
    const androidOnlyMedia =
      key === 'media' &&
      projectFiles.length > 0 &&
      projectFiles.every((f) => /\/app\//i.test(f) && !/iosApp|iosMain|appleMain/i.test(f));
    const rerunTarget = androidOnlyMedia ? 'android' : 'auto';
    const cap = isTargetSupported(key, rerunTarget);
    if (!cap.supported) {
      runs.push({
        project: key,
        status: 'skipped_unsupported_platform',
        skipped: true,
        ok: true,
        hostPlatform: process.platform,
        supportedPlatforms: cap.supportedPlatforms,
        command: `${p.build.cmd} ${p.build.args.join(' ')}`,
        durationMs: 0,
        timedOut: false,
      });
      continue;
    }
    let r;
    try {
      r = await runRealBuild(base, p, rerunTarget, opts);
    } catch (err) {
      r = {
        ok: false,
        command: '',
        durationMs: 0,
        timedOut: false,
        errors: [String(err?.message ?? err)],
      };
    }
    if (r.skipped || r.status === 'skipped_unsupported_platform') {
      runs.push({
        project: key,
        status: 'skipped_unsupported_platform',
        skipped: true,
        ok: true,
        hostPlatform: r.hostPlatform || process.platform,
        command: r.command || '',
        durationMs: 0,
        timedOut: false,
      });
      continue;
    }
    runs.push({
      project: key,
      command: r.command || '',
      ok: r.ok === true,
      durationMs: r.durationMs || 0,
      timedOut: r.timedOut === true,
      ...(r.exitCode == null ? {} : { exitCode: r.exitCode }),
      ...(r.errors?.length ? { errors: r.errors.slice(0, 3) } : {}),
    });
    if (reported === 'ok' && r.ok !== true) mismatches.push(`${key} 回执写 ok，DSH 复跑失败`);
    if (reported === 'failed' && r.ok === true) mismatches.push(`${key} 回执写 failed，DSH 复跑通过`);
  }
  return {
    runs,
    mismatches,
    note:
      reported === 'skipped' ? '回执写 build=skipped，DSH 代跑了一次（不算矛盾）' : '',
  };
}

function updateLatestJson(dirRoot, base, { runId, dir, status, openedOn, executedOn, updatedAt }) {
  const latestPath = join(dirRoot, 'latest.json');
  const existing = readLatestHandoff(dirRoot) || {};
  const payload = {
    schemaVersion: 1,
    id: runId,
    runId,
    dir: handoffMetaPath(base, dir),
    status,
    openedOn: openedOn || existing.openedOn || process.platform,
    ...(executedOn ? { executedOn } : existing.executedOn ? { executedOn: existing.executedOn } : {}),
    updatedAt: updatedAt || new Date().toISOString(),
  };
  atomicWriteJson(latestPath, payload);
  return latestPath;
}

export function executeHandoffOpen(args, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const posixBase = toPosix(base);
  const isProfileDir = /(?:^|\/)(?:\.dsh|dsh)\/profiles(?:\/|$)/i.test(posixBase);
  if (isProfileDir && !hasKiraraWorkspaceMarker(base)) {
    return {
      ok: false,
      action: 'open',
      error: `当前工作区落在 DSH profile 目录（${base}）且不含任何 Kirara 子仓库，已阻止静默写入交接单。`,
      nextStep:
        '请先运行 `node bin/kirara-setup.js --workspace <Kirara工作区根目录>` 生成 ~/.kirara-dev/config.json，' +
        '或在 profile / 环境变量中显式配置 workspaceRoot / KIRARA_WORKSPACE_ROOT。',
    };
  }
  const dirRoot = handoffRoot(base, opts);
  const handoffDocHits = opts.handoffDocHits ?? 5;
  const handoffDocLineChars = opts.handoffDocLineChars ?? 180;
  const violations = Array.isArray(opts.violations) ? opts.violations : [];

  const request = String(args.request || '').trim();
  if (!request) {
    return {
      ok: false,
      action: 'open',
      error: 'open 需要 request（用户需求原文）。',
      nextStep: '把用户那句话原样传进 request 再试。',
    };
  }

  const route = resolveRoute(request, args.mode);
  if (violations.length && args.force !== true) {
    return {
      ok: false,
      action: 'open',
      error:
        '交接窗口内 DSH 已经做过具体探查，本次 open 被拒绝 —— ' +
        violations.map((x) => `${x.why}（${x.name}×${x.n}）`).join('；'),
      missing: violations.map((x) => x.name),
      nextStep:
        '按分工，需求拆分 + 知识库前置之后就该立刻 open；代码探查 / 构建 / 设备取证属于外部实现者。' +
        '先重新 kirara_start(handoff) 清空窗口再 open；确实需要先在 DSH 里复现时传 force:true（越界事实会写进 brief）。',
    };
  }

  if (typeof opts.onClearWindow === 'function') opts.onClearWindow();

  const stamp = handoffStamp();
  const runId = handoffNewRunId(dirRoot, stamp.runId);
  const dir = join(dirRoot, runId);
  const briefPath = join(dir, 'brief.md');
  const promptPath = join(dir, 'prompt.md');

  const targets = route.keys.map((k) => {
    const p = findProject(k);
    return {
      key: p.key,
      title: p.title,
      dir: p.dir,
      stack: p.stack,
      tfm: p.tfm ?? null,
      command: `${p.build.cmd} ${p.build.args.join(' ')}`,
      buildLine: buildLineFor(p),
      ...(p.ios ? { klibLine: `${p.build.cmd} ${p.ios.klibTasks.join(' ')}` } : {}),
      artifact: p.apk ?? null,
      constraints: p.constraints,
      docs: docsForProject(base, p, route.iosFocus, request).slice(0, 4),
      ...(p.ios
        ? {
            ios: {
              pitfalls: p.ios.pitfalls,
              versionLock: p.ios.versionLock,
              evidenceDir: p.ios.evidenceDir,
              docsHint: 'app/docs/Kirara Media iOS P0 Mac 执行清单.md',
            },
          }
        : {}),
    };
  });

  const keywords = featureTokens(request, []).slice(0, 8);
  const hits = keywords.length
    ? searchDocScopes(
        docScopes(base, null).filter((s) => route.keys.includes(s.p.key)),
        { keywords, maxHits: handoffDocHits, docsLineChars: handoffDocLineChars },
      ).hits
    : [];
  const docHits = hits
    .slice(0, handoffDocHits)
    .map((h) => ({ project: h.project, file: h.file, line: h.line, text: h.text }));
  const codeHints = handoffCodeHints(base, docHits, { max: 6, budgetChars: 450 });
  const executor = String(args.executor || '') === 'chat' ? 'chat' : 'file';
  const wantInline = args.inline === true || executor === 'chat';

  const checklist = route.docsOnly
    ? [
        '只编辑 .md —— 纯文档变更，不构建、不截图',
        '回执 changed[] 列出真的改过的文档路径',
        'status 用 done / partial（没有需要实机复核的东西）',
      ]
    : [
        '读 brief.md 第 5 节列出的文档定位代码（别整篇读）',
        `按第 3 节的命令真跑构建：${route.keys.join(' → ')}（exit 0 才算过）`,
        ...(route.uiChange
          ? ['UI 改动：按第 7 节做视觉环，截图写进 shots/，看完再改，收敛后再截一次']
          : []),
        '按第 9 节的 JSON 模板回执：status / summary / changed[] 必填',
      ];

  const ctx = {
    runId,
    generatedAt: stamp.display,
    workspaceRoot: base,
    dir,
    briefPath,
    promptPath,
    request,
    mode: route.mode,
    modeWhy: route.modeWhy,
    reasons: route.reasons,
    blocked: route.blocked,
    decisions: route.decisions,
    docsOnly: route.docsOnly,
    uiChange: route.uiChange,
    iosFocus: route.iosFocus,
    targets,
    docHits,
    codeHints,
    executor,
    safety: SAFETY_RULES,
    forcedExploration: violations.map((x) => `${x.why}（${x.name}×${x.n}）`),
  };
  const brief = normalizeLf(briefMarkdown(ctx));
  const prompt = normalizeLf(handoffPrompt(ctx));

  mkdirSync(join(dir, 'shots'), { recursive: true });
  atomicWriteFile(
    join(dir, 'README.txt'),
    'DSH 与外部实现者之间的交接目录：brief.md / prompt.md 给外部模型，receipt.json 由外部回执写入，report.md / report.json 由 kirara_handoff(close) 写入。\n' +
      '截图写进 shots/。不要删这个目录 —— 删了回执就找不回来了。\n',
  );
  atomicWriteFile(briefPath, brief);
  atomicWriteFile(promptPath, prompt);
  atomicWriteJson(join(dir, 'brief.json'), {
    schemaVersion: 1,
    runId,
    generatedAt: stamp.display,
    request,
    mode: route.mode,
    modeWhy: route.modeWhy,
    reasons: route.reasons,
    blocked: route.blocked,
    docsOnly: route.docsOnly,
    uiChange: route.uiChange,
    iosFocus: route.iosFocus,
    targets: targets.map((t) => ({
      key: t.key,
      title: t.title,
      dir: t.dir,
      stack: t.stack,
      command: t.command,
      buildLine: t.buildLine,
      ...(t.klibLine ? { klibLine: t.klibLine } : {}),
      ...(t.artifact ? { artifact: t.artifact } : {}),
      constraints: t.constraints,
      docs: t.docs,
    })),
    docHits,
    codeHints,
    safety: SAFETY_RULES,
    checklist,
  });

  const relDir = handoffMetaPath(base, dir);
  const meta = {
    schemaVersion: 1,
    id: runId,
    runId,
    status: 'open',
    openedAt: stamp.iso,
    openedOn: process.platform,
    executedOn: null,
    closedAt: null,
    projects: route.keys,
    mode: route.mode,
    executor,
    files: {
      brief: `${relDir}/brief.md`,
      prompt: `${relDir}/prompt.md`,
      briefJson: `${relDir}/brief.json`,
      receipt: `${relDir}/receipt.json`,
      shotsDir: `${relDir}/shots`,
    },
  };
  atomicWriteJson(join(dir, 'meta.json'), meta);
  updateLatestJson(dirRoot, base, {
    runId,
    dir,
    status: 'open',
    openedOn: process.platform,
    updatedAt: stamp.iso,
  });

  return {
    ok: true,
    action: 'open',
    runId,
    dir,
    briefPath,
    promptPath,
    prompt,
    mode: route.mode,
    targets: targets.map((t) => ({
      key: t.key,
      title: t.title,
      dir: t.dir,
      buildLine: t.buildLine,
    })),
    checklist,
    safety: SAFETY_RULES,
    ...(wantInline ? { brief } : {}),
    ...(violations.length
      ? { openIssues: violations.map((x) => `交接前已越界探查：${x.why}（${x.name}×${x.n}）`) }
      : {}),
    nextStep:
      (executor === 'chat'
        ? `把返回值里的 brief 正文整段交给外部实现者（它读不到本地文件；prompt.md 也已按 chat 形态写好）；`
        : `把 prompt.md 的内容（或上面的粘贴块）交给外部实现者（或在 Antigravity 中运行 /kirara-pickup）；`) +
      `它干完写入 receipt.json（或回传 JSON）后用 kirara_handoff({ action: 'close', runId: '${runId}' }) 收回。` +
      '收到回执后走收尾：close → kirara_docsync → kirara_verify → 需要时 kirara_release → kirara_summary。',
  };
}

export function executeHandoffPickup(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const dirRoot = handoffRoot(base, opts);
  const latest = readLatestHandoff(dirRoot);
  const wanted = String(args.runId || latest?.runId || latest?.id || '').trim();
  const runId = wanted || handoffNewestRun(dirRoot);
  if (!runId) {
    return {
      ok: false,
      error: `交接目录里还没有任何任务：${dirRoot}`,
      nextStep: '先由 DSH 执行 kirara_handoff({ action: "open", request }) 创建交接任务。',
    };
  }
  const dir = handoffRunDir(dirRoot, runId);
  if (!dir || !existsSync(dir)) {
    return {
      ok: false,
      runId,
      error: `交接目录不存在：${join(dirRoot, runId)}`,
      nextStep: '确认工作区根目录或 runId 是否正确。',
    };
  }
  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? readJsonUtf8(metaPath) : null;
  if (meta && meta.status !== 'open') {
    return {
      ok: false,
      runId,
      status: meta.status,
      error: `当前最新任务 ${runId} 状态为 "${meta.status}"（仅 status="open" 可接取，严禁误读旧单）。`,
      nextStep:
        meta.status === 'ready_to_close'
          ? '该任务已提交回执，请回到 DSH 执行 kirara_handoff(close) 收尾。'
          : '请等待 DSH 打开新的交接任务。',
    };
  }
  const promptPath = join(dir, 'prompt.md');
  const briefPath = join(dir, 'brief.md');
  const prompt = existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : '';
  const brief = args.includeBrief === true && existsSync(briefPath) ? readFileSync(briefPath, 'utf8') : '';
  return {
    ok: true,
    runId,
    workspaceRoot: base,
    dir: handoffMetaPath(base, dir),
    status: meta?.status || 'open',
    ...(meta ? { meta } : {}),
    briefPath: handoffMetaPath(base, briefPath),
    promptPath: handoffMetaPath(base, promptPath),
    shotsDir: handoffMetaPath(base, join(dir, 'shots')),
    receiptPath: handoffMetaPath(base, join(dir, 'receipt.json')),
    prompt,
    ...(brief ? { brief } : {}),
    hostPlatform: process.platform,
    supportedBuildTargets: availableBuildTargets(process.platform),
  };
}

export function executeHandoffSubmitReceipt(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const dirRoot = handoffRoot(base, opts);
  const latest = readLatestHandoff(dirRoot);
  const wanted = String(args.runId || args.handoffId || latest?.runId || latest?.id || '').trim();
  const runId = wanted || handoffNewestRun(dirRoot);
  if (!runId) {
    return { ok: false, error: `交接目录里还没有任何 run：${dirRoot}` };
  }
  const dir = handoffRunDir(dirRoot, runId);
  if (!dir || !existsSync(dir)) {
    return { ok: false, runId, error: `该 run 目录不存在：${join(dirRoot, runId)}` };
  }
  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? readJsonUtf8(metaPath) : null;
  if (meta?.status === 'closed' && args.force !== true) {
    return {
      ok: false,
      runId,
      error: `任务 ${runId} 已关闭（status=closed），不能再覆盖回执。`,
    };
  }

  const rawInput = args.receipt ?? args;
  const checked = handoffCheckReport(dir, rawInput, runId);
  if (!checked.ok) {
    return {
      ok: false,
      runId,
      error: checked.error,
      ...(checked.missing?.length ? { missing: checked.missing } : {}),
    };
  }
  const v = checked.value;
  const nowIso = new Date().toISOString();
  const executedOn = v.executedOn || process.platform;
  const normalizedChanged = v.changed.map((c) => ({
    file: toPosix(c.file),
    ...(c.why ? { why: c.why } : {}),
  }));
  const receiptPayload = {
    schemaVersion: 1,
    handoffId: runId,
    runId,
    executedOn,
    submittedAt: nowIso,
    status: v.status,
    summary: v.summary,
    changed: normalizedChanged,
    commands: v.commands,
    screenshots: v.screenshots,
    shots: v.screenshots.map((s) => toPosix(s.path)),
    verification: v.verification,
    docsHint: v.docsHint,
    openIssues: v.openIssues,
    ...(v.risks ? { risks: v.risks } : {}),
    ...(v.buildResults ? { buildResults: v.buildResults } : {}),
    ...(v.blockedBy ? { blockedBy: v.blockedBy } : {}),
  };

  const receiptPath = join(dir, 'receipt.json');
  atomicWriteJson(receiptPath, receiptPayload);

  if (meta) {
    atomicWriteJson(metaPath, {
      ...meta,
      status: 'ready_to_close',
      executedOn,
      receiptSubmittedAt: nowIso,
    });
  }
  updateLatestJson(dirRoot, base, {
    runId,
    dir,
    status: 'ready_to_close',
    openedOn: meta?.openedOn,
    executedOn,
    updatedAt: nowIso,
  });

  return {
    ok: true,
    runId,
    status: 'ready_to_close',
    executedOn,
    receiptPath: handoffMetaPath(base, receiptPath),
    changed: normalizedChanged.map((c) => c.file),
    nextStep: '已写入 receipt.json 并推进状态为 ready_to_close，请回到 DSH 说“收尾”。',
  };
}

export function renderHandoffReportMarkdown({
  runId,
  meta,
  reportValue,
  verification,
  openIssues = [],
  verifyMode = 'off',
  closedAt = '',
  parsedFrom = 'bare',
  fromReceiptFile = false,
  extraNotes = '',
  nextStep = '',
}) {
  const v = reportValue || {};
  const ver = verification || v.verification || {};
  const projects = Array.isArray(meta?.projects) && meta.projects.length ? meta.projects.join(', ') : '(未记录)';
  const mode = meta?.mode || '(未记录)';
  const openedOn = meta?.openedOn || '(未知)';
  const executedOn = ver.executedOn || v.executedOn || meta?.executedOn || '(未知)';
  const verifiedOn = ver.verifiedOn || process.platform;
  const sourceLabel = fromReceiptFile ? `${parsedFrom} (receipt.json)` : parsedFrom;

  const lines = [
    `# 外协收尾报告 · ${runId}`,
    '',
    '## 基本信息',
    '',
    '| 字段 | 值 |',
    '| --- | --- |',
    `| 状态 (\`status\`) | \`${v.status || 'unknown'}\` |`,
    `| 涉及端 (\`projects\`) | ${projects} |`,
    `| 模式 (\`mode\`) | \`${mode}\` |`,
    `| 打开平台 (\`openedOn\`) | \`${openedOn}\` |`,
    `| 执行平台 (\`executedOn\`) | \`${executedOn}\` |`,
    `| 校验平台 (\`verifiedOn\`) | \`${verifiedOn}\` |`,
    `| 收尾时间 (\`closedAt\`) | ${closedAt || '(未记录)'} |`,
    `| 回执来源 (\`parsedFrom\`) | \`${sourceLabel}\` |`,
    '',
    '## 执行摘要',
    '',
    v.summary || '（无摘要）',
  ];

  if (v.blockedBy) {
    lines.push('', `> **阻塞原因 (\`blockedBy\`)**：${v.blockedBy}`);
  }

  lines.push('', '## 改动文件', '');
  const changed = Array.isArray(v.changed) ? v.changed : [];
  const statFiles = Array.isArray(ver.dshStat?.files) ? ver.dshStat.files : null;
  if (changed.length === 0) {
    lines.push('无文件改动。');
  } else {
    for (const c of changed) {
      const statMatch = statFiles?.find((f) => f.file === c.file);
      const statTag = statMatch
        ? statMatch.outside
          ? ' [越界路径]'
          : statMatch.exists
            ? ' [已存在]'
            : ' [缺失]'
        : '';
      lines.push(`- \`${c.file}\`${statTag}${c.why ? ` — ${c.why}` : ''}`);
    }
  }

  lines.push('', '## 构建与校验结果', '');
  lines.push(`- **回执自述构建 (\`build\`)**：\`${ver.build || 'skipped'}\``);
  lines.push(`- **DSH 核验模式 (\`verifyBuild\`)**：\`${verifyMode}\``);

  if (Array.isArray(v.commands) && v.commands.length > 0) {
    lines.push('', '### 执行命令', '');
    for (const cmd of v.commands) {
      const exitLabel = cmd.exit === undefined ? 'n/a' : String(cmd.exit);
      lines.push(`- \`${cmd.cmd}\` (exit=${exitLabel}${cmd.note ? `, ${cmd.note}` : ''})`);
    }
  }

  if (v.buildResults && typeof v.buildResults === 'object' && Object.keys(v.buildResults).length > 0) {
    lines.push('', '### 分端构建结果 (`buildResults`)', '');
    for (const [k, val] of Object.entries(v.buildResults)) {
      lines.push(`- \`${k}\`: ${typeof val === 'string' ? val : JSON.stringify(val)}`);
    }
  }

  if (ver.dshStat) {
    const missingFiles = ver.dshStat.changedMissing || [];
    const missingShots = ver.dshStat.screenshotsMissing || [];
    lines.push('', '### DSH 磁盘核验 (`dshStat`)', '');
    lines.push(
      `- **改动文件**：${
        missingFiles.length ? `缺失 ${missingFiles.length} 项（${missingFiles.join(', ')}）` : `${ver.dshStat.files?.length || 0} 项均存在`
      }`,
    );
    lines.push(
      `- **截图文件**：${
        missingShots.length ? `缺失 ${missingShots.length} 张（${missingShots.join(', ')}）` : `${ver.dshStat.screenshots?.length || 0} 张均存在`
      }`,
    );
  }

  if (Array.isArray(ver.dshRerun)) {
    lines.push('', '### DSH 复跑校验 (`dshRerun`)', '');
    if (ver.dshRerun.length === 0) {
      lines.push('- 无可复跑的子项目。');
    } else {
      for (const r of ver.dshRerun) {
        if (r.status === 'skipped_unsupported_platform' || r.skipped) {
          const supported = Array.isArray(r.supportedPlatforms) && r.supportedPlatforms.length
            ? r.supportedPlatforms.join(', ')
            : '其他平台';
          lines.push(
            `- \`${r.project}\`：\`skipped_unsupported_platform\`（当前宿主机 \`${r.hostPlatform || process.platform}\` 不支持，仅支持 \`${supported}\`）`,
          );
        } else {
          const sec = ((r.durationMs || 0) / 1000).toFixed(1);
          lines.push(
            `- \`${r.project}\`：${r.ok ? '通过' : '失败'}（${sec}s${r.exitCode == null ? '' : `, exit=${r.exitCode}`}） — \`${r.command}\``,
          );
        }
      }
    }
    if (ver.dshRerunNote) lines.push(`- **说明**：${ver.dshRerunNote}`);
    if (Array.isArray(ver.dshRerunMismatch) && ver.dshRerunMismatch.length > 0) {
      lines.push(`- **不一致告警**：${ver.dshRerunMismatch.join('；')}`);
    }
  }

  lines.push('', '## 视觉环与验收核验', '');
  lines.push(`- **视觉环状态 (\`uiLoop\`)**：\`${ver.uiLoop || 'n/a'}\``);
  const shots = Array.isArray(v.screenshots) ? v.screenshots : [];
  const okShots = shots.filter((s) => s.exists).length;
  lines.push(`- **截图核验**：${okShots}/${shots.length} 张存在`);
  for (const s of shots) {
    const stateLabel = s.outside ? '越界路径' : s.exists ? '存在' : '缺失';
    const metaParts = [s.state, s.note].filter(Boolean);
    lines.push(`  - \`${s.path}\` [${stateLabel}]${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}`);
  }
  const missingScreenshots = Array.isArray(v.missingScreenshots) ? v.missingScreenshots : [];
  if (missingScreenshots.length > 0) {
    lines.push('', `> **缺失截图提示**：以下 ${missingScreenshots.length} 张截图在 \`shots/\` 下未找到：${missingScreenshots.map((p) => `\`${p}\``).join('、')}`);
  }

  const acceptance = Array.isArray(ver.acceptance) ? ver.acceptance : [];
  lines.push('', '### 验收项', '');
  if (acceptance.length === 0) {
    lines.push('无。');
  } else {
    for (const a of acceptance) {
      lines.push(`- ${a.item}：**${a.result || 'unknown'}**${a.evidence ? `（证据：\`${a.evidence}\`）` : ''}`);
    }
  }

  if (Array.isArray(v.docsHint) && v.docsHint.length > 0) {
    lines.push('', '## 文档同步提示', '');
    for (const h of v.docsHint) lines.push(`- ${h}`);
  }

  if (extraNotes) {
    lines.push('', '## 原始附注', '', extraNotes);
  }

  lines.push('', '## 遗留风险与后续建议', '');
  const risks = Array.isArray(v.risks) ? v.risks : [];
  if (risks.length === 0 && openIssues.length === 0) {
    lines.push('无遗留风险或未决问题。');
  } else {
    if (risks.length > 0) {
      lines.push('### 遗留风险 (`risks`)', '');
      for (const r of risks) lines.push(`- ${r}`);
      lines.push('');
    }
    if (openIssues.length > 0) {
      lines.push('### 未决问题 (`openIssues`)', '');
      for (const issue of openIssues) lines.push(`- ${issue}`);
      lines.push('');
    }
  }
  if (nextStep) {
    lines.push(`**下一步**：${nextStep}`);
  }

  return normalizeLf(`${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`);
}

export async function executeHandoffClose(args, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const dirRoot = handoffRoot(base, opts);
  const latest = readLatestHandoff(dirRoot);
  const wanted = String(args.runId || '').trim();
  let runId;
  if (wanted) {
    if (!handoffRunDir(dirRoot, wanted)) {
      return {
        ok: false,
        action: 'close',
        runId: wanted,
        error: `runId 非法或越界：${wanted}（只接受 KH-YYYYMMDD-HHMM 形态，且必须落在交接目录内）`,
        nextStep: '不传 runId 时自动取最新一次交接。',
      };
    }
    runId = wanted;
  } else {
    runId = String(latest?.runId || latest?.id || '').trim() || handoffNewestRun(dirRoot);
    if (!runId) {
      return {
        ok: false,
        action: 'close',
        error: `交接目录里还没有任何 run：${dirRoot}`,
        nextStep: '先 action=open 生成交接包。',
      };
    }
  }
  const dir = handoffRunDir(dirRoot, runId);
  if (!dir || !existsSync(dir)) {
    return {
      ok: false,
      action: 'close',
      runId,
      error: `该 run 目录不存在：${join(dirRoot, runId)}`,
      nextStep: '先 action=open，或把 runId 改成交接目录里真实存在的那一个。',
    };
  }

  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? readJsonUtf8(metaPath) : null;
  if (meta?.status === 'closed' && args.force !== true) {
    return {
      ok: false,
      action: 'close',
      runId,
      error: `交接任务 ${runId} 已处于 closed 状态（如需重新校验并覆盖报告，请传 force: true）。`,
      nextStep: '若要重跑校验可传 force: true；否则开始下一轮任务。',
    };
  }

  let report = String(args.report || '');
  let fromReceiptFile = false;
  const receiptPath = join(dir, 'receipt.json');
  if (!report.trim()) {
    if (existsSync(receiptPath)) {
      report = readFileSync(receiptPath, 'utf8');
      fromReceiptFile = true;
    } else {
      return {
        ok: false,
        action: 'close',
        runId,
        error: 'close 需要 report（或先由外部实现者写入 receipt.json）。',
        nextStep: '把外部实现者回传的 JSON 传进 report，或确认 receipt.json 已生成。',
      };
    }
  }

  const checked = handoffCheckReport(dir, report, runId);
  if (!checked.ok) {
    return {
      ok: false,
      action: 'close',
      runId,
      error: checked.error,
      ...(checked.missing.length ? { missing: checked.missing } : {}),
      nextStep: '按 brief.md 第 9 节补齐后重新 close（本次未写入 report.json）。',
    };
  }

  const v = checked.value;
  const reportPath = join(dir, 'report.md');
  const reportJsonPath = join(dir, 'report.json');

  const verifyMode = ['stat', 'rerun'].includes(String(args.verifyBuild || ''))
    ? String(args.verifyBuild)
    : 'off';
  const verifyIssues = [];
  let dshStat;
  let dshRerun;
  if (verifyMode !== 'off') {
    dshStat = handoffStatVerification(base, v);
    if (dshStat.changedMissing.length) {
      verifyIssues.push(
        `DSH stat：changed[] 里 ${dshStat.changedMissing.length} 个路径不存在（${dshStat.changedMissing.slice(0, 2).join(', ')}）`,
      );
    }
  }
  if (verifyMode === 'rerun') {
    dshRerun = await handoffRerunVerification(base, v, opts);
    if (dshRerun.mismatches.length) {
      verifyIssues.push(`DSH 复跑与回执自述不一致：${dshRerun.mismatches.slice(0, 2).join('；')}`);
    }
  }

  const executedOn = v.executedOn || meta?.executedOn || undefined;
  const verification = {
    ...v.verification,
    ...(executedOn ? { executedOn } : {}),
    verifiedOn: process.platform,
    ...(dshStat ? { dshStat } : {}),
    ...(dshRerun
      ? { dshRerun: dshRerun.runs, ...(dshRerun.note ? { dshRerunNote: dshRerun.note } : {}) }
      : {}),
    ...(dshRerun?.mismatches?.length ? { dshRerunMismatch: dshRerun.mismatches } : {}),
  };

  const stamp = handoffStamp();
  const openIssues = [...v.openIssues, ...verifyIssues];
  const changedFiles = v.changed.map((c) => c.file);
  const nextStep =
    (verifyIssues.length ? `⚠️ ${verifyIssues.join('；')}。` : '') +
    (v.status === 'done'
      ? '外部实现者报告 done。'
      : v.status === 'partial'
        ? '外部实现者报告 partial：先看 openIssues / blockedBy，别把半成品当完成。'
        : '外部实现者报告 blocked：先处理 blockedBy，再决定是否继续。') +
    (changedFiles.length
      ? ''
      : 'changed 为空：本轮没有可同步的代码改动，docsync 只会按需求描述兜底。') +
    (v.missingScreenshots.length
      ? `截图缺失 ${v.missingScreenshots.length} 张（${v.missingScreenshots.slice(0, 3).join(', ')}），视觉证据不完整。`
      : '') +
    CLOSE_PROMPT;

  const extraNotes =
    checked.shape === 'fenced'
      ? report.replace(/```(?:json)?\s*[\s\S]*?```/i, '').trim()
      : '';
  const reportMarkdown = renderHandoffReportMarkdown({
    runId,
    meta,
    reportValue: v,
    verification,
    openIssues,
    verifyMode,
    closedAt: stamp.display,
    parsedFrom: checked.shape,
    fromReceiptFile,
    extraNotes,
    nextStep,
  });

  atomicWriteFile(reportPath, reportMarkdown);
  atomicWriteJson(reportJsonPath, {
    schemaVersion: 1,
    closedAt: stamp.display,
    parsedFrom: checked.shape,
    ...v,
    verification,
  });

  if (meta) {
    atomicWriteJson(metaPath, {
      ...meta,
      status: 'closed',
      closedAt: stamp.iso,
      ...(executedOn ? { executedOn } : {}),
      files: {
        ...(meta.files && typeof meta.files === 'object' ? meta.files : {}),
        reportJson: handoffMetaPath(base, reportJsonPath),
        reportMd: handoffMetaPath(base, reportPath),
      },
    });
  }
  if (!latest || latest.runId === runId || latest.id === runId) {
    updateLatestJson(dirRoot, base, {
      runId,
      dir,
      status: 'closed',
      openedOn: meta?.openedOn,
      executedOn,
      updatedAt: stamp.iso,
    });
  }

  return {
    ok: true,
    action: 'close',
    runId,
    status: v.status,
    summary: v.summary,
    changed: changedFiles,
    commands: v.commands,
    screenshots: v.screenshots,
    verification,
    docsHint: v.docsHint,
    openIssues,
    missingScreenshots: v.missingScreenshots,
    ...(v.blockedBy ? { blockedBy: v.blockedBy } : {}),
    reportPath,
    reportJsonPath,
    nextStep,
  };
}

export async function executeHandoff(args, opts = {}) {
  const action = String(args.action || '').trim();
  if (action === 'open') return executeHandoffOpen(args, opts);
  if (action === 'close') return executeHandoffClose(args, opts);
  return {
    ok: false,
    action: action || '(空)',
    error: 'action 只能是 open 或 close。',
    nextStep: 'action=open 生成交接包；action=close 收回执。',
  };
}
