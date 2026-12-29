#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  atomicWriteFile,
  atomicWriteJson,
  hasKiraraWorkspaceMarker,
  readJsonUtf8,
  readUserWorkspaceConfig,
  resolveWorkspaceRoot,
  userConfigPath,
  WORKSPACE_CONFIG_FILE,
  writeUserWorkspaceConfig,
} from '../core/workspace.js';
import { availableBuildTargets, resolveDshExecutable, resolveDshHome } from '../core/platform.js';
import { getProjects, projectDir } from '../core/projects.js';
import { DEVLOOP_FILE, loadContract } from '../core/contract.js';
import {
  extractModelRouting,
  inspectHeadlessModelAndCredentials,
  renderHeadlessPatch,
} from '../core/headless-config.js';
import { readWriterLock } from '../core/writer-lock.js';
import { listPlanIds, planDirOf, readPlanMeta } from '../core/plan-store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

const SKILL_NAMES = ['kirara-pickup', 'kirara-dsh', 'kirara-plan', 'kirara-review'];
const CODEX_SKILL_NAMES = ['kirara-plan', 'kirara-review'];
const HEADLESS_PROFILES = ['headless-ro', 'headless-docs', 'headless-dev'];

export function parseCliArgs(argv) {
  const args = {
    workspace: '',
    client: 'antigravity',
    antigravityMcpConfig: '',
    skillsDir: '',
    codexSkillsDir: '',
    dshHome: '',
    sourceProfile: '',
    node: '',
    dryRun: false,
    doctor: false,
    strict: false,
    writeWorkspaceConfig: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--doctor') args.doctor = true;
    else if (a === '--strict') args.strict = true;
    else if (a === '--write-workspace-config') args.writeWorkspaceConfig = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--client' && argv[i + 1]) args.client = argv[++i];
    else if (a.startsWith('--client=')) args.client = a.slice('--client='.length);
    else if (a === '--workspace' && argv[i + 1]) args.workspace = argv[++i];
    else if (a.startsWith('--workspace=')) args.workspace = a.slice('--workspace='.length);
    else if (a === '--antigravity-mcp-config' && argv[i + 1]) args.antigravityMcpConfig = argv[++i];
    else if (a.startsWith('--antigravity-mcp-config=')) {
      args.antigravityMcpConfig = a.slice('--antigravity-mcp-config='.length);
    } else if (a === '--skills-dir' && argv[i + 1]) args.skillsDir = argv[++i];
    else if (a.startsWith('--skills-dir=')) args.skillsDir = a.slice('--skills-dir='.length);
    else if (a === '--codex-skills-dir' && argv[i + 1]) args.codexSkillsDir = argv[++i];
    else if (a.startsWith('--codex-skills-dir=')) args.codexSkillsDir = a.slice('--codex-skills-dir='.length);
    else if (a === '--dsh-home' && argv[i + 1]) args.dshHome = argv[++i];
    else if (a.startsWith('--dsh-home=')) args.dshHome = a.slice('--dsh-home='.length);
    else if (a === '--source-profile' && argv[i + 1]) args.sourceProfile = argv[++i];
    else if (a.startsWith('--source-profile=')) {
      args.sourceProfile = a.slice('--source-profile='.length);
    } else if (a === '--node' && argv[i + 1]) args.node = argv[++i];
    else if (a.startsWith('--node=')) args.node = a.slice('--node='.length);
  }
  return args;
}

export function resolveNodeExecutable(cliNode = '') {
  const explicit = String(cliNode || '').trim();
  if (explicit) {
    return { path: resolve(explicit), source: '--node', isSystem: true };
  }
  const home = homedir();
  const isBundled = (p) => /\.app\/Contents\/Resources\/runtime\//i.test(p.replace(/\\/g, '/'));
  const candidates = [];

  if (process.platform === 'win32') {
    try {
      const r = spawnSync('where.exe', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      if (r.status === 0 && r.stdout) {
        candidates.push(...r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      }
    } catch {
      // ignore
    }
    candidates.push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'));
  } else {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
    const nvmDir = join(home, '.nvm', 'versions', 'node');
    if (existsSync(nvmDir)) {
      try {
        const vers = readdirSync(nvmDir).sort().reverse();
        for (const v of vers) candidates.push(join(nvmDir, v, 'bin', 'node'));
      } catch {
        // ignore
      }
    }
    candidates.push(join(home, '.volta', 'bin', 'node'));
    try {
      const r = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 4000 });
      if (r.status === 0 && r.stdout) {
        candidates.push(...r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      }
    } catch {
      // ignore
    }
  }

  for (const c of candidates) {
    if (c && existsSync(c) && !isBundled(c)) {
      return { path: c, source: 'system', isSystem: true };
    }
  }
  return { path: process.execPath, source: 'process.execPath (bundled fallback)', isSystem: false };
}

function resolvePaths(cliArgs) {
  const home = homedir();
  const explicitWorkspace = cliArgs.workspace ? resolve(cliArgs.workspace) : '';
  const workspaceRoot = resolveWorkspaceRoot({
    workspaceRoot: explicitWorkspace,
  });
  const mcpConfigPath = resolve(
    cliArgs.antigravityMcpConfig ||
      process.env.ANTIGRAVITY_MCP_CONFIG ||
      join(home, '.gemini', 'config', 'mcp_config.json'),
  );
  const skillsDir = resolve(
    cliArgs.skillsDir ||
      process.env.ANTIGRAVITY_SKILLS_DIR ||
      join(home, '.gemini', 'config', 'skills'),
  );
  const codexHome = resolve(process.env.CODEX_HOME || join(home, '.codex'));
  const codexSkillsDir = resolve(
    cliArgs.codexSkillsDir || join(codexHome, 'skills'),
  );
  const dshHome = resolveDshHome({ dshHome: cliArgs.dshHome });
  return {
    explicitWorkspace,
    workspaceRoot,
    mcpConfigPath,
    skillsDir,
    codexHome,
    codexSkillsDir,
    dshHome,
    userConfigFile: userConfigPath(),
  };
}

function hasCodexKiraraMcp(codexHome) {
  const cfgToml = join(codexHome, 'config.toml');
  if (existsSync(cfgToml)) {
    try {
      const content = readFileSync(cfgToml, 'utf8');
      if (/\[mcp_servers\.["']?kirara-dev["']?\]/.test(content)) return { configured: true, source: cfgToml };
    } catch {
      /* ignore */
    }
  }
  try {
    const r = spawnSync('codex', ['mcp', 'get', 'kirara-dev'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (r.status === 0) return { configured: true, source: 'codex mcp get' };
  } catch {
    /* ignore */
  }
  return { configured: false, source: 'missing' };
}

function copyDirRecursive(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      copyFileSync(src, dst);
    }
  }
}

export async function liveMcpHandshake(workspaceRoot, timeoutMs = 10000) {
  const serverPath = join(REPO_ROOT, 'mcp', 'server.js');
  if (!existsSync(serverPath)) {
    return { ok: false, error: `mcp/server.js not found: ${serverPath}` };
  }
  return new Promise((res) => {
    const child = spawn(process.execPath, [serverPath, '--workspace', workspaceRoot], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    const messages = [];
    const invalidLines = [];
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      res(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `MCP stdio handshake timed out after ${timeoutMs}ms`,
        invalidLines,
        stderr: stderrBuf.trim(),
      });
    }, timeoutMs);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          messages.push(msg);
          if (msg.id === 1 && msg.result) {
            const serverVersion = msg.result?.serverInfo?.version || '';
            child._kiraraServerVersion = serverVersion;
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n',
            );
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
            );
          } else if (msg.id === 2) {
            const tools = Array.isArray(msg.result?.tools) ? msg.result.tools : [];
            const names = tools.map((t) => t.name);
            const required = [
              'kirara_profile',
              'kirara_docs',
              'kirara_start',
              'kirara_build',
              'kirara_docsync',
              'kirara_release_notes',
              'kirara_handoff_pickup',
              'kirara_handoff_submit_receipt',
              'kirara_handoff_status',
              'kirara_delegate_dsh',
              'kirara_plan_submit',
              'kirara_plan_dispatch',
              'kirara_plan_status',
              'kirara_plan_review',
              'kirara_plan_control',
            ];
            const missingTools = required.filter((n) => !names.includes(n));
            const forbiddenExposed = names.includes('kirara_release');
            finish({
              ok: invalidLines.length === 0 && missingTools.length === 0 && !forbiddenExposed,
              serverVersion: child._kiraraServerVersion || '',
              toolCount: tools.length,
              tools: names,
              missingTools,
              forbiddenExposed,
              invalidLines,
              stderr: stderrBuf.trim(),
            });
          }
        } catch {
          invalidLines.push(line);
        }
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, error: String(err?.message || err) });
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'kirara-setup-doctor', version: PKG.version || '1.0.0' },
        },
      }) + '\n',
    );
  });
}

export async function runDoctor(cliArgs, log = console.log) {
  const paths = resolvePaths(cliArgs);
  const checks = [];

  // 0. 项目合同：devloop.yml 有就它是唯一真值，没有就用内置预设；写坏了必须显式失败 ——
  // 写坏时每个工具都会报错，doctor 不能假装一切正常。
  const contract = loadContract(paths.workspaceRoot);
  const projects = contract.ok ? contract.projects : [];
  checks.push({
    name: `0. Project contract (${DEVLOOP_FILE})`,
    status: contract.ok ? 'pass' : 'fail',
    detail: contract.ok
      ? contract.source === 'contract'
        ? `${contract.file} → ${projects.map((p) => p.key).join(', ')}`
        : `absent at ${join(paths.workspaceRoot, DEVLOOP_FILE)} → built-in preset (${projects.map((p) => p.key).join(', ')})`
      : contract.error,
  });

  // 1. Environment & Platform
  const major = Number(process.versions.node.split('.')[0] || 0);
  const targets = availableBuildTargets(process.platform, projects)
    .filter((t) => t.supported)
    .map((t) => t.capabilityKey);
  checks.push({
    name: '1. Environment & Platform',
    status: major >= 20 ? 'pass' : 'fail',
    detail: `Node ${process.version} on ${process.platform}/${process.arch}; build targets=[${targets.join(', ')}]`,
  });

  // 2. Workspace & Sub-repos
  const repoPresence = projects.map((p) => ({
    key: p.key,
    dir: p.dir,
    present: existsSync(projectDir(paths.workspaceRoot, p)),
  }));
  const presentCount = repoPresence.filter((r) => r.present).length;
  const wsCfgExists = existsSync(join(paths.workspaceRoot, WORKSPACE_CONFIG_FILE));
  const userCfg = readUserWorkspaceConfig();
  const userCfgOk = Boolean(userCfg?.workspaceRoot && existsSync(userCfg.workspaceRoot));
  checks.push({
    name: '2. Workspace & Sub-repos',
    status: presentCount > 0 ? 'pass' : 'warn',
    detail:
      `root=${paths.workspaceRoot} (${presentCount}/${projects.length} repos: ` +
      repoPresence.map((r) => `${r.key}=${r.present ? 'ok' : 'missing'}`).join(', ') +
      `, ${WORKSPACE_CONFIG_FILE}=${wsCfgExists ? 'present' : 'absent'}, userConfig=${userCfgOk ? paths.userConfigFile : 'missing'})`,
  });

  // 2b. 配置的 workspaceRoot 是否自带标记。0.5.0 起，没有标记的显式根会被解析器跳过
  // （4 次真实外协的 brief 根与交接目录对不上，就是从这一层漏下去的），这里把它显式说出来。
  const configuredRoots = [
    ['--workspace', paths.explicitWorkspace],
    ['KIRARA_WORKSPACE_ROOT', process.env.KIRARA_WORKSPACE_ROOT],
    [paths.userConfigFile, userCfg?.workspaceRoot],
  ].filter(([, v]) => String(v || '').trim());
  const unmarkedRoots = configuredRoots.filter(([, v]) => !hasKiraraWorkspaceMarker(resolve(String(v))));
  checks.push({
    name: '2b. Configured workspaceRoot markers',
    status: unmarkedRoots.length === 0 ? 'pass' : 'warn',
    detail:
      configuredRoots.length === 0
        ? 'no explicit workspaceRoot configured (resolved from DSH_WORKSPACE / cwd)'
        : configuredRoots
            .map(([label, v]) => {
              const marked = hasKiraraWorkspaceMarker(resolve(String(v)));
              return `${label}=${resolve(String(v))} ${marked ? 'marked' : 'UNMARKED (will be skipped)'}`;
            })
            .join('; '),
  });

  // 3. Antigravity MCP & Skills (fail only when client is antigravity or all)
  const checkAntigravity = cliArgs.client !== 'codex';
  let mcpOk = false;
  let mcpDetail = `missing ${paths.mcpConfigPath}`;
  if (existsSync(paths.mcpConfigPath)) {
    try {
      const cfg = readJsonUtf8(paths.mcpConfigPath);
      const entry = cfg?.mcpServers?.['kirara-dev'];
      if (entry && entry.command && Array.isArray(entry.args) && entry.args.some((a) => existsSync(a))) {
        mcpOk = true;
        mcpDetail = `kirara-dev configured in ${paths.mcpConfigPath}`;
      } else {
        mcpDetail = `kirara-dev entry missing or invalid in ${paths.mcpConfigPath}`;
      }
    } catch (err) {
      mcpDetail = `invalid JSON in ${paths.mcpConfigPath}: ${err?.message || err}`;
    }
  }
  const missingSkills = SKILL_NAMES.filter(
    (s) => !existsSync(join(paths.skillsDir, s, 'SKILL.md')),
  );
  const skillsOk = missingSkills.length === 0;
  checks.push({
    name: '3. Antigravity MCP & Skills',
    status: mcpOk && skillsOk ? 'pass' : checkAntigravity ? 'fail' : 'warn',
    detail: checkAntigravity
      ? `${mcpDetail}; skillsDir=${paths.skillsDir} (${skillsOk ? 'all present' : 'missing: ' + missingSkills.join(', ')})`
      : `skipped for --client codex (${mcpDetail}; skillsDir=${paths.skillsDir})`,
  });

  // 4. Live MCP Stdio Handshake
  const hs = await liveMcpHandshake(paths.workspaceRoot);
  checks.push({
    name: '4. Live MCP Stdio Handshake',
    status: hs.ok ? 'pass' : 'fail',
    detail: hs.ok
      ? `initialize + tools/list ok (v${hs.serverVersion || '?'}, ${hs.toolCount} tools, clean stdout)`
      : `failed: ${hs.error || 'missing=' + (hs.missingTools || []).join(',') + ' forbiddenExposed=' + Boolean(hs.forbiddenExposed) + ' invalidStdout=' + (hs.invalidLines || []).length}`,
  });

  // 5. DSH & Headless Profiles + Model/Credential readiness
  const dshInfo = resolveDshExecutable();
  const missingProfiles = HEADLESS_PROFILES.filter(
    (p) =>
      !existsSync(join(paths.dshHome, 'profiles', p, 'cordis.patch.yml')) ||
      !existsSync(join(paths.dshHome, 'profiles', p, 'package.json')),
  );
  const modelCred = inspectHeadlessModelAndCredentials(paths.dshHome, {
    mcpConfigPath: paths.mcpConfigPath,
  });
  const baseDshReady = dshInfo.found && missingProfiles.length === 0;
  const credOk = !modelCred.apiKeyEnv || modelCred.ready;
  const dshStatus =
    baseDshReady && credOk
      ? 'pass'
      : !baseDshReady && cliArgs.strict
        ? 'fail'
        : 'warn';
  const modelSummary = `model=${modelCred.provider}/${modelCred.model}`;
  const credSummary = modelCred.apiKeyEnv
    ? modelCred.ready
      ? `credential=${modelCred.apiKeyEnv} ready (${modelCred.credentialSource})`
      : `credential=${modelCred.apiKeyEnv} MISSING (store via DSH credentials / ${join(paths.dshHome, '.credentials.yaml')} or set mcpServers.kirara-dev.env.${modelCred.apiKeyEnv} in ${paths.mcpConfigPath})`
    : 'credential=n/a';
  checks.push({
    name: '5. DSH & Headless Profiles',
    status: dshStatus,
    detail:
      `dsh=${dshInfo.found ? `${dshInfo.path} (${dshInfo.source})` : 'not found (C1 MCP tools 100% ready; only C2/D headless needs DSH_BIN)'}; dshHome=${paths.dshHome} (` +
      (missingProfiles.length === 0
        ? 'headless-ro, headless-docs & headless-dev ready'
        : `missing profiles: ${missingProfiles.join(', ')}`) +
      `; ${modelSummary}; ${credSummary})`,
  });

  // 6. Scheme D Writer Lock & Active Plans + Codex check (when client=codex/all)
  const lock = readWriterLock(paths.workspaceRoot);
  const planIds = listPlanIds(paths.workspaceRoot);
  const activePlans = [];
  for (const id of planIds) {
    const m = readPlanMeta(planDirOf(paths.workspaceRoot, id));
    if (m.ok && !['closed', 'cancelled'].includes(m.value.status)) {
      activePlans.push(`${id}(${m.value.status})`);
    }
  }
  const lockStatus = lock?.corrupted
    ? 'fail'
    : (lock && !lock.alive) || activePlans.length > 0
      ? 'warn'
      : 'pass';
  const lockDetail = lock?.corrupted
    ? `CORRUPTED writer.lock: ${lock.error}`
    : lock
      ? `writer.lock held by ${lock.ownerType}/${lock.ownerId} pid=${lock.pid} (${lock.alive ? 'alive' : 'STALE/DEAD'})`
      : 'writer.lock absent';
  checks.push({
    name: '6. Scheme D Locks & Plans',
    status: lockStatus,
    detail: `${lockDetail}; incompletePlans=${activePlans.length ? activePlans.join(', ') : 'none'}`,
  });

  if (cliArgs.client === 'codex' || cliArgs.client === 'all') {
    const codexMissing = CODEX_SKILL_NAMES.filter(
      (s) => !existsSync(join(paths.codexSkillsDir, s, 'SKILL.md')),
    );
    const codexMcp = hasCodexKiraraMcp(paths.codexHome);
    checks.push({
      name: '7. Codex MCP & Skills',
      status: codexMissing.length === 0 && codexMcp.configured ? 'pass' : 'warn',
      detail: `skillsDir=${paths.codexSkillsDir} (${codexMissing.length === 0 ? 'all present' : 'missing: ' + codexMissing.join(', ')}); mcp=${codexMcp.configured ? codexMcp.source : 'not registered'}`,
    });
  }

  log('=== Kirara Dev Doctor Report ===');
  for (const c of checks) {
    const icon = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
    log(`${icon} ${c.name}: ${c.detail}`);
  }

  const failed = checks.filter((c) => c.status === 'fail');
  return { ok: failed.length === 0, checks, paths };
}

export async function runSetup(cliArgs, log = console.log) {
  const paths = resolvePaths(cliArgs);
  const client = String(cliArgs.client || 'antigravity').trim().toLowerCase();
  if (!['antigravity', 'codex', 'all'].includes(client)) {
    throw new Error(`Unsupported --client value: ${client} (expected antigravity, codex, or all)`);
  }
  const installAntigravity = client === 'antigravity' || client === 'all';
  const installCodex = client === 'codex' || client === 'all';
  const dryRun = cliArgs.dryRun === true;
  const nodeInfo = resolveNodeExecutable(cliArgs.node);
  const serverPath = join(REPO_ROOT, 'mcp', 'server.js');
  const actions = [];

  if (!nodeInfo.isSystem) {
    actions.push(
      `[note] No system Node detected; using current runtime ${nodeInfo.path} (override later with --node <path>).`,
    );
  }

  // 1. Antigravity MCP config & skills
  if (installAntigravity) {
    let existingMcp = {};
    if (existsSync(paths.mcpConfigPath)) {
      existingMcp = readJsonUtf8(paths.mcpConfigPath) || {};
    }
    const mergedMcp = {
      ...existingMcp,
      mcpServers: {
        ...(existingMcp.mcpServers && typeof existingMcp.mcpServers === 'object'
          ? existingMcp.mcpServers
          : {}),
        'kirara-dev': {
          command: nodeInfo.path,
          args: [serverPath, '--workspace', paths.workspaceRoot],
          env: {
            ...(existingMcp.mcpServers?.['kirara-dev']?.env &&
            typeof existingMcp.mcpServers['kirara-dev'].env === 'object'
              ? existingMcp.mcpServers['kirara-dev'].env
              : {}),
            KIRARA_WORKSPACE_ROOT: paths.workspaceRoot,
          },
        },
      },
    };
    if (dryRun) {
      actions.push(
        `[dry-run] Would merge kirara-dev into ${paths.mcpConfigPath} (command=${nodeInfo.path} [${nodeInfo.source}], workspace=${paths.workspaceRoot})`,
      );
    } else {
      if (existsSync(paths.mcpConfigPath)) {
        copyFileSync(paths.mcpConfigPath, `${paths.mcpConfigPath}.bak`);
      }
      atomicWriteJson(paths.mcpConfigPath, mergedMcp);
      actions.push(`Merged kirara-dev into ${paths.mcpConfigPath} (command=${nodeInfo.path})`);
    }

    for (const skill of SKILL_NAMES) {
      const src = join(REPO_ROOT, 'skills', skill);
      const dst = join(paths.skillsDir, skill);
      if (dryRun) {
        actions.push(`[dry-run] Would copy skill ${skill} -> ${dst}`);
      } else {
        copyDirRecursive(src, dst);
        atomicWriteJson(join(dst, '.kirara-source.json'), {
          name: skill,
          repoRoot: REPO_ROOT,
          version: PKG.version || '1.0.0',
          copiedAt: new Date().toISOString(),
        });
        actions.push(`Installed skill ${skill} -> ${dst}`);
      }
    }
  }

  // 2. Codex skills & MCP registration
  if (installCodex) {
    for (const skill of CODEX_SKILL_NAMES) {
      const src = join(REPO_ROOT, 'skills', skill);
      const dst = join(paths.codexSkillsDir, skill);
      if (dryRun) {
        actions.push(`[dry-run] Would copy Codex skill ${skill} -> ${dst}`);
      } else {
        copyDirRecursive(src, dst);
        atomicWriteJson(join(dst, '.kirara-source.json'), {
          name: skill,
          repoRoot: REPO_ROOT,
          version: PKG.version || '1.0.0',
          copiedAt: new Date().toISOString(),
        });
        actions.push(`Installed Codex skill ${skill} -> ${dst}`);
      }
    }
    const existingCodexMcp = hasCodexKiraraMcp(paths.codexHome);
    if (existingCodexMcp.configured) {
      actions.push(`Reusing existing Codex MCP server kirara-dev (${existingCodexMcp.source})`);
    } else if (dryRun) {
      actions.push(
        `[dry-run] Would register Codex MCP server: codex mcp add kirara-dev -- ${nodeInfo.path} ${serverPath} --workspace ${paths.workspaceRoot}`,
      );
    } else {
      const reg = spawnSync(
        'codex',
        ['mcp', 'add', 'kirara-dev', '--', nodeInfo.path, serverPath, '--workspace', paths.workspaceRoot],
        { encoding: 'utf8', timeout: 10000, windowsHide: true },
      );
      if (reg.status === 0) {
        actions.push(`Registered Codex MCP server kirara-dev via codex CLI`);
      } else {
        actions.push(
          `[warn] Failed to auto-register Codex MCP server (${String(reg.stderr || reg.error?.message || reg.status).trim()}). ` +
            `Run manually: codex mcp add kirara-dev -- "${nodeInfo.path}" "${serverPath}" --workspace "${paths.workspaceRoot}"`,
        );
      }
    }
  }

  // 3. Deploy headless DSH profiles (with non-secret model routing inherited from desktop profile)
  const inheritedModel = extractModelRouting(paths.dshHome, {
    sourceProfile: cliArgs.sourceProfile,
  });
  const pluginEntriesToCopy = ['package.json', 'lib', 'core', 'locale', 'cordis.patch.yml', 'README.md'];
  for (const profile of HEADLESS_PROFILES) {
    const srcPatch = join(REPO_ROOT, 'profiles', `${profile}.patch.yml`);
    const profileDir = join(paths.dshHome, 'profiles', profile);
    const dstPatch = join(profileDir, 'cordis.patch.yml');
    const dstPkgJson = join(profileDir, 'package.json');
    const installedPluginDir = join(profileDir, 'node_modules', '@kirara', 'dsh-plugin-kirara-dev');
    if (dryRun) {
      actions.push(
        `[dry-run] Would deploy DSH profile ${profile} -> ${profileDir}` +
          (inheritedModel.entries.length
            ? ` (inherit model routing from ${inheritedModel.sourceProfile})`
            : ''),
      );
    } else {
      mkdirSync(profileDir, { recursive: true });
      const templateText = readFileSync(srcPatch, 'utf8');
      const patchText = renderHeadlessPatch(templateText, inheritedModel);
      if (existsSync(dstPatch) && readFileSync(dstPatch, 'utf8') !== patchText) {
        copyFileSync(dstPatch, `${dstPatch}.bak`);
      }
      atomicWriteFile(dstPatch, patchText);
      if (!existsSync(dstPkgJson)) {
        atomicWriteJson(dstPkgJson, {
          name: `dsh-profile-${profile}`,
          private: true,
          dependencies: {
            '@kirara/dsh-plugin-kirara-dev': `file:${REPO_ROOT}`,
          },
          dsh: {
            profile: {
              bundles: [
                '@deepseek-ai/dsh-base',
                '@deepseek-ai/dsh-headless',
                '@kirara/dsh-plugin-kirara-dev',
              ],
            },
          },
        });
      }
      // Copy plugin files cleanly without node_modules so host @deepseek-ai/* packages are never shadowed
      rmSync(installedPluginDir, { recursive: true, force: true });
      mkdirSync(installedPluginDir, { recursive: true });
      for (const rel of pluginEntriesToCopy) {
        const s = join(REPO_ROOT, rel);
        const d = join(installedPluginDir, rel);
        if (!existsSync(s)) continue;
        if (rel === 'lib' || rel === 'core' || rel === 'locale') {
          copyDirRecursive(s, d);
        } else {
          copyFileSync(s, d);
        }
      }
      actions.push(
        `Deployed DSH profile ${profile} -> ${profileDir}` +
          (inheritedModel.entries.length
            ? ` (inherited ${inheritedModel.entries.map((e) => e.id).join(', ')} from ${inheritedModel.sourceProfile})`
            : ''),
      );
    }
  }

  // 4. Per-user workspace pointer (~/.kirara-dev/config.json) + optional .kirara-workspace.json
  if (dryRun) {
    actions.push(`[dry-run] Would write user workspace pointer ${paths.userConfigFile} -> ${paths.workspaceRoot}`);
  } else {
    writeUserWorkspaceConfig(paths.workspaceRoot);
    actions.push(`Wrote user workspace pointer ${paths.userConfigFile} -> ${paths.workspaceRoot}`);
  }

  const wsCfgPath = join(paths.workspaceRoot, WORKSPACE_CONFIG_FILE);
  if (cliArgs.writeWorkspaceConfig || (paths.explicitWorkspace && !existsSync(wsCfgPath))) {
    const repos = {};
    for (const p of getProjects(paths.workspaceRoot)) {
      if (existsSync(projectDir(paths.workspaceRoot, p))) {
        repos[p.key] = p.dir;
      }
    }
    const wsCfg = { schemaVersion: 1, repos };
    if (dryRun) {
      actions.push(`[dry-run] Would write ${wsCfgPath}`);
    } else if (!existsSync(wsCfgPath) || cliArgs.writeWorkspaceConfig) {
      atomicWriteJson(wsCfgPath, wsCfg);
      actions.push(`Wrote workspace config ${wsCfgPath}`);
    }
  }

  actions.push(
    '[upgrade-note] Hot-update only syncs lib/, core/, and locale/. After upgrading to v0.7.0, re-run setup, reload MCP clients, and restart DSH.',
  );
  for (const line of actions) log(line);

  if (dryRun) {
    return { ok: true, dryRun: true, actions, paths };
  }
  return runDoctor(cliArgs, log);
}

async function main() {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  if (cliArgs.help) {
    console.log(
      'Usage: kirara-setup [options]\n' +
        '  --client <antigravity|codex|all> Target client (default: antigravity)\n' +
        '  --workspace <dir>               Workspace root (auto-detected if omitted)\n' +
        '  --antigravity-mcp-config <file> Path to Antigravity mcp_config.json\n' +
        '  --skills-dir <dir>              Target Antigravity skills directory\n' +
        '  --codex-skills-dir <dir>        Target Codex skills directory (default: $CODEX_HOME/skills)\n' +
        '  --dsh-home <dir>                Target DSH home directory (auto-detected if omitted)\n' +
        '  --source-profile <name>         Desktop DSH profile to inherit model routing from\n' +
        '  --write-workspace-config        Write .kirara-workspace.json in workspaceRoot\n' +
        '  --dry-run                       Print planned changes without writing\n' +
        '  --doctor                        Run read-only self-check (contract, MCP, profiles, locks, plans)\n' +
        '  --strict                        Treat missing DSH/profiles as failure in doctor\n',
    );
    return;
  }
  const result = cliArgs.doctor ? await runDoctor(cliArgs) : await runSetup(cliArgs);
  if (!result.ok) process.exitCode = 1;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main().catch((err) => {
    console.error('[kirara-setup] fatal:', err?.stack || err);
    process.exitCode = 1;
  });
}
