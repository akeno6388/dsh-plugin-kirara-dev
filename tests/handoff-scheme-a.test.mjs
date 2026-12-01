import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeHandoffClose,
  executeHandoffOpen,
  executeHandoffPickup,
  executeHandoffSubmitReceipt,
} from '../core/handoff.js';
import { resolveRoute, routeRequest } from '../core/route.js';
import { readJsonUtf8 } from '../core/workspace.js';

const temps = [];
function makeWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), 'kirara-handoff-a-'));
  temps.push(ws);
  mkdirSync(join(ws, 'Kirara_Media', 'app'), { recursive: true });
  mkdirSync(join(ws, 'Kirara_Server-API'), { recursive: true });
  writeFileSync(join(ws, 'Kirara_Media', 'app', 'Main.kt'), 'class Main {}\n', 'utf8');
  return ws;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('Scheme A zero-paste handoff state machine', () => {
  it('runs open -> pickup -> submit_receipt -> zero-paste close', async () => {
    const ws = makeWorkspace();
    const openRes = executeHandoffOpen(
      { request: '在 Kirara_Media 调整首页播放器间距', mode: 'small' },
      { workspaceRoot: ws },
    );
    assert.equal(openRes.ok, true);
    assert.ok(openRes.runId);
    assert.ok(existsSync(join(openRes.dir, 'meta.json')));

    const latestAfterOpen = readJsonUtf8(join(ws, '.kirara-dev', 'handoff', 'latest.json'));
    assert.equal(latestAfterOpen.runId, openRes.runId);
    assert.equal(latestAfterOpen.status, 'open');

    const pickupRes = executeHandoffPickup({}, { workspaceRoot: ws });
    assert.equal(pickupRes.ok, true);
    assert.equal(pickupRes.runId, openRes.runId);
    assert.ok(pickupRes.prompt.includes('receipt.json'));

    const submitRes = executeHandoffSubmitReceipt(
      {
        runId: openRes.runId,
        status: 'done',
        summary: '完成首页播放器间距调整',
        changed: [{ file: 'Kirara_Media/app/Main.kt', why: '调整间距' }],
        verification: { build: 'ok', uiLoop: 'n/a', acceptance: [] },
      },
      { workspaceRoot: ws },
    );
    assert.equal(submitRes.ok, true);
    assert.equal(submitRes.status, 'ready_to_close');

    // Pickup must now refuse because status !== 'open'
    const pickupAgain = executeHandoffPickup({}, { workspaceRoot: ws });
    assert.equal(pickupAgain.ok, false);
    assert.match(pickupAgain.error, /ready_to_close/);

    // Zero-paste close (without report parameter)
    const closeRes = await executeHandoffClose(
      { runId: openRes.runId, verifyBuild: 'stat' },
      { workspaceRoot: ws },
    );
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.status, 'done');
    assert.deepEqual(closeRes.changed, ['Kirara_Media/app/Main.kt']);
    assert.ok(existsSync(closeRes.reportPath));
    assert.ok(existsSync(closeRes.reportJsonPath));

    const metaAfterClose = readJsonUtf8(join(openRes.dir, 'meta.json'));
    assert.equal(metaAfterClose.status, 'closed');
    const latestAfterClose = readJsonUtf8(join(ws, '.kirara-dev', 'handoff', 'latest.json'));
    assert.equal(latestAfterClose.status, 'closed');

    // Duplicate close rejected unless force: true
    const dupClose = await executeHandoffClose({ runId: openRes.runId }, { workspaceRoot: ws });
    assert.equal(dupClose.ok, false);
    assert.match(dupClose.error, /closed/);

    const forcedClose = await executeHandoffClose(
      { runId: openRes.runId, force: true },
      { workspaceRoot: ws },
    );
    assert.equal(forcedClose.ok, true);
  });

  it('handles unsupported-platform rerun in close without false mismatch', async () => {
    if (process.platform !== 'darwin') return;
    const ws = makeWorkspace();
    mkdirSync(join(ws, 'Kirara_Server_Studio'), { recursive: true });
    writeFileSync(join(ws, 'Kirara_Server_Studio', 'App.xaml.cs'), '// app\n', 'utf8');

    const openRes = executeHandoffOpen(
      { request: '调整桌面端 Kirara_Server_Studio 主窗口标题栏', mode: 'small' },
      { workspaceRoot: ws },
    );
    assert.equal(openRes.ok, true);

    const closeRes = await executeHandoffClose(
      {
        runId: openRes.runId,
        verifyBuild: 'rerun',
        report: JSON.stringify({
          status: 'done',
          summary: 'Windows 侧已完成构建验证',
          changed: [{ file: 'Kirara_Server_Studio/App.xaml.cs', why: 'titlebar' }],
          verification: { build: 'ok', uiLoop: 'n/a', acceptance: [] },
        }),
      },
      { workspaceRoot: ws },
    );
    assert.equal(closeRes.ok, true);
    const rerun = closeRes.verification.dshRerun;
    assert.equal(rerun.length, 1);
    assert.equal(rerun[0].project, 'desktop');
    assert.equal(rerun[0].status, 'skipped_unsupported_platform');
    assert.equal(closeRes.verification.dshRerunMismatch, undefined);
  });

  it('blocks handoff open inside empty dsh/profiles/* dir and supports mode=auto', () => {
    const emptyProfile = join(makeWorkspace(), 'dsh', 'profiles', 'desktop-017');
    mkdirSync(emptyProfile, { recursive: true });
    const blocked = executeHandoffOpen(
      { request: '核对 Kirara_Media 仓库的顶层目录说明' },
      { workspaceRoot: emptyProfile },
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /dsh/i);

    const ws = makeWorkspace();
    const autoOpen = executeHandoffOpen(
      { request: '[流程演练] 核对 Kirara_Media 仓库的顶层目录说明，不做任何源码修改。', mode: 'auto' },
      { workspaceRoot: ws },
    );
    assert.equal(autoOpen.ok, true);
    assert.deepEqual(
      autoOpen.targets.map((t) => t.key),
      ['media'],
    );
  });

  it('routes explicit repository names across all three repos with high priority', () => {
    assert.deepEqual(routeRequest('核对 Kirara_Media 仓库的顶层目录说明').keys, ['media']);
    assert.deepEqual(routeRequest('kirara-media 客户端接口排查').keys, ['media']);
    assert.deepEqual(routeRequest('Kirara_Server_Studio 后端接口配置').keys, ['desktop']);
    assert.deepEqual(routeRequest('kirara-studio 首页主题').keys, ['desktop']);
    assert.deepEqual(routeRequest('Kirara_Server-API 桌面端配置下发').keys, ['api']);
    assert.deepEqual(routeRequest('kirara-api 健康检查').keys, ['api']);
    assert.deepEqual(resolveRoute('Kirara_Media 和 Kirara_Server-API 联调', 'auto').keys, ['api', 'media']);
  });
});
