import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJson,
  fromWorkspaceRelPath,
  resolveWorkspaceRoot,
  resolveWorkspaceRootDetailed,
  toWorkspaceRelPath,
  writeUserWorkspaceConfig,
} from '../core/workspace.js';
import { availableBuildTargets, eduworkInstallRoots, isTargetSupported, resolveDshExecutable, resolveDshHome, spawnSafe } from '../core/platform.js';
import { executeBuild } from '../core/build.js';
import { executeProfile } from '../core/profile.js';
import { PROJECTS } from '../core/projects.js';

const WIN_ONLY = process.platform !== 'win32' ? '需要 Windows 真实路径语义（win32.join 无法在 POSIX 上落盘）' : false;

const temps = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('core/workspace', () => {
  it('resolves workspaceRoot according to 4-level priority', () => {
    const ws = makeTemp('kirara-ws-');
    mkdirSync(join(ws, 'Kirara_Media'));
    mkdirSync(join(ws, 'Kirara_Server-API'));
    const explicit = makeTemp('kirara-explicit-');

    // 1. Explicit workspaceRoot wins over everything —— 但必须自带标记（2026-12-22 起）
    mkdirSync(join(explicit, 'Kirara_Media'));
    assert.equal(
      resolveWorkspaceRoot({ workspaceRoot: explicit, cwd: ws, mcpRoots: [`file://${ws}`], env: {} }),
      explicit,
    );

    // 1b. 没有标记的显式根被跳过，继续往下找，并给出 warning（brief 里「工作区根」与实际仓库对不上的来源）
    const unmarked = makeTemp('kirara-unmarked-');
    const detailed = resolveWorkspaceRootDetailed({ workspaceRoot: unmarked, cwd: ws, env: {}, mcpRoots: [] });
    assert.equal(detailed.root, ws);
    assert.equal(detailed.source, 'cwd');
    assert.equal(detailed.warnings.length, 1);
    assert.match(detailed.warnings[0], /kirara-unmarked-/);

    // 2. mcpRoots file:// URI
    assert.equal(resolveWorkspaceRoot({ mcpRoots: [`file://${ws}`] }), ws);

    // 3. Walk up from cwd matching >=2 known repos
    const nested = join(ws, 'Kirara_Media', 'app', 'src');
    mkdirSync(nested, { recursive: true });
    assert.equal(resolveWorkspaceRoot({ cwd: nested }), ws);

    // 4. .kirara-workspace.json marker
    const customWs = makeTemp('kirara-custom-');
    writeFileSync(join(customWs, '.kirara-workspace.json'), '{"repos":{"media":"my-media"}}\n', 'utf8');
    const customSub = join(customWs, 'my-media', 'sub');
    mkdirSync(customSub, { recursive: true });
    assert.equal(resolveWorkspaceRoot({ cwd: customSub }), customWs);

    // 5. Single-repo parent fallback
    const singleParent = makeTemp('kirara-single-');
    const mediaOnly = join(singleParent, 'Kirara_Media', 'sub');
    mkdirSync(mediaOnly, { recursive: true });
    assert.equal(resolveWorkspaceRoot({ cwd: mediaOnly }), singleParent);

    // 6. Profile cwd + empty DSH_WORKSPACE/mcpRoots fall back to ~/.kirara-dev/config.json
    const fakeProfile = join(makeTemp('kirara-dsh-'), 'dsh', 'profiles', 'desktop-017');
    mkdirSync(fakeProfile, { recursive: true });
    const pointerFile = join(makeTemp('kirara-user-cfg-'), 'config.json');
    writeUserWorkspaceConfig(ws, { userConfigPath: pointerFile });
    assert.equal(
      resolveWorkspaceRoot({
        cwd: fakeProfile,
        env: { DSH_WORKSPACE: fakeProfile, KIRARA_USER_CONFIG: pointerFile },
        mcpRoots: [`file://${fakeProfile}`],
      }),
      ws,
    );
  });

  it('resolves EduWork Electron DSH_HOME before ~/.dsh fallback on macOS and Windows', () => {
    // darwin 分支内部固定用 posix 组装路径，所以期望值也必须用 posix.join
    // （用平台原生 join 在 Windows 上会得到反斜杠，测试在 Windows 上会假红）。
    const macHome = makeTemp('kirara-mac-home-');
    const macEduworkDsh = join(macHome, 'Library', 'Application Support', 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(macEduworkDsh, { recursive: true });
    assert.equal(
      resolveDshHome({ platform: 'darwin', home: macHome, env: {} }),
      posix.join(macHome, 'Library', 'Application Support', 'eduwork-chatecnu-electron', 'dsh'),
    );
    assert.equal(
      resolveDshHome({ platform: 'darwin', home: macHome, env: { DSH_HOME: '/tmp/custom-dsh' } }),
      '/tmp/custom-dsh',
    );
    const macPlainHome = makeTemp('kirara-mac-plain-');
    assert.equal(resolveDshHome({ platform: 'darwin', home: macPlainHome, env: {} }), posix.join(macPlainHome, '.dsh'));

    const winHome = makeTemp('kirara-win-home-');
    const winAppData = join(winHome, 'AppData', 'Roaming');
    const winEduworkDsh = join(winAppData, 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(winEduworkDsh, { recursive: true });
    // Note: win32 path builder joins using win32 separators; verify via existing POSIX temp path or explicit override
    assert.equal(
      resolveDshHome({ platform: 'win32', home: 'C:\\Users\\test', env: { DSH_HOME: 'D:\\dsh' } }),
      'D:\\dsh',
    );
    assert.equal(
      resolveDshHome({ platform: 'win32', home: 'C:\\Users\\test', env: { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' } }),
      'C:\\Users\\test\\.dsh',
    );
  });

  it('resolves the EduWork-ECNU bundled DSH home on Windows (no hardcoded user or drive)', { skip: WIN_ONLY }, () => {
    // 便携版：<home>\EduWork-ECNU\data\eduwork-chatecnu-electron\dsh（桌面包实际在用的那一个）
    const home = makeTemp('kirara-win-ecnu-');
    const ecnuDsh = join(home, 'EduWork-ECNU', 'data', 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(ecnuDsh, { recursive: true });
    assert.equal(resolveDshHome({ platform: 'win32', home, env: {} }), ecnuDsh);
    // 显式 DSH_HOME 仍然最高优先
    assert.equal(resolveDshHome({ platform: 'win32', home, env: { DSH_HOME: join(home, 'x') } }), join(home, 'x'));

    // 安装版：%LOCALAPPDATA%\Programs\EduWork-ECNU\data\...
    const plainHome = makeTemp('kirara-win-ecnu-plain-');
    const localAppData = makeTemp('kirara-win-localappdata-');
    const installedDsh = join(localAppData, 'Programs', 'EduWork-ECNU', 'data', 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(installedDsh, { recursive: true });
    assert.equal(resolveDshHome({ platform: 'win32', home: plainHome, env: { LOCALAPPDATA: localAppData } }), installedDsh);
    const roots = eduworkInstallRoots({ platform: 'win32', home: plainHome, env: { LOCALAPPDATA: localAppData } });
    assert.deepEqual(roots, [join(plainHome, 'EduWork-ECNU'), join(localAppData, 'Programs', 'EduWork-ECNU')]);

    // %APPDATA% 上的 EduWork DSH 目录优先于安装根内的那份（保持原有探测顺序）
    const appData = makeTemp('kirara-win-appdata-');
    const appDataDsh = join(appData, 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(appDataDsh, { recursive: true });
    assert.equal(resolveDshHome({ platform: 'win32', home, env: { APPDATA: appData } }), appDataDsh);

    // 两者都不存在时仍回退 ~/.dsh
    const bare = makeTemp('kirara-win-bare-');
    assert.equal(resolveDshHome({ platform: 'win32', home: bare, env: {} }), join(bare, '.dsh'));
  });

  it('finds dsh inside the EduWork-ECNU product slots and resolves the .cmd shim to its JS entry', { skip: WIN_ONLY }, () => {
    const home = makeTemp('kirara-win-dsh-bin-');
    const binDir = join(home, 'EduWork-ECNU', 'resources', 'product', 'd', 'node_modules', '.bin');
    const realEntry = join(home, 'EduWork-ECNU', 'resources', 'product', 'd', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(realEntry, '..'), { recursive: true });
    writeFileSync(realEntry, '#!/usr/bin/env node\n', 'utf8');
    // 与 npm 生成的 shim 同形：dp0 以反斜杠结尾，真正的入口在 "..\@deepseek-ai\dsh\lib\bin.js"
    writeFileSync(
      join(binDir, 'dsh.cmd'),
      '@ECHO off\r\nSET dp0=%~dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "node"  "%dp0%\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n',
      'utf8',
    );

    const env = { PATH: '', Path: '' };
    const found = resolveDshExecutable({ platform: 'win32', home, env, skipWhere: true });
    assert.equal(found.found, true);
    assert.equal(found.path, realEntry);
    assert.equal(found.source, 'eduwork');
    assert.equal(found.isCmdShim, false);

    // 槽位名不写死：换个 product 槽（例如升级后的 r）同样能被枚举到
    const altHome = makeTemp('kirara-win-dsh-alt-');
    const altBin = join(altHome, 'EduWork-ECNU', 'resources', 'product', 'r2', 'node_modules', '.bin');
    mkdirSync(altBin, { recursive: true });
    writeFileSync(join(altBin, 'dsh.exe'), 'stub', 'utf8');
    const alt = resolveDshExecutable({ platform: 'win32', home: altHome, env, skipWhere: true });
    assert.equal(alt.found, true);
    assert.equal(alt.path, join(altBin, 'dsh.exe'));
    assert.equal(alt.source, 'eduwork');

    // 安装根里没有 dsh 时照旧回落 not_found（不抛异常）
    const emptyHome = makeTemp('kirara-win-dsh-empty-');
    const missing = resolveDshExecutable({ platform: 'win32', home: emptyHome, env, skipWhere: true });
    assert.equal(missing.found, false);
    assert.equal(missing.source, 'not_found');
  });

  it('marks uncloned repos in executeProfile without throwing', () => {
    const singleParent = makeTemp('kirara-single-prof-');
    mkdirSync(join(singleParent, 'Kirara_Media'));
    const res = executeProfile({}, { workspaceRoot: singleParent });
    assert.equal(res.workspaceRoot, singleParent);
    const media = res.projects.find((p) => p.key === 'media');
    const desktop = res.projects.find((p) => p.key === 'desktop');
    assert.equal(media.present, true);
    assert.equal(desktop.present, false);
    assert.equal(desktop.checkoutStatus, 'not_checked_out');
  });

  it('validates chapter doc dirs without false alarms and attributes real docIssues by project', () => {
    // 回归：api 的技术栈文档自 2026-11 分章重构后只剩 docs/技术栈文档 目录形态，
    // 旧的单文件（服务端后端系统技术栈.md / Kirara Server API 完整文档.md）已删。
    // 登记若退回单文件，kirara_profile 会立刻报死链 —— 这里同时钉住数据与行为。
    const apiProject = PROJECTS.find((p) => p.key === 'api');
    assert.deepEqual(apiProject.docs, ['docs/技术栈文档']);
    assert.equal(apiProject.techDocs, 'docs/技术栈文档');
    for (const stale of [apiProject.docs, [apiProject.techDocs], apiProject.release.versionFrom.map((v) => v.file)]) {
      assert.ok(
        stale.every((rel) => !/服务端后端系统技术栈|Kirara Server API 完整文档/.test(rel)),
        `PROJECTS.api 仍引用已删除的单文件文档：${JSON.stringify(stale)}`,
      );
    }

    const ws = makeTemp('kirara-prof-docs-');
    // Healthy desktop chapter dir
    mkdirSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '01-总览.md'), '# 01 总览\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '02-架构.md'), '# 02 架构\n', 'utf8');
    // Healthy api chapter dir (分章集，与 desktop / media 同款)
    mkdirSync(join(ws, 'Kirara_Server-API', 'docs', '技术栈文档'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Server-API', 'docs', '技术栈文档', '01-总览与技术栈.md'), '# 01 总览与技术栈\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Server-API', 'docs', '技术栈文档', '05-接口通用规范.md'), '# 05 接口通用规范\n', 'utf8');
    // Healthy media chapter dir + READMEs
    mkdirSync(join(ws, 'Kirara_Media', 'app', 'docs', '技术栈文档'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Media', 'app', 'docs', '技术栈文档', '01-总览.md'), '# 01 总览\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Media', 'README.md'), '# Media\n', 'utf8');
    mkdirSync(join(ws, 'Kirara_Media', 'iosApp'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Media', 'iosApp', 'README.md'), '# iosApp\n', 'utf8');

    const healthy = executeProfile({}, { workspaceRoot: ws });
    assert.equal(healthy.docIssues, undefined);

    // api 分章目录被清空时必须真的报出来（不是永远静默）
    for (const f of ['01-总览与技术栈.md', '05-接口通用规范.md']) {
      rmSync(join(ws, 'Kirara_Server-API', 'docs', '技术栈文档', f));
    }
    const apiEmpty = executeProfile({ project: 'api' }, { workspaceRoot: ws });
    assert.ok(apiEmpty.docIssues?.includes('api: docs/技术栈文档（空目录或无有效章节）'), JSON.stringify(apiEmpty.docIssues));
    writeFileSync(join(ws, 'Kirara_Server-API', 'docs', '技术栈文档', '01-总览与技术栈.md'), '# 01\n', 'utf8');

    // Missing file in media + empty chapter directory in desktop
    rmSync(join(ws, 'Kirara_Media', 'iosApp', 'README.md'));
    rmSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '01-总览.md'));
    rmSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '02-架构.md'));

    const dirty = executeProfile({}, { workspaceRoot: ws });
    assert.ok(Array.isArray(dirty.docIssues));
    assert.ok(dirty.docIssues.some((d) => d.startsWith('desktop: docs/技术栈文档')));
    assert.ok(dirty.docIssues.includes('media: iosApp/README.md'));
  });

  it('normalizes POSIX relative paths and blocks traversal/absolute escapes', () => {
    const root = makeTemp('kirara-rel-');
    const target = join(root, 'Kirara_Media', 'app', 'Main.kt');
    assert.equal(toWorkspaceRelPath(root, target), 'Kirara_Media/app/Main.kt');
    assert.equal(fromWorkspaceRelPath(root, 'Kirara_Media/app/Main.kt'), target);

    assert.throws(() => fromWorkspaceRelPath(root, '../outside.txt'));
    assert.throws(() => fromWorkspaceRelPath(root, '/etc/passwd'));
    assert.throws(() => toWorkspaceRelPath(root, join(root, '..', 'outside.txt')));
  });

  it('writes UTF-8 without BOM and LF line endings atomically', () => {
    const root = makeTemp('kirara-atomic-');
    const file = join(root, 'test.md');
    atomicWriteFile(file, 'line1\r\nline2\r\n');
    const buf = readFileSync(file);
    assert.notEqual(buf[0], 0xef);
    assert.equal(buf.toString('utf8'), 'line1\nline2\n');

    const jsonFile = join(root, 'state.json');
    atomicWriteJson(jsonFile, { ok: true, items: ['a', 'b'] });
    assert.equal(readFileSync(jsonFile, 'utf8'), '{\n  "ok": true,\n  "items": [\n    "a",\n    "b"\n  ]\n}\n');
  });
});

describe('core/platform & executeBuild', () => {
  it('enforces win32 vs darwin platform matrix', () => {
    assert.equal(isTargetSupported('desktop', 'auto', 'win32').supported, true);
    assert.equal(isTargetSupported('desktop', 'auto', 'darwin').supported, false);
    assert.equal(isTargetSupported('media', 'ios', 'darwin').supported, true);
    assert.equal(isTargetSupported('media', 'ios', 'win32').supported, false);
    assert.equal(isTargetSupported('media', 'ios-klib', 'win32').supported, true);
    assert.equal(isTargetSupported('api', 'auto', 'win32').supported, true);
    assert.equal(isTargetSupported('api', 'auto', 'darwin').supported, true);

    const winTargets = availableBuildTargets('win32').filter((t) => t.supported).map((t) => t.capabilityKey);
    const macTargets = availableBuildTargets('darwin').filter((t) => t.supported).map((t) => t.capabilityKey);
    assert.ok(winTargets.includes('desktop'));
    assert.ok(!macTargets.includes('desktop'));
    assert.ok(macTargets.includes('media:ios'));
  });

  it('returns skipped_unsupported_platform for unsupported targets on host OS', async () => {
    const ws = makeTemp('kirara-build-skip-');
    mkdirSync(join(ws, 'Kirara_Server_Studio'));
    mkdirSync(join(ws, 'Kirara_Media'));

    if (process.platform === 'darwin') {
      const res = await executeBuild({ project: 'desktop' }, { workspaceRoot: ws });
      assert.equal(res.status, 'skipped_unsupported_platform');
      assert.equal(res.skipped, true);
      assert.equal(res.ok, true);
    } else if (process.platform === 'win32') {
      const res = await executeBuild({ project: 'media', target: 'ios' }, { workspaceRoot: ws });
      assert.equal(res.status, 'skipped_unsupported_platform');
      assert.equal(res.skipped, true);
      assert.equal(res.ok, true);
    }
  });

  it('pipes UTF-8 stdin and kills timed-out processes cleanly in spawnSafe', async () => {
    const echoRes = await spawnSafe(
      process.execPath,
      ['-e', "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s));"],
      { stdinText: '你好 Kirara', timeoutMs: 5000 },
    );
    assert.equal(echoRes.ok, true);
    assert.equal(echoRes.stdout, '你好 Kirara');

    const timeoutRes = await spawnSafe(
      process.execPath,
      ['-e', 'setTimeout(()=>{}, 10000);'],
      { timeoutMs: 250 },
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
  });
});
