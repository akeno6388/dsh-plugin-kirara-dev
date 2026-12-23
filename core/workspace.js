/**
 * Cross-platform workspace discovery, path normalization, and atomic UTF-8/LF file I/O.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contractRepoDirs, DEVLOOP_FILE, presetRepoNames } from './contract.js';

/** 内置预设登记的仓库目录名；某个目录自己的 devloop.yml 另算（见 knownRepoNames）。 */
export const KNOWN_REPOS = presetRepoNames();
export const WORKSPACE_CONFIG_FILE = '.kirara-workspace.json';
export const USER_CONFIG_DIR = '.kirara-dev';
export const USER_CONFIG_FILE = 'config.json';

const KNOWN_REPOS_LOWER = new Set(KNOWN_REPOS.map((r) => r.toLowerCase()));
const TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);

/** Convert any path separators to POSIX forward slashes. */
export function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

/** Normalize CRLF / CR line endings to LF. */
export function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Strip leading UTF-8 BOM if present. */
export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

/** Read a UTF-8 file, stripping BOM and normalizing to LF. */
export function readTextUtf8(filePath) {
  return normalizeLf(stripBom(readFileSync(filePath, 'utf8')));
}

/** Read and parse a UTF-8 JSON file (BOM-safe). Returns fallback on error. */
export function readJsonUtf8(filePath, fallback = null) {
  try {
    return JSON.parse(stripBom(readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy fallback */ }
  }
}

/**
 * Atomically write UTF-8 (no BOM) + LF content via sibling temp file + rename.
 * Retries transient Windows antivirus/indexer locks (EACCES/EPERM/EBUSY).
 */
export function atomicWriteFile(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const normalized = normalizeLf(stripBom(content));
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, normalized, { encoding: 'utf8' });
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!TRANSIENT_RENAME_CODES.has(err?.code) || attempt >= 6) throw err;
        sleepSync(25 * (attempt + 1));
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/** Atomically write a JSON object with 2-space indent, UTF-8 (no BOM) + LF. */
export function atomicWriteJson(filePath, value) {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Convert an MCP `file://` URI (or plain path) to an OS filesystem path.
 */
export function fileUriToPath(uri, platform = process.platform) {
  const raw = String(uri ?? '').trim();
  if (!raw) return '';
  if (!raw.startsWith('file://')) return raw;
  try {
    if (platform === 'win32') {
      const parsed = new URL(raw);
      let p = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      if (parsed.host) return `\\\\${parsed.host}${p.replace(/\//g, '\\')}`;
      return p.replace(/\//g, '\\');
    }
    return fileURLToPath(raw);
  } catch {
    return raw.replace(/^file:\/\//, '');
  }
}

/** Read optional `.kirara-workspace.json` from a root directory. */
export function loadWorkspaceConfig(rootDir) {
  if (!rootDir) return null;
  const cfgPath = join(rootDir, WORKSPACE_CONFIG_FILE);
  if (!existsSync(cfgPath)) return null;
  const parsed = readJsonUtf8(cfgPath, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/** 某个目录下「算作本工作区仓库」的名字集合（小写）：内置预设 ∪ 该目录自己的 devloop.yml 声明。 */
function knownRepoNames(dir) {
  const declared = contractRepoDirs(dir);
  if (!declared.length) return KNOWN_REPOS_LOWER;
  return new Set([...KNOWN_REPOS_LOWER, ...declared.map((d) => d.toLowerCase())]);
}

function listKnownRepoChildren(dir) {
  try {
    const known = knownRepoNames(dir);
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && known.has(e.name.toLowerCase())).map((e) => e.name);
  } catch {
    return [];
  }
}

function baseNameOf(p) {
  return String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Return the per-user global pointer file path (`~/.kirara-dev/config.json`).
 */
export function userConfigPath(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pathMod = platform === 'win32' ? win32 : posix;
  const explicit = String(options.userConfigPath || env.KIRARA_USER_CONFIG || '').trim();
  if (explicit) return pathMod.resolve(explicit);
  const home = options.home || env.HOME || env.USERPROFILE || homedir();
  return pathMod.join(home, USER_CONFIG_DIR, USER_CONFIG_FILE);
}

/**
 * Read `~/.kirara-dev/config.json` safely.
 */
export function readUserWorkspaceConfig(options = {}) {
  const cfgPath = userConfigPath(options);
  if (!existsSync(cfgPath)) return null;
  const parsed = readJsonUtf8(cfgPath, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * Atomically write `{ schemaVersion: 1, workspaceRoot }` to `~/.kirara-dev/config.json`.
 */
export function writeUserWorkspaceConfig(workspaceRoot, options = {}) {
  const cfgPath = userConfigPath(options);
  const resolved = resolve(String(workspaceRoot || '').trim());
  atomicWriteJson(cfgPath, {
    schemaVersion: 1,
    workspaceRoot: resolved,
  });
  return cfgPath;
}

/**
 * Check whether `dir` itself has `.kirara-workspace.json` / `devloop.yml` or any declared sub-repo directory.
 */
export function hasKiraraWorkspaceMarker(dir) {
  if (!dir || !isDir(dir)) return false;
  if (existsSync(join(dir, WORKSPACE_CONFIG_FILE))) return true;
  if (existsSync(join(dir, DEVLOOP_FILE))) return true;
  if (listKnownRepoChildren(dir).length >= 1) return true;
  if (knownRepoNames(dir).has(baseNameOf(dir).toLowerCase())) return true;
  return false;
}

/**
 * Walk up from `startPath` (up to 24 levels) looking for `.kirara-workspace.json` or Kirara repos.
 * Returns the matched root path or `null` when nothing in the ancestry looks like a Kirara workspace.
 */
export function probeKiraraRoot(startPath, platform = process.platform) {
  if (!startPath) return null;
  const pathMod = platform === 'win32' ? win32 : { resolve, dirname };
  let cur = pathMod.resolve(String(startPath));
  let singleRepoParent = null;

  for (let depth = 0; depth < 24; depth += 1) {
    if (existsSync(join(cur, WORKSPACE_CONFIG_FILE))) {
      return cur;
    }
    const children = listKnownRepoChildren(cur);
    if (children.length >= 2) {
      return cur;
    }
    if (children.length === 1 && !singleRepoParent) {
      singleRepoParent = cur;
    }
    if (!singleRepoParent && knownRepoNames(cur).has(baseNameOf(cur).toLowerCase())) {
      singleRepoParent = pathMod.dirname(cur);
    }
    const parent = pathMod.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }

  return singleRepoParent;
}

/**
 * 5-level workspace root discovery shared by DSH and MCP:
 *   1. Explicit `workspaceRoot` option or `KIRARA_WORKSPACE_ROOT` env（必须自带标记，见下）
 *   2. `DSH_WORKSPACE` env or MCP client `mcpRoots` (only if directory or ancestors hit `.kirara-workspace.json` / Kirara repos)
 *   3. Walk up from `cwd`: lock on `.kirara-workspace.json` or Kirara repos (incl. single-repo parent)
 *   4. Per-user pointer `~/.kirara-dev/config.json` (`workspaceRoot`, verified existing directory)
 *   5. Final fallback to `resolve(cwd)`
 *
 * 2026-12-22：第 1 级不再「给什么用什么」。显式根必须**自己**带标记
 * （`.kirara-workspace.json` / 至少一个已知子仓库 / 自己就是某个仓库），否则跳过继续往下找，
 * 并把被跳过的显式根记进 `rejected`（写操作据此拒绝，避免把交接单写进「不是配置的那个根」）。
 * 起因是 4 次真实外协的 brief：open 时解析到 `/Users/cyberneko/works`（没有任何仓库），
 * close 时磁盘核验却是在真正的根下做的 —— 同一张单子两套根，而此前没有任何一层会说不。
 */
export function resolveWorkspaceRootDetailed(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pathMod = platform === 'win32' ? win32 : { resolve, dirname };
  const warnings = [];
  const rejected = [];

  const rejectUnmarked = (raw, label) => {
    const resolved = pathMod.resolve(raw);
    if (hasKiraraWorkspaceMarker(resolved)) return resolved;
    warnings.push(
      `${label} 指向的 ${resolved} 下没有 ${WORKSPACE_CONFIG_FILE} / ${DEVLOOP_FILE}，也没有任何已知子仓库（${KNOWN_REPOS.join(' / ')}）；` +
        `已跳过它继续往下找。要让它生效，在该目录放一份 ${WORKSPACE_CONFIG_FILE}` +
        '（node bin/kirara-setup.js --write-workspace-config）或 devloop.yml。',
    );
    rejected.push({ label, path: resolved });
    return '';
  };

  const fromOption = String(options.workspaceRoot || '').trim();
  if (fromOption) {
    const resolved = rejectUnmarked(fromOption, '显式 workspaceRoot');
    if (resolved) return { root: resolved, source: 'option', warnings, rejected };
  }

  const fromKiraraEnv = String(env.KIRARA_WORKSPACE_ROOT || '').trim();
  if (fromKiraraEnv) {
    const resolved = rejectUnmarked(fromKiraraEnv, 'KIRARA_WORKSPACE_ROOT');
    if (resolved) return { root: resolved, source: 'kirara-env', warnings, rejected };
  }

  const fromDshEnv = String(env.DSH_WORKSPACE || '').trim();
  if (fromDshEnv) {
    const probed = probeKiraraRoot(fromDshEnv, platform);
    if (probed) return { root: probed, source: 'dsh-env', warnings, rejected };
  }

  if (Array.isArray(options.mcpRoots) && options.mcpRoots.length > 0) {
    for (const r of options.mcpRoots) {
      const candidate = fileUriToPath(typeof r === 'string' ? r : r?.uri, platform);
      if (!candidate) continue;
      const probed = probeKiraraRoot(candidate, platform);
      if (probed) return { root: probed, source: 'mcp-roots', warnings, rejected };
    }
  }

  const startDir = pathMod.resolve(String(options.cwd || process.cwd()));
  const cwdProbed = probeKiraraRoot(startDir, platform);
  if (cwdProbed) return { root: cwdProbed, source: 'cwd', warnings, rejected };

  const userCfg = readUserWorkspaceConfig(options);
  const fromUserCfg = String(userCfg?.workspaceRoot || '').trim();
  if (fromUserCfg) {
    const resolvedCfg = rejectUnmarked(fromUserCfg, `${USER_CONFIG_DIR}/${USER_CONFIG_FILE}`);
    if (resolvedCfg) return { root: resolvedCfg, source: 'user-config', warnings, rejected };
  }

  return { root: startDir, source: 'fallback-cwd', warnings, rejected };
}

const warnedWorkspaceMessages = new Set();

/** 同 `resolveWorkspaceRootDetailed`，只取根；warning 打到 stderr（每条只说一次）。 */
export function resolveWorkspaceRoot(options = {}) {
  const detailed = resolveWorkspaceRootDetailed(options);
  for (const w of detailed.warnings) {
    if (warnedWorkspaceMessages.has(w)) continue;
    warnedWorkspaceMessages.add(w);
    console.error(`[kirara-dev] ${w}`);
  }
  return detailed.root;
}

/**
 * Convert an absolute or relative path into a workspace-relative POSIX path.
 * Rejects NUL bytes and `..` escapes unless `allowOutside` is true.
 */
export function toWorkspaceRelPath(root, targetPath, { allowOutside = false } = {}) {
  const raw = String(targetPath ?? '').trim();
  if (!raw || raw.includes('\0')) throw new Error('Invalid path: empty or contains NUL byte');
  const rootAbs = resolve(root);
  const abs = isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) ? resolve(raw) : resolve(rootAbs, raw);
  const rel = toPosix(relative(rootAbs, abs)).replace(/^\.\//, '');
  if (!allowOutside && (rel === '..' || rel.startsWith('../') || isAbsolute(rel))) {
    throw new Error(`Path escapes workspaceRoot: ${targetPath}`);
  }
  return rel || '.';
}

/**
 * Resolve a workspace-relative POSIX path to an absolute OS path.
 * Strictly rejects absolute paths, Windows drive letters, UNC paths, NUL bytes, and `..` escapes.
 */
export function fromWorkspaceRelPath(root, relPath) {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid relative path: empty or contains NUL byte');
  }
  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[A-Za-z]:/.test(raw) ||
    win32.isAbsolute(raw) ||
    posix.isAbsolute(raw)
  ) {
    throw new Error(`Relative path required (got absolute/drive path): ${relPath}`);
  }
  const rootAbs = resolve(root);
  const normalized = toPosix(raw).replace(/^\.\//, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((s) => s === '..')) {
    throw new Error(`Path traversal ('..') is forbidden: ${relPath}`);
  }
  const resolved = resolve(rootAbs, ...segments);
  const backRel = toPosix(relative(rootAbs, resolved));
  if (backRel === '..' || backRel.startsWith('../') || isAbsolute(backRel)) {
    throw new Error(`Resolved path escapes workspaceRoot: ${relPath}`);
  }
  return resolved;
}

/** Check if a directory exists on disk. */
export function isDirectory(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
