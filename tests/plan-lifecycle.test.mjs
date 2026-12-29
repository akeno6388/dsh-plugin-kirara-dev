import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  controlPlan,
  dispatchPlan,
  executePlanAction,
  getPlanStatus,
  submitPlan,
} from '../core/plan.js';
import { submitPlanReview } from '../core/plan-review.js';
import {
  acquireWriterLock,
  checkWorkspaceWriteConflict,
  readWriterLock,
  recoverStaleWriterLock,
  releaseWriterLock,
} from '../core/writer-lock.js';
import { executeHandoffOpen } from '../core/handoff.js';
import { executeDelegateDsh } from '../core/delegate.js';
import { planDirOf, roundDirOf } from '../core/plan-store.js';

const temps = [];
function makeGitWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), 'kirara-plan-life-'));
  temps.push(ws);
  const app = join(ws, 'app-repo');
  mkdirSync(join(app, 'src'), { recursive: true });
  writeFileSync(join(ws, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');
  writeFileSync(join(app, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(app, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
  writeFileSync(join(app, 'src', 'existing.js'), 'export const old = 0;\n', 'utf8');
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: app, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  };
  git('init');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@local');
  git('add', '-A');
  git('commit', '--no-verify', '-m', 'init');
  // Preexisting dirty user file that baseline must preserve and distinguish
  writeFileSync(join(app, 'src', 'existing.js'), 'export const old = 99;\n', 'utf8');
  return { ws, app };
}

function samplePlan() {
  return {
    schemaVersion: 1,
    title: '生命周期集成测试计划',
    source: 'codex',
    projects: [{ path: 'app-repo' }],
    constraints: ['不改 src/existing.js'],
    tasks: [
      {
        id: 'T01',
        title: '核心模块修改',
        instructions: '更新 src/a.js',
        dependsOn: [],
        scope: ['app-repo/src/a.js'],
        acceptance: ['a.js 更新完成'],
        verification: { build: [], ui: false },
      },
      {
        id: 'T02',
        title: '依赖 T01 的模块',
        instructions: '更新 src/b.js',
        dependsOn: ['T01'],
        scope: ['app-repo/src/b.js'],
        acceptance: ['b.js 更新完成'],
        verification: { build: [], ui: false },
      },
      {
        id: 'T03',
        title: '独立任务',
        instructions: '新增 src/c.js',
        dependsOn: [],
        scope: ['app-repo/src/c.js'],
        acceptance: ['c.js 已创建'],
        verification: { build: [], ui: false },
      },
    ],
  };
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('Scheme D lifecycle, scheduler, baseline diff, writer lock, and repair rounds', () => {
  it('runs preview -> submit -> digest gate -> desktop execution -> pause/resume with drift check -> review -> partial confirm -> round 2 -> archive', async () => {
    const { ws, app } = makeGitWorkspace();
    const opts = { workspaceRoot: ws };

    // 1. Preview creates nothing
    const preview = submitPlan({ markdown: '# Plan\nDetails\n', plan: samplePlan(), preview: true }, opts);
    assert.equal(preview.ok, true);
    assert.equal(preview.preview, true);
    assert.equal(existsSync(join(ws, '.kirara-dev', 'plans')), false);

    // 2. Submit creates draft
    const sub = submitPlan({ markdown: '# Plan\nDetails\n', plan: samplePlan(), preview: false }, opts);
    assert.equal(sub.ok, true);
    assert.equal(sub.status, 'draft');
    assert.ok(sub.planId);

    // 3. Dispatch rejects stale/wrong digest
    const badDigest = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'desktop', expectedDigest: 'wrong-digest' },
      opts,
    );
    assert.equal(badDigest.ok, false);
    assert.match(badDigest.error, /摘要/);

    // 4. Valid dispatch moves draft -> ready
    const disp = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'desktop', expectedDigest: sub.digest },
      opts,
    );
    assert.equal(disp.ok, true);
    assert.equal(disp.status, 'ready');
    assert.ok(disp.desktopPrompt.includes(sub.planId));

    // 5. Pickup acquires writer lock and returns protocol + todoList
    const pickup = await executePlanAction({ action: 'pickup', planId: sub.planId }, opts);
    assert.equal(pickup.ok, true);
    assert.equal(pickup.status, 'running');
    assert.ok(pickup.protocol.includes('todo_write'));
    assert.equal(pickup.todoList.length, 3);

    // 6. First next picks T01; calling next again keeps single in_progress invariant
    const n1 = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(n1.task.id, 'T01');
    const n1Again = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(n1Again.task.id, 'T01');
    assert.equal(n1Again.resumedCurrent, true);

    // Trying to complete T02 before T01 is done must be rejected
    const earlyT02 = await executePlanAction(
      { action: 'report', planId: sub.planId, taskId: 'T02', status: 'done' },
      opts,
    );
    assert.equal(earlyT02.ok, false);
    assert.match(earlyT02.error, /前置依赖未完成/);

    // Complete T01 with real evidence log
    const rDir1 = roundDirOf(planDirOf(ws, sub.planId, opts), 1);
    writeFileSync(join(app, 'src', 'a.js'), 'export const a = 42;\n', 'utf8');
    writeFileSync(join(rDir1, 'logs', 'T01.log'), 'T01 ok\n', 'utf8');
    const rep1 = await executePlanAction(
      {
        action: 'report',
        planId: sub.planId,
        taskId: 'T01',
        status: 'done',
        changed: ['app-repo/src/a.js'],
        commands: [{ cmd: 'echo ok', exit: 0 }],
        acceptance: [{ item: 'a.js 更新完成', result: 'pass', evidence: 'logs/T01.log' }],
      },
      opts,
    );
    assert.equal(rep1.ok, true);

    // Pause, externally modify a.js to trigger drift warning, then resume
    const paused = await executePlanAction({ action: 'pause', planId: sub.planId, note: 'break' }, opts);
    assert.equal(paused.ok, true);
    assert.equal(paused.status, 'paused');
    writeFileSync(join(app, 'src', 'a.js'), 'export const a = 43;\n', 'utf8');

    const resumed = await executePlanAction({ action: 'resume', planId: sub.planId }, opts);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.driftWarnings.length, 1);

    // T02 is now executable; fail it and confirm independent T03 still runs
    const n2 = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(n2.task.id, 'T02');
    await executePlanAction(
      { action: 'report', planId: sub.planId, taskId: 'T02', status: 'failed', note: 'intentional failure' },
      opts,
    );
    const n3 = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(n3.task.id, 'T03');
    writeFileSync(join(app, 'src', 'c.js'), 'export const c = 3;\n', 'utf8');
    writeFileSync(join(app, 'src', 'sneaky.js'), 'export const sneaky = 1;\n', 'utf8');
    writeFileSync(join(rDir1, 'logs', 'T03.log'), 'T03 ok\n', 'utf8');
    await executePlanAction(
      {
        action: 'report',
        planId: sub.planId,
        taskId: 'T03',
        status: 'done',
        changed: ['app-repo/src/c.js'],
        commands: [{ cmd: 'echo ok', exit: 0 }],
        acceptance: [{ item: 'c.js 已创建', result: 'pass', evidence: 'logs/T03.log' }],
      },
      opts,
    );

    const nEnd = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(nEnd.done, true);

    // Finish as done must be rejected (T02 failed); partial succeeds and detects out-of-scope sneaky.js (NOT existing.js!)
    const badFinish = await executePlanAction({ action: 'finish', planId: sub.planId, status: 'done', summary: 'lie' }, opts);
    assert.equal(badFinish.ok, false);

    const finish1 = await executePlanAction({ action: 'finish', planId: sub.planId, status: 'partial', summary: 'T01/T03 done, T02 failed' }, opts);
    assert.equal(finish1.ok, true);
    assert.equal(finish1.status, 'awaiting_review');
    assert.ok(finish1.outOfScopeChanges.includes('app-repo/src/sneaky.js'));
    assert.equal(finish1.outOfScopeChanges.includes('app-repo/src/existing.js'), false);

    // Review submits P1 + P3 findings -> repair_pending
    const rev1 = submitPlanReview(
      {
        planId: sub.planId,
        verdict: 'changes_requested',
        summary: 'T02 failed, plus minor cleanup suggestion',
        categories: { coverage: 'partial', scope: 'out_of_scope_detected' },
        findings: [
          {
            id: 'F01',
            priority: 'P1',
            taskId: 'T02',
            issue: 'T02 未完成',
            fixRequirement: '更新 src/b.js 并提供验证日志',
            acceptance: ['b.js 更新完成'],
          },
          {
            id: 'F02',
            priority: 'P3',
            taskId: 'T01',
            issue: '变量命名可优化',
            fixRequirement: '重命名变量',
            acceptance: ['测试通过'],
          },
        ],
      },
      opts,
    );
    assert.equal(rev1.ok, true);
    assert.equal(rev1.status, 'repair_pending');

    // Dispatch without confirming repair must be rejected!
    const unconfirmedDispatch = await dispatchPlan(
      { planId: sub.planId, round: 1, mode: 'desktop', expectedDigest: sub.digest },
      opts,
    );
    assert.equal(unconfirmedDispatch.ok, false);

    // Confirm only P1 (defer P3) -> creates round 002 with R02-F01
    const conf = submitPlanReview(
      { planId: sub.planId, action: 'confirm_repair', priorities: ['P1'] },
      opts,
    );
    assert.equal(conf.ok, true);
    assert.equal(conf.round, 2);
    assert.deepEqual(conf.taskIds, ['R02-F01']);
    assert.deepEqual(conf.deferredFindingIds, ['F02']);

    // Historical round 1 receipt cannot be overwritten!
    const origReceipt1 = readFileSync(join(rDir1, 'receipt.json'), 'utf8');
    const overwriteRev1 = submitPlanReview(
      { planId: sub.planId, round: 1, verdict: 'accepted', summary: 'tamper' },
      opts,
    );
    assert.equal(overwriteRev1.ok, false);
    assert.equal(readFileSync(join(rDir1, 'receipt.json'), 'utf8'), origReceipt1);

    // Dispatch round 2 with new confirmed digest
    const disp2 = await dispatchPlan(
      { planId: sub.planId, round: 2, mode: 'desktop', expectedDigest: conf.roundDigest },
      opts,
    );
    assert.equal(disp2.ok, true);
    await executePlanAction({ action: 'pickup', planId: sub.planId, round: 2 }, opts);
    const nR2 = await executePlanAction({ action: 'next', planId: sub.planId }, opts);
    assert.equal(nR2.task.id, 'R02-F01');

    const rDir2 = roundDirOf(planDirOf(ws, sub.planId, opts), 2);
    writeFileSync(join(app, 'src', 'b.js'), 'export const b = 200;\n', 'utf8');
    writeFileSync(join(rDir2, 'logs', 'R02-F01.log'), 'R02-F01 ok\n', 'utf8');
    await executePlanAction(
      {
        action: 'report',
        planId: sub.planId,
        taskId: 'R02-F01',
        status: 'done',
        changed: ['app-repo/src/b.js'],
        commands: [{ cmd: 'echo ok', exit: 0 }],
        acceptance: [
          { item: 'b.js 更新完成', result: 'pass', evidence: 'logs/R02-F01.log' },
          { item: '[回归] b.js 更新完成', result: 'pass', evidence: 'logs/R02-F01.log' },
        ],
      },
      opts,
    );
    const fin2 = await executePlanAction({ action: 'finish', planId: sub.planId, status: 'done', summary: 'repair done' }, opts);
    assert.equal(fin2.ok, true);

    const rev2 = submitPlanReview(
      { planId: sub.planId, verdict: 'accepted', summary: 'round 2 verified', archive: true },
      opts,
    );
    assert.equal(rev2.ok, true);
    assert.equal(rev2.status, 'closed');
    assert.ok(existsSync(join(planDirOf(ws, sub.planId, opts), 'final.md')));
    // Original round 1 receipt still intact
    assert.equal(readFileSync(join(rDir1, 'receipt.json'), 'utf8'), origReceipt1);

    // History view shows both rounds
    const hist = await getPlanStatus({ planId: sub.planId, detail: 'history' }, opts);
    assert.equal(hist.rounds.length, 2);
    assert.equal(hist.rounds[0].reviewVerdict, 'changes_requested');
    assert.equal(hist.rounds[1].reviewVerdict, 'accepted');
  });

  it('enforces mutual exclusion across Scheme A, C2 headless-docs, and Scheme D while allowing headless-ro', async () => {
    const { ws } = makeGitWorkspace();
    const opts = { workspaceRoot: ws };

    const sub1 = submitPlan({ markdown: '# P1', plan: samplePlan(), preview: false }, opts);
    await dispatchPlan({ planId: sub1.planId, round: 1, mode: 'desktop', expectedDigest: sub1.digest }, opts);
    await executePlanAction({ action: 'pickup', planId: sub1.planId }, opts);

    // Another Scheme D plan cannot dispatch
    const sub2 = submitPlan({ markdown: '# P2', plan: samplePlan(), preview: false }, opts);
    const disp2 = await dispatchPlan({ planId: sub2.planId, round: 1, mode: 'desktop', expectedDigest: sub2.digest }, opts);
    assert.equal(disp2.ok, false);
    assert.match(disp2.error, /单写者锁/);

    // Scheme A handoff open is blocked while Scheme D holds the workspace
    const handoffBlocked = executeHandoffOpen({ request: '在 app-repo 改代码', mode: 'small' }, opts);
    assert.equal(handoffBlocked.ok, false);
    assert.match(handoffBlocked.error, /单写者锁/);

    // Scheme C2 headless-docs is blocked
    const docsBlocked = await executeDelegateDsh({ profile: 'headless-docs', task: 'sync docs' }, opts);
    assert.equal(docsBlocked.ok, false);
    assert.match(docsBlocked.error, /单写者锁/);

    // Cancel preserves workspace files and releases lock
    const cancelled = controlPlan({ planId: sub1.planId, action: 'cancel', reason: 'user stopped' }, opts);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(readFileSync(join(ws, 'app-repo', 'src', 'existing.js'), 'utf8'), 'export const old = 99;\n');

    // Lock can never be stolen from a live PID; dead PID lock can be recovered
    const liveLock = acquireWriterLock(ws, { ownerType: 'scheme_d', ownerId: 'KP-20261229-999', pid: process.pid }, opts);
    assert.equal(liveLock.ok, true);
    const stealAttempt = recoverStaleWriterLock(ws, opts);
    assert.equal(stealAttempt.ok, false);
    assert.equal(stealAttempt.reason, 'process_alive');
    releaseWriterLock(ws, { nonce: liveLock.lock.nonce }, opts);

    // Write a dead PID lock (spawned child already exited)
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.ok(deadChild.pid);
    const deadLock = acquireWriterLock(ws, { ownerType: 'scheme_d', ownerId: 'KP-20261229-888', pid: deadChild.pid }, opts);
    assert.equal(deadLock.ok, true);
    assert.equal(readWriterLock(ws, opts).alive, false);
    const recovered = recoverStaleWriterLock(ws, opts);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recovered, true);

    assert.equal(checkWorkspaceWriteConflict(ws, opts).blocked, false);
  });

  it('multiple ready plans require explicit planId on pickup and corrupted meta.json fails cleanly', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'kirara-plan-multi-'));
    temps.push(ws);
    mkdirSync(join(ws, 'app-repo'), { recursive: true });
    writeFileSync(join(ws, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');

    const p = {
      schemaVersion: 1,
      title: 'Multi test',
      source: 'cli',
      projects: [{ path: 'app-repo' }],
      tasks: [{ id: 'T01', title: 'Task', instructions: 'do', scope: ['app-repo/'], acceptance: ['ok'] }],
    };
    const s1 = submitPlan({ markdown: '# 1', plan: p }, { workspaceRoot: ws });
    const s2 = submitPlan({ markdown: '# 2', plan: p }, { workspaceRoot: ws });
    const pDir1 = planDirOf(ws, s1.planId);
    const pDir2 = planDirOf(ws, s2.planId);
    // Simulate two ready plans on disk
    const m1 = JSON.parse(readFileSync(join(pDir1, 'meta.json'), 'utf8'));
    const m2 = JSON.parse(readFileSync(join(pDir2, 'meta.json'), 'utf8'));
    writeFileSync(join(pDir1, 'meta.json'), JSON.stringify({ ...m1, status: 'ready' }));
    writeFileSync(join(pDir2, 'meta.json'), JSON.stringify({ ...m2, status: 'ready' }));

    const ambig = await executePlanAction({ action: 'pickup' }, { workspaceRoot: ws });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.candidates.length, 2);

    // Corrupted meta.json returns structured error instead of throwing
    writeFileSync(join(pDir1, 'meta.json'), '{not-valid-json');
    const bad = await getPlanStatus({ planId: s1.planId }, { workspaceRoot: ws });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /损坏/);
  });
});
