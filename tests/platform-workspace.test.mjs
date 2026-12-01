import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJson,
  fromWorkspaceRelPath,
  resolveWorkspaceRoot,
  toWorkspaceRelPath,
  writeUserWorkspaceConfig,
} from '../core/workspace.js';
import { availableBuildTargets, isTargetSupported, resolveDshHome, spawnSafe } from '../core/platform.js';
import { executeBuild } from '../core/build.js';
import { executeProfile } from '../core/profile.js';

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

    // 1. Explicit workspaceRoot wins over everything
    assert.equal(
      resolveWorkspaceRoot({ workspaceRoot: explicit, cwd: ws, mcpRoots: [`file://${ws}`] }),
      explicit,
    );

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
    const macHome = makeTemp('kirara-mac-home-');
    const macEduworkDsh = join(macHome, 'Library', 'Application Support', 'eduwork-chatecnu-electron', 'dsh');
    mkdirSync(macEduworkDsh, { recursive: true });
    assert.equal(resolveDshHome({ platform: 'darwin', home: macHome, env: {} }), macEduworkDsh);
    assert.equal(
      resolveDshHome({ platform: 'darwin', home: macHome, env: { DSH_HOME: '/tmp/custom-dsh' } }),
      '/tmp/custom-dsh',
    );
    const macPlainHome = makeTemp('kirara-mac-plain-');
    assert.equal(resolveDshHome({ platform: 'darwin', home: macPlainHome, env: {} }), join(macPlainHome, '.dsh'));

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
    const ws = makeTemp('kirara-prof-docs-');
    // Healthy desktop chapter dir
    mkdirSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '01-总览.md'), '# 01 总览\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Server_Studio', 'docs', '技术栈文档', '02-架构.md'), '# 02 架构\n', 'utf8');
    // Healthy api markdown files
    mkdirSync(join(ws, 'Kirara_Server-API', 'docs'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Server-API', 'docs', '服务端后端系统技术栈.md'), '# API\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Server-API', 'docs', 'Kirara Server API 完整文档.md'), '# API Full\n', 'utf8');
    // Healthy media chapter dir + READMEs
    mkdirSync(join(ws, 'Kirara_Media', 'app', 'docs', '技术栈文档'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Media', 'app', 'docs', '技术栈文档', '01-总览.md'), '# 01 总览\n', 'utf8');
    writeFileSync(join(ws, 'Kirara_Media', 'README.md'), '# Media\n', 'utf8');
    mkdirSync(join(ws, 'Kirara_Media', 'iosApp'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Media', 'iosApp', 'README.md'), '# iosApp\n', 'utf8');

    const healthy = executeProfile({}, { workspaceRoot: ws });
    assert.equal(healthy.docIssues, undefined);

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
