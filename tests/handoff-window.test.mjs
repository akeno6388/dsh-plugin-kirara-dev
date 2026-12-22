/**
 * 交接窗口硬门禁（方案 A）的回归夹具。
 *
 * 2026-12-01 的重构把布窗从 lib/impl.js 挪成 `onArmWindow` 回调，而 core/route.js 从没读过它 ——
 * 窗口永远是空的、open 永远不会拒绝、force 是空操作，而 docs/handoff.md 一直把它写成硬门禁。
 * 这套夹具锁住三件事：布窗真的接上了、越界真的会被 open 拒绝、账本跨 apply() 还在。
 */

import { describe, it, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as mod from '../lib/impl.js';
import { HANDOFF_WINDOW_FILE, HANDOFF_WINDOW_TTL_MS } from '../core/handoff-window.js';
import { readJsonUtf8 } from '../core/workspace.js';

const temps = [];
const savedEnv = { ...process.env };

function makeWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), 'kirara-handoff-window-'));
  temps.push(ws);
  mkdirSync(join(ws, 'Kirara_Media', 'app'), { recursive: true });
  mkdirSync(join(ws, 'Kirara_Server-API'), { recursive: true });
  return ws;
}

/** 挂一套工具到 fake ctx 上（带 tools/result 事件总线），返回调用 / 发事件的入口。 */
function mount(ws) {
  const registered = new Map();
  const listeners = new Map();
  const ctx = {
    tools: {
      register(tool) {
        if (registered.has(tool.name)) throw new Error(`重复注册: ${tool.name}`);
        registered.set(tool.name, tool);
        return () => registered.delete(tool.name);
      },
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
  };
  mod.apply(ctx, { workspaceRoot: ws });
  const emit = (exec) => {
    const handler = listeners.get('tools/result');
    assert.ok(handler, 'ctx.on("tools/result") 已注册');
    handler(exec);
  };
  const call = async (name, args, agent = null) => {
    const tool = registered.get(name);
    assert.ok(tool, `工具已注册: ${name}`);
    return tool.execute(args, { agent });
  };
  return { registered, emit, call };
}

const REQUEST = '给安卓端设置页加一个暗色模式开关';
const HANDOFF_REQUEST = '把安卓端设置页的暗色模式开关交给外部实现者做';

before(() => {
  // 路由会读这些环境变量；夹具要的是「只由 workspaceRoot 决定」。
  delete process.env.KIRARA_CALLER;
  delete process.env.KIRARA_WORKSPACE_ROOT;
  delete process.env.DSH_WORKSPACE;
  delete process.env.KIRARA_HANDOFF_DIR;
});

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('handoff window hard gate', () => {
  it('arms on handoff start, refuses open after a blocked tool, force passes and records, open clears', async () => {
    const ws = makeWorkspace();
    const m = mount(ws);
    const agent = { id: 'a1' };

    const start = await m.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, agent);
    assert.equal(start.handoff, true);

    m.emit({ name: 'read', agent });
    m.emit({ name: 'read', agent });
    m.emit({ name: 'kirara_docs', agent }); // 知识库前置是允许的，不该记账

    const refused = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, agent);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.missing, ['read']);
    assert.match(refused.error, /读\/检索源码（read×2）/);
    assert.match(refused.nextStep, /force:true/);

    const forced = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST, force: true }, agent);
    assert.equal(forced.ok, true);
    const brief = readFileSync(join(forced.dir, 'brief.md'), 'utf8');
    assert.match(brief, /DSH 侧交接前已做过探查/);
    assert.match(brief, /read×2/);
    assert.ok(forced.openIssues?.some((s) => s.includes('read×2')), 'force 的越界事实进 openIssues');

    // open 成功即清窗：之后再怎么越界也不影响下一张单子。
    m.emit({ name: 'read', agent });
    const again = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, agent);
    assert.equal(again.ok, true);
    assert.equal(again.openIssues, undefined);
  });

  it('does not arm without the handoff branch', async () => {
    const ws = makeWorkspace();
    const m = mount(ws);
    const agent = { id: 'a1' };

    const start = await m.call('kirara_start', { request: REQUEST }, agent);
    assert.equal(start.handoff, false);

    m.emit({ name: 'read', agent });
    m.emit({ name: 'kirara_build', agent });
    const open = await m.call('kirara_handoff', { action: 'open', request: REQUEST }, agent);
    assert.equal(open.ok, true);
    const brief = readFileSync(join(open.dir, 'brief.md'), 'utf8');
    assert.doesNotMatch(brief, /DSH 侧交接前已做过探查/);
  });

  it('arms on detail=route handoff too, but not on a docs-only route', async () => {
    const ws = makeWorkspace();
    const m = mount(ws);
    const agent = { id: 'a1' };

    const route = await m.call('kirara_start', { request: HANDOFF_REQUEST, mode: 'full', detail: 'route', handoff: true }, agent);
    assert.equal(route.handoff, true);
    m.emit({ name: 'grep', agent });
    const refused = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, agent);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.missing, ['grep']);

    const docsRoute = await m.call(
      'kirara_start',
      { request: '更新 README 的章节说明', mode: 'docs', detail: 'route', handoff: true },
      agent,
    );
    assert.equal(docsRoute.handoff, false);
  });

  it('never arms for an antigravity caller (anti-reentrancy)', async () => {
    const ws = makeWorkspace();
    const m = mount(ws);
    const agent = { id: 'a1' };
    process.env.KIRARA_CALLER = 'antigravity';
    try {
      const start = await m.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, agent);
      assert.equal(start.handoff, false);
    } finally {
      delete process.env.KIRARA_CALLER;
    }
    m.emit({ name: 'read', agent });
    const open = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, agent);
    assert.equal(open.ok, true);
  });

  it('keeps windows isolated per agent id', async () => {
    const ws = makeWorkspace();
    const m = mount(ws);
    const a = { id: 'agent-a' };
    const b = { id: 'agent-b' };

    await m.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, a);
    await m.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, b);
    m.emit({ name: 'bash', agent: a });

    const openB = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, b);
    assert.equal(openB.ok, true, 'b 没越界，不该被 a 拖累');

    // b 的窗口已被那次成功的 open 清掉；重新布窗后再越界才该被拒。
    await m.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, b);
    m.emit({ name: 'kirara_build', agent: b });
    const refusedB = await m.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, b);
    assert.equal(refusedB.ok, false);
    assert.deepEqual(refusedB.missing, ['kirara_build']);
  });

  it('survives a fresh apply() on the same workspace', async () => {
    const ws = makeWorkspace();
    const agent = { id: 'a1' };
    const first = mount(ws);
    await first.call('kirara_start', { request: HANDOFF_REQUEST, handoff: true }, agent);
    first.emit({ name: 'read', agent });

    const second = mount(ws); // 模拟热更新：新的 apply() 闭包
    const refused = await second.call('kirara_handoff', { action: 'open', request: HANDOFF_REQUEST }, agent);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.missing, ['read']);
  });

  it('persists to window.json and a fresh module instance reads it', async () => {
    const ws = makeWorkspace();
    const stamp = Date.now();
    const writer = await import(`../core/handoff-window.js?writer=${stamp}`);
    writer.armHandoffWindow(ws, {}, { id: 'x' });
    assert.equal(writer.recordHandoffToolResult(ws, {}, { name: 'mcp__xcode__BuildProject', agent: { id: 'x' } }), true);

    const raw = readJsonUtf8(join(ws, '.kirara-dev', 'handoff', HANDOFF_WINDOW_FILE));
    assert.equal(raw.schemaVersion, 1);
    assert.deepEqual(raw.windows.x.violations.map((v) => v.name), ['mcp__xcode__BuildProject']);

    const reader = await import(`../core/handoff-window.js?reader=${stamp}`);
    assert.deepEqual(
      reader.readHandoffViolations(ws, {}, { id: 'x' }).map((v) => v.name),
      ['mcp__xcode__BuildProject'],
    );
    reader.clearHandoffWindow(ws, {}, { id: 'x' });
    const afterClear = readJsonUtf8(join(ws, '.kirara-dev', 'handoff', HANDOFF_WINDOW_FILE));
    assert.deepEqual(afterClear.windows, {});
  });

  it('expires after the TTL so a crashed session cannot block the next handoff', async () => {
    const ws = makeWorkspace();
    const file = join(ws, '.kirara-dev', 'handoff', HANDOFF_WINDOW_FILE);
    mkdirSync(join(ws, '.kirara-dev', 'handoff'), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({
        schemaVersion: 1,
        windows: {
          stale: { armedAt: Date.now() - HANDOFF_WINDOW_TTL_MS - 1000, violations: [{ name: 'read', why: 'x', n: 1 }] },
        },
      })}\n`,
      'utf8',
    );
    const reader = await import(`../core/handoff-window.js?ttl=${Date.now()}`);
    assert.deepEqual(reader.readHandoffViolations(ws, {}, { id: 'stale' }), []);
    assert.equal(reader.recordHandoffToolResult(ws, {}, { name: 'read', agent: { id: 'stale' } }), false);
  });

  it('blocks MCP-mounted copies and delegation, but not the pre-open knowledge tools', async () => {
    const ws = makeWorkspace();
    const w = await import(`../core/handoff-window.js?names=${Date.now()}`);
    w.armHandoffWindow(ws, {}, { id: 'x' });
    const hit = (name) => w.recordHandoffToolResult(ws, {}, { name, agent: { id: 'x' } });

    for (const name of [
      'kirara_build',
      'kirara_ui',
      'mcp__kirara-dev__kirara_build',
      'mcp__kirara-dev__kirara_ui',
      'kirara_delegate_dsh',
      'mcp__kirara-dev__kirara_delegate_dsh',
      'mcp__xcode__BuildProject',
      'mcp__xcode__DeviceInteractionStartSession',
      'mcp__android-mcp__screenshot',
      'mcp__playwright-mcp__browser_navigate',
      'avalonia_build',
      'read',
      'grep',
      'glob',
      'read_image',
      'pwsh',
      'bash',
    ]) {
      assert.equal(hit(name), true, `应被拦: ${name}`);
    }
    for (const name of ['kirara_docs', 'kirara_profile', 'kirara_start', 'kirara_handoff', 'ask_user_question', 'write']) {
      assert.equal(hit(name), false, `不该被拦: ${name}`);
    }
  });
});
