/**
 * devloop.yml 合同：只写 YAML、零代码改动就能让一个陌生工作区跑通整套工具。
 *
 * 验收口径（计划里的「通用化验收」）：
 *   1. 临时工作区 + 两个虚构项目（单目标 / 多目标），profile / start / docs / docsync / verify / build / release 全通；
 *   2. 任何输出里都不出现内置 Kirara 预设的字面量（工具名 kirara_* 除外）；
 *   3. 合同不合法时按「文件名 + 逐条原因」报错，不静默回落预设；
 *   4. 没有合同时回落到预设，行为与 0.5.0 一致；
 *   5. docs/examples/devloop.yml 始终合法，且其中三个预设项目与 core/presets/kirara.json 一致；
 *   6. 仓库旁边的真实工作区如果有 devloop.yml，server_app 那一段也过一遍（没有就跳过，不依赖用户机器）。
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../core/yaml-lite.js';
import { ContractError, DEVLOOP_FILE, getProjects, loadContract, normalizeContract, presetProjects, validateContract } from '../core/contract.js';
import { docIssuesHint, executeProfile } from '../core/profile.js';
import { executeStart } from '../core/route.js';
import { executeDocs } from '../core/docs.js';
import { executeDocsync } from '../core/docsync.js';
import { executeBuild } from '../core/build.js';
import { executeVerify } from '../core/verify.js';
import { executeRelease } from '../core/release.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temps = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** 两个虚构项目的合同：alpha 是单目标（default 键），beta 是多目标（core / legacy，按宿主平台给默认）。 */
const CONTRACT = `version: 1
safetyRules:
  - 只停自己启动的进程
projects:
  alpha:
    dir: alpha_app
    title: Alpha 仪表盘
    stack: Node 22
    build:
      cmd: node
      args: ['-e', "console.log('alpha built')"]
    run:
      cmd: node
      args: [src/dash.js]
    docs:
    - docs/guide.md
    - docs/notes.md
    constraints:
      - 不改生成代码
    platforms:
      default:
        platforms: [darwin, linux, win32]
        label: Alpha (Node)
    route:
      repo: alpha[_\\s-]*app
      signals: alpha|仪表盘|widget
      ui: 仪表盘|widget|面板
    ui: true
    docRules:
      - id: feature
        re: 仪表盘|widget|筛选
        docs: [docs/guide.md]
        why: 功能变了，指南要跟上
    verify:
      howToInstall: cd {dir} && {run}
      steps:
        - action: 启动应用
          expected: 主窗口出现
        - action: 打开仪表盘
          expected:
    mcp:
      - 浏览器 MCP 可用
  beta:
    dir: beta_service
    title: Beta 服务
    stack: Node 22
    build:
      cmd: node
      args: ['-e', "console.log('beta built')"]
    docs:
      - docs/overview.md
    platforms:
      core:
        platforms: [darwin, linux, win32]
        label: Beta core
      legacy:
        platforms: [win32]
        label: Beta legacy (Windows only)
    defaultTarget:
      darwin: core
      linux: core
      win32: legacy
    route:
      repo: beta[_\\s-]*service
      signals: beta|服务|接口
    docRules:
      - id: endpoint
        re: 接口|endpoint
        reFlags: i
        docs: [docs/overview.md]
        why: 接口变了，概览要跟上
`;

const FILES = {
  'alpha_app/docs/guide.md': '# Alpha 指南\n\n## 1. 仪表盘\n\n仪表盘展示 widget 列表。\n\n## 2. 筛选\n\n按名称筛选 widget。\n',
  'alpha_app/docs/notes.md': '# Alpha 备注\n\n## 变更记录\n\n- 初始版本\n',
  'alpha_app/src/dash.js': "console.log('dash');\n",
  'beta_service/docs/overview.md': '# Beta 概览\n\n## 接口\n\nGET /things 返回列表。\n',
  'beta_service/src/handler.js': "console.log('handler');\n",
};

/** 建一个只靠 devloop.yml 描述的工作区（没有任何预设里的仓库名）。 */
function makeWorkspace(contract = CONTRACT) {
  const ws = makeTemp('devloop-contract-ws-');
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = join(ws, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  if (contract !== null) writeFileSync(join(ws, DEVLOOP_FILE), contract);
  return ws;
}

/** RegExp → 可比较的普通值（deepStrictEqual 会把 lastIndex 算进去，带 g 的正则不能直接比）。 */
function plain(node) {
  if (node instanceof RegExp) return { $re: node.source, $flags: node.flags };
  if (Array.isArray(node)) return node.map(plain);
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, plain(v)]));
  return node;
}

/** 内置 Kirara 预设的字面量：出现在虚构项目的输出里就说明某个模块还在写死预设。工具名 kirara_* 不算。 */
const PRESET_LITERALS =
  /kirara(?!_(?:start|docs|build|profile|verify|summary|docsync|release(?:_notes)?|ui|handoff|delegate|dsh|setup|dev)\b)|winui|gradlew?|kotlin|swiftui|simctl|xcodebuild|asp\.net|\bdesktop\b|\bmedia\b|\bapi\b|\bandroid\b|\bios\b/i;

function assertNoPresetLiterals(label, value, ws) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, (k, v) => (v instanceof RegExp ? String(v) : v));
  // 工作区根路径是测试自己建的临时目录，不属于工具输出里的「预设字面量」。
  if (ws) text = text.split(ws).join('<WS>');
  const hit = text.match(PRESET_LITERALS);
  assert.equal(hit, null, `${label} 里出现了内置预设的字面量「${hit?.[0]}」：${text.slice(Math.max(0, text.indexOf(hit?.[0] ?? '') - 120), text.indexOf(hit?.[0] ?? '') + 160)}`);
}

describe('devloop.yml 合同：虚构工作区零代码改动跑通', () => {
  const ws = makeWorkspace();
  const opts = { workspaceRoot: ws };

  it('profile：合同是唯一真值，项目表 / 红线 / 合同来源都来自它', () => {
    const r = executeProfile({}, opts);
    assert.equal(r.contractSource, 'contract');
    assert.equal(r.contractFile, join(ws, DEVLOOP_FILE));
    assert.deepEqual(
      r.projects.map((p) => p.key),
      ['alpha', 'beta'],
    );
    assert.deepEqual(r.safetyRules, ['只停自己启动的进程']);
    const alpha = r.projects[0];
    assert.equal(alpha.title, 'Alpha 仪表盘');
    assert.equal(alpha.dir, join(ws, 'alpha_app'));
    assert.equal(alpha.checkoutStatus, 'checked_out');
    assert.equal(alpha.uiLoop, false);
    assert.equal(r.projects[1].checkoutStatus, 'checked_out');
    assert.equal(r.missing.length, 0);
    assertNoPresetLiterals('profile', r, ws);
  });

  it('start：点名仓库 / 只命中信号 / 文档改动三种路由都对', () => {
    const named = executeStart({ request: 'alpha_app 的仪表盘加一个按名称筛选' }, opts);
    assert.equal(named.mode, 'full');
    assert.deepEqual(
      named.targets.map((t) => t.key),
      ['alpha'],
    );
    assert.deepEqual(named.targets[0].buildTargets, ['default']);
    assert.ok(named.steps.some((s) => s.includes('kirara_build 逐端验证：alpha')));
    assert.ok(named.reasons.some((s) => /命中 alpha 端的交互功能关键词（仪表盘）/.test(s)), named.reasons.join('；'));
    assert.deepEqual(named.docsToRead[0].docs, ['docs/guide.md', 'docs/notes.md']);

    const signal = executeStart({ request: '给 widget 加一个筛选项' }, opts);
    assert.deepEqual(
      signal.targets.map((t) => t.key),
      ['alpha'],
    );
    assert.ok(signal.reasons.some((s) => /命中 alpha 端的交互功能关键词（widget）/.test(s)), signal.reasons.join('；'));

    const beta = executeStart({ request: 'beta_service 的接口加一个分页' }, opts);
    assert.deepEqual(
      beta.targets.map((t) => t.key),
      ['beta'],
    );
    assert.deepEqual(beta.targets[0].buildTargets, ['core', 'legacy']);

    const docs = executeStart({ request: '把 README 的错别字改掉' }, opts);
    assert.equal(docs.docsOnly, true);
    assert.deepEqual(
      docs.targets.map((t) => t.key),
      ['alpha', 'beta'],
    );

    for (const [label, r] of Object.entries({ named, signal, beta, docs })) assertNoPresetLiterals(`start(${label})`, r, ws);
  });

  it('docs：单文件文档的 map / search / section 都能用', () => {
    const map = executeDocs({ mode: 'map', project: 'alpha' }, opts);
    assert.deepEqual(
      map.chapters.map((c) => [c.project, c.rel, c.loose]),
      [
        ['alpha', 'alpha_app/docs/guide.md', true],
        ['alpha', 'alpha_app/docs/notes.md', true],
      ],
    );

    const search = executeDocs({ keywords: ['筛选'], project: 'alpha' }, opts);
    assert.ok(search.hits.length >= 1);
    assert.ok(search.hits.every((h) => h.project === 'alpha' && h.file === 'alpha_app/docs/guide.md'));

    const section = executeDocs({ mode: 'section', project: 'beta', section: '接口' }, opts);
    assert.equal(section.section.file, 'beta_service/docs/overview.md');
    assert.match(section.section.body, /GET \/things/);

    assert.throws(() => executeDocs({ keywords: ['x'], project: 'nope' }, opts), /未知子项目：nope（可选：alpha, beta）/);
    for (const [label, r] of Object.entries({ map, search, section })) assertNoPresetLiterals(`docs(${label})`, r, ws);
  });

  it('docsync：按项目自己声明的 docRules 选文档', () => {
    const alpha = executeDocsync({ feature: '仪表盘加按名称筛选', changes: ['alpha_app/src/dash.js'], project: 'alpha' }, opts);
    assert.equal(alpha.required, true);
    assert.deepEqual(
      alpha.targets.map((t) => [t.project, t.rel, t.why]),
      [['alpha', 'alpha_app/docs/guide.md', '功能变了，指南要跟上']],
    );
    assert.ok(alpha.targets[0].sections.some((s) => s.includes('筛选')), alpha.targets[0].sections.join(' / '));

    // 不传 project：从变更路径认出项目。
    const beta = executeDocsync({ feature: '接口加一个分页参数', changes: ['beta_service/src/handler.js'] }, opts);
    assert.deepEqual(
      beta.targets.map((t) => [t.project, t.rel, t.why]),
      [['beta', 'beta_service/docs/overview.md', '接口变了，概览要跟上']],
    );
    assert.throws(() => executeDocsync({ feature: 'x', changes: [], project: 'nope' }, opts), /未知子项目：nope（可选：alpha, beta）/);
    assertNoPresetLiterals('docsync(alpha)', alpha, ws);
    assertNoPresetLiterals('docsync(beta)', beta, ws);
  });

  it('verify：分步清单来自合同，留空的期望由调用方补写', () => {
    const r = executeVerify({ project: 'alpha', mode: 'full', summary: '仪表盘加筛选' }, opts);
    assert.equal(r.skipped, false);
    assert.ok(
      r.steps.some((s) => s.action === '启动应用' && s.expected === '主窗口出现'),
      JSON.stringify(r.steps),
    );
    const open = r.steps.find((s) => s.action === '打开仪表盘');
    assert.ok(open, JSON.stringify(r.steps));
    assert.match(open.expected, /按本次改动补写/);
    assert.match(r.howToInstall, /cd alpha_app && node src\/dash\.js/);
    assertNoPresetLiterals('verify', r, ws);
  });

  it('build：真跑合同声明的命令；未知目标 / 未知项目按合同报错', async () => {
    const alpha = await executeBuild({ project: 'alpha' }, { ...opts, platform: 'darwin' });
    assert.equal(alpha.status, 'ok');
    assert.equal(alpha.ok, true);
    assert.equal(alpha.target, 'default');
    assert.match(alpha.command, /^node -e /);
    assert.match(alpha.logTail, /alpha built/);

    const explicit = await executeBuild({ project: 'alpha', target: 'default' }, { ...opts, platform: 'darwin' });
    assert.equal(explicit.ok, true);

    const beta = await executeBuild({ project: 'beta' }, { ...opts, platform: 'darwin' });
    assert.equal(beta.ok, true);
    assert.equal(beta.target, 'core');
    assert.match(beta.logTail, /beta built/);

    const legacyOnMac = await executeBuild({ project: 'beta', target: 'legacy' }, { ...opts, platform: 'darwin' });
    assert.equal(legacyOnMac.status, 'skipped_unsupported_platform');
    assert.equal(legacyOnMac.skipped, true);
    assert.equal(legacyOnMac.ok, true);
    assert.deepEqual(legacyOnMac.supportedPlatforms, ['win32']);

    // 点名了不存在的目标：报错并列出合法值，而不是静默回落到默认目标。
    const badTarget = await executeBuild({ project: 'alpha', target: 'nope' }, { ...opts, platform: 'darwin' });
    assert.equal(badTarget.status, 'failed');
    assert.equal(badTarget.command, '');
    assert.deepEqual(badTarget.errors, ['未知构建目标：nope（alpha 可选：auto, default）']);
    const badTarget2 = await executeBuild({ project: 'beta', target: 'nope' }, { ...opts, platform: 'darwin' });
    assert.deepEqual(badTarget2.errors, ['未知构建目标：nope（beta 可选：auto, core, legacy）']);

    const badProject = await executeBuild({ project: 'nope' }, { ...opts, platform: 'darwin' });
    assert.equal(badProject.status, 'failed');
    assert.deepEqual(badProject.errors, ['未知子项目：nope（可选：alpha, beta）']);

    for (const [label, r] of Object.entries({ alpha, beta, legacyOnMac, badTarget, badProject })) assertNoPresetLiterals(`build(${label})`, r, ws);
  });

  it('release：没声明发布流程的项目只能出说明素材，打包发布被拦下', async () => {
    const outDir = makeTemp('devloop-contract-out-');
    const r = await executeRelease({ project: 'alpha', dryRun: true, outputDir: outDir }, opts);
    assert.equal(r.blocked, true);
    assert.equal(r.ok, false);
    assert.deepEqual(r.steps, []);
    assert.match(r.blockers[0], /没有登记可执行的发布流程/);
    assertNoPresetLiterals('release', r, ws);
  });
});

describe('devloop.yml 合同：不合法时报错，不静默回落', () => {
  it('结构错误逐条列出（文件名 + 路径 + 原因）', () => {
    const ws = makeWorkspace(CONTRACT.replace('    ui: true\n', '    ui: true\n    unknownField: 1\n').replace('version: 1', 'version: 2'));
    const c = loadContract(ws);
    assert.equal(c.ok, false);
    assert.equal(c.source, 'contract');
    assert.match(c.error, /devloop\.yml 合同不合法/);
    // 文件名只出现一次：结构错误的消息本身已经带文件名，loadContract 不该再拼一遍。
    assert.ok(!c.error.includes(`${c.file}: ${c.file}`), c.error);
    assert.match(c.error, /version: 只支持 1/);
    assert.match(c.error, /projects\.alpha\.unknownField: 未知字段/);
    assert.throws(() => getProjects(ws), ContractError);
    assert.throws(() => executeProfile({}, { workspaceRoot: ws }), /devloop\.yml 合同不合法/);
  });

  it('YAML 语法错误带行号', () => {
    const ws = makeWorkspace(CONTRACT.replace('    stack: Node 22\n    build:\n      cmd: node\n      args: [\'-e\', "console.log(\'alpha built\')"]\n    run:', '    stack: Node 22\n\tbuild:\n      cmd: node\n    run:'));
    const c = loadContract(ws);
    assert.equal(c.ok, false);
    assert.match(c.error, /缩进里不能有 Tab（第 9 行）/);
  });

  it('改了合同就重新读（mtime + size 缓存）', () => {
    const ws = makeWorkspace();
    assert.deepEqual(
      getProjects(ws).map((p) => p.key),
      ['alpha', 'beta'],
    );
    const file = join(ws, DEVLOOP_FILE);
    const later = new Date(Date.now() + 5000);
    // 同尺寸改写（beta → zeta）：只靠 mtime 失效。
    writeFileSync(file, CONTRACT.replace(/\bbeta\b/g, 'zeta'));
    utimesSync(file, later, later);
    assert.deepEqual(
      getProjects(ws).map((p) => p.key),
      ['alpha', 'zeta'],
    );
    // 尺寸变化也失效。
    writeFileSync(file, CONTRACT.replace('title: Beta 服务', 'title: Beta 服务（改名）'));
    utimesSync(file, later, later);
    assert.equal(getProjects(ws)[1].title, 'Beta 服务（改名）');
  });
});

describe('devloop.yml 合同：没有合同时回落内置预设', () => {
  it('profile 的合同来源是 preset，项目表是 Kirara 三仓', () => {
    const ws = makeWorkspace(null);
    mkdirSync(join(ws, 'Kirara_Server_Studio'));
    mkdirSync(join(ws, 'Kirara_Media'));
    const c = loadContract(ws);
    assert.equal(c.ok, true);
    assert.equal(c.source, 'preset');
    const r = executeProfile({}, { workspaceRoot: ws });
    assert.equal(r.contractSource, 'preset');
    assert.equal(r.contractFile, undefined);
    assert.deepEqual(
      r.projects.map((p) => p.key),
      ['desktop', 'api', 'media'],
    );
    assert.equal(r.projects[2].uiLoop, true);
  });

  it('死链自检的「下一步」指向真正持有清单的地方', () => {
    assert.equal(docIssuesHint('contract'), 'devloop.yml');
    assert.equal(docIssuesHint('preset'), '内置预设 core/presets/kirara.json');
    assert.equal(docIssuesHint(undefined), '内置预设 core/presets/kirara.json');
  });
});

describe('devloop.yml 合同：示例与真实工作区', () => {
  it('docs/examples/devloop.yml 合法，且三个预设项目与 core/presets/kirara.json 一致', () => {
    const text = readFileSync(join(REPO, 'docs/examples/devloop.yml'), 'utf8');
    const doc = parseYaml(text);
    const v = validateContract(doc);
    assert.equal(v.ok, true, v.errors.join('\n'));
    const { projects } = normalizeContract(doc, 'docs/examples/devloop.yml');
    assert.deepEqual(
      projects.map((p) => p.key),
      ['desktop', 'api', 'media', 'server_app'],
    );
    assert.deepEqual(plain(projects.slice(0, 3)), plain(presetProjects()));
    const serverApp = projects[3];
    assert.equal(serverApp.dir, 'kirara_server_app');
    assert.deepEqual(serverApp.build, {
      cmd: 'dotnet',
      args: ['build', 'Kirara_Server_APP.csproj', '-c', 'Debug', '-f', 'net10.0', '--nologo'],
    });
    assert.deepEqual(Object.keys(serverApp.platforms), ['default']);
    assert.equal(serverApp.release.publish, undefined);
  });

  const realWs = resolve(REPO, '..');
  const realFile = join(realWs, DEVLOOP_FILE);
  const hasReal = existsSync(realFile);
  it('真实工作区的合同：server_app 只靠 YAML 就能画像与路由', { skip: hasReal ? false : '仓库旁边没有 devloop.yml' }, () => {
    const opts = { workspaceRoot: realWs };
    const p = executeProfile({ project: 'server_app' }, opts);
    assert.equal(p.contractSource, 'contract');
    assert.equal(p.projects.length, 1);
    assert.equal(p.projects[0].key, 'server_app');
    assert.match(p.projects[0].buildLine, /^dotnet build Kirara_Server_APP\.csproj -c Debug -f net10\.0/);
    const r = executeStart({ request: 'kirara_server_app 的应用商店页加一个按名称筛选' }, opts);
    assert.deepEqual(
      r.targets.map((t) => t.key),
      ['server_app'],
    );
    assert.equal(r.targets[0].buildLine, p.projects[0].buildLine);
    const bad = executeStart({ request: 'kirara_server_studio 托盘图标在暗色下看不清' }, opts);
    assert.ok(!bad.targets.some((t) => t.key === 'server_app'));
  });
});
