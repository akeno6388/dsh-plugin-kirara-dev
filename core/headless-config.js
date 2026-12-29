/**
 * Headless profile YAML patch parsing, non-secret model-route inheritance,
 * and credential readiness inspection (never prints or persists secret values).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { resolveDshExecutable } from './platform.js';
import { readJsonUtf8 } from './workspace.js';

const HEADLESS_OR_BUILTIN_PROFILES = new Set([
  'headless',
  'headless-ro',
  'headless-docs',
  'headless-dev',
  'acp',
  'sdk',
  'sdk-minimal',
]);

const SECRET_KEY_RE =
  /^(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|token|access[-_]?token|refresh[-_]?token|password|passwd|credential|authorization|private[-_]?key)$/i;
const SECRET_SUFFIX_RE = /(?:ApiKey|Secret|Token|Password)$/;
const SECRET_VALUE_RE = /^(?:sk-|ghp_|xoxb-|AIza)[A-Za-z0-9_-]{12,}$|^Bearer\s+\S+/i;

function loadJsYamlFromDsh(options = {}) {
  const dshInfo = resolveDshExecutable(options);
  if (!dshInfo.found || !dshInfo.path) return null;
  try {
    const resolved = realpathSync(dshInfo.path);
    const req = createRequire(resolved);
    return req('js-yaml');
  } catch {
    return null;
  }
}

function parseScalar(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith('!!js ')) {
    return { __jsExpr: s.slice(5).trim() };
  }
  if (s === '{}') return {};
  if (s === '[]') return [];
  return s;
}

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && (quote === "'" || line[i - 1] !== '\\')) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Lightweight zero-dependency fallback YAML parser for `cordis.patch.yml` arrays.
 */
function parseSimpleYaml(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((raw) => {
      const cleaned = stripYamlComment(raw).replace(/\s+$/, '');
      const indent = cleaned.length - cleaned.trimStart().length;
      return { indent, trimmed: cleaned.trimStart() };
    })
    .filter((l) => l.trimmed.length > 0);

  let idx = 0;

  function parseBlock(minIndent) {
    if (idx >= lines.length) return {};
    if (lines[idx].trimmed === '-' || lines[idx].trimmed.startsWith('- ')) {
      return parseSeq(lines[idx].indent);
    }
    return parseMap(minIndent);
  }

  function parseSeq(seqIndent) {
    const arr = [];
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < seqIndent) break;
      if (cur.indent !== seqIndent || !(cur.trimmed === '-' || cur.trimmed.startsWith('- '))) break;
      const rest = cur.trimmed === '-' ? '' : cur.trimmed.slice(2).trimStart();
      idx += 1;
      if (!rest) {
        if (idx < lines.length && lines[idx].indent > seqIndent) {
          arr.push(parseBlock(lines[idx].indent));
        } else {
          arr.push(null);
        }
      } else if (/^[^:]+:(?:\s|$)/.test(rest)) {
        const obj = {};
        const colon = rest.indexOf(':');
        const key = parseScalar(rest.slice(0, colon));
        const valRaw = rest.slice(colon + 1).trim();
        const itemIndent = seqIndent + 2;
        if (valRaw) {
          obj[String(key)] = parseScalar(valRaw);
        } else if (idx < lines.length && lines[idx].indent > seqIndent) {
          obj[String(key)] = parseBlock(lines[idx].indent);
        } else {
          obj[String(key)] = {};
        }
        if (idx < lines.length && lines[idx].indent >= itemIndent) {
          const extra = parseMap(itemIndent);
          Object.assign(obj, extra);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < mapIndent) break;
      if (cur.trimmed === '-' || cur.trimmed.startsWith('- ')) break;
      const colon = cur.trimmed.indexOf(':');
      if (colon === -1) {
        idx += 1;
        continue;
      }
      const key = String(parseScalar(cur.trimmed.slice(0, colon)));
      const valRaw = cur.trimmed.slice(colon + 1).trim();
      idx += 1;
      if (valRaw) {
        obj[key] = parseScalar(valRaw);
      } else if (idx < lines.length && lines[idx].indent > cur.indent) {
        obj[key] = parseBlock(lines[idx].indent);
      } else {
        obj[key] = {};
      }
    }
    return obj;
  }

  return lines.length ? parseBlock(lines[0].indent) : [];
}

/**
 * Parse a `cordis.patch.yml` file into an array of patch entries.
 */
export function parsePatchEntries(rawText, options = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      /* fall through to YAML */
    }
  }
  const yaml = loadJsYamlFromDsh(options);
  if (yaml && typeof yaml.load === 'function') {
    try {
      const jsType = new yaml.Type('tag:yaml.org,2002:js', {
        kind: 'scalar',
        construct: (data) => ({ __jsExpr: String(data || '') }),
      });
      const schema = yaml.DEFAULT_SCHEMA.extend([jsType]);
      const parsed = yaml.load(trimmed, { schema });
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      /* fall through to zero-dep fallback */
    }
  }
  const fallback = parseSimpleYaml(trimmed);
  return Array.isArray(fallback) ? fallback : [];
}

/**
 * Recursively strip inline secrets (`apiKey`, `token`, `secret`, etc.) while keeping `apiKeyEnv`.
 */
export function stripSecrets(value) {
  if (Array.isArray(value)) {
    return value.map(stripSecrets).filter((v) => v !== undefined);
  }
  if (value && typeof value === 'object') {
    if ('__jsExpr' in value) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) || SECRET_SUFFIX_RE.test(k)) continue;
      const cleaned = stripSecrets(v);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  if (typeof value === 'string' && SECRET_VALUE_RE.test(value.trim())) {
    return undefined;
  }
  return value;
}

function isModelRoutingId(id) {
  if (!id || typeof id !== 'string') return false;
  if (id === 'agent-default-model' || id === 'llm') return true;
  if (/^llm-/i.test(id) && id !== 'llm-retry') return true;
  return false;
}

/**
 * Select the source desktop profile under `<dshHome>/profiles/` for inheriting model routing.
 */
export function selectSourceProfile(dshHome, explicitProfile = '') {
  const profilesRoot = join(dshHome, 'profiles');
  if (!existsSync(profilesRoot)) return null;

  const explicit = String(explicitProfile || '').trim();
  if (explicit) {
    const patchPath = join(profilesRoot, explicit, 'cordis.patch.yml');
    return existsSync(patchPath) ? { profileName: explicit, patchPath } : null;
  }

  let entries = [];
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return null;
  }

  const candidates = [];
  for (const e of entries) {
    if (HEADLESS_OR_BUILTIN_PROFILES.has(e.name)) continue;
    const patchPath = join(profilesRoot, e.name, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(patchPath).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    candidates.push({
      profileName: e.name,
      patchPath,
      isDesktop: /^desktop(?:-|$)/i.test(e.name),
      mtimeMs,
    });
  }

  candidates.sort((a, b) => {
    if (a.isDesktop !== b.isDesktop) return a.isDesktop ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.profileName.localeCompare(a.profileName);
  });

  return candidates[0] ? { profileName: candidates[0].profileName, patchPath: candidates[0].patchPath } : null;
}

/**
 * Extract sanitized non-secret model-routing entries (`llm-*`, `agent-default-model`) from source profile.
 */
export function extractModelRouting(dshHome, options = {}) {
  const source = selectSourceProfile(dshHome, options.sourceProfile);
  if (!source) return { sourceProfile: '', patchPath: '', entries: [] };

  let raw = '';
  try {
    raw = readFileSync(source.patchPath, 'utf8');
  } catch {
    return { sourceProfile: source.profileName, patchPath: source.patchPath, entries: [] };
  }

  const parsed = parsePatchEntries(raw, options);
  const flat = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.insert)) {
      for (const child of item.insert) {
        if (child && typeof child === 'object') flat.push(child);
      }
    } else {
      flat.push(item);
    }
  }

  const byId = new Map();
  for (const entry of flat) {
    if (!isModelRoutingId(entry.id)) continue;
    const sanitized = {
      id: entry.id,
      ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
      ...(typeof entry.disabled === 'boolean' ? { disabled: entry.disabled } : {}),
      ...(entry.config && typeof entry.config === 'object'
        ? { config: stripSecrets(entry.config) }
        : {}),
    };
    byId.set(entry.id, sanitized);
  }

  return {
    sourceProfile: source.profileName,
    patchPath: source.patchPath,
    entries: [...byId.values()],
  };
}

function formatYamlScalar(val) {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const s = String(val);
  if (/^[A-Za-z0-9_.-]+$/.test(s) && !/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(s)) {
    return s;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

function serializeYamlValue(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`;
    const lines = [];
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          const [fk, fv] = entries[0];
          const firstKey = formatYamlScalar(fk);
          if (fv && typeof fv === 'object') {
            lines.push(`${pad}- ${firstKey}:`);
            lines.push(serializeYamlValue(fv, indent + 4));
          } else {
            lines.push(`${pad}- ${firstKey}: ${formatYamlScalar(fv)}`);
          }
          for (const [k, v] of entries.slice(1)) {
            const keyStr = formatYamlScalar(k);
            if (v && typeof v === 'object') {
              lines.push(`${pad}  ${keyStr}:`);
              lines.push(serializeYamlValue(v, indent + 4));
            } else {
              lines.push(`${pad}  ${keyStr}: ${formatYamlScalar(v)}`);
            }
          }
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines.join('\n');
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return `${pad}{}`;
    const lines = [];
    for (const [k, v] of entries) {
      const keyStr = formatYamlScalar(k);
      if (v && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) {
          lines.push(`${pad}${keyStr}: []`);
        } else if (!Array.isArray(v) && Object.keys(v).length === 0) {
          lines.push(`${pad}${keyStr}: {}`);
        } else {
          lines.push(`${pad}${keyStr}:`);
          lines.push(serializeYamlValue(v, indent + 2));
        }
      } else {
        lines.push(`${pad}${keyStr}: ${formatYamlScalar(v)}`);
      }
    }
    return lines.join('\n');
  }
  return `${pad}${formatYamlScalar(value)}`;
}

/**
 * Merge inherited model-routing entries onto a headless patch template without touching the repo template.
 */
export function renderHeadlessPatch(templateText, inherited, options = {}) {
  const base = String(templateText || '').replace(/\r\n/g, '\n').trimEnd();
  if (!inherited || !Array.isArray(inherited.entries) || inherited.entries.length === 0) {
    return `${base}\n`;
  }
  const existingIds = new Set(
    parsePatchEntries(base, options)
      .filter((e) => e && typeof e === 'object' && typeof e.id === 'string')
      .map((e) => e.id),
  );
  const toAppend = inherited.entries.filter((e) => !existingIds.has(e.id));
  if (toAppend.length === 0) return `${base}\n`;

  const yamlBlock = serializeYamlValue(toAppend, 0);
  return (
    `${base}\n\n` +
    `# Inherited non-secret model routing from profile "${inherited.sourceProfile}"\n` +
    `${yamlBlock}\n`
  );
}

function hasKeyInCredentialsYaml(dshHome, envName, options = {}) {
  const credPath = join(dshHome, '.credentials.yaml');
  if (!existsSync(credPath)) return false;
  try {
    const raw = readFileSync(credPath, 'utf8');
    const yaml = loadJsYamlFromDsh(options);
    let doc = null;
    if (yaml && typeof yaml.load === 'function') {
      doc = yaml.load(raw);
    } else {
      const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^\\s*${escaped}\\s*:\\s*\\S+`, 'm').test(raw);
    }
    const refs = doc?.refs;
    if (refs && typeof refs === 'object' && typeof refs[envName] === 'string' && refs[envName].trim()) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function hasKeyInDotEnv(dshHome, envName) {
  const dotEnvPath = join(dshHome, '.env');
  if (!existsSync(dotEnvPath)) return false;
  try {
    const raw = readFileSync(dotEnvPath, 'utf8');
    const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*\\S+`, 'm').test(raw);
  } catch {
    return false;
  }
}

/**
 * Inspect headless-ro's effective provider/model and verify credential readiness without exposing secrets.
 */
export function inspectHeadlessModelAndCredentials(dshHome, options = {}) {
  const patchPath = join(dshHome, 'profiles', 'headless-ro', 'cordis.patch.yml');
  const entries = existsSync(patchPath)
    ? parsePatchEntries(readFileSync(patchPath, 'utf8'), options)
    : [];

  const defaultModelEntry = entries.find((e) => e?.id === 'agent-default-model');
  const provider = String(defaultModelEntry?.config?.provider || 'deepseek-official');
  const model = String(defaultModelEntry?.config?.model || 'deepseek-flash');

  let apiKeyEnv = '';
  const piAi = entries.find((e) => e?.id === 'llm-pi-ai');
  if (piAi?.config?.providers?.[provider]?.apiKeyEnv) {
    apiKeyEnv = String(piAi.config.providers[provider].apiKeyEnv);
  }
  if (!apiKeyEnv) {
    for (const e of entries) {
      if (e?.id && /^llm-/i.test(e.id) && e?.config?.apiKeyEnv) {
        apiKeyEnv = String(e.config.apiKeyEnv);
        break;
      }
    }
  }
  if (!apiKeyEnv && provider === 'deepseek-official') {
    apiKeyEnv = 'DEEPSEEK_API_KEY';
  }

  let ready = false;
  let credentialSource = 'missing';
  const env = options.env || process.env;
  if (apiKeyEnv) {
    if (String(env[apiKeyEnv] || '').trim()) {
      ready = true;
      credentialSource = 'process.env';
    } else if (options.mcpConfigPath && existsSync(options.mcpConfigPath)) {
      const mcpCfg = readJsonUtf8(options.mcpConfigPath, null);
      const mcpEnvVal = mcpCfg?.mcpServers?.['kirara-dev']?.env?.[apiKeyEnv];
      if (typeof mcpEnvVal === 'string' && mcpEnvVal.trim()) {
        ready = true;
        credentialSource = 'mcp_config.env';
      }
    }
    if (!ready && hasKeyInCredentialsYaml(dshHome, apiKeyEnv, options)) {
      ready = true;
      credentialSource = '.credentials.yaml';
    }
    if (!ready && hasKeyInDotEnv(dshHome, apiKeyEnv)) {
      ready = true;
      credentialSource = '.env';
    }
  }

  return {
    provider,
    model,
    apiKeyEnv,
    ready,
    credentialSource,
  };
}
