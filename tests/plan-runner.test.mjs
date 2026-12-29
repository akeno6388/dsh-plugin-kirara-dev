import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlPlan, dispatchPlan, getPlanStatus, submitPlan } from '../core/plan.js';
import { planDirOf, roundDirOf } from '../core/plan-store.js';

const temps = [];
function makeEnv() {
  const ws = mkdtempSync(join(tmpdir(), 'kirara-plan-runner-'));
  temps.push(ws);
  const repo = join(ws, 'demo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(ws, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');
  const dshHome = join(ws, '.fake-dsh-home');
  mkdirSync(join(dshHome, 'profiles', 'headless-dev'), { recursive: true });
  writeFileSync(join(dshHome, 'profiles', 'headless-dev', 'cordis.patch.yml'), '[]\n', 'utf8');
  return { ws, repo, dshHome };
}

function makeMockDsh(dir, jsBody) {
  const jsPath = join(dir, 'mock-dsh.mjs');
  writeFileSync(jsPath, jsBody, 'utf8');
  if (process.platform === 'win32') {
    const cmd = join(dir, 'dsh.cmd');
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(dir, 'dsh');
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

function simplePlan() {
  return {
    schemaVersion: 1,
    title: 'Headless worker test',
    source: 'codex',
    projects: [{ path: 'demo' }],
    tasks: [
      {
        id: 'T01',
        title: 'Run mock task',
        instructions: 'Execute mock',
        dependsOn: [],
        scope: ['demo/'],
        acceptance: ['output generated'],
        verification: { build: [], ui: false },
      },
    ],
  };
}

async function waitForStatus(ws, planId, targetStatuses, opts, maxMs = 8000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const st = await getPlanStatus({ planId, detail: 'summary' }, { ...opts, workspaceRoot: ws });
    if (st.ok && targetStatuses.includes(st.status)) return st;
    await new Promise((r) => setTimeout(r, 120));
  }
  return getPlanStatus({ planId, detail: 'summary' }, { ...opts, workspaceRoot: ws });
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('core/plan-runner.js & core/plan-worker.js', () => {
  it('returns clear diagnostic + desktop fallback hint without silent switch when DSH missing', async () => {
    const { ws, dshHome } = makeEnv();
    const opts = { workspaceRoot: ws, dshHome, dshBin: join(ws, 'does-not-exist-dsh') };
    const sub = submitPlan({ markdown: '# p', plan: simplePlan() }, opts);
    const disp = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'headless', expectedDigest: sub.digest },
      opts,
    );
    assert.equal(disp.ok, false);
    assert.ok(disp.desktopFallbackHint);
    const st = await getPlanStatus({ planId: sub.planId }, opts);
    assert.equal(st.status, 'ready');
    assert.equal(st.mode, 'headless');
  });

  it('pauses and never marks done when DSH exits 0 without a receipt, and strips thinking/secrets from logs', async () => {
    const { ws, dshHome } = makeEnv();
    const dshBin = makeMockDsh(
      ws,
      [
        "process.stdin.resume(); process.stdin.on('end', () => {",
        "  console.log(JSON.stringify({ type: 'session', sessionId: 'sess-1' }));",
        "  console.log(JSON.stringify({ type: 'thinking', text: 'HIDDEN_REASONING_SECRET' }));",
        "  console.log(JSON.stringify({ type: 'text', text: 'Finished with key sk-1234567890abcdef123456' }));",
        "  console.log(JSON.stringify({ type: 'final', sessionId: 'sess-1', reason: 'stop', text: 'done?' }));",
        '});',
      ].join('\n'),
    );
    const opts = { workspaceRoot: ws, dshHome, dshBin };
    const sub = submitPlan({ markdown: '# p', plan: simplePlan() }, opts);
    const disp = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'headless', expectedDigest: sub.digest },
      opts,
    );
    assert.equal(disp.ok, true, disp.error);

    const st = await waitForStatus(ws, sub.planId, ['paused'], opts);
    assert.equal(st.status, 'paused');
    assert.equal(st.pauseReason, 'headless_exited_without_receipt');

    const logFile = join(roundDirOf(planDirOf(ws, sub.planId, opts), 1), 'logs', 'worker-events.jsonl');
    assert.ok(existsSync(logFile));
    const logContent = readFileSync(logFile, 'utf8');
    assert.equal(logContent.includes('HIDDEN_REASONING_SECRET'), false);
    assert.equal(logContent.includes('sk-1234567890abcdef123456'), false);
    assert.match(logContent, /\[REDACTED\]/);
  });

  it('pauses on abnormal non-zero exit', async () => {
    const { ws, dshHome } = makeEnv();
    const dshBin = makeMockDsh(ws, 'process.exit(7);\n');
    const opts = { workspaceRoot: ws, dshHome, dshBin };
    const sub = submitPlan({ markdown: '# p', plan: simplePlan() }, opts);
    await dispatchPlan({ planId: sub.planId, round: 1, mode: 'headless', expectedDigest: sub.digest }, opts);
    const st = await waitForStatus(ws, sub.planId, ['paused'], opts);
    assert.equal(st.status, 'paused');
    assert.match(st.pauseReason, /code=7/);
  });

  it('enforces timeout and transitions to paused', async () => {
    const { ws, dshHome } = makeEnv();
    const dshBin = makeMockDsh(ws, 'setInterval(() => {}, 1000);\n');
    const opts = { workspaceRoot: ws, dshHome, dshBin };
    const sub = submitPlan({ markdown: '# p', plan: simplePlan() }, opts);
    await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'headless', expectedDigest: sub.digest, timeoutMs: 1200 },
      opts,
    );
    const st = await waitForStatus(ws, sub.planId, ['paused'], opts, 8000);
    assert.equal(st.status, 'paused');
    assert.equal(st.pauseReason, 'headless_timeout');
  });

  it('supports cancelling a running headless worker without rolling back workspace', async () => {
    const { ws, repo, dshHome } = makeEnv();
    writeFileSync(join(repo, 'keep.txt'), 'keep me', 'utf8');
    const dshBin = makeMockDsh(ws, 'setInterval(() => {}, 1000);\n');
    const opts = { workspaceRoot: ws, dshHome, dshBin };
    const sub = submitPlan({ markdown: '# p', plan: simplePlan() }, opts);
    const disp = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'headless', expectedDigest: sub.digest, timeoutMs: 60000 },
      opts,
    );
    assert.equal(disp.ok, true);
    await new Promise((r) => setTimeout(r, 300));
    const cancelled = controlPlan({ planId: sub.planId, action: 'cancel', reason: 'stop now' }, opts);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'keep me');
  });
});
