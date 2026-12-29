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
    assert.ok(existsSync(join(skillsDir, 'kirara-plan', 'SKILL.md')));
    assert.ok(existsSync(join(skillsDir, 'kirara-review', 'SKILL.md')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'cordis.patch.yml')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'package.json')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-ro', 'node_modules', '@kirara', 'dsh-plugin-kirara-dev', 'package.json')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-docs', 'cordis.patch.yml')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-docs', 'package.json')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-dev', 'cordis.patch.yml')));
    assert.ok(existsSync(join(dshHome, 'profiles', 'headless-dev', 'package.json')));
    assert.ok(existsSync(join(ws, '.kirara-workspace.json')));

    // 3. Doctor exits 0 with passing live MCP handshake
    const doc = spawnSync(process.execPath, [...commonArgs, '--doctor'], { encoding: 'utf8', env: testEnv });
    assert.equal(doc.status, 0, doc.stderr || doc.stdout);
    assert.match(doc.stdout, /4\. Live MCP Stdio Handshake/);
    assert.match(doc.stdout, /6\. Scheme D Locks & Plans/);
    assert.match(doc.stdout, /\[PASS\]/);
  });

  it('supports --client codex respecting CODEX_HOME and --dry-run without modifying unrelated config', () => {
    const ws = makeTemp('kirara-setup-codex-ws-');
    mkdirSync(join(ws, 'Kirara_Media'), { recursive: true });
    const sandboxHome = makeTemp('kirara-setup-codex-home-');
    const codexHome = join(sandboxHome, 'codex-custom');
    const dshHome = join(sandboxHome, 'dsh');
    const userConfig = join(sandboxHome, 'kirara-dev-config.json');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers."kirara-dev"]\ncommand = "node"\n', 'utf8');
    const testEnv = { ...process.env, CODEX_HOME: codexHome, KIRARA_USER_CONFIG: userConfig };

    const dry = spawnSync(
      process.execPath,
      [SETUP_BIN, '--client', 'codex', '--workspace', ws, '--dsh-home', dshHome, '--dry-run'],
      { encoding: 'utf8', env: testEnv },
    );
    assert.equal(dry.status, 0, dry.stderr || dry.stdout);
    assert.equal(existsSync(join(codexHome, 'skills', 'kirara-plan', 'SKILL.md')), false);
    assert.match(dry.stdout, /Reusing existing Codex MCP server kirara-dev/);

    const real = spawnSync(
      process.execPath,
      [SETUP_BIN, '--client', 'codex', '--workspace', ws, '--dsh-home', dshHome],
      { encoding: 'utf8', env: testEnv },
    );
    assert.equal(real.status, 0, real.stderr || real.stdout);
    assert.ok(existsSync(join(codexHome, 'skills', 'kirara-plan', 'SKILL.md')));
    assert.ok(existsSync(join(codexHome, 'skills', 'kirara-review', 'SKILL.md')));
    assert.ok(readFileSync(join(codexHome, 'config.toml'), 'utf8').includes('[mcp_servers."kirara-dev"]'));
  });

  it('inherits non-secret model routing from desktop profile, strips fake secrets, and warns when credential missing', () => {
    const ws = makeTemp('kirara-setup-route-ws-');
    mkdirSync(join(ws, 'Kirara_Media'), { recursive: true });
    const sandboxHome = makeTemp('kirara-setup-route-home-');
    const mcpConfigPath = join(sandboxHome, 'mcp_config.json');
    const skillsDir = join(sandboxHome, 'skills');
    const dshHome = join(sandboxHome, 'dsh');
    const userConfig = join(sandboxHome, 'kirara-dev-config.json');
    const testEnv = {
      ...process.env,
      KIRARA_USER_CONFIG: userConfig,
      OPENCODE_GO_API_KEY: '',
      DEEPSEEK_API_KEY: '',
    };

    // Create a mock desktop-017 profile with llm-pi-ai + agent-default-model + fake plaintext secret
    const desktopDir = join(dshHome, 'profiles', 'desktop-017');
    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(
      join(desktopDir, 'cordis.patch.yml'),
      [
        '- id: llm-pi-ai',
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        '  config:',
        '    providers:',
        '      opencode-go:',
        '        apiKeyEnv: OPENCODE_GO_API_KEY',
        '        apiKey: FAKE_PLAINTEXT_SECRET_DO_NOT_COPY',
        '        token: FAKE_TOKEN_DO_NOT_COPY',
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        '    provider: opencode-go',
        '    model: deepseek-v4.1-flash',
        '    reasoningEffort: max',
      ].join('\n') + '\n',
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

    const setupRes = spawnSync(process.execPath, commonArgs, { encoding: 'utf8', env: testEnv });
    assert.equal(setupRes.status, 0, setupRes.stderr || setupRes.stdout);

    // Deployed headless-ro has inherited route, credentials enabled, and NO plaintext secrets
    const deployedPatch = readFileSync(join(dshHome, 'profiles', 'headless-ro', 'cordis.patch.yml'), 'utf8');
    assert.match(deployedPatch, /id: credentials[\s\S]*disabled: false/);
    assert.match(deployedPatch, /provider: opencode-go/);
    assert.match(deployedPatch, /model: deepseek-v4\.1-flash/);
    assert.match(deployedPatch, /apiKeyEnv: OPENCODE_GO_API_KEY/);
    assert.equal(deployedPatch.includes('FAKE_PLAINTEXT_SECRET_DO_NOT_COPY'), false);
    assert.equal(deployedPatch.includes('FAKE_TOKEN_DO_NOT_COPY'), false);

    // Repo template remains untouched and neutral
    const repoTemplate = readFileSync(join(REPO_ROOT, 'profiles', 'headless-ro.patch.yml'), 'utf8');
    assert.equal(repoTemplate.includes('opencode-go'), false);
    assert.match(repoTemplate, /id: credentials[\s\S]*disabled: false/);

    // Doctor warns about missing OPENCODE_GO_API_KEY credential
    const docWarn = spawnSync(process.execPath, [...commonArgs, '--doctor'], {
      encoding: 'utf8',
      env: testEnv,
    });
    assert.equal(docWarn.status, 0);
    assert.match(docWarn.stdout, /\[WARN\] 5\. DSH & Headless Profiles:.*opencode-go\/deepseek-v4\.1-flash.*OPENCODE_GO_API_KEY MISSING/);

    // Re-running setup preserves existing custom env in mcp_config.json and satisfies doctor without leaking value
    const secretMarker = 'dummy-test-key-value-never-print';
    const existingCfg = readJsonUtf8(mcpConfigPath);
    existingCfg.mcpServers['kirara-dev'].env.OPENCODE_GO_API_KEY = secretMarker;
    writeFileSync(mcpConfigPath, JSON.stringify(existingCfg, null, 2), 'utf8');

    const setupAgain = spawnSync(process.execPath, commonArgs, { encoding: 'utf8', env: testEnv });
    assert.equal(setupAgain.status, 0, setupAgain.stderr || setupAgain.stdout);
    const updatedCfg = readJsonUtf8(mcpConfigPath);
    assert.equal(updatedCfg.mcpServers['kirara-dev'].env.OPENCODE_GO_API_KEY, secretMarker);
    assert.equal(setupAgain.stdout.includes(secretMarker), false);
    assert.match(setupAgain.stdout, /credential=OPENCODE_GO_API_KEY ready \(mcp_config\.env\)/);
  });
});
