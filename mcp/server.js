#!/usr/bin/env node
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStdioTransport } from './protocol.js';
import { defaultLogger } from '../core/logger.js';
import { resolveWorkspaceRoot, readJsonUtf8 } from '../core/workspace.js';
import { findProject, unknownProjectMessage } from '../core/projects.js';
import { executeProfile } from '../core/profile.js';
import { executeDocs } from '../core/docs.js';
import { executeStart } from '../core/route.js';
import { executeBuild } from '../core/build.js';
import { executeDocsync } from '../core/docsync.js';
import { executeReleaseNotes } from '../core/release.js';
import {
  executeHandoffPickup,
  executeHandoffSubmitReceipt,
  handoffRoot,
  handoffRunDir,
  readLatestHandoff,
} from '../core/handoff.js';
import { executeDelegateDsh } from '../core/delegate.js';
import {
  controlPlan,
  dispatchPlan,
  getPlanStatus,
  submitPlan,
} from '../core/plan.js';
import { submitPlanReview } from '../core/plan-review.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      opts.workspaceRoot = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      opts.workspaceRoot = arg.slice('--workspace='.length);
    }
  }
  return opts;
}

function executeHandoffStatus(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const dirRoot = handoffRoot(base, opts);
  const latest = readLatestHandoff(dirRoot);
  if (!latest) {
    return {
      ok: true,
      hasActive: false,
      handoffRoot: dirRoot,
      latest: null,
      meta: null,
    };
  }
  const runId = String(args.runId || latest.runId || latest.id || '').trim();
  const dir = runId ? handoffRunDir(dirRoot, runId) : null;
  const metaPath = dir ? join(dir, 'meta.json') : '';
  const meta = metaPath && existsSync(metaPath) ? readJsonUtf8(metaPath) : null;
  return {
    ok: true,
    hasActive: meta ? meta.status === 'open' : latest.status === 'open',
    handoffRoot: dirRoot,
    runId,
    latest,
    meta,
  };
}

export const MCP_TOOLS = [
  {
    name: 'kirara_profile',
    description:
      'Inspect the multi-repo workspace profile (every sub-project this workspace declares), checkout status, platform capabilities, and doc audit issues.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Optional subproject filter (a project key of this workspace).',
        },
      },
      additionalProperties: false,
    },
    handler: (args, opts) => executeProfile(args, opts),
  },
  {
    name: 'kirara_docs',
    description:
      'Search and read Kirara technical stack docs (mode=map / search / section). Prefer this over scanning full doc files.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['map', 'search', 'section'] },
        project: { type: 'string', description: 'Optional: restrict to one sub-project (a project key of this workspace).' },
        keywords: { type: 'array', items: { type: 'string' } },
        chapter: { type: 'string' },
        section: { type: 'string' },
        file: { type: 'string' },
        maxHits: { type: 'integer' },
      },
      additionalProperties: false,
    },
    handler: (args, opts) => executeDocs(args, opts),
  },
  {
    name: 'kirara_start',
    description:
      'Route a development request across the sub-projects this workspace declares (mode=docs|small|full|auto) and list target docs & build commands.',
    inputSchema: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'User feature/fix request.' },
        mode: { type: 'string', enum: ['auto', 'docs', 'small', 'full'] },
        detail: { type: 'string', enum: ['full', 'route'] },
        projects: { type: 'array', items: { type: 'string' } },
      },
      required: ['request'],
      additionalProperties: false,
    },
    handler: (args, opts) => executeStart(args, opts),
  },
  {
    name: 'kirara_build',
    description:
      "Run the project's declared build. Automatically skips targets unsupported on the current OS with status=skipped_unsupported_platform.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Which sub-project to build (a project key of this workspace).' },
        target: {
          type: 'string',
          description: 'auto (default) or a target name declared by the project; an unknown target fails with the valid ones.',
        },
      },
      required: ['project'],
      additionalProperties: false,
    },
    handler: (args, opts) => executeBuild(args, opts),
  },
  {
    name: 'kirara_docsync',
    description:
      "Determine which of this workspace's technical stack docs need updating based on changed file paths and feature description.",
    inputSchema: {
      type: 'object',
      properties: {
        feature: { type: 'string' },
        changes: { type: 'array', items: { type: 'string' } },
        projects: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', enum: ['auto', 'feature', 'fix', 'docs', 'refactor'] },
      },
      required: ['feature'],
      additionalProperties: false,
    },
    handler: (args, opts) => executeDocsync(args, opts),
  },
  {
    name: 'kirara_release_notes',
    description:
      'Collect git commits since the last version tag and classify them into features / fixes / internal / ambiguous for README preparation (read-only; never packages or publishes).',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Which sub-project to collect release notes for (a project key of this workspace).',
        },
        version: {
          type: 'string',
          description: 'Optional target version (e.g. 1.6.6). Defaults to current version bumped by project rule.',
        },
        from: {
          type: 'string',
          description: 'Optional base git ref (tag or sha). Defaults to highest merged version tag.',
        },
        bump: {
          type: 'string',
          enum: ['none', 'patch', 'minor', 'major'],
          description: "Optional bump rule when version is omitted. Defaults to the project's own declared rule.",
        },
      },
      required: ['project'],
      additionalProperties: false,
    },
    handler: (args, opts) => {
      const allowedKeys = new Set(['project', 'version', 'from', 'bump']);
      const unknownKeys = Object.keys(args || {}).filter((k) => !allowedKeys.has(k));
      if (unknownKeys.length > 0) {
        return { ok: false, error: `Unknown argument(s): ${unknownKeys.join(', ')}` };
      }
      // project 的合法值由工作区合同决定，所以是运行时校验（报错时列出当前工作区的 key），不是 schema 枚举。
      const root = resolveWorkspaceRoot(opts);
      if (!findProject(args?.project, root)) {
        return { ok: false, error: unknownProjectMessage(args?.project, root) };
      }
      if (args?.bump !== undefined && !['none', 'patch', 'minor', 'major'].includes(args.bump)) {
        return { ok: false, error: 'Invalid "bump": must be one of none, patch, minor, major.' };
      }
      if (args?.version !== undefined && typeof args.version !== 'string') {
        return { ok: false, error: 'Invalid "version": must be a string.' };
      }
      if (args?.from !== undefined && typeof args.from !== 'string') {
        return { ok: false, error: 'Invalid "from": must be a string.' };
      }
      return executeReleaseNotes(args, opts);
    },
  },
  {
    name: 'kirara_handoff_pickup',
    description:
      'Scheme A: Pick up the latest status="open" DSH handoff task (reads latest.json, meta.json, prompt.md). Refuses if no open task exists.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional specific runId.' },
        includeBrief: { type: 'boolean', description: 'Include full brief.md content.' },
      },
      additionalProperties: false,
    },
    handler: (args, opts) => executeHandoffPickup(args, opts),
  },
  {
    name: 'kirara_handoff_submit_receipt',
    description:
      'Scheme A: Validate and write receipt.json, and advance meta.json + latest.json status to "ready_to_close".',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        status: { type: 'string', enum: ['done', 'partial', 'blocked'] },
        summary: { type: 'string' },
        changed: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: { file: { type: 'string' }, why: { type: 'string' } },
                required: ['file'],
              },
            ],
          },
        },
        commands: { type: 'array', items: { type: 'object', additionalProperties: true } },
        screenshots: { type: 'array', items: { type: 'object', additionalProperties: true } },
        shots: { type: 'array', items: { type: 'string' } },
        verification: { type: 'object', additionalProperties: true },
        docsHint: { type: 'array', items: { type: 'string' } },
        openIssues: { type: 'array', items: { type: 'string' } },
        risks: { type: 'array', items: { type: 'string' } },
        blockedBy: { type: 'string' },
      },
      required: ['status', 'summary', 'changed'],
      additionalProperties: true,
    },
    handler: (args, opts) => executeHandoffSubmitReceipt(args, opts),
  },
  {
    name: 'kirara_handoff_status',
    description:
      'Inspect current Scheme A handoff state (latest.json and meta.json) without modifying files.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
      },
      additionalProperties: false,
    },
    handler: (args, opts) => executeHandoffStatus(args, opts),
  },
  {
    name: 'kirara_delegate_dsh',
    description:
      'Scheme C2: Delegate a bounded read-only review (headless-ro) or batch docs-sync (headless-docs) task to local headless DeepSeek Harness via stdin.',
    inputSchema: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          enum: ['headless-ro', 'headless-docs'],
          description: 'DSH headless profile (default: headless-ro).',
        },
        task: { type: 'string', description: 'Task prompt piped via stdin to dsh.' },
        timeoutMs: { type: 'integer', description: 'Execution timeout in ms (10000-900000).' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    handler: (args, opts) => executeDelegateDsh(args, opts),
  },
  {
    name: 'kirara_plan_submit',
    description:
      'Scheme D: Import and validate a Markdown + structured JSON plan. preview=true validates without writing; preview=false creates a draft with planId and digest.',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Full original Markdown plan content.' },
        plan: { type: 'object', description: 'Structured plan JSON (schemaVersion=1).', additionalProperties: true },
        preview: { type: 'boolean', description: 'true = validate and preview only without creating files.' },
      },
      required: ['markdown', 'plan'],
      additionalProperties: false,
    },
    handler: (args, opts) => submitPlan(args, opts),
  },
  {
    name: 'kirara_plan_dispatch',
    description:
      'Scheme D: Confirm and dispatch a draft plan or confirmed repair round to desktop DSH or headless-dev worker using expectedDigest.',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan ID (e.g. KP-20261229-001).' },
        round: { type: 'integer', description: 'Round number (defaults to currentRound).' },
        mode: { type: 'string', enum: ['desktop', 'headless'], description: 'Execution mode.' },
        expectedDigest: { type: 'string', description: 'Digest confirmed from preview/submit or confirm_repair.' },
        timeoutMs: { type: 'integer', description: 'Headless round timeout in ms (default 120 min).' },
      },
      required: ['planId', 'mode', 'expectedDigest'],
      additionalProperties: false,
    },
    handler: (args, opts) => dispatchPlan(args, opts),
  },
  {
    name: 'kirara_plan_status',
    description:
      'Scheme D: Inspect plan summary, progress, receipt, review, history, or paginated plan markdown. Supports bounded waitMs polling.',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan ID (defaults to latest).' },
        detail: {
          type: 'string',
          enum: ['summary', 'progress', 'receipt', 'review', 'history', 'plan'],
          description: 'View detail level (default: summary).',
        },
        round: { type: 'integer', description: 'Optional round number to inspect.' },
        waitMs: { type: 'integer', description: 'Bounded wait for state change in ms (0-30000).' },
        offset: { type: 'integer', description: 'Pagination offset.' },
        limit: { type: 'integer', description: 'Pagination limit.' },
      },
      additionalProperties: false,
    },
    handler: (args, opts) => getPlanStatus(args, opts),
  },
  {
    name: 'kirara_plan_review',
    description:
      'Scheme D: Submit independent review (accepted / changes_requested / inconclusive), confirm user-selected repair findings (action=confirm_repair), or archive (action=archive).',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan ID.' },
        action: { type: 'string', enum: ['review', 'confirm_repair', 'archive'], description: 'Action (default: review).' },
        round: { type: 'integer', description: 'Round number.' },
        verdict: { type: 'string', enum: ['accepted', 'changes_requested', 'inconclusive'] },
        summary: { type: 'string' },
        reviewer: { type: 'string' },
        categories: { type: 'object', additionalProperties: true },
        findings: { type: 'array', items: { type: 'object', additionalProperties: true } },
        notes: { type: 'string' },
        archive: { type: 'boolean', description: 'Archive immediately when verdict=accepted.' },
        findingIds: { type: 'array', items: { type: 'string' }, description: 'User-confirmed finding IDs for confirm_repair.' },
        priorities: { type: 'array', items: { type: 'string' }, description: 'User-confirmed priorities (P0-P3) for confirm_repair.' },
        review: { type: 'object', additionalProperties: true, description: 'Optional nested review object.' },
      },
      required: ['planId'],
      additionalProperties: false,
    },
    handler: (args, opts) => submitPlanReview(args, opts),
  },
  {
    name: 'kirara_plan_control',
    description:
      'Scheme D: Control plan lifecycle (pause, resume, unblock, cancel, recover stale dead lock). Cancel preserves all workspace edits.',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan ID (defaults to latest).' },
        action: { type: 'string', enum: ['pause', 'resume', 'unblock', 'cancel', 'recover'] },
        reason: { type: 'string', description: 'Optional reason note.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: (args, opts) => controlPlan(args, opts),
  },
];

export function createMcpServer(initialOpts = {}) {
  const logger = initialOpts.logger || defaultLogger;
  let mcpRoots = Array.isArray(initialOpts.mcpRoots) ? initialOpts.mcpRoots : [];
  let clientSupportsRoots = false;
  let nextServerReqId = 1;
  const pendingRequests = new Map();

  const getOpts = () => ({
    ...initialOpts,
    workspaceRoot: resolveWorkspaceRoot({ ...initialOpts, mcpRoots }),
    mcpRoots,
    logger,
  });

  const handleRequest = async (msg, send) => {
    const { id, method, params } = msg;

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      clientSupportsRoots = Boolean(params?.capabilities?.roots);
      return {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'kirara-dev',
          version: pkg.version || '1.0.0',
        },
      };
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      if (method === 'notifications/initialized' && clientSupportsRoots && typeof send === 'function') {
        const reqId = `roots-${nextServerReqId++}`;
        pendingRequests.set(reqId, (res) => {
          if (Array.isArray(res?.roots)) mcpRoots = res.roots;
        });
        send({ jsonrpc: '2.0', id: reqId, method: 'roots/list', params: {} });
      }
      return undefined;
    }

    if (method === 'notifications/roots/list_changed') {
      if (clientSupportsRoots && typeof send === 'function') {
        const reqId = `roots-${nextServerReqId++}`;
        pendingRequests.set(reqId, (res) => {
          if (Array.isArray(res?.roots)) mcpRoots = res.roots;
        });
        send({ jsonrpc: '2.0', id: reqId, method: 'roots/list', params: {} });
      }
      return undefined;
    }

    if (method === 'ping') {
      return {};
    }

    if (method === 'tools/list') {
      return {
        tools: MCP_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const tool = MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
          isError: true,
        };
      }
      try {
        const result = await tool.handler(toolArgs, getOpts());
        const isError = result?.ok === false;
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          ...(isError ? { isError: true } : {}),
        };
      } catch (err) {
        logger.error(`[mcp] tool ${toolName} failed:`, err?.stack || err);
        return {
          content: [{ type: 'text', text: String(err?.message || err) }],
          isError: true,
        };
      }
    }

    if (id !== undefined && id !== null) {
      const err = new Error(`Method not found: ${method}`);
      err.code = -32601;
      throw err;
    }
    return undefined;
  };

  return {
    async onMessage(msg, send) {
      // Handle responses to server-initiated requests (e.g. roots/list)
      if (msg && msg.id !== undefined && msg.method === undefined) {
        const cb = pendingRequests.get(msg.id);
        if (cb) {
          pendingRequests.delete(msg.id);
          cb(msg.result);
        }
        return;
      }

      if (!msg || typeof msg.method !== 'string') return;
      const hasId = msg.id !== undefined && msg.id !== null;
      try {
        const result = await handleRequest(msg, send);
        if (hasId && result !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, result });
        }
      } catch (err) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: typeof err?.code === 'number' ? err.code : -32603,
              message: String(err?.message || err || 'Internal error'),
            },
          });
        }
      }
    },
  };
}

export function startMcpServer(cliOpts = {}) {
  const server = createMcpServer(cliOpts);
  return createStdioTransport({
    onMessage: (msg, send) => server.onMessage(msg, send),
  });
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  startMcpServer(parseCliArgs(process.argv.slice(2)));
}
