import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonUtf8 } from '../core/workspace.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SETUP_BIN = join(REPO_ROOT, 'bin', 'kirara-setup.js');

const temps = [];
function makeTemp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('bin/kirara-setup.js', () => {
  it('supports --dry-run, idempotent setup with .bak backups, and --doctor', () => {
    const ws = makeTemp('kirara-setup-ws-');
    mkdirSync(join(ws, 'Kirara_Media'), { recursive: true });
    mkdirSync(join(ws, 'Kirara_Server-API'), { recursive: true });

    const sandboxHome = makeTemp('kirara-setup-home-');
    const mcpConfigPath = join(sandboxHome, 'mcp_config.json');
    const skillsDir = join(sandboxHome, 'skills');
    const dshHome = join(sandboxHome, 'dsh');
    const userConfig = join(sandboxHome, 'kirara-dev-config.json');
    const testEnv = { ...process.env, KIRARA_USER_CONFIG: userConfig };

    writeFileSync(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { otherServer: { command: 'node', args: ['other.js'] } } }, null, 2),
      'utf8',
    );

    const commonArgs = [
      SETUP_BIN,
      '--workspace',
      ws,
      '--antigravity-mcp-config',
      mcpConfigPath,
      '--skills-dir',
      skillsDir,
      '--dsh-home',
      dshHome,
    ];

    // 1. --dry-run must not write skills or backup
    const dryRes = spawnSync(process.execPath, [...commonArgs, '--dry-run'], { encoding: 'utf8', env: testEnv });
    assert.equal(dryRes.status, 0);
    assert.equal(existsSync(`${mcpConfigPath}.bak`), false);
    assert.equal(existsSync(userConfig), false);
    assert.equal(existsSync(join(skillsDir, 'kirara-pickup', 'SKILL.md')), false);

    // 2. First real setup
    const setup1 = spawnSync(process.execPath, [...commonArgs, '--write-workspace-config'], {
      encoding: 'utf8',
      env: testEnv,
    });
    assert.equal(setup1.status, 0, setup1.stderr || setup1.stdout);
    assert.ok(existsSync(`${mcpConfigPath}.bak`));
    assert.ok(existsSync(userConfig));
    assert.equal(readJsonUtf8(userConfig).workspaceRoot, ws);
    const merged = readJsonUtf8(mcpConfigPath);
    assert.ok(merged.mcpServers.otherServer);
    assert.ok(merged.mcpServers['kirara-dev']);
    assert.ok(existsSync(join(skillsDir, 'kirara-pickup', 'SKILL.md')));
    assert.ok(existsSync(join(skillsDir, 'kirara-pickup', '.kirara-source.json')));
    assert.ok(existsSync(join(skillsDir, 'kirara-dsh', 'SKILL.md')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'cordis.patch.yml')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'package.json')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'node_modules', '@kirara', 'dsh-plugin-kirara-dev', 'package.json')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-docs', 'cordis.patch.yml')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-docs', 'package.json')));
    assert.ok(existsSync(join(ws, '.kirara-workspace.json')));

    // 3. Doctor exits 0 with passing live MCP handshake
    const doc = spawnSync(process.execPath, [...commonArgs, '--doctor'], { encoding: 'utf8', env: testEnv });
    assert.equal(doc.status, 0, doc.stderr || doc.stdout);
    assert.match(doc.stdout, /4\. Live MCP Stdio Handshake/);
    assert.match(doc.stdout, /\[PASS\]/);
  });
});
