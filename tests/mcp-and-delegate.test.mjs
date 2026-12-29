import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeDelegateDsh } from '../core/delegate.js';
import { executeHandoffOpen } from '../core/handoff.js';
import { ensureNodeInPath } from '../core/platform.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SERVER_PATH = join(REPO_ROOT, 'mcp', 'server.js');

const temps = [];
function makeWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), 'kirara-mcp-'));
  temps.push(ws);
  mkdirSync(join(ws, 'Kirara_Media'), { recursive: true });
  mkdirSync(join(ws, 'Kirara_Server-API'), { recursive: true });
  return ws;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function callMcpSession(workspaceRoot, requests) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [SERVER_PATH, '--workspace', workspaceRoot], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const responses = [];
    const invalidStdout = [];
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      rej(new Error('MCP test session timed out'));
    }, 8000);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
          if (responses.length >= requests.filter((r) => r.id !== undefined).length) {
            clearTimeout(timer);
            child.kill();
            res({ responses, invalidStdout });
          }
        } catch {
          invalidStdout.push(line);
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rej(err);
    });

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
  });
}

describe('mcp/server.js & core/delegate.js', () => {
  it('serves initialize, tools/list (15 tools incl. Scheme D kirara_plan_*), and tools/call with clean stdout', async () => {
    const ws = makeWorkspace();
    const { responses, invalidStdout } = await callMcpSession(ws, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kirara_profile', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'kirara_handoff_status', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'kirara_release_notes', arguments: { project: 'media' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'kirara_release_notes', arguments: { bump: 'patch' } } },
    ]);

    assert.equal(invalidStdout.length, 0);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'kirara-dev');

    const toolNames = responses[1].result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 15);
    assert.ok(toolNames.includes('kirara_release_notes'));
    assert.equal(toolNames.includes('kirara_release'), false);
    assert.ok(toolNames.includes('kirara_handoff_pickup'));
    assert.ok(toolNames.includes('kirara_handoff_submit_receipt'));
    assert.ok(toolNames.includes('kirara_delegate_dsh'));
    assert.ok(toolNames.includes('kirara_plan_submit'));
    assert.ok(toolNames.includes('kirara_plan_dispatch'));
    assert.ok(toolNames.includes('kirara_plan_status'));
    assert.ok(toolNames.includes('kirara_plan_review'));
    assert.ok(toolNames.includes('kirara_plan_control'));

    assert.equal(responses[2].result.structuredContent.workspaceRoot, ws);
    assert.equal(responses[3].result.structuredContent.hasActive, false);

    assert.notEqual(responses[4].result.isError, true);
    assert.equal(responses[4].result.structuredContent.project, 'media');
    assert.ok(Array.isArray(responses[4].result.structuredContent.features));
    assert.ok(Array.isArray(responses[4].result.structuredContent.warnings));

    assert.equal(responses[5].result.isError, true);
  });

  it('handles ping, zero-output notifications, unknown method -32601, and chunked/sticky CRLF frames', async () => {
    const ws = makeWorkspace();
    const { responses, invalidStdout } = await new Promise((res, rej) => {
      const child = spawn(process.execPath, [SERVER_PATH, '--workspace', workspaceRootOrWs(ws)], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const responses = [];
      const invalidStdout = [];
      let buf = '';
      const timer = setTimeout(() => {
        child.kill();
        rej(new Error('MCP chunked frame test timed out'));
      }, 8000);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            responses.push(JSON.parse(line));
            if (responses.length >= 3) {
              clearTimeout(timer);
              child.kill();
              res({ responses, invalidStdout });
            }
          } catch {
            invalidStdout.push(line);
          }
        }
      });

      // Notification must produce zero output; split ping across chunks; sticky CRLF frames
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\r\n');
      const pingLine = JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} }) + '\r\n';
      child.stdin.write(pingLine.slice(0, 12));
      setTimeout(() => {
        const restAndSticky =
          pingLine.slice(12) +
          JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'unknown/method', params: {} }) +
          '\r\n' +
          JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } }) +
          '\r\n';
        child.stdin.write(restAndSticky);
      }, 20);
    });

    function workspaceRootOrWs(x) {
      return x;
    }

    assert.equal(invalidStdout.length, 0);
    assert.equal(responses.length, 3);
    assert.equal(responses[0].id, 10);
    assert.deepEqual(responses[0].result, {});
    assert.equal(responses[1].id, 11);
    assert.equal(responses[1].error.code, -32601);
    assert.equal(responses[2].id, 12);
    assert.equal(responses[2].result.isError, true);
  });

  it('enforces anti-reentrancy, open-handoff write lock, and stdin UTF-8 delegation', async () => {
    const ws = makeWorkspace();

    // 1. Anti-reentrancy guard
    const prevCaller = process.env.KIRARA_CALLER;
    process.env.KIRARA_CALLER = 'antigravity';
    try {
      const blocked = await executeDelegateDsh({ profile: 'headless-ro', task: 'review' }, { workspaceRoot: ws });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /KIRARA_CALLER=antigravity/);
    } finally {
      if (prevCaller === undefined) delete process.env.KIRARA_CALLER;
      else process.env.KIRARA_CALLER = prevCaller;
    }

    // 2. Keep headless-dev out of kirara_delegate_dsh allowlist
    const devBlocked = await executeDelegateDsh(
      { profile: 'headless-dev', task: 'bypass plan' },
      { workspaceRoot: ws },
    );
    assert.equal(devBlocked.ok, false);
    assert.match(devBlocked.error, /headless-ro|headless-docs/);

    // 3. Single-writer lock when open handoff exists
    executeHandoffOpen({ request: '在 Kirara_Media 修一个小样式', mode: 'small' }, { workspaceRoot: ws });
    const lockBlocked = await executeDelegateDsh(
      { profile: 'headless-docs', task: 'sync docs' },
      { workspaceRoot: ws },
    );
    assert.equal(lockBlocked.ok, false);
    assert.match(lockBlocked.error, /单写者锁/);

    // 3. Mock dsh executable verifying stdin piping and env
    const binDir = mkdtempSync(join(tmpdir(), 'kirara-fake-dsh-'));
    temps.push(binDir);
    const fakeJs = join(binDir, 'fake-dsh.mjs');
    writeFileSync(
      fakeJs,
      `let stdin='';process.stdin.on('data',c=>stdin+=c);process.stdin.on('end',()=>{console.log(JSON.stringify({argv:process.argv.slice(2),caller:process.env.KIRARA_CALLER,ws:process.env.DSH_WORKSPACE,stdin}));});\n`,
      'utf8',
    );
    let dshBin;
    if (process.platform === 'win32') {
      dshBin = join(binDir, 'dsh.cmd');
      writeFileSync(dshBin, `@echo off\r\n"${process.execPath}" "${fakeJs}" %*\r\n`, 'utf8');
    } else {
      dshBin = join(binDir, 'dsh');
      writeFileSync(dshBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
      chmodSync(dshBin, 0o755);
    }

    const okRes = await executeDelegateDsh(
      { profile: 'headless-ro', task: '请只读审查 Kirara_Media' },
      { workspaceRoot: ws, dshBin },
    );
    assert.equal(okRes.ok, true);
    const parsed = JSON.parse(okRes.output);
    assert.deepEqual(parsed.argv, ['--profile', 'headless-ro', '--permission-mode', 'read-only', '--approval-policy', 'never', '-']);
    assert.equal(parsed.caller, 'antigravity');
    assert.equal(parsed.ws, ws);
    assert.equal(parsed.stdin, '请只读审查 Kirara_Media');
  });

  it('injects dirname(process.execPath) into PATH and launches #!/usr/bin/env node dsh without node in PATH', async () => {
    const ws = makeWorkspace();
    const binDir = mkdtempSync(join(tmpdir(), 'kirara-shebang-dsh-'));
    temps.push(binDir);
    const shebangDsh = join(binDir, 'dsh');
    writeFileSync(
      shebangDsh,
      `#!/usr/bin/env node\nlet stdin='';process.stdin.on('data',c=>stdin+=c);process.stdin.on('end',()=>{console.log(JSON.stringify({execPath:process.execPath,path:process.env.PATH||process.env.Path||'',dshHome:process.env.DSH_HOME||'',apiKeySet:Boolean(process.env.OPENCODE_GO_API_KEY),stdin}));});\n`,
      'utf8',
    );
    if (process.platform !== 'win32') {
      chmodSync(shebangDsh, 0o755);
    }

    const strippedPath = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin:/bin';
    const customDshHome = join(binDir, 'custom-dsh-home');
    const prevKey = process.env.OPENCODE_GO_API_KEY;
    process.env.OPENCODE_GO_API_KEY = 'unit-test-inherited-key';
    let res;
    try {
      res = await executeDelegateDsh(
        { profile: 'headless-ro', task: 'ready' },
        { workspaceRoot: ws, dshBin: shebangDsh, dshHome: customDshHome, env: { PATH: strippedPath } },
      );
    } finally {
      if (prevKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
      else process.env.OPENCODE_GO_API_KEY = prevKey;
    }
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.output);
    assert.equal(parsed.stdin, 'ready');
    assert.equal(parsed.dshHome, customDshHome);
    assert.equal(parsed.apiKeySet, true);
    assert.ok(parsed.path.includes(dirname(process.execPath)));

    // Cross-platform PATH helper checks (Windows Path/PATH casing & no duplicates)
    const winEnv = ensureNodeInPath({ Path: 'C:\\Windows\\System32' }, 'C:\\Program Files\\nodejs\\node.exe', 'win32');
    assert.equal(winEnv.Path, 'C:\\Program Files\\nodejs;C:\\Windows\\System32');
    assert.equal('PATH' in winEnv, false);

    const winDedup = ensureNodeInPath(
      { Path: 'c:\\program files\\nodejs;C:\\Windows\\System32' },
      'C:\\Program Files\\nodejs\\node.exe',
      'win32',
    );
    assert.equal(winDedup.Path, 'c:\\program files\\nodejs;C:\\Windows\\System32');
  });
});
