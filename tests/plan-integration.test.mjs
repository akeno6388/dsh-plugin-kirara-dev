import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getPlanStatus } from '../core/plan.js';
import { planDirOf, roundDirOf } from '../core/plan-store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const CLI_BIN = join(REPO_ROOT, 'bin', 'kirara-plan.js');

const temps = [];
function makeTemp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('Scheme D end-to-end integration (headless + desktop + CLI)', () => {
  it('completes Scenario A (headless worker executing real core kirara_plan loop + repair round + archival) including spaces in path', async () => {
    const ws = makeTemp('kirara plan space ');
    const repo = join(ws, 'my app');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(ws, '.kirara-workspace.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');
    writeFileSync(join(repo, 'src', 'filter.js'), 'export function filter(x) { return x; }\n', 'utf8');
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@local');
    git('add', '-A');
    git('commit', '--no-verify', '-m', 'init');

    const dshHome = join(ws, 'dsh-home');
    mkdirSync(join(dshHome, 'profiles', 'headless-dev'), { recursive: true });
    writeFileSync(join(dshHome, 'profiles', 'headless-dev', 'cordis.patch.yml'), '[]\n', 'utf8');

    const planModuleUrl = pathToFileURL(join(REPO_ROOT, 'core', 'plan.js')).href;
    const mockDshJs = join(ws, 'headless-executor.mjs');
    writeFileSync(
      mockDshJs,
      `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executePlanAction } from ${JSON.stringify(planModuleUrl)};

const ws = process.env.DSH_WORKSPACE;
const planId = process.env.KIRARA_PLAN_ID;
const round = Number(process.env.KIRARA_PLAN_ROUND || '1');
const opts = { workspaceRoot: ws };

const pickup = await executePlanAction({ action: 'pickup', planId, round }, opts);
if (!pickup.ok) { console.error(pickup.error); process.exit(2); }
while (true) {
  const nxt = await executePlanAction({ action: 'next', planId }, opts);
  if (!nxt.ok) { console.error(nxt.error); process.exit(3); }
  if (nxt.done) break;
  const logName = nxt.task.id + '.log';
  const rDir = join(ws, pickup.roundDir, 'logs', logName);
  writeFileSync(rDir, 'ok ' + nxt.task.id + '\\n', 'utf8');
  writeFileSync(join(ws, 'my app', 'src', 'filter.js'), '// round ' + round + '\\nexport function filter(x) { return x.filter(Boolean); }\\n', 'utf8');
  const rep = await executePlanAction({
    action: 'report',
    planId,
    taskId: nxt.task.id,
    status: 'done',
    changed: ['my app/src/filter.js'],
    commands: [{ cmd: 'node --check filter.js', exit: 0 }],
    acceptance: nxt.task.acceptance.map((item) => ({ item, result: 'pass', evidence: 'logs/' + logName })),
  }, opts);
  if (!rep.ok) { console.error(rep.error); process.exit(4); }
}
const fin = await executePlanAction({ action: 'finish', planId, status: 'done', summary: 'headless round ' + round + ' done' }, opts);
if (!fin.ok) { console.error(fin.error); process.exit(5); }
console.log(JSON.stringify({ type: 'final', sessionId: 'mock-sess-' + round, reason: 'stop', text: 'completed' }));
`,
      'utf8',
    );
    const dshBin = join(ws, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    if (process.platform === 'win32') {
      writeFileSync(dshBin, `@echo off\r\n"${process.execPath}" "${mockDshJs}" %*\r\n`, 'utf8');
    } else {
      writeFileSync(dshBin, `#!/bin/sh\nexec "${process.execPath}" "${mockDshJs}" "$@"\n`, 'utf8');
      chmodSync(dshBin, 0o755);
    }

    const planJsonPath = join(ws, 'plan.json');
    const planMdPath = join(ws, 'plan.md');
    writeFileSync(planMdPath, '# 筛选功能计划\n\n实现 filter 函数。\n', 'utf8');
    writeFileSync(
      planJsonPath,
      JSON.stringify({
        schemaVersion: 1,
        title: '实现筛选功能',
        source: 'codex',
        projects: [{ path: 'my app' }],
        tasks: [
          {
            id: 'T01',
            title: '实现 filter',
            instructions: '修改 my app/src/filter.js',
            dependsOn: [],
            scope: ['my app/src/'],
            acceptance: ['过滤空值正确'],
            verification: { build: [], ui: false },
          },
        ],
      }),
      'utf8',
    );

    const env = { ...process.env, DSH_HOME: dshHome, DSH_BIN: dshBin };

    // CLI submit
    const subRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'submit', '--workspace', ws, '--file', planJsonPath, '--markdown', planMdPath, '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(subRun.status, 0, subRun.stderr || subRun.stdout);
    const sub = JSON.parse(subRun.stdout);

    // CLI dispatch headless round 1
    const disp1 = spawnSync(
      process.execPath,
      [CLI_BIN, 'dispatch', sub.planId, '--workspace', ws, '--mode', 'headless', '--digest', sub.digest, '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(disp1.status, 0, disp1.stderr || disp1.stdout);

    // Wait via getPlanStatus(waitMs)
    const waited1 = await getPlanStatus(
      { planId: sub.planId, detail: 'receipt', waitMs: 8000 },
      { workspaceRoot: ws },
    );
    assert.equal(waited1.status, 'awaiting_review');
    assert.equal(waited1.receipt.status, 'done');

    // Submit review requesting P1 repair
    const rev1Path = join(ws, 'review1.json');
    writeFileSync(
      rev1Path,
      JSON.stringify({
        verdict: 'changes_requested',
        summary: '补充边界处理',
        findings: [
          {
            id: 'F01',
            priority: 'P1',
            taskId: 'T01',
            issue: '空数组边界待补测',
            fixRequirement: '处理空数组并留日志',
            acceptance: ['空数组返回空数组'],
          },
        ],
      }),
      'utf8',
    );
    const rev1Run = spawnSync(
      process.execPath,
      [CLI_BIN, 'review', sub.planId, '--workspace', ws, '--file', rev1Path, '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(rev1Run.status, 0, rev1Run.stderr || rev1Run.stdout);

    // Confirm P1 via CLI
    const confRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'confirm', sub.planId, '--workspace', ws, '--priorities', 'P1', '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(confRun.status, 0, confRun.stderr || confRun.stdout);
    const conf = JSON.parse(confRun.stdout);
    assert.equal(conf.round, 2);

    // Dispatch headless round 2
    const disp2 = spawnSync(
      process.execPath,
      [CLI_BIN, 'dispatch', sub.planId, '--workspace', ws, '--mode', 'headless', '--round', '2', '--digest', conf.roundDigest, '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(disp2.status, 0, disp2.stderr || disp2.stdout);

    const waited2 = await getPlanStatus(
      { planId: sub.planId, detail: 'receipt', waitMs: 8000 },
      { workspaceRoot: ws },
    );
    assert.equal(waited2.status, 'awaiting_review');
    assert.equal(waited2.round, 2);

    // Final review + archive
    const rev2Path = join(ws, 'review2.json');
    writeFileSync(rev2Path, JSON.stringify({ verdict: 'accepted', summary: '全部通过' }), 'utf8');
    const rev2Run = spawnSync(
      process.execPath,
      [CLI_BIN, 'review', sub.planId, '--workspace', ws, '--file', rev2Path, '--archive', '--json'],
      { encoding: 'utf8', env },
    );
    assert.equal(rev2Run.status, 0, rev2Run.stderr || rev2Run.stdout);
    const rev2 = JSON.parse(rev2Run.stdout);
    assert.equal(rev2.status, 'closed');
    assert.ok(existsSync(join(planDirOf(ws, sub.planId), 'final.md')));
    assert.ok(existsSync(join(roundDirOf(planDirOf(ws, sub.planId), 1), 'receipt.json')));
    assert.ok(existsSync(join(roundDirOf(planDirOf(ws, sub.planId), 2), 'receipt.json')));
  });
});
