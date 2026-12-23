/**
 * Cross-platform capability matrix, DSH executable discovery, and process-tree-safe spawning.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { presetProjects } from './contract.js';
import { resolveDefaultTarget } from './projects.js';

/**
 * 能力矩阵不再写死：每个项目在自己的 `platforms` 里声明「目标 → 支持的宿主平台 + 标签」。
 * 单目标项目用 `default` 键（能力键 = 项目 key），多目标项目的能力键 = `<项目key>:<目标>`。
 */
function matrixFrom(projects) {
  const matrix = {};
  for (const p of projects) {
    for (const [target, spec] of Object.entries(p.platforms ?? {})) {
      matrix[target === 'default' ? p.key : `${p.key}:${target}`] = spec;
    }
  }
  return matrix;
}

/** 内置预设的能力矩阵（无 devloop.yml 时用）。 */
export const PLATFORM_MATRIX = matrixFrom(presetProjects());

export function capabilityKeyFor(projectKey, target = 'auto', projects = presetProjects(), platform = process.platform) {
  const p = projects.find((x) => x.key === projectKey);
  if (!p) return projectKey;
  const targets = Object.keys(p.platforms ?? {});
  if (targets.length <= 1) return p.key;
  const t = String(target || 'auto');
  const resolved = t === 'auto' ? resolveDefaultTarget(p, platform) : t;
  return `${p.key}:${resolved}`;
}

export function isTargetSupported(projectKey, target = 'auto', platform = process.platform, projects = presetProjects()) {
  const key = capabilityKeyFor(projectKey, target, projects, platform);
  const spec = matrixFrom(projects)[key];
  if (!spec) {
    return {
      supported: false,
      capabilityKey: key,
      supportedPlatforms: [],
      hostPlatform: platform,
      label: key,
      reason: `未知构建目标: ${key}`,
    };
  }
  const supported = spec.platforms.includes(platform);
  return {
    supported,
    capabilityKey: key,
    supportedPlatforms: spec.platforms,
    hostPlatform: platform,
    label: spec.label,
    reason: supported
      ? ''
      : `${spec.label} 仅支持 ${spec.platforms.join(' / ')}，当前平台为 ${platform}`,
  };
}

export function availableBuildTargets(platform = process.platform, projects = presetProjects()) {
  return Object.entries(matrixFrom(projects)).map(([key, spec]) => {
    const [project, target] = key.includes(':') ? key.split(':') : [key, 'default'];
    return {
      project,
      target,
      capabilityKey: key,
      label: spec.label,
      supported: spec.platforms.includes(platform),
      supportedPlatforms: spec.platforms,
    };
  });
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasNodeShebang(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, bytesRead);
    const firstLine = head.split(/\r?\n/, 1)[0] || '';
    return /^#!\s*\/usr\/bin\/env\s+(?:-S\s+)?node(?:\s|$)/.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Ensure `dirname(execPath)` is prepended to `PATH` (handling Windows `Path`/`PATH` casing).
 */
export function ensureNodeInPath(env = process.env, execPath = process.execPath, platform = process.platform) {
  const next = { ...env };
  const pathImpl = platform === 'win32' ? win32 : posix;
  const execDir = execPath ? pathImpl.dirname(execPath) : '';
  if (!execDir) return next;

  const delim = platform === 'win32' ? ';' : ':';
  const pathKeys =
    platform === 'win32'
      ? Object.keys(next).filter((k) => k.toLowerCase() === 'path')
      : ['PATH'];

  const targetKey =
    platform === 'win32'
      ? pathKeys.includes('PATH')
        ? 'PATH'
        : pathKeys[0] || 'PATH'
      : 'PATH';

  const rawValue = String(next[targetKey] ?? '');
  if (platform === 'win32') {
    for (const k of pathKeys) {
      if (k !== targetKey) delete next[k];
    }
  }

  const parts = rawValue
    .split(delim)
    .map((s) => s.trim())
    .filter(Boolean);

  const normalizeEntry = (p) => {
    const trimmed = p.replace(/[\\/]+$/, '') || p;
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };
  const targetNorm = normalizeEntry(execDir);
  if (!parts.some((p) => normalizeEntry(p) === targetNorm)) {
    next[targetKey] = [execDir, ...parts].join(delim);
  } else if (!(targetKey in next)) {
    next[targetKey] = rawValue;
  }

  return next;
}

/**
 * If `executablePath` (or its realpath target) is a `.js`/`.mjs`/`.cjs` file or has a
 * `#!/usr/bin/env node` shebang, launch it directly via `execPath` instead of relying on `/usr/bin/env`.
 */
export function resolveNodeScriptLaunch(executablePath, args = [], execPath = process.execPath) {
  if (!executablePath || /\.(cmd|bat|exe)$/i.test(executablePath)) {
    return { cmd: executablePath, args, isNodeScript: false, resolvedPath: executablePath };
  }
  let resolvedPath = executablePath;
  try {
    resolvedPath = realpathSync(executablePath);
  } catch {
    resolvedPath = executablePath;
  }
  const isJsExt = /\.(js|mjs|cjs)$/i.test(resolvedPath);
  const isNodeScript = isJsExt || hasNodeShebang(resolvedPath);
  if (isNodeScript) {
    return {
      cmd: execPath,
      args: [resolvedPath, ...args],
      isNodeScript: true,
      resolvedPath,
    };
  }
  return { cmd: executablePath, args, isNodeScript: false, resolvedPath };
}

function nvmVersionDirs(nvmBase) {
  if (!existsSync(nvmBase)) return [];
  try {
    return readdirSync(nvmBase, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse()
      .map((name) => join(nvmBase, name, 'bin'));
  } catch {
    return [];
  }
}

function fnmVersionDirs(fnmBase) {
  if (!existsSync(fnmBase)) return [];
  try {
    return readdirSync(fnmBase, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(fnmBase, e.name, 'installation', 'bin'));
  } catch {
    return [];
  }
}

/**
 * Enumerate EduWork-ECNU install roots on Windows without hardcoding a user name:
 *   1. portable layout  → `<homedir>\EduWork-ECNU`
 *   2. installed layout → `%LOCALAPPDATA%\Programs\EduWork-ECNU`
 * Both are derived from `os.homedir()` / `%LOCALAPPDATA%` only.
 */
export function eduworkInstallRoots(options = {}) {
  const env = options.env || process.env;
  const home = options.home || env.HOME || env.USERPROFILE || homedir();
  const pathMod = (options.platform || process.platform) === 'win32' ? win32 : posix;
  const roots = [];
  const push = (p) => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  push(pathMod.join(home, 'EduWork-ECNU'));
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  if (localAppData) push(pathMod.join(localAppData, 'Programs', 'EduWork-ECNU'));
  return roots;
}

/**
 * Resolve the active DSH home directory across macOS / Windows:
 *   1. Explicit `options.dshHome` or `env.DSH_HOME`
 *   2. Existing EduWork Electron DSH dir (`~/Library/Application Support/eduwork-chatecnu-electron/dsh` on macOS,
 *      `%APPDATA%\eduwork-chatecnu-electron\dsh` on Windows)
 *   3. EduWork-ECNU bundles its own `<install root>\data\eduwork-chatecnu-electron\dsh` (Windows)
 *   4. Fallback to `~/.dsh`
 */
export function resolveDshHome(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const home = options.home || env.HOME || env.USERPROFILE || homedir();
  const pathMod = platform === 'win32' ? win32 : posix;

  const explicit = String(options.dshHome || env.DSH_HOME || '').trim();
  if (explicit) return pathMod.resolve(explicit);

  const candidates = [];
  if (platform === 'darwin') {
    candidates.push(pathMod.join(home, 'Library', 'Application Support', 'eduwork-chatecnu-electron', 'dsh'));
  } else if (platform === 'win32') {
    const appData = String(env.APPDATA || '').trim() || pathMod.join(home, 'AppData', 'Roaming');
    candidates.push(pathMod.join(appData, 'eduwork-chatecnu-electron', 'dsh'));
    // EduWork-ECNU 把 DSH 数据目录放在安装根下（桌面端实际在用这一个），而非 %APPDATA%。
    for (const root of eduworkInstallRoots({ env, home, platform })) {
      candidates.push(pathMod.join(root, 'data', 'eduwork-chatecnu-electron', 'dsh'));
    }
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  return pathMod.join(home, '.dsh');
}

/**
 * npm 生成的 `dsh.cmd` 只是转发壳：`"%_prog%" "%dp0%\..\@deepseek-ai\dsh\lib\bin.js" %*`。
 * 解出它真正执行的入口，启动时就不必依赖 cmd.exe 与 PATH 上的 node。
 * 解析不出来（或被改造过）时返回 ''，调用方仍按原样启动这个 .cmd。
 */
export function resolveCmdShimTarget(cmdPath) {
  if (!/\.(cmd|bat)$/i.test(cmdPath || '')) return '';
  let text = '';
  try {
    text = readFileSync(cmdPath, 'utf8');
  } catch {
    return '';
  }
  const m = /"%dp0%\\?([^"\r\n]+?\.(?:js|mjs|cjs))"/i.exec(text);
  if (!m) return '';
  const target = join(dirname(cmdPath), m[1].replace(/^[\\/]+/, ''));
  return isFile(target) ? target : '';
}

/** Well-known `dsh` bin dirs shipped inside an EduWork-ECNU install (product slots enumerated, not hardcoded). */
function eduworkDshBinDirs(options = {}) {
  const pathMod = (options.platform || process.platform) === 'win32' ? win32 : posix;
  const dirs = [];
  for (const root of eduworkInstallRoots(options)) {
    dirs.push(pathMod.join(root, 'node_modules', '.bin'));
    const productRoot = pathMod.join(root, 'resources', 'product');
    if (!existsSync(productRoot)) continue;
    try {
      for (const entry of readdirSync(productRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        dirs.push(pathMod.join(productRoot, entry.name, 'node_modules', '.bin'));
      }
    } catch {
      /* ignore unreadable product dir */
    }
  }
  return dirs;
}

/**
 * Resolve the local `dsh` executable across Windows and macOS (including GUI processes with stripped PATH).
 */
export function resolveDshExecutable(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const home = options.home || env.HOME || env.USERPROFILE || homedir();
  const pathMod = platform === 'win32' ? win32 : posix;

  const override = String(options.dshBin || env.DSH_BIN || '').trim();
  if (override) {
    return {
      found: existsSync(override),
      path: override,
      source: 'DSH_BIN',
      isCmdShim: /\.(cmd|bat)$/i.test(override),
    };
  }

  if (platform === 'win32') {
    if (!options.skipWhere) {
      try {
        const res = spawnSync('where.exe', ['dsh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        if (res.status === 0 && res.stdout) {
          const candidates = res.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          const preferred =
            candidates.find((c) => /\.exe$/i.test(c) && existsSync(c)) ||
            candidates.find((c) => /\.(cmd|bat)$/i.test(c) && existsSync(c)) ||
            candidates.find((c) => existsSync(c));
          if (preferred) {
            return {
              found: true,
              path: preferred,
              source: 'where.exe',
              isCmdShim: /\.(cmd|bat)$/i.test(preferred),
            };
          }
        }
      } catch {
        /* fall through to PATH scan */
      }
    }
    const names = ['dsh.exe', 'dsh.cmd', 'dsh.bat', 'dsh'];
    const pathDirs = String(env.PATH || env.Path || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const dir of pathDirs) {
      for (const name of names) {
        const candidate = pathMod.join(dir, name);
        if (isFile(candidate)) {
          return {
            found: true,
            path: candidate,
            source: 'PATH',
            isCmdShim: /\.(cmd|bat)$/i.test(candidate),
          };
        }
      }
    }
    // PATH 上没有（EduWork 自带的 runtime 不会进系统 PATH）：再按安装根找 .bin 里的 dsh。
    for (const dir of eduworkDshBinDirs({ env, home, platform })) {
      if (!existsSync(dir)) continue;
      for (const name of names) {
        const candidate = pathMod.join(dir, name);
        if (!isFile(candidate)) continue;
        const shimTarget = resolveCmdShimTarget(candidate);
        return {
          found: true,
          path: shimTarget || candidate,
          source: 'eduwork',
          isCmdShim: !shimTarget && /\.(cmd|bat)$/i.test(candidate),
        };
      }
    }
    return { found: false, path: '', source: 'not_found', isCmdShim: false };
  }

  const pathDirs = String(env.PATH || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const extraDirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.local', 'bin'),
    ...nvmVersionDirs(join(home, '.nvm', 'versions', 'node')),
    ...fnmVersionDirs(join(home, '.local', 'share', 'fnm', 'node-versions')),
    ...fnmVersionDirs(join(home, 'Library', 'Application Support', 'fnm', 'node-versions')),
    '/Applications/EduWork-ECNU.app/Contents/Resources/product/d/node_modules/.bin',
  ];

  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, 'dsh');
    if (isFile(candidate)) {
      return {
        found: true,
        path: candidate,
        source: pathDirs.includes(dir) ? 'PATH' : 'well_known_dir',
        isCmdShim: false,
      };
    }
  }

  return { found: false, path: '', source: 'not_found', isCmdShim: false };
}

/**
 * Terminate a child process and its entire process tree.
 */
export function killProcessTree(child, platform = process.platform, graceMs = 1500) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      return;
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      return;
    }
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const hard = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, graceMs);
  if (typeof hard.unref === 'function') hard.unref();
}

/**
 * Safe subprocess execution with timeout process-tree cleanup and optional UTF-8 stdin piping.
 */
export function spawnSafe(cmd, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const timeoutMs = opts.timeoutMs ?? 120000;
  const cwd = opts.cwd;
  const rawEnv = opts.env ? { ...process.env, ...opts.env } : { ...process.env };
  const env = ensureNodeInPath(rawEnv, opts.execPath || process.execPath, platform);
  const useShell = opts.shell ?? (platform === 'win32' && /\.(cmd|bat)$/i.test(cmd));
  const useDetached = opts.detached ?? (platform !== 'win32' && timeoutMs > 0);

  return new Promise((res) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      res({ ...result, durationMs: Date.now() - started });
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, platform, opts.killGraceMs ?? 1500);
        finish({ ok: false, code: null, timedOut: true, stdout, stderr });
      }, timeoutMs);
    }

    try {
      child = spawn(cmd, args, {
        cwd,
        shell: useShell,
        detached: useDetached,
        windowsHide: true,
        env,
        stdio: [opts.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, code: null, timedOut: false, stdout, stderr: String(err?.message ?? err) });
      return;
    }

    if (opts.stdinText !== undefined && child.stdin) {
      try {
        child.stdin.on('error', () => {});
        child.stdin.end(String(opts.stdinText), 'utf8');
      } catch {
        /* ignore */
      }
    }

    child.stdout?.on('data', (b) => {
      stdout += b.toString('utf8');
    });
    child.stderr?.on('data', (b) => {
      stderr += b.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, code: null, timedOut, stdout, stderr: stderr + String(err?.message ?? err) });
    });
    child.on('close', (code) => {
      finish({ ok: !timedOut && code === 0, code, timedOut, stdout, stderr });
    });
  });
}

/** Run a process with .NET telemetry/nologo defaults and collect UTF-8 stdout/stderr. */
export function runProcess(cmd, args, cwd, timeoutMs, extraEnv) {
  return spawnSafe(cmd, args, {
    cwd,
    timeoutMs,
    env: {
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      ...(extraEnv ?? {}),
    },
  });
}

/** Run a process and pipe raw binary stdout into `outFile` (e.g. `adb exec-out screencap -p`). */
export function runProcessToFile(cmd, args, cwd, timeoutMs, outFile) {
  return new Promise((res) => {
    const started = Date.now();
    let stderr = '';
    let settled = false;
    let child;
    let stream;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res({ ...result, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      killProcessTree(child, process.platform);
      try {
        stream?.end();
      } catch {
        /* ignore */
      }
      finish({ ok: false, code: null, timedOut: true, stderr });
    }, timeoutMs);
    try {
      stream = createWriteStream(outFile);
      child = spawn(cmd, args, { cwd, windowsHide: true, env: { ...process.env } });
    } catch (err) {
      finish({ ok: false, code: null, timedOut: false, stderr: String(err?.message ?? err) });
      return;
    }
    child.stdout?.pipe(stream);
    child.stderr?.on('data', (b) => {
      stderr += b.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, code: null, timedOut: false, stderr: stderr + String(err?.message ?? err) });
    });
    child.on('close', (code) => {
      stream?.end(() => finish({ ok: code === 0, code, timedOut: false, stderr }));
    });
  });
}
