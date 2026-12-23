import {
  copyFileSync,
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { findProject, getProjects, powershellArgs, powershellExe, projectDir, unknownProjectMessage } from './projects.js';
import { docsForProject } from './docs.js';
import { runProcess } from './platform.js';
import { clampLine, clampText, extractErrors, tail } from './budget.js';
import { resolveWorkspaceRoot } from './workspace.js';

const VERSION_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+]([0-9A-Za-z.-]+))?$/;

export function parseVersion(value) {
  const m = VERSION_RE.exec(String(value ?? '').trim());
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] === undefined ? 0 : Number(m[3]),
    suffix: m[4] ? '-' + m[4] : '',
  };
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] - pb[k];
  }
  if (pa.suffix === pb.suffix) return 0;
  if (!pa.suffix) return 1;
  if (!pb.suffix) return -1;
  return pa.suffix < pb.suffix ? -1 : 1;
}

export function bumpVersion(value, kind) {
  const p = parseVersion(value);
  if (!p) return undefined;
  if (kind === 'major') return p.major + 1 + '.0.0' + p.suffix;
  if (kind === 'minor') return p.major + '.' + (p.minor + 1) + '.0' + p.suffix;
  if (kind === 'patch') return p.major + '.' + p.minor + '.' + (p.patch + 1) + p.suffix;
  return p.major + '.' + p.minor + '.' + p.patch + p.suffix;
}

export function readProjectVersion(root, project) {
  const sources = project.release?.versionFrom ?? [];
  const details = [];
  const values = [];
  for (const s of sources) {
    const abs = join(projectDir(root, project), s.file);
    const label = s.label ?? s.file;
    if (!existsSync(abs)) {
      details.push({ label, file: s.file, status: 'missing' });
      continue;
    }
    let text = '';
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      details.push({ label, file: s.file, status: 'unreadable' });
      continue;
    }
    const flags = s.re.flags.includes('g') ? s.re.flags : s.re.flags + 'g';
    const hits = [...text.matchAll(new RegExp(s.re.source, flags))].map((m) => m[1]).filter(Boolean);
    if (hits.length === 0) {
      details.push({ label, file: s.file, status: 'no-match' });
      continue;
    }
    const value = s.pick === 'max' ? hits.slice().sort(compareVersions).at(-1) : hits[0];
    details.push({ label, file: s.file, status: 'ok', value });
    values.push({ label, value });
  }
  const distinct = [...new Set(values.map((v) => v.value))];
  return {
    version: values[0]?.value,
    details,
    conflict: distinct.length > 1,
  };
}

export async function latestVersionTag(dir) {
  const r = await runProcess('git', ['tag', '--merged', 'HEAD'], dir, 60000);
  if (!r.ok) return undefined;
  const versioned = r.stdout
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((tag) => ({ tag, value: tag.replace(/^v/i, '') }))
    .filter((o) => parseVersion(o.value));
  if (versioned.length === 0) return undefined;
  versioned.sort((a, b) => compareVersions(a.value, b.value));
  return versioned.at(-1);
}

export async function rootCommit(dir) {
  const r = await runProcess('git', ['rev-list', '--max-parents=0', 'HEAD'], dir, 60000);
  if (!r.ok) return undefined;
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
}

export async function readCommits(dir, from, to) {
  const fmt = ['%H', '%h', '%ad', '%s'].join('%x1f');
  const r = await runProcess(
    'git',
    ['log', from + '..' + to, '--pretty=format:' + fmt, '--date=short', '--no-merges'],
    dir,
    120000,
  );
  if (!r.ok) {
    return {
      ok: false,
      error: (r.stderr || r.stdout || 'git log 失败')
        .trim()
        .split(/\r?\n/)
        .slice(0, 2)
        .join(' '),
    };
  }
  const commits = r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [sha, short, date, ...rest] = line.split('\u001f');
      return { sha, short, date, subject: rest.join('\u001f') };
    })
    .filter((c) => c.sha && c.subject !== undefined);
  return { ok: true, commits };
}

export async function fileTouchedSince(dir, from, rel, to) {
  const r = await runProcess(
    'git',
    ['log', '--oneline', '--no-merges', from + '..' + to, '--', rel],
    dir,
    60000,
  );
  if (!r.ok) return undefined;
  return r.stdout.trim().length > 0;
}

export async function fileTracked(dir, rel) {
  const r = await runProcess('git', ['ls-files', '--error-unmatch', '--', rel], dir, 60000);
  return r.ok;
}

export async function readChangedFiles(dir, from, to) {
  const r = await runProcess('git', ['diff', '--name-only', from + '..' + to], dir, 120000);
  if (!r.ok) return { files: [], total: 0 };
  const all = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { files: all, total: all.length };
}

const CONVENTIONAL_RE = /^([a-z]+)(?:\([^)]*\))?!?:\s*/i;
const TYPE_FEATURE = new Set(['feat', 'feature']);
const TYPE_FIX = new Set(['fix', 'hotfix']);
const TYPE_INTERNAL = new Set([
  'chore',
  'docs',
  'doc',
  'style',
  'refactor',
  'test',
  'tests',
  'build',
  'ci',
  'perf',
  'revert',
]);

const FIX_WORDS =
  /修复|修正|修好|修补|排错|回滚|hotfix|\bfix(es|ed)?\b|\bbug\b|缺陷|报错|崩溃|闪退|异常|失效|不生效|回归/i;
const FEATURE_WORDS =
  /新增|新功能|增加|添加|支持|实现|引入|上线|增强|优化|加入|扩展|集成|接入|提供|推出|改为支持/i;
const INTERNAL_WORDS =
  /readme|changelog|\.md\b|文档|版本号|version\s?code|version\s?name|格式化|代码风格|lint|清理|重命名|注释|依赖(升级|更新)|构建脚本|工作流/i;

export function classifyCommit(subject) {
  const text = String(subject ?? '');
  const conv = CONVENTIONAL_RE.exec(text);
  const type = conv ? conv[1].toLowerCase() : '';
  if (type) {
    if (TYPE_FEATURE.has(type)) return 'feature';
    if (TYPE_FIX.has(type)) return 'fix';
    if (TYPE_INTERNAL.has(type)) return 'internal';
  }
  if (FIX_WORDS.test(text)) return 'fix';
  if (FEATURE_WORDS.test(text)) return 'feature';
  if (INTERNAL_WORDS.test(text)) return 'internal';
  return 'ambiguous';
}

export function writeUtf8NoBom(path, text) {
  writeFileSync(path, text, { encoding: 'utf8' });
}

export function sha256File(path) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', rej);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => res(hash.digest('hex')));
  });
}

let desktopCache;
export async function resolveDesktop() {
  if (desktopCache !== undefined) return desktopCache;
  if (process.platform === 'win32') {
    const script = '[Environment]::GetFolderPath([Environment+SpecialFolder]::Desktop)';
    const r = await runProcess(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      process.cwd(),
      30000,
    );
    const out = (r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (r.ok && out && existsSync(out)) {
      desktopCache = out;
      return desktopCache;
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  for (const cand of [
    join(home, 'Desktop'),
    join(home, 'OneDrive', 'Desktop'),
    join(home, 'OneDrive', '桌面'),
  ]) {
    if (home && existsSync(cand)) {
      desktopCache = cand;
      return desktopCache;
    }
  }
  desktopCache = home ? join(home, 'Desktop') : '';
  return desktopCache;
}

export function buildReleasePlan({ root, project, version, outDir, timeoutMs }) {
  const rel = project.release ?? {};
  const pkg = rel.package ?? {};
  const dir = projectDir(root, project);
  const steps = [];
  const add = (id, title, command, run) => steps.push({ id, title, command, run });

  if (pkg.mode === 'docker-tar') {
    const image = pkg.image;
    const tarName = String(pkg.tarName).replace('{version}', version);
    const tarPath = join(outDir, tarName);

    if (pkg.precheck) {
      add(
        'precheck',
        '本地编译预检（技术栈文档 §13.0 标注为可选，但比 docker build 快得多）',
        pkg.precheck.cmd + ' ' + pkg.precheck.args.join(' '),
        async () => {
          const r = await runProcess(pkg.precheck.cmd, pkg.precheck.args, dir, timeoutMs);
          const combined = r.stdout + '\n' + r.stderr;
          if (!r.ok) {
            return {
              status: 'failed',
              detail: r.timedOut ? '编译预检超时' : 'exit=' + r.code,
              log: combined,
            };
          }
          return {
            status: 'ok',
            detail: '编译通过（' + (r.durationMs / 1000).toFixed(1) + 's）',
            log: combined,
          };
        },
      );
    }

    add(
      'docker-build',
      '构建镜像（必须同时打版本标签与 latest —— compose 引用 latest）',
      'docker build -t ' + image + ':' + version + ' -t ' + image + ':latest .',
      async () => {
        const r = await runProcess(
          'docker',
          ['build', '-t', image + ':' + version, '-t', image + ':latest', '.'],
          dir,
          timeoutMs,
        );
        const combined = r.stdout + '\n' + r.stderr;
        if (!r.ok) {
          return {
            status: 'failed',
            detail: r.timedOut ? 'docker build 超时' : 'exit=' + r.code,
            log: combined,
          };
        }
        return {
          status: 'ok',
          detail:
            '镜像 ' +
            image +
            ':' +
            version +
            ' + ' +
            image +
            ':latest（' +
            (r.durationMs / 1000).toFixed(1) +
            's）',
          log: combined,
        };
      },
    );

    add(
      'docker-save',
      '导出离线条带到桌面',
      'docker save ' + image + ':' + version + ' ' + image + ':latest -o "' + tarPath + '"',
      async () => {
        const r = await runProcess(
          'docker',
          ['save', image + ':' + version, image + ':latest', '-o', tarPath],
          dir,
          timeoutMs,
        );
        const combined = r.stdout + '\n' + r.stderr;
        if (!r.ok) {
          return {
            status: 'failed',
            detail: r.timedOut ? 'docker save 超时' : 'exit=' + r.code,
            log: combined,
          };
        }
        if (!existsSync(tarPath)) {
          return {
            status: 'failed',
            detail: 'docker save 退出 0 但找不到 tar：' + tarPath,
            log: combined,
          };
        }
        return { status: 'ok', detail: '已导出 ' + tarName, log: combined, artifactName: tarName };
      },
    );

    add(
      'checksum',
      '生成 SHA256 校验文件',
      'SHA256("' + tarPath + '") → ' + tarName + '.sha256',
      async () => {
        if (!existsSync(tarPath)) {
          return { status: 'failed', detail: '产物不存在，无法计算校验码：' + tarPath };
        }
        const sha = await sha256File(tarPath);
        const shaFile = tarPath + '.sha256';
        writeUtf8NoBom(shaFile, sha + ' *' + tarName + '\n');
        return {
          status: 'ok',
          detail: sha.slice(0, 16) + '… → ' + tarName + '.sha256',
          sha256: sha,
          checksumFile: shaFile,
          artifactName: tarName,
        };
      },
    );

    return steps;
  }

  const scriptRel = rel.publish?.script;
  const extra = [];
  if (rel.publish?.versionArg) extra.push(rel.publish.versionArg, version);
  if (rel.publish?.outputArg && outDir) extra.push(rel.publish.outputArg, outDir);

  add(
    'publish',
    '运行仓库自带的发布脚本 ' + scriptRel,
    'powershell -NoProfile -ExecutionPolicy Bypass -File ' +
      scriptRel +
      (extra.length ? ' ' + extra.join(' ') : ''),
    async () => {
      const r = await runProcess(powershellExe(), powershellArgs(scriptRel, extra), dir, timeoutMs);
      const combined = r.stdout + '\n' + r.stderr;
      if (!r.ok) {
        return {
          status: 'failed',
          detail: r.timedOut ? '发布脚本超时' : '脚本 exit=' + r.code,
          log: combined,
        };
      }
      return {
        status: 'ok',
        detail: '脚本退出 0（' + (r.durationMs / 1000).toFixed(1) + 's）',
        log: combined,
      };
    },
  );

  const outName = String(pkg.outName ?? '').replace('{version}', version);
  const outPath = join(outDir, outName);

  if (pkg.mode === 'collect') {
    add('collect', '找产物 → 补 _v<版本> 后缀 → 搬到桌面', pkg.from.dir + '  →  ' + outPath, async () => {
      const srcDir = join(dir, pkg.from.dir);
      let found;
      try {
        found = readdirSync(srcDir, { withFileTypes: true })
          .filter((e) => e.isFile() && pkg.from.re.test(e.name))
          .map((e) => ({
            name: e.name,
            abs: join(srcDir, e.name),
            mtime: statSync(join(srcDir, e.name)).mtimeMs,
          }))
          .sort((a, b) => b.mtime - a.mtime)[0];
      } catch (error) {
        return {
          status: 'failed',
          detail: '读不到产物目录 ' + srcDir + '：' + (error?.message ?? error),
        };
      }
      if (!found) {
        return {
          status: 'failed',
          detail: '发布脚本退出 0，但 ' + srcDir + ' 里没有匹配 ' + String(pkg.from.re) + ' 的产物',
        };
      }
      copyFileSync(found.abs, outPath);
      return { status: 'ok', detail: found.name + ' → ' + outName, artifactName: outName };
    });

    add(
      'checksum',
      '生成 SHA256 校验文件',
      'SHA256("' + outPath + '") → ' + outName + '.sha256',
      async () => {
        if (!existsSync(outPath)) {
          return { status: 'failed', detail: '产物不存在，无法计算校验码：' + outPath };
        }
        const sha = await sha256File(outPath);
        const shaFile = outPath + '.sha256';
        writeUtf8NoBom(shaFile, sha + ' *' + outName + '\n');
        return {
          status: 'ok',
          detail: sha.slice(0, 16) + '… → ' + outName + '.sha256',
          sha256: sha,
          checksumFile: shaFile,
          artifactName: outName,
        };
      },
    );

    return steps;
  }

  const scriptRe = pkg.from?.re ?? /\.[A-Za-z0-9]+$/;
  const beforeRun = new Map();
  if (outDir && existsSync(outDir)) {
    try {
      for (const e of readdirSync(outDir, { withFileTypes: true })) {
        if (e.isFile() && scriptRe.test(e.name)) {
          beforeRun.set(e.name, statSync(join(outDir, e.name)).mtimeMs);
        }
      }
    } catch {
      // ignore snapshot failure
    }
  }

  add('verify', '核验目标目录产物与脚本写下的 SHA256 是否一致', 'SHA256("' + outPath + '")', async () => {
    let renamed;
    if (!existsSync(outPath)) {
      const candidates = [];
      if (outDir && existsSync(outDir)) {
        for (const e of readdirSync(outDir, { withFileTypes: true })) {
          if (!e.isFile() || !scriptRe.test(e.name)) continue;
          const abs = join(outDir, e.name);
          if (beforeRun.get(e.name) !== statSync(abs).mtimeMs) {
            candidates.push({ name: e.name, abs });
          }
        }
      }
      if (candidates.length === 0) {
        return {
          status: 'failed',
          detail:
            '脚本退出 0，但目标目录里既没有规范名 ' +
            outName +
            '，也没有本次新产生/被改写的候选产物（' +
            outDir +
            '）',
        };
      }
      if (candidates.length > 1) {
        return {
          status: 'failed',
          detail:
            '规范名 ' +
            outName +
            ' 不存在，而本次新产生/被改写的候选不止一个：' +
            candidates.map((c) => c.name).join('、') +
            ' —— 无法判断哪个才是发布产物',
        };
      }
      const only = candidates[0];
      renameSync(only.abs, outPath);
      if (existsSync(only.abs + '.sha256')) renameSync(only.abs + '.sha256', outPath + '.sha256');
      renamed = only.name + ' → ' + outName + '（脚本未按 _v<版本> 命名，已补规范后缀）';
    }
    const withRename = (detail) => (renamed ? renamed + '；' + detail : detail);
    const actual = await sha256File(outPath);
    const shaFile = outPath + '.sha256';
    if (!existsSync(shaFile)) {
      writeUtf8NoBom(shaFile, actual + ' *' + outName + '\n');
      return {
        status: 'ok',
        detail: withRename('脚本未留校验码，已补写 ' + outName + '.sha256'),
        sha256: actual,
        checksumFile: shaFile,
        artifactName: outName,
      };
    }
    if (renamed) {
      writeUtf8NoBom(shaFile, actual + ' *' + outName + '\n');
      return {
        status: 'ok',
        detail: withRename('校验码正文里的文件名已同步为新名字'),
        sha256: actual,
        checksumFile: shaFile,
        artifactName: outName,
      };
    }
    const declared = (readFileSync(shaFile, 'utf8').match(/[0-9a-fA-F]{64}/) ?? [''])[0].toLowerCase();
    if (declared && declared !== actual) {
      return { status: 'failed', detail: '校验码不一致：文件里是 ' + declared + '，实测 ' + actual };
    }
    return {
      status: 'ok',
      detail: '校验码一致（' + actual.slice(0, 16) + '…）',
      sha256: actual,
      checksumFile: shaFile,
      artifactName: outName,
    };
  });

  return steps;
}

export async function collectReadmeEvidence(dir, project, from, to) {
  const rels = project.release?.readme ?? [];
  if (rels.length === 0) return undefined;
  const evidence = {};
  for (const rel of rels) {
    const entry = { tracked: await fileTracked(dir, rel) };
    if (from) {
      const touched = await fileTouchedSince(dir, from, rel, to);
      if (touched !== undefined) entry.touched = touched;
    }
    evidence[rel] = entry;
  }
  return evidence;
}

export const BUMP_KINDS = new Set(['none', 'patch', 'minor', 'major']);

export const README_INSTRUCTION =
  'README 是给**用户**看的，不是给开发者的：\n' +
  '  1. 只写用户能感知的**新增功能**：能做什么、怎么用、带来什么变化。\n' +
  '  2. **禁止**写入 BUG 修复、内部整理、依赖升级、版本号递增、文档改动本身。\n' +
  '  3. 不写技术细节：类名 / 方法名 / 表名 / SQL / 端点路径 / 框架版本 / 文件路径 / 编译开关一律不写。\n' +
  '  4. 一条一句话，落在「功能名 + 用户价值」上；与 README 已有条目重复的不再新增，\n' +
  '     已有条目被本轮增强的直接改写那一条，而不是并列两条。\n' +
  '  5. 写进 README 已有的功能章节（见 readme[].headings），沿用该文档的排版与语气。\n' +
  '  6. 顺手把文档顶部/徽章里的版本号更新为新版本 —— kirara_release 用它做发布前门禁。';

export function inspectReadme(root, project, previousVersion, version, evidence) {
  const rels = project.release?.readme ?? [];
  const dir = projectDir(root, project);
  const targets = rels.map((rel) => {
    const abs = join(dir, rel);
    const missing = {
      rel,
      exists: false,
      gate: 'missing',
      headings: [],
      mentionsPrevious: false,
      mentionsVersion: false,
    };
    if (!existsSync(abs)) return missing;
    let text = '';
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      return missing;
    }
    const mentionsVersion = Boolean(version) && text.includes(version);
    const mentionsPrevious =
      Boolean(previousVersion) && previousVersion !== version && text.includes(previousVersion);
    const headings = (text.match(/^#{1,3} .+$/gm) ?? [])
      .slice(0, 12)
      .map((h) => h.replace(/\s+$/, ''));
    const ev = evidence?.[rel];
    let gate;
    if (mentionsVersion) gate = 'ok';
    else if (mentionsPrevious) gate = 'stale';
    else if (ev?.touched === true) gate = 'ok';
    else if (ev?.touched === false && ev?.tracked === true) gate = 'unchanged';
    else gate = 'unverifiable';
    return { rel, exists: true, gate, headings, mentionsPrevious, mentionsVersion };
  });
  const required = targets.length > 0;
  return {
    required,
    satisfied: !required || targets.every((t) => t.gate === 'ok' || t.gate === 'unverifiable'),
    targets,
    instruction: README_INSTRUCTION,
  };
}

export async function executeReleaseNotes(args, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const notesMaxCommits = opts.releaseNotesMaxCommits ?? 40;
  const notesMaxFiles = opts.releaseNotesMaxFiles ?? 25;
  const p = findProject(args.project, base);
  const warnings = [];
  const skeleton = {
    project: p ? p.key : String(args.project ?? ''),
    version: '',
    previousVersion: '',
    from: '',
    fromKind: 'unknown',
    to: 'HEAD',
    commitCount: 0,
    features: [],
    fixes: [],
    internal: [],
    ambiguous: [],
    counts: { features: 0, fixes: 0, internal: 0, ambiguous: 0 },
    changedFiles: [],
    changedFileTotal: 0,
    readme: [],
    docsToRead: [],
    instruction: README_INSTRUCTION,
    warnings,
    nextAction: '',
  };
  if (!p) {
    warnings.push(unknownProjectMessage(args.project, base));
    return { ...skeleton, warnings, nextAction: '用正确的 project 重试。' };
  }
  const rel = p.release ?? {};
  const dir = projectDir(base, p);
  const current = readProjectVersion(base, p);
  const bumpKind = BUMP_KINDS.has(String(args.bump)) ? String(args.bump) : String(rel.bump ?? 'none');
  const previousVersion = current.version ?? '';
  const version =
    String(args.version ?? '').trim() || bumpVersion(previousVersion, bumpKind) || previousVersion;
  const docsToRead = docsForProject(base, p, false, '').slice(0, 4);
  if (current.conflict) {
    warnings.push(
      '版本号来源互相冲突：' +
        current.details
          .filter((d) => d.value)
          .map((d) => d.label + '=' + d.value)
          .join('；') +
        '（发布前必须先统一，否则安装包自报版本与程序集版本会对不上）',
    );
  }
  if (!existsSync(dir)) {
    warnings.push('子项目目录不存在：' + dir);
    return {
      ...skeleton,
      version,
      previousVersion,
      warnings,
      docsToRead,
      nextAction: '先用 kirara_profile 确认仓库路径。',
    };
  }
  if (!existsSync(join(dir, '.git'))) {
    warnings.push('不是 git 仓库（没有 .git）：拿不到「上个版本 → 本次」的提交，只能凭技术栈文档与代码文件人工整理。');
    return {
      ...skeleton,
      version,
      previousVersion,
      warnings,
      docsToRead,
      readme: inspectReadme(base, p, previousVersion, version).targets,
      nextAction: '读技术栈文档 + 本轮改动代码，只把新增功能写进 README（BUG 与修复不写）。',
    };
  }

  let from = String(args.from ?? '').trim();
  let fromKind = 'explicit';
  if (!from) {
    const tag = await latestVersionTag(dir);
    if (tag) {
      from = tag.tag;
      fromKind = 'tag';
    } else {
      from = (await rootCommit(dir)) ?? '';
      fromKind = 'root';
      warnings.push('该仓库没有任何版本 tag：已退回首个提交当基线，区间可能远大于「上一个版本」。可显式传 from 收窄。');
    }
  }
  if (!from) {
    warnings.push('无法确定基线提交（from）。');
    return {
      ...skeleton,
      version,
      previousVersion,
      warnings,
      docsToRead,
      nextAction: '显式传 from（tag 或 sha）后重试。',
    };
  }

  const logR = await readCommits(dir, from, 'HEAD');
  if (!logR.ok) {
    warnings.push('git log 失败：' + logR.error);
    return {
      ...skeleton,
      version,
      previousVersion,
      from,
      fromKind,
      warnings,
      docsToRead,
      nextAction: '确认 git 可用且仓库完整。',
    };
  }

  const buckets = { feature: [], fix: [], internal: [], ambiguous: [] };
  const counts = { feature: 0, fix: 0, internal: 0, ambiguous: 0 };
  const seen = new Set();
  let duplicates = 0;
  for (const c of logR.commits) {
    const key = c.subject.trim();
    if (seen.has(key)) {
      duplicates += 1;
      continue;
    }
    seen.add(key);
    const kind = classifyCommit(c.subject);
    counts[kind] += 1;
    if (buckets[kind].length < notesMaxCommits) {
      buckets[kind].push({ sha: c.short, date: c.date, subject: c.subject });
    }
  }
  const unique = logR.commits.length - duplicates;
  if (duplicates > 0) {
    warnings.push('已按标题折叠 ' + duplicates + ' 条重复提交（分支合并的产物），实际 ' + unique + ' 条。');
  }
  if (Object.values(counts).some((n) => n > notesMaxCommits)) {
    warnings.push('某一桶超过 ' + notesMaxCommits + ' 条，列表只列前 ' + notesMaxCommits + ' 条；真实条数见各桶标题。');
  }
  const changed = await readChangedFiles(dir, from, 'HEAD');
  const readmeInfo = inspectReadme(
    base,
    p,
    previousVersion,
    version,
    await collectReadmeEvidence(dir, p, from, 'HEAD'),
  );
  if (!readmeInfo.required) {
    warnings.push('该仓库没有 README（发布画像里 readme 为空）⇒ 本轮跳过「写 README」这一步。');
  }
  return {
    project: p.key,
    version,
    previousVersion,
    from,
    fromKind,
    to: 'HEAD',
    commitCount: unique,
    features: buckets.feature,
    fixes: buckets.fix,
    internal: buckets.internal,
    ambiguous: buckets.ambiguous,
    counts: {
      features: counts.feature,
      fixes: counts.fix,
      internal: counts.internal,
      ambiguous: counts.ambiguous,
    },
    changedFiles: changed.files.slice(0, notesMaxFiles),
    changedFileTotal: changed.total,
    readme: readmeInfo.targets,
    docsToRead,
    instruction: README_INSTRUCTION,
    warnings,
    nextAction:
      readmeInfo.targets.length === 0
        ? '把上面 features 里的条目（不含 fixes）按其用户价值整理好 —— 该仓库没有 README，本轮无需写文档。'
        : '按上面的规则把 features 写进 ' +
          readmeInfo.targets.map((t) => t.rel).join(' / ') +
          '（fixes / internal 一律不写），然后调 kirara_release 打包发布。',
  };
}

export async function executeRelease(args, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const configuredOutputDir = opts.releaseOutputDir ?? '';
  const releaseTimeout = opts.releaseTimeoutMs ?? 2400000;
  const releaseBudget = opts.releaseBudgetChars ?? 3000;
  const logTailLines = opts.buildLogTailLines ?? 25;
  const buildLineChars = opts.buildLogLineChars ?? 300;
  const p = findProject(args.project, base);
  const blockers = [];
  const gate = [];
  const warnings = [];
  if (!p) {
    return {
      project: String(args.project ?? ''),
      version: '',
      previousVersion: '',
      bump: 'none',
      dryRun: args.dryRun === true,
      blocked: true,
      blockers: [unknownProjectMessage(args.project, base)],
      warnings,
      steps: [],
      ok: false,
      errors: [],
      outputDir: '',
      notes: { required: false, satisfied: true, targets: [], instruction: README_INSTRUCTION },
      nextAction: '用正确的 project 重试。',
    };
  }
  const rel = p.release ?? {};
  const dir = projectDir(base, p);
  const dryRun = args.dryRun === true;
  const force = args.force === true;

  // 没有登记发布脚本、也不是 Docker 打包的项目：发布流程根本不存在。
  // 不拦住的话 buildReleasePlan 会去跑 `powershell -File undefined`，失败信息与原因毫无关系。
  if (!rel.publish?.script && rel.package?.mode !== 'docker-tar') {
    blockers.push(
      '该项目没有登记可执行的发布流程（devloop.yml 的 release.publish.script 或 release.package.mode: docker-tar）：' +
        '只能出发布说明素材（kirara_release_notes），不能打包发布。',
    );
  }

  if (!existsSync(dir)) blockers.push('子项目目录不存在：' + dir);

  const current = readProjectVersion(base, p);
  const bumpKind = BUMP_KINDS.has(String(args.bump)) ? String(args.bump) : String(rel.bump ?? 'none');
  const previousVersion = current.version ?? '';
  const explicit = String(args.version ?? '').trim();
  const version = explicit || bumpVersion(previousVersion, bumpKind) || '';
  if (!version) {
    blockers.push(
      '无法确定发布版本号：来源 = ' +
        (current.details.length
          ? current.details.map((d) => d.label + '(' + (d.value ?? d.status) + ')').join('；')
          : '该项目未声明任何版本来源') +
        '。请显式传 version。',
    );
  }
  if (current.conflict) {
    blockers.push(
      '版本号来源互相冲突，必须先统一：' +
        current.details
          .filter((d) => d.value)
          .map((d) => d.label + '=' + d.value)
          .join('；'),
    );
  }

  const requested = String(args.outputDir ?? '').trim() || configuredOutputDir;
  const outDir = requested ? resolve(requested) : await resolveDesktop();
  if (!outDir) blockers.push('无法确定输出目录：请用 outputDir 显式指定（桌面路径解析失败）。');

  for (const pf of rel.preflight ?? []) {
    if (pf.kind === 'file' && !existsSync(join(dir, pf.file))) {
      blockers.push('缺 ' + pf.file + '：' + pf.why);
    }
  }
  if ((rel.preflight ?? []).some((pf) => pf.kind === 'docker')) {
    const dr = await runProcess('docker', ['info', '--format', '{{.ServerVersion}}'], dir, 30000);
    if (!dr.ok) {
      blockers.push(
        'Docker 守护进程不可用（docker build / docker save 都需要它）：请先启动 Docker Desktop。原始输出：' +
          tail((dr.stderr || dr.stdout || '').trim(), 2),
      );
    }
  }

  let gateBase;
  let evidence;
  if ((rel.readme ?? []).length > 0 && existsSync(join(dir, '.git'))) {
    gateBase = (await latestVersionTag(dir))?.tag;
    evidence = await collectReadmeEvidence(dir, p, gateBase, 'HEAD');
  }
  const notes = inspectReadme(base, p, previousVersion, version, evidence);
  for (const t of notes.targets) {
    if (t.gate === 'stale') {
      gate.push(
        'README 未更新到本版本：' +
          t.rel +
          ' 里还是 ' +
          previousVersion +
          '，应改为 ' +
          version +
          '（先用 kirara_release_notes 取「新增功能」）',
      );
    } else if (t.gate === 'unchanged') {
      gate.push(
        'README 自上个版本（' +
          (gateBase ?? '?') +
          '）以来没有任何改动：本轮的新增功能还没写进 ' +
          t.rel +
          '。先用 kirara_release_notes 取素材再更新它',
      );
    } else if (t.gate === 'missing') {
      gate.push('发布画像里列了 README 但文件不存在：' + t.rel);
    } else if (t.gate === 'unverifiable') {
      warnings.push(
        t.rel + ' 既不写版本号、也没有可用的 git 证据，无法核验本轮新增功能是否已写入 —— 请人工确认',
      );
    }
  }
  if (force && gate.length > 0) {
    for (const g of gate) warnings.push('已被 force 跳过：' + g);
  }

  const blocked = blockers.length > 0 || (!force && gate.length > 0);
  const steps = [];
  let log = '';
  let artifactName;
  let sha;
  let checksumFile;
  let ok = false;

  if (!blocked) {
    const plan = buildReleasePlan({ root: base, project: p, version, outDir, timeoutMs: releaseTimeout });
    if (dryRun) {
      for (const s of plan) steps.push({ id: s.id, title: s.title, command: s.command, status: 'planned' });
      ok = true;
    } else {
      ok = true;
      for (const s of plan) {
        const r = await s.run();
        if (r.log) log += '\n[#' + s.id + ']\n' + r.log;
        steps.push({
          id: s.id,
          title: s.title,
          command: s.command,
          status: r.status,
          ...(r.detail === undefined ? {} : { detail: r.detail }),
        });
        if (r.artifactName !== undefined) artifactName = r.artifactName;
        if (r.sha256 !== undefined) sha = r.sha256;
        if (r.checksumFile !== undefined) checksumFile = r.checksumFile;
        if (r.status !== 'ok') {
          ok = false;
          break;
        }
      }
    }
  }

  let artifact;
  if (!dryRun && artifactName && outDir) {
    const abs = join(outDir, artifactName);
    if (existsSync(abs)) {
      const st = statSync(abs);
      artifact = {
        name: artifactName,
        path: abs,
        sizeBytes: st.size,
        sizeMB: Math.round((st.size / 1048576) * 10) / 10,
      };
    }
  }

  const releaseLogTail = log.trim()
    ? clampText(
        tail(log.trim(), logTailLines)
          .split(/\r?\n/)
          .map((line) => clampLine(line, buildLineChars))
          .join('\n'),
        releaseBudget,
      )
    : '';

  const nextAction = blocked
    ? '按 blockers 逐条修掉后重跑；README 那条可先调 kirara_release_notes 取素材。（确要跳过 README 门禁时传 force:true）'
    : dryRun
      ? '确认版本号与步骤无误后，去掉 dryRun 重跑即真正发布。'
      : ok
        ? '发布完成：产物与校验码都在 ' + outDir + '。可把产物路径交给 present，并跑 kirara_summary 收尾。'
        : '看上面的 status/errors/logTail 定位失败的步骤；修好后直接重跑（已完成的步骤会重做一遍）。';

  return {
    project: p.key,
    version,
    previousVersion,
    bump: bumpKind,
    dryRun,
    blocked,
    blockers: [...blockers, ...(force ? [] : gate)],
    warnings,
    steps,
    ok,
    errors: extractErrors(log).map((e) => clampLine(e, buildLineChars)),
    outputDir: outDir,
    notes,
    nextAction,
    ...(releaseLogTail ? { logTail: releaseLogTail } : {}),
    ...(artifact === undefined ? {} : { artifact }),
    ...(sha === undefined ? {} : { sha256: sha }),
    ...(checksumFile === undefined ? {} : { checksumFile }),
  };
}
