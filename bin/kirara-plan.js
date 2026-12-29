#!/usr/bin/env node
/**
 * Generic CLI for Scheme D (Plan-driven Development).
 * Reuses the exact same `core/` validation and lifecycle modules as MCP and DSH.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  controlPlan,
  dispatchPlan,
  getPlanStatus,
  submitPlan,
  WAIT_STOP_STATUSES,
} from '../core/plan.js';
import { submitPlanReview } from '../core/plan-review.js';
import { planDirOf, readPlanMeta } from '../core/plan-store.js';
import { resolveWorkspaceRoot, stripBom } from '../core/workspace.js';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    if (['json', 'watch', 'archive', 'yes', 'help'].includes(key)) {
      flags[key] = true;
    } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { cmd: positionals[0] || '', rest: positionals.slice(1), flags };
}

function readJsonFile(pathStr) {
  const abs = resolve(pathStr);
  if (!existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  return JSON.parse(stripBom(readFileSync(abs, 'utf8')));
}

function readTextFile(pathStr) {
  const abs = resolve(pathStr);
  if (!existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  return stripBom(readFileSync(abs, 'utf8'));
}

function printResult(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!result.ok) {
    console.error(`ERROR: ${result.error || '操作失败'}`);
    if (Array.isArray(result.errors) && result.errors.length) {
      for (const e of result.errors) console.error(`  - ${e}`);
    }
    return;
  }
  if (result.planId) {
    const prog = result.progress ? ` (${result.progress.done}/${result.progress.total} done)` : '';
    console.log(`${result.planId}  round=${result.round ?? '?'}  status=${result.status ?? ''}${prog}`);
  }
  if (result.digest) console.log(`digest: ${result.digest}`);
  if (result.desktopPrompt) console.log(`\n${result.desktopPrompt}`);
  if (result.nextAction) console.log(`next: ${result.nextAction}`);
}

function printUsage() {
  console.log(
    'Usage: kirara-plan <command> [options]\n' +
      '  preview --file plan.json --markdown plan.md [--workspace <dir>] [--json]\n' +
      '  submit  --file plan.json --markdown plan.md [--workspace <dir>] [--json]\n' +
      '  dispatch <planId> --mode desktop|headless [--digest <hex>] [--yes] [--round N] [--timeout-ms N]\n' +
      '  status [planId] [--detail summary|progress|receipt|review|history|plan] [--round N] [--watch] [--wait-ms N]\n' +
      '  review <planId> --file review.json [--archive] [--round N]\n' +
      '  confirm <planId> [--findings F01,F02] [--priorities P0,P1] [--round N]\n' +
      '  archive <planId>\n' +
      '  pause|resume|unblock|cancel|recover <planId> [--reason "..."]\n',
  );
}

export async function runCli(argv) {
  const { cmd, rest, flags } = parseArgs(argv);
  if (!cmd || cmd === 'help' || flags.help) {
    printUsage();
    return 0;
  }
  const opts = {};
  if (typeof flags.workspace === 'string') opts.workspaceRoot = resolve(flags.workspace);
  const asJson = flags.json === true;

  let result;
  if (cmd === 'preview' || cmd === 'submit') {
    if (typeof flags.file !== 'string' || typeof flags.markdown !== 'string') {
      throw new Error(`${cmd} 需要同时指定 --file <plan.json> 和 --markdown <plan.md>`);
    }
    const plan = readJsonFile(flags.file);
    const markdown = readTextFile(flags.markdown);
    result = submitPlan({ plan, markdown, preview: cmd === 'preview' }, opts);
  } else if (cmd === 'dispatch') {
    const planId = rest[0] || String(flags.planId || '');
    const mode = String(flags.mode || 'desktop');
    let expectedDigest = typeof flags.digest === 'string' ? flags.digest : '';
    if (!expectedDigest && flags.yes === true) {
      const base = resolveWorkspaceRoot(opts);
      const pDir = planDirOf(base, planId, opts);
      const metaRes = pDir ? readPlanMeta(pDir) : { ok: false };
      if (metaRes.ok) {
        expectedDigest =
          metaRes.value.status === 'repair_pending'
            ? metaRes.value.confirmedRoundDigest || ''
            : metaRes.value.digest || '';
      }
    }
    result = await dispatchPlan(
      {
        planId,
        mode,
        expectedDigest,
        ...(flags.round ? { round: Number(flags.round) } : {}),
        ...(flags['timeout-ms'] ? { timeoutMs: Number(flags['timeout-ms']) } : {}),
      },
      opts,
    );
  } else if (cmd === 'status') {
    const planId = rest[0] || (typeof flags.planId === 'string' ? flags.planId : '');
    const detail = typeof flags.detail === 'string' ? flags.detail : 'progress';
    const baseArgs = {
      ...(planId ? { planId } : {}),
      detail,
      ...(flags.round ? { round: Number(flags.round) } : {}),
      ...(flags.offset ? { offset: Number(flags.offset) } : {}),
      ...(flags.limit ? { limit: Number(flags.limit) } : {}),
      ...(flags['wait-ms'] ? { waitMs: Number(flags['wait-ms']) } : {}),
    };
    if (flags.watch) {
      let lastKey = '';
      // Bounded watch loop (max 30 min default unless interrupted)
      const watchDeadline = Date.now() + (Number(flags['timeout-ms']) || 30 * 60 * 1000);
      while (true) {
        result = await getPlanStatus({ ...baseArgs, waitMs: 2000 }, opts);
        if (!result.ok) break;
        const key = `${result.status}:${result.round}:${result.progress?.done}/${result.progress?.total}:${result.currentTask || ''}`;
        if (key !== lastKey) {
          printResult(result, asJson);
          lastKey = key;
        }
        if (WAIT_STOP_STATUSES.has(result.status) || Date.now() >= watchDeadline) {
          return result.ok ? 0 : 1;
        }
      }
    } else {
      result = await getPlanStatus(baseArgs, opts);
    }
  } else if (cmd === 'review') {
    const planId = rest[0] || String(flags.planId || '');
    if (typeof flags.file !== 'string') {
      throw new Error('review 需要指定 --file <review.json>');
    }
    const review = readJsonFile(flags.file);
    result = submitPlanReview(
      {
        planId,
        action: 'review',
        review,
        ...(flags.round ? { round: Number(flags.round) } : {}),
        ...(flags.archive ? { archive: true } : {}),
      },
      opts,
    );
  } else if (cmd === 'confirm') {
    const planId = rest[0] || String(flags.planId || '');
    const findingIds = typeof flags.findings === 'string'
      ? flags.findings.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const priorities = typeof flags.priorities === 'string'
      ? flags.priorities.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    result = submitPlanReview(
      {
        planId,
        action: 'confirm_repair',
        findingIds,
        priorities,
        ...(flags.round ? { round: Number(flags.round) } : {}),
      },
      opts,
    );
  } else if (cmd === 'archive') {
    const planId = rest[0] || String(flags.planId || '');
    result = submitPlanReview({ planId, action: 'archive' }, opts);
  } else if (['pause', 'resume', 'unblock', 'cancel', 'recover'].includes(cmd)) {
    const planId = rest[0] || (typeof flags.planId === 'string' ? flags.planId : '');
    result = controlPlan(
      {
        ...(planId ? { planId } : {}),
        action: cmd,
        ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
      },
      opts,
    );
  } else {
    throw new Error(`未知子命令：${cmd}（运行 kirara-plan --help 查看用法）`);
  }

  printResult(result, asJson);
  return result?.ok ? 0 : 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[kirara-plan] ${String(err?.message ?? err)}`);
      process.exitCode = 1;
    });
}
