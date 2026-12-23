/**
 * Chapter-aware technical-doc indexer, search, map, section reader, and audit.
 * Zero Cordis dependencies; shared by DSH and MCP.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { asStringList, clampLine, clampText } from './budget.js';
import { getProjects, PROJECTS, projectDir, resolveBase, unknownProjectMessage } from './projects.js';
import { toPosix } from './workspace.js';

const CHAPTER_FILE_RE = /^(\d{1,3})-(.+)\.md$/i;
const DOC_SKIP_DIR_RE = /^(node_modules|\.git|bin|obj|build|dist|out|\.gradle|\.idea|\.vs|\.kotlin|coverage)$/i;
const DOC_INDEX_CACHE = new Map();
const DOC_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

export function parseFrontmatter(lines) {
  if (!lines.length || lines[0].trim() !== '---') return { data: {}, bodyLine: 0 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, bodyLine: 0 };
  const data = {};
  for (let i = 1; i < end; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw);
    if (!m) continue;
    const key = m[1];
    const value = m[2].trim();
    if (value === '') {
      const items = [];
      let j = i + 1;
      while (j < end) {
        const item = /^\s+-\s+(.+)$/.exec(lines[j]);
        if (!item) break;
        items.push(item[1].trim());
        j++;
      }
      data[key] = items;
      i = j - 1;
      continue;
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = value
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      data[key] = value.replace(/^["']|["']$/g, '');
    }
  }
  return { data, bodyLine: end + 1 };
}

function cleanHeading(text) {
  return String(text).replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
}

function parseSectionNumber(title) {
  const m = /^(\d{1,3}\.\d+[a-z]?)(?:\s|[.、:：-]|$)/i.exec(String(title).trim());
  return m ? m[1] : '';
}

function extractLinks(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('](')) continue;
    let m;
    DOC_LINK_RE.lastIndex = 0;
    while ((m = DOC_LINK_RE.exec(line)) !== null) {
      const raw = m[1].trim();
      if (!raw || /^(https?:|mailto:|tel:)/i.test(raw) || raw.startsWith('#')) continue;
      let decoded = raw;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        /* keep raw */
      }
      const hash = decoded.indexOf('#');
      out.push({
        line: i + 1,
        target: hash >= 0 ? decoded.slice(0, hash) : decoded,
        anchor: hash >= 0 ? decoded.slice(hash + 1) : '',
      });
    }
  }
  return out;
}

function anchorNear(anchors, line) {
  let best = '';
  let bestDist = 3;
  for (const a of anchors) {
    const dist = Math.abs(a.line - line);
    if (dist < bestDist || (dist === bestDist && a.line < line)) {
      bestDist = dist;
      best = a.id;
    }
  }
  return best;
}

export function parseDocFile(desc) {
  let text;
  try {
    text = readFileSync(desc.abs, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const fm = parseFrontmatter(lines);
  const anchors = [];
  const headings = [];
  for (let i = fm.bodyLine; i < lines.length; i++) {
    const line = lines[i];
    const am = /<a\s+(?:id|name)=["']([^"']+)["'][^>]*>\s*<\/a>/i.exec(line);
    if (am) anchors.push({ id: am[1], line: i + 1 });
    const hm = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (hm) headings.push({ level: hm[1].length, title: cleanHeading(hm[2]), line: i + 1 });
  }
  const h1 = headings.find((h) => h.level === 1) ?? null;
  const h1Title = h1 ? h1.title : '';
  const h1Num = /^(\d{1,3})(?:\D|$)/.exec(h1Title);
  const num = desc.num || (h1Num ? h1Num[1] : '');
  const title = h1Title
    ? h1Title.replace(/^\d{1,3}[.\s、:：-]*/, '').trim()
    : String(desc.titleFromName || '').replace(/[-_]+/g, ' ').trim();
  const chapterTitle = title || `未命名章节 ${num || ''}`.trim();
  const isChangelog =
    desc.kind === 'changelog' ||
    /变更记录|更新记录|changelog|release\s*notes/i.test(chapterTitle) ||
    (num !== '' && Number(num) >= 90);
  const isAppendix = /附录|清单总表|appendix/i.test(chapterTitle);
  const h2s = headings.filter((h) => h.level === 2);
  const sections = h2s.map((h, index) => {
    const next = h2s[index + 1];
    const rawTitle = h.title;
    const sectionNum = parseSectionNumber(rawTitle);
    const cleanTitle = cleanHeading(rawTitle);
    return {
      num: sectionNum,
      title: sectionNum
        ? cleanTitle.replace(new RegExp(`^${sectionNum.replace(/\./g, '\\.')}\\s*`), '').trim() || cleanTitle
        : cleanTitle,
      line: h.line,
      endLine: next ? next.line - 1 : lines.length,
      anchor: anchorNear(anchors, h.line),
      subheadings: headings
        .filter((x) => x.level === 3 && x.line > h.line && (!next || x.line < next.line))
        .map((x) => x.title),
    };
  });
  const anchorSet = new Set(anchors.map((a) => a.id));
  return {
    abs: desc.abs,
    rel: desc.rel,
    project: desc.project,
    setDir: desc.setDir ? toPosix(relative(desc.projectRoot, desc.setDir)) : '',
    kind: desc.kind,
    bodyLine: fm.bodyLine,
    num,
    titleFromName: desc.titleFromName || '',
    chapterTitle,
    module: fm.data.module || '',
    level: fm.data.level || '',
    frontmatterFiles: asStringList(fm.data.files),
    related: asStringList(fm.data.related),
    hasFrontmatter: Object.keys(fm.data).length > 0,
    isChangelog,
    isAppendix,
    h1Title,
    lineCount: lines.length,
    lines,
    anchors: anchors.map((a) => a.id),
    anchorSet,
    sections,
    links: extractLinks(lines),
  };
}

function findChapterDirs(dir, depth, out, seen) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (/^99[-_ ]/i.test(dir.split(/[\\/]/).pop() || '') && /变更记录|更新记录|changelog/i.test(dir)) return;
  const numbered = entries.filter((e) => {
    if (!e.isFile()) return false;
    const m = CHAPTER_FILE_RE.exec(e.name);
    if (!m) return false;
    const n = Number(m[1]);
    return n >= 1 && n < 90;
  });
  if (numbered.length >= 2) {
    if (!seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
    return;
  }
  if (depth <= 0) return;
  for (const e of entries) {
    if (!e.isDirectory() || DOC_SKIP_DIR_RE.test(e.name)) continue;
    findChapterDirs(join(dir, e.name), depth - 1, out, seen);
  }
}

function collectProjectDescriptors(base, p) {
  const rootDir = projectDir(base, p);
  const descs = [];
  const seen = new Set();
  const push = (abs, kind, setDir, titleFromName) => {
    const key = resolve(abs);
    if (seen.has(key)) return;
    seen.add(key);
    descs.push({
      abs: key,
      rel: toPosix(relative(base, key)),
      project: p.key,
      projectRoot: rootDir,
      kind,
      setDir,
      num: (kind === 'chapter' || kind === 'changelog') ? (CHAPTER_FILE_RE.exec(abs.split(/[\\/]/).pop())?.[1] ?? '') : '',
      titleFromName: titleFromName ?? '',
    });
  };
  const addSet = (dir) => {
    if (/^99[-_ ]/i.test(dir.split(/[\\/]/).pop() || '') && /变更记录|更新记录|changelog/i.test(dir)) return false;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    const moduleFiles = entries.filter((e) => {
      if (!e.isFile()) return false;
      const m = CHAPTER_FILE_RE.exec(e.name);
      if (!m) return false;
      const n = Number(m[1]);
      return n >= 1 && n < 90;
    });
    if (moduleFiles.length < 2) return false;
    for (const e of entries) {
      if (e.isFile() && /\.md$/i.test(e.name)) {
        const m = CHAPTER_FILE_RE.exec(e.name);
        const num = m ? Number(m[1]) : 0;
        const changelog = Boolean(m) && (num === 0 || num >= 90 || /变更记录|更新记录|changelog/i.test(m[2]));
        push(join(dir, e.name), changelog ? 'changelog' : m ? 'chapter' : 'meta', dir, m ? m[2] : '');
        continue;
      }
      if (!e.isDirectory() || !/变更记录|更新记录|changelog|^99/i.test(e.name)) continue;
      let subEntries;
      try {
        subEntries = readdirSync(join(dir, e.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of subEntries) {
        if (!s.isFile() || !/\.md$/i.test(s.name)) continue;
        const m = CHAPTER_FILE_RE.exec(s.name);
        push(join(dir, e.name, s.name), 'changelog', dir, m ? m[2] : '');
      }
    }
    return true;
  };
  const scanSets = (dir, depth) => {
    const dirs = [];
    findChapterDirs(dir, depth, dirs, new Set());
    for (const d of dirs) addSet(d);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isFile() || !/\.md$/i.test(e.name)) continue;
      if (/^_/.test(e.name)) continue;
      const full = join(dir, e.name);
      if (descs.some((d) => d.abs === resolve(full))) continue;
      push(full, 'loose', '', '');
    }
  };

  for (const sub of ['docs', 'app/docs']) {
    const dir = join(rootDir, sub);
    if (existsSync(dir)) scanSets(dir, 2);
  }
  for (const rel of p.docs ?? []) {
    const full = join(rootDir, rel);
    if (!existsSync(full)) continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!addSet(full)) scanSets(full, 1);
    } else if (/\.md$/i.test(full)) {
      push(full, 'loose', '', '');
    }
  }
  return descs;
}

function auditChapterSet(allFiles) {
  const moduleFiles = allFiles.filter((f) => f.kind === 'chapter' && !f.isChangelog);
  const warnings = [];
  const counts = {};
  const push = (code, message) => {
    counts[code] = (counts[code] || 0) + 1;
    if (warnings.length < 12) warnings.push({ code, message });
  };
  const byAbs = new Map(allFiles.map((f) => [f.abs, f]));
  for (const f of moduleFiles) {
    if (!f.hasFrontmatter) push('frontmatter', `${f.rel}：缺 frontmatter（module / level / files / related）`);
    if (f.num && f.h1Title && !new RegExp(`^${f.num}(?:\\D|$)`).test(f.h1Title)) {
      push('h1-number', `${f.rel}：H1「${f.h1Title}」未以章节号 ${f.num} 开头`);
    }
    const firstNumbered = f.sections.findIndex((s) => s.num);
    const unnumbered = f.sections.filter((s, idx) => !s.num && (firstNumbered === -1 || idx > firstNumbered));
    if (unnumbered.length) {
      push('section-number', `${f.rel}：${unnumbered.length} 个 ## 小节未编号（应为 NN.M）；首个是「${unnumbered[0].title}」`);
    }
    const seenAnchors = new Set();
    for (const a of f.anchors) {
      if (seenAnchors.has(a)) push('duplicate-anchor', `${f.rel}：锚点 #${a} 在同一文件内重复`);
      else seenAnchors.add(a);
    }
  }
  for (const f of allFiles) {
    if (f.kind === 'meta') continue;
    for (const link of f.links) {
      const targetAbs = resolve(join(f.abs, '..', link.target));
      const target = byAbs.get(targetAbs);
      if (!target) {
        if (!existsSync(targetAbs)) {
          push('broken-link', `${f.rel} → ${link.target}${link.anchor ? `#${link.anchor}` : ''}（目标文件不存在）`);
        }
        continue;
      }
      if (link.anchor && !target.anchorSet.has(link.anchor)) {
        push('broken-anchor', `${f.rel} → ${link.target}#${link.anchor}（目标文件里没有该锚点）`);
      }
    }
    if (f.isChangelog) continue;
    for (const rel of f.related) {
      if (!/\.md$/i.test(rel)) continue;
      const targetAbs = resolve(join(f.abs, '..', rel));
      if (!existsSync(targetAbs)) push('broken-related', `${f.rel}：related 指向不存在的 ${rel}`);
    }
  }
  return { warnings: warnings.slice(0, 8), total: Object.values(counts).reduce((a, b) => a + b, 0), counts };
}

function buildProjectDocs(base, p, descs) {
  const files = [];
  for (const d of descs) {
    const parsed = parseDocFile(d);
    if (parsed) files.push(parsed);
  }
  const setMap = new Map();
  for (const f of files) {
    if (f.kind !== 'chapter' && f.kind !== 'meta' && f.kind !== 'changelog') continue;
    if (!setMap.has(f.setDir)) setMap.set(f.setDir, { dir: f.setDir, files: [] });
    setMap.get(f.setDir).files.push(f);
  }
  const sets = [];
  for (const [dir, set] of setMap) {
    const chapters = set.files
      .filter((f) => f.kind === 'chapter' && !f.isChangelog)
      .sort((a, b) => Number(a.num || 999) - Number(b.num || 999) || a.rel.localeCompare(b.rel));
    const changelogs = set.files
      .filter((f) => f.kind === 'changelog')
      .sort((a, b) => Number(a.num || 999) - Number(b.num || 999) || a.rel.localeCompare(b.rel));
    const meta = set.files.filter((f) => f.kind === 'meta');
    if (!chapters.length) continue;
    sets.push({
      rel: dir,
      abs: join(projectDir(base, p), ...dir.split('/')),
      project: p.key,
      chapters,
      changelogs,
      meta,
      audit: auditChapterSet(set.files),
    });
  }
  sets.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    project: p.key,
    dir: p.dir,
    files,
    sets,
    loose: files.filter((f) => f.kind === 'loose'),
    chapterFiles: files.filter((f) => f.kind === 'chapter'),
    changelogFiles: files.filter((f) => f.kind === 'changelog'),
    metaFiles: files.filter((f) => f.kind === 'meta'),
  };
}

function docFingerprint(descs) {
  return descs
    .map((d) => {
      try {
        const st = statSync(d.abs);
        return `${d.abs}:${st.mtimeMs}:${st.size}`;
      } catch {
        return `${d.abs}:missing`;
      }
    })
    .join('|');
}

export function getProjectDocs(base, p) {
  const descs = collectProjectDescriptors(base, p);
  const fp = docFingerprint(descs);
  const cacheKey = `${base}::${p.key}::${p.dir}`;
  const hit = DOC_INDEX_CACHE.get(cacheKey);
  if (hit && hit.fp === fp) return hit.value;
  const value = buildProjectDocs(base, p, descs);
  DOC_INDEX_CACHE.set(cacheKey, { fp, value });
  return value;
}

/**
 * 归属用的目录名集合：登记的声明值 + 磁盘上的真实目录名（大小写不敏感）。
 * 传了 base 才会查真实目录 —— `.kirara-workspace.json` 的 repos 覆盖把目录改名后，
 * 回执里的 `changed[]` 跟的是 brief 里印出来的真实目录名。
 */
function projectDirNames(base, p) {
  const names = [toPosix(p.dir)];
  if (base) {
    const real = toPosix(basename(projectDir(base, p)));
    if (real && !names.some((n) => n.toLowerCase() === real.toLowerCase())) names.push(real);
  }
  return names;
}

export function projectRelativeChange(change, p, base) {
  const norm = toPosix(String(change)).replace(/^\.\//, '');
  const lower = norm.toLowerCase();
  for (const dir of projectDirNames(base, p)) {
    const lowerDir = dir.toLowerCase();
    if (lower === lowerDir) return '';
    if (lower.startsWith(`${lowerDir}/`)) return norm.slice(dir.length + 1);
    const marker = `/${lowerDir}/`;
    const idx = lower.lastIndexOf(marker);
    if (idx >= 0) return norm.slice(idx + dir.length + 2);
  }
  return norm;
}

export function projectRelativePath(base, p, abs) {
  const rel = toPosix(relative(projectDir(base, p), abs));
  return rel.startsWith('..') ? toPosix(relative(base, abs)) : rel;
}

export function changeBelongsToProject(change, p, base) {
  const norm = toPosix(change).toLowerCase();
  return projectDirNames(base, p).some((dir) => {
    const lowerDir = dir.toLowerCase();
    return norm === lowerDir || norm.startsWith(`${lowerDir}/`) || norm.includes(`/${lowerDir}/`);
  });
}

function basenameStem(p) {
  return toPosix(p)
    .split('/')
    .pop()
    .replace(/\.[a-z0-9]+$/i, '')
    .toLowerCase();
}

export function matchSourceFile(changeRel, entry) {
  const norm = toPosix(changeRel).toLowerCase();
  let e = toPosix(String(entry || '')).toLowerCase().trim();
  if (!e) return 0;
  e = e.replace(/（[^）]*）\s*$/, '').trim();
  const alts = [e];
  const m = /^(.*)\((\.[a-z0-9.]+)\)$/.exec(e);
  if (m) {
    alts.push(m[1]);
    alts.push(`${m[1]}${m[2]}`);
  }
  let best = 0;
  for (const alt of alts) {
    if (!alt) continue;
    if (norm === alt) best = Math.max(best, 50);
    else if (norm.endsWith(`/${alt}`)) best = Math.max(best, 45);
    else if (norm.split('/').pop() === alt) best = Math.max(best, 40);
    else if (basenameStem(norm) === basenameStem(alt)) best = Math.max(best, 30);
    else if (alt.endsWith('/') && norm.startsWith(alt)) best = Math.max(best, 5);
  }
  return best;
}

function chapterSourceMatch(file, changedRel) {
  let specific = 0;
  let broad = 0;
  for (const change of changedRel) {
    for (const entry of file.frontmatterFiles) {
      const s = matchSourceFile(change, entry);
      if (s >= 30) specific += s;
      else broad += s;
    }
  }
  return { specific: Math.min(specific, 120), broad: Math.min(broad, 30) };
}

function chapterTokenScore(file, tokens) {
  const title = `${file.chapterTitle} ${file.module}`.toLowerCase();
  let score = 0;
  for (const t of tokens) {
    const k = t.toLowerCase();
    if (k.length < 2) continue;
    if (title.includes(k)) score += 14;
    if (file.sections.some((s) => s.title.toLowerCase().includes(k))) score += 7;
  }
  return Math.min(score, 70);
}

function bestSection(file, tokens) {
  let best = null;
  let bestScore = 0;
  for (const sec of file.sections) {
    const hay = `${sec.num} ${sec.title}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      const k = t.toLowerCase();
      if (k.length >= 2 && hay.includes(k)) score += k.length >= 4 ? 12 : 7;
    }
    if (score > bestScore) {
      bestScore = score;
      best = sec;
    }
  }
  return bestScore >= 7 ? { section: best, score: bestScore } : null;
}

function nextSectionNumber(file) {
  if (!file.num) return '';
  const prefix = `${file.num}.`;
  const minors = file.sections
    .map((s) => s.num)
    .filter((n) => n && n.startsWith(prefix))
    .map((n) => Number(n.slice(prefix.length)))
    .filter((n) => Number.isFinite(n));
  return `${prefix}${minors.length ? Math.max(...minors) + 1 : 1}`;
}

function slugifyAnchor(text) {
  const words = String(text).toLowerCase().match(/[a-z0-9]+/g);
  return (words ? words.slice(0, 6).join('-') : '').slice(0, 48);
}

function suggestAnchor(file, num, title) {
  const base = slugifyAnchor(title) || (num ? `section-${num.replace('.', '-')}` : 'section');
  let candidate = base;
  let i = 2;
  while (file.anchorSet.has(candidate)) candidate = `${base}-${i++}`;
  return candidate;
}

export function localDateStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function chapterMatchesQuery(file, query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return true;
  return (
    file.num.toLowerCase() === q ||
    file.rel.toLowerCase().includes(q) ||
    `${file.num} ${file.chapterTitle} ${file.module}`.toLowerCase().includes(q)
  );
}

export function selectChapterFiles(set, tokens, changedRel, max = 3) {
  const scored = set.chapters
    .filter((f) => !f.isChangelog)
    .map((f) => {
      const src = chapterSourceMatch(f, changedRel);
      const token = chapterTokenScore(f, tokens);
      return {
        file: f,
        specific: src.specific,
        broad: src.broad,
        token,
        score: src.specific * 3 + src.broad + token,
        source: src.specific + src.broad,
      };
    })
    .sort(
      (a, b) =>
        b.specific - a.specific ||
        b.token - a.token ||
        b.score - a.score ||
        Number(a.file.num || 999) - Number(b.file.num || 999),
    );
  const picked = [];
  for (const item of scored) {
    if (picked.length >= max) break;
    if (picked.length === 0) {
      picked.push(item);
      continue;
    }
    if (item.specific > 0 || item.token > 0) picked.push(item);
  }
  if (!picked.length) {
    const overview = set.chapters.find((f) => !f.isChangelog && f.num === '01') || set.chapters.find((f) => !f.isChangelog);
    if (overview) picked.push({ file: overview, score: 0, source: 0, specific: 0, broad: 0, token: 0 });
  }
  return picked;
}

export function planChapterEdit(file, tokens, changedRel, feature, kind = 'feature') {
  const hit = bestSection(file, tokens);
  if (hit) {
    return {
      mode: 'existing',
      section: `${hit.section.num ? `${hit.section.num} ` : ''}${hit.section.title}`,
      num: hit.section.num,
      title: hit.section.title,
      anchor: hit.section.anchor,
      line: hit.section.line,
      action: `改「${hit.section.num ? `${hit.section.num} ` : ''}${hit.section.title}」这一节（从第 ${hit.section.line} 行开始）`,
    };
  }
  if (kind === 'fix') {
    return {
      mode: 'chapter',
      section: '',
      num: '',
      title: '',
      anchor: '',
      line: 0,
      action: `在 ${file.num || ''} 章内定位描述旧行为的段落改写（BUG 修复不新增以问题命名的小节；流水写 99 变更记录）`,
    };
  }
  const num = nextSectionNumber(file);
  const title = String(feature || '').trim().slice(0, 40) || '（待定标题）';
  const anchor = suggestAnchor(file, num, title);
  return {
    mode: 'new',
    section: '',
    num,
    title,
    anchor,
    line: file.lineCount,
    action: num
      ? `在文件末尾（第 ${file.lineCount} 行后）新增「## ${num} ${title}」，标题前一行加 <a id="${anchor}"></a>`
      : '在文件末尾追加内容（该文件没有章节号，先确认它属于哪个 NN 章）',
  };
}

export function missingFrontmatterFiles(file, changedRel) {
  const missing = [];
  for (const change of changedRel) {
    if (!file.frontmatterFiles.some((entry) => matchSourceFile(change, entry) >= 30)) missing.push(change);
  }
  return missing.slice(0, 5);
}

const SECTION_STOPWORDS = new Set(['更新', '同步', '文档', '修改', '补充', '整理', '完善', '支持', '优化', '新增']);

export function featureTokens(feature, changes = []) {
  const tokens = new Set();
  for (const part of String(feature || '').split(/[\s,，、。；;：:（）()\[\]【】/\\|+]+/)) {
    const t = part.trim();
    if (t.length >= 2) tokens.add(t);
    if (t.length >= 4 && /[\u4e00-\u9fa5]/.test(t)) {
      for (let i = 0; i + 2 <= t.length; i++) tokens.add(t.slice(i, i + 2));
    }
  }
  for (const c of changes) {
    const base = String(c).replace(/\\/g, '/').split('/').pop() ?? '';
    const stem = base.replace(/\.[a-z0-9]+$/i, '');
    if (stem.length >= 3) tokens.add(stem);
  }
  for (const noise of SECTION_STOPWORDS) tokens.delete(noise);
  return [...tokens];
}

function collectHeadings(file) {
  const out = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (m) out.push(m[1].replace(/[`*]/g, '').trim());
    if (out.length >= 300) break;
  }
  return out;
}

export function pickSections(file, tokens) {
  let headings;
  try {
    headings = collectHeadings(file);
  } catch {
    return [];
  }
  const scored = [];
  for (const h of headings) {
    let best = 0;
    for (const t of tokens) if (t.length > best && h.includes(t)) best = t.length;
    if (best >= 2) scored.push({ h, best });
  }
  scored.sort((a, b) => b.best - a.best);
  const picked = [];
  for (const { h } of scored) {
    if (picked.length >= 3) break;
    if (!picked.includes(h)) picked.push(h.length > 40 ? `${h.slice(0, 40)}…` : h);
  }
  if (picked.length < 3 && headings.includes('更新记录') && !picked.includes('更新记录')) {
    picked.push('更新记录');
  }
  return picked;
}

export function docScopes(base, projectKey, projects = PROJECTS) {
  return (projectKey ? projects.filter((p) => p.key === projectKey) : projects).map((p) => ({
    p,
    idx: getProjectDocs(base, p),
  }));
}

function docFilesOf(idx) {
  return [...idx.chapterFiles, ...idx.changelogFiles, ...idx.loose];
}

function docChapterLabel(file) {
  return file.num ? `${file.num} ${file.chapterTitle}` : file.chapterTitle;
}

function docSectionAt(file, lineNo) {
  let hit = null;
  for (const sec of file.sections) {
    if (sec.line <= lineNo) hit = sec;
    else break;
  }
  return hit;
}

function docSectionLabel(sec) {
  if (!sec) return '';
  return sec.num ? `${sec.num} ${sec.title}` : sec.title;
}

export function searchDocScopes(scopes, { keywords, chapter, file, maxHits, docsLineChars }) {
  const needles = keywords.map((k) => k.toLowerCase()).filter(Boolean);
  const hits = [];
  const perSection = new Map();
  let scannedFiles = 0;
  let truncated = false;
  const fileNeedle = String(file || '').toLowerCase();
  const chapterNeedle = String(chapter || '').toLowerCase();
  for (const { p, idx } of scopes) {
    for (const f of docFilesOf(idx)) {
      if (fileNeedle && !f.rel.toLowerCase().includes(fileNeedle)) continue;
      if (chapterNeedle && !chapterMatchesQuery(f, chapterNeedle)) continue;
      scannedFiles++;
      for (let i = 0; i < f.lines.length; i++) {
        if (i < f.bodyLine) continue;
        const raw = f.lines[i];
        const lower = raw.toLowerCase();
        const matched = needles.filter((k) => lower.includes(k));
        if (!matched.length) continue;
        const sec = docSectionAt(f, i + 1);
        const key = `${f.abs}#${sec ? sec.line : 0}`;
        const used = perSection.get(key) || 0;
        if (used >= 3) continue;
        let score = matched.length * 4;
        const chapterHay = `${f.chapterTitle} ${f.module}`.toLowerCase();
        const sectionHay = docSectionLabel(sec).toLowerCase();
        for (const k of matched) {
          if (chapterHay.includes(k)) score += 12;
          if (sectionHay.includes(k)) score += 8;
          if (f.frontmatterFiles.some((entry) => entry.toLowerCase().includes(k))) score += 10;
        }
        if (/^\s*#{1,6}\s/.test(raw)) score += 6;
        if (f.isChangelog) score -= 3;
        if (f.kind === 'meta') score -= 5;
        hits.push({
          project: p.key,
          file: f.rel,
          line: i + 1,
          chapter: docChapterLabel(f),
          section: docSectionLabel(sec),
          ...(sec && sec.anchor ? { anchor: sec.anchor } : {}),
          text: clampLine(raw.trim(), docsLineChars),
          score,
        });
        perSection.set(key, used + 1);
        if (hits.length >= 2000) {
          truncated = true;
          break;
        }
      }
      if (hits.length >= 2000) break;
    }
    if (hits.length >= 2000) break;
  }
  hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
  const picked = hits.slice(0, maxHits);
  if (hits.length > picked.length) truncated = true;
  return { hits: picked.map(({ score, ...rest }) => rest), scannedFiles, truncated };
}

export function mapDocScopes(scopes, chapter) {
  const groups = [];
  const warnings = [];
  let scannedFiles = 0;
  for (const { p, idx } of scopes) {
    scannedFiles += idx.files.length;
    for (const set of idx.sets) {
      const chapters = set.chapters
        .filter((f) => !f.isChangelog && chapterMatchesQuery(f, chapter))
        .map((f) => ({
          project: p.key,
          set: set.rel,
          num: f.num,
          title: f.chapterTitle,
          module: f.module,
          level: f.level,
          sections: f.sections.map((s) => ({
            num: s.num,
            title: s.title,
            anchor: s.anchor,
            line: s.line,
          })),
        }));
      const changelogs = set.changelogs ?? [];
      const volumes = changelogs.filter((f) => Number(f.num) !== 0);
      const latest = volumes[volumes.length - 1] ?? changelogs[changelogs.length - 1];
      if (!chapters.length && !(latest && chapterMatchesQuery(latest, chapter))) continue;
      groups.push({
        project: p.key,
        rel: set.rel,
        chapters,
        ...(latest
          ? {
              changelog: {
                num: '99',
                title: '变更记录',
                entries: volumes.reduce((n, f) => n + f.sections.length, 0),
                volumes: volumes.length || 1,
                latestVolume: `${latest.num} ${latest.chapterTitle}`,
                latestEntry: latest.sections[0]?.title ?? '',
              },
            }
          : {}),
        meta: set.meta.map((f) => f.rel.split('/').pop()),
        audit: set.audit,
      });
      for (const w of set.audit.warnings) warnings.push(w.message);
    }
    if (!chapter) {
      for (const f of idx.loose) {
        if (/license|许可协议|readme|changelog|变更记录/i.test(f.rel)) continue;
        groups.push({ project: p.key, rel: f.rel, loose: true, sections: f.sections.length, title: f.chapterTitle });
      }
    }
  }
  return { groups, warnings: [...new Set(warnings)].slice(0, 6), scannedFiles };
}

export function findDocSection(scopes, { section, chapter }) {
  const q = String(section || '').trim().replace(/^#/, '').toLowerCase();
  if (!q) return { match: null, candidates: [] };
  const candidates = [];
  let match = null;
  let best = 0;
  for (const { p, idx } of scopes) {
    for (const f of [...idx.chapterFiles, ...idx.changelogFiles, ...idx.loose]) {
      if (chapter && !chapterMatchesQuery(f, chapter)) continue;
      for (const sec of f.sections) {
        const num = sec.num.toLowerCase();
        const title = sec.title.toLowerCase();
        const anchor = sec.anchor.toLowerCase();
        let score = 0;
        if (num && num === q) score = 100;
        else if (anchor && anchor === q) score = 95;
        else if (`${num} ${title}`.trim() === q) score = 90;
        else if (title === q) score = 80;
        else if (q.length >= 2 && title.includes(q)) score = 60 + Math.min(q.length, 10);
        else if (q.length >= 2 && `${num} ${title}`.includes(q)) score = 55;
        if (score > 0) candidates.push({ project: p.key, file: f.rel, num: sec.num, title: sec.title });
        if (score > best) {
          best = score;
          match = { p, file: f, sec };
        }
      }
    }
  }
  return { match, candidates: candidates.slice(0, 5) };
}

export function docsForProject(base, p, iosFocus, request = '') {
  const idx = getProjectDocs(base, p);
  const tokens = featureTokens(request, []);
  let main = [];
  if (idx.sets.length) {
    if (tokens.length) {
      const selected = [];
      for (const set of idx.sets) {
        for (const item of selectChapterFiles(set, tokens, [], 3)) {
          const rel = projectRelativePath(base, p, item.file.abs);
          if (!selected.includes(rel)) selected.push(rel);
        }
      }
      main = selected;
    }
    if (!main.length) {
      main = idx.sets.map((s) => `${s.rel}/（${s.chapters.filter((c) => !c.isChangelog).length} 章；kirara_docs mode=map）`);
    }
  } else {
    main = (p.docs ?? []).filter((rel) => existsSync(join(projectDir(base, p), rel)));
  }
  const loose = idx.loose
    .filter((f) => !/readme|license|许可协议|changelog|变更记录/i.test(f.rel))
    .map((f) => projectRelativePath(base, p, f.abs));
  const out = [...new Set([...main, ...loose])];
  if (p.ios && iosFocus) return [...p.ios.docs, ...out.filter((d) => !p.ios.docs.includes(d))].slice(0, 6);
  return out.slice(0, 6);
}

/** Execute `kirara_docs` without Cordis. */
export function executeDocs(args = {}, opts = {}) {
  const base = resolveBase(opts);
  const projects = getProjects(base);
  if (args.project && !projects.some((p) => p.key === args.project)) {
    throw new Error(unknownProjectMessage(args.project, base));
  }
  const docsMaxHits = opts.docsMaxHits ?? 12;
  const docsLineChars = opts.docsLineChars ?? 200;
  const docsBudget = opts.docsBudgetChars ?? 4000;
  const mode = args.mode === 'map' || args.mode === 'section' ? args.mode : 'search';
  const scopes = docScopes(base, args.project, projects);
  const scannedFiles = scopes.reduce((n, s) => n + s.idx.files.length, 0);

  if (mode === 'map') {
    const map = mapDocScopes(scopes, args.chapter);
    return {
      mode,
      hits: [],
      scannedFiles: map.scannedFiles,
      truncated: false,
      chapters: map.groups,
      ...(map.warnings.length ? { warnings: map.warnings } : {}),
      ...(map.groups.length ? {} : { next: '未找到分章文档集或单篇文档：检查 workspaceRoot / project 是否正确。' }),
    };
  }
  if (mode === 'section') {
    const found = findDocSection(scopes, args);
    if (!found.match) {
      return {
        mode,
        hits: [],
        scannedFiles,
        truncated: false,
        ...(found.candidates.length
          ? { next: `未找到该小节；候选：${found.candidates.map((c) => `${c.num} ${c.title}`).join(' / ')}` }
          : { next: '未找到该小节。先 mode=map 看目录，或传 chapter 收窄。' }),
      };
    }
    const { p, file, sec } = found.match;
    const rawBody = file.lines.slice(sec.line, sec.endLine).join('\n').trim();
    const cap = Math.max(600, docsBudget - 300);
    const body = rawBody.length > cap ? clampText(rawBody, cap) : rawBody;
    const alternatives = found.candidates.filter((c) => !(c.file === file.rel && c.num === sec.num));
    return {
      mode,
      hits: [],
      scannedFiles,
      truncated: rawBody.length > cap,
      section: {
        project: p.key,
        file: file.rel,
        path: file.abs,
        chapter: docChapterLabel(file),
        num: sec.num,
        title: sec.title,
        anchor: sec.anchor,
        line: sec.line,
        endLine: sec.endLine,
        body,
      },
      ...(alternatives.length ? { next: `同名候选：${alternatives.map((c) => `${c.num} ${c.title}`).join(' / ')}` } : {}),
    };
  }
  const keywords = (Array.isArray(args.keywords) ? args.keywords : args.keywords ? [args.keywords] : [])
    .map((k) => String(k).toLowerCase())
    .filter(Boolean);
  if (!keywords.length) {
    return {
      mode,
      hits: [],
      scannedFiles,
      truncated: false,
      next: 'search 模式需要 keywords；先用 mode=map 看章节，再用 mode=section 读单节。',
    };
  }
  const result = searchDocScopes(scopes, {
    keywords,
    chapter: args.chapter,
    file: args.file,
    maxHits: Math.max(1, Math.min(args.maxHits ?? docsMaxHits, 40)),
    docsLineChars,
  });
  return { mode, ...result };
}
