import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computePlanDigest,
  validatePlanInput,
  validateReceiptInput,
  validateReviewInput,
} from '../core/plan-contract.js';

const temps = [];
function makeTemp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeWorkspace() {
  const ws = makeTemp('kirara-plan-contract-');
  mkdirSync(join(ws, 'Kirara_Media', 'composeApp'), { recursive: true });
  mkdirSync(join(ws, 'custom-repo', 'src'), { recursive: true });
  writeFileSync(join(ws, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');
  return ws;
}

function basePlan(overrides = {}) {
  return {
    schemaVersion: 1,
    title: '为媒体端增加播放历史筛选',
    source: 'codex',
    objective: '支持按日期和媒体类型筛选历史记录',
    projects: [{ key: 'media' }],
    constraints: ['保持现有 API 兼容性'],
    tasks: [
      {
        id: 'T01',
        title: '实现筛选状态与查询逻辑',
        instructions: '扩展现有查询逻辑',
        dependsOn: [],
        scope: ['Kirara_Media/composeApp/'],
        acceptance: ['日期范围筛选正确', '清空筛选恢复列表'],
        verification: { build: ['media:android'], ui: false },
      },
      {
        id: 'T02',
        title: '实现筛选界面',
        instructions: '绑定筛选状态',
        dependsOn: ['T01'],
        scope: ['Kirara_Media/composeApp/'],
        acceptance: ['筛选结果实时更新'],
        verification: { build: ['media:android'], ui: true },
      },
    ],
    ...overrides,
  };
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('core/plan-contract.js', () => {
  it('accepts Codex proposed_plan, free markdown, CJK, code blocks, and long markdown with deterministic digest', () => {
    const ws = makeWorkspace();
    const markdown =
      '<proposed_plan>\n# 播放历史筛选\n\n```kotlin\nfun filterHistory() = listOf<String>()\n```\n' +
      '说明：支持中文与英文混排。\n' +
      '详情段落。\n'.repeat(2500) +
      '</proposed_plan>\n';

    const res1 = validatePlanInput({ markdown, plan: basePlan() }, ws);
    const res2 = validatePlanInput({ markdown: markdown.replace(/\n/g, '\r\n'), plan: basePlan() }, ws);
    assert.equal(res1.ok, true, res1.errors?.join('; '));
    assert.equal(res2.ok, true);
    assert.equal(res1.digest, res2.digest);
    assert.deepEqual(res1.order.map((t) => t.id), ['T01', 'T02']);

    // Mutating plan text must invalidate digest
    const changedDigest = computePlanDigest(markdown + '\nextra', res1.plan);
    assert.notEqual(changedDigest, res1.digest);
  });

  it('supports explicit workspace-relative project path', () => {
    const ws = makeWorkspace();
    const plan = basePlan({
      projects: [{ path: 'custom-repo' }],
      tasks: [
        {
          id: 'T01',
          title: '更新自定义仓库模块',
          instructions: '编辑 src/index.js',
          dependsOn: [],
          scope: ['custom-repo/src/'],
          acceptance: ['单元测试通过'],
          verification: { build: [], ui: false },
        },
      ],
    });
    const res = validatePlanInput({ markdown: '# 自定义仓库计划\n', plan }, ws);
    assert.equal(res.ok, true, res.errors?.join('; '));
    assert.equal(res.resolvedProjects[0].kind, 'path');
    assert.equal(res.resolvedProjects[0].path, 'custom-repo');
  });

  it('rejects duplicate IDs, missing dependencies, cycles, and missing acceptance criteria', () => {
    const ws = makeWorkspace();

    const dup = basePlan({
      tasks: [
        { id: 'T01', title: 'A', instructions: 'do A', scope: ['Kirara_Media/'], acceptance: ['ok'] },
        { id: 'T01', title: 'B', instructions: 'do B', scope: ['Kirara_Media/'], acceptance: ['ok'] },
      ],
    });
    const dupRes = validatePlanInput({ markdown: '# p', plan: dup }, ws);
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.errors.join('; '), /重复/);

    const missingDep = basePlan({
      tasks: [
        { id: 'T01', title: 'A', instructions: 'do A', dependsOn: ['T99'], scope: ['Kirara_Media/'], acceptance: ['ok'] },
      ],
    });
    const mdRes = validatePlanInput({ markdown: '# p', plan: missingDep }, ws);
    assert.equal(mdRes.ok, false);
    assert.match(mdRes.errors.join('; '), /前置依赖不存在/);

    const cycle = basePlan({
      tasks: [
        { id: 'T01', title: 'A', instructions: 'do A', dependsOn: ['T02'], scope: ['Kirara_Media/'], acceptance: ['ok'] },
        { id: 'T02', title: 'B', instructions: 'do B', dependsOn: ['T01'], scope: ['Kirara_Media/'], acceptance: ['ok'] },
      ],
    });
    const cycRes = validatePlanInput({ markdown: '# p', plan: cycle }, ws);
    assert.equal(cycRes.ok, false);
    assert.match(cycRes.errors.join('; '), /循环/);

    const noAcc = basePlan({
      tasks: [
        { id: 'T01', title: 'A', instructions: 'do A', scope: ['Kirara_Media/'], acceptance: [] },
      ],
    });
    const naRes = validatePlanInput({ markdown: '# p', plan: noAcc }, ws);
    assert.equal(naRes.ok, false);
    assert.match(naRes.errors.join('; '), /acceptance/);
  });

  it('rejects absolute paths, path traversal, unknown build targets, and symlink escapes', () => {
    const ws = makeWorkspace();
    const outside = makeTemp('kirara-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8');
    const linkPath = join(ws, 'escape-link');
    symlinkSync(outside, linkPath);

    const badPaths = [
      { projects: [{ path: '/etc' }] },
      { projects: [{ path: '../outside' }] },
      { projects: [{ path: 'escape-link' }] },
      {
        tasks: [
          { id: 'T01', title: 'Bad scope', instructions: 'x', scope: ['../escape'], acceptance: ['ok'] },
        ],
      },
      {
        tasks: [
          {
            id: 'T01',
            title: 'Bad target',
            instructions: 'x',
            scope: ['Kirara_Media/'],
            acceptance: ['ok'],
            verification: { build: ['media:nonexistent'], ui: false },
          },
        ],
      },
    ];

    for (const override of badPaths) {
      const res = validatePlanInput({ markdown: '# p', plan: basePlan(override) }, ws);
      assert.equal(res.ok, false, `Expected rejection for ${JSON.stringify(override)}`);
    }
  });

  it('enforces receipt done gate (missing evidence, skipped verification, missing screenshot, duplicate shots)', () => {
    const roundDir = makeTemp('kirara-round-ev-');
    mkdirSync(join(roundDir, 'logs'), { recursive: true });
    mkdirSync(join(roundDir, 'shots'), { recursive: true });
    writeFileSync(join(roundDir, 'logs', 'T01.log'), 'PASS\n', 'utf8');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(join(roundDir, 'shots', 'shot-01.png'), pngBytes);
    writeFileSync(join(roundDir, 'shots', 'shot-02.png'), pngBytes);

    const tasks = basePlan().tasks;

    // Missing T02 & missing UI shot -> reject done
    const missingTask = validateReceiptInput(
      {
        status: 'done',
        summary: 'only T01',
        tasks: [
          {
            id: 'T01',
            status: 'done',
            changed: ['Kirara_Media/composeApp/A.kt'],
            commands: [{ cmd: 'build', exit: 0 }],
            acceptance: [
              { item: '日期范围筛选正确', result: 'pass', evidence: 'logs/T01.log' },
              { item: '清空筛选恢复列表', result: 'pass', evidence: 'logs/T01.log' },
            ],
          },
        ],
      },
      { planId: 'KP-20261229-001', round: 1, tasks, roundDir },
    );
    assert.equal(missingTask.ok, false);
    assert.match(missingTask.errors.join('; '), /T02/);

    // Skipped acceptance -> reject done
    const skippedAcc = validateReceiptInput(
      {
        status: 'done',
        summary: 'skipped',
        tasks: [
          {
            id: 'T01',
            status: 'done',
            changed: [],
            commands: [{ cmd: 'build', exit: 0 }],
            acceptance: [
              { item: '日期范围筛选正确', result: 'skipped' },
              { item: '清空筛选恢复列表', result: 'pass', evidence: 'logs/T01.log' },
            ],
          },
          {
            id: 'T02',
            status: 'done',
            changed: [],
            commands: [{ cmd: 'build', exit: 0 }],
            acceptance: [{ item: '筛选结果实时更新', result: 'pass', evidence: 'shots/shot-01.png' }],
          },
        ],
        screenshots: [{ path: 'shots/shot-01.png' }],
      },
      { planId: 'KP-20261229-001', round: 1, tasks, roundDir },
    );
    assert.equal(skippedAcc.ok, false);
    assert.match(skippedAcc.errors.join('; '), /skipped/);

    // Valid done receipt with duplicate screenshots warning
    const validDone = validateReceiptInput(
      {
        status: 'done',
        summary: 'all done',
        tasks: [
          {
            id: 'T01',
            status: 'done',
            changed: ['Kirara_Media/composeApp/A.kt'],
            commands: [{ cmd: 'build', exit: 0 }],
            acceptance: [
              { item: '日期范围筛选正确', result: 'pass', evidence: 'logs/T01.log' },
              { item: '清空筛选恢复列表', result: 'pass', evidence: 'logs/T01.log' },
            ],
          },
          {
            id: 'T02',
            status: 'done',
            changed: ['Kirara_Media/composeApp/B.kt'],
            commands: [{ cmd: 'build', exit: 0 }],
            acceptance: [{ item: '筛选结果实时更新', result: 'pass', evidence: 'shots/shot-01.png' }],
          },
        ],
        screenshots: [{ path: 'shots/shot-01.png' }, { path: 'shots/shot-02.png' }],
      },
      { planId: 'KP-20261229-001', round: 1, tasks, roundDir },
    );
    assert.equal(validDone.ok, true, validDone.errors?.join('; '));
    assert.ok(validDone.warnings.some((w) => w.includes('重复截图')));
  });

  it('validates review verdict rules (rejects accepted with P0/P1, rejects empty changes_requested)', () => {
    const known = new Set(['T01']);
    const badAcc = validateReviewInput(
      {
        verdict: 'accepted',
        summary: 'looks good',
        findings: [
          { id: 'F01', priority: 'P1', taskId: 'T01', issue: 'broken', fixRequirement: 'fix it', acceptance: 'works' },
        ],
      },
      { knownTaskIds: known },
    );
    assert.equal(badAcc.ok, false);

    const emptyCr = validateReviewInput(
      { verdict: 'changes_requested', summary: 'fix please', findings: [] },
      { knownTaskIds: known },
    );
    assert.equal(emptyCr.ok, false);

    const badTaskRef = validateReviewInput(
      {
        verdict: 'changes_requested',
        summary: 'fix please',
        findings: [
          { id: 'F01', priority: 'P2', taskId: 'T99', issue: 'bad', fixRequirement: 'fix', acceptance: 'ok' },
        ],
      },
      { knownTaskIds: known },
    );
    assert.equal(badTaskRef.ok, false);
  });
});
