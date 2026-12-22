/**
 * Doc synchronization planner (kirara_docsync).
 */

import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  changeBelongsToProject,
  featureTokens,
  getProjectDocs,
  localDateStamp,
  missingFrontmatterFiles,
  pickSections,
  planChapterEdit,
  projectRelativeChange,
  projectRelativePath,
  selectChapterFiles,
} from './docs.js';
import { findProject, IOS_SIGNALS, PROJECTS, projectDir } from './projects.js';
import { INTERACTION_SIGNALS, UI_HINTS, isDocsOnlyText, routeRequest } from './route.js';
import { toPosix } from './workspace.js';

export const DOC_RULES = [
  {
    id: 'api-surface',
    when: /接口|端点|api\b|controller|路由|请求|响应|鉴权|jwt|token|signalr|webhook|swagger/i,
    docs: { api: ['docs/技术栈文档'] },
    why: '接口/鉴权行为变化 ⇒ 技术栈文档的接口章 + 「更新记录」',
  },
  {
    id: 'stack',
    when: /技术栈|依赖|框架|版本|升级|sdk|nuget|gradle|kotlin|compose|winui|\.net\b|ef core|postgres|redis|minio|aspire|架构|连接字符串|约束|构建|规范|平台|slnx|x64|assemble|权限|红线/i,
    docs: { desktop: ['@tech'], api: ['@tech'], media: ['@tech'] },
    why: '技术栈 / 依赖 / 架构 / 构建与约束变化 ⇒ 技术栈文档（构建命令与硬约束的权威落点）',
  },
  {
    id: 'ios-side',
    when: IOS_SIGNALS,
    docs: {
      media: [
        '@tech',
        'app/docs/Kirara Media iOS P0 Mac 执行清单.md',
      ],
    },
    why: 'iOS 侧构建/验证/环境坑点变化 ⇒ 技术栈文档 §64–§69（事实与实测）+ iOS P0 清单（环境与坑）',
  },
  {
    id: 'requirement',
    when: /需求|功能|交互|流程|体验|界面|ui\b|首页|评论|设置|登录|收藏|通知|列表|页面|上传|下载|令牌|实例|账号|认证|加密|方案|消息|主题|远程|接入/i,
    docs: { desktop: ['@tech'], api: ['@tech'], media: ['@tech'] },
    why: '功能 / 交互行为变化 ⇒ 技术栈文档的落地记录章节',
  },
  {
    id: 'readme',
    when: /安装|用法|使用说明|上手|发版|发布|版本号|下载|apk|release|部署/i,
    docs: { desktop: ['README.md'], api: ['README.md'], media: ['README.md'] },
    why: '安装 / 发版 / 用法变化 ⇒ README',
  },
];

export const FIX_SIGNALS = /修复|修好|修正|bug|缺陷|报错|崩溃|闪退|异常|失效|不生效|回归|hotfix|fix\b/i;
export const CHORE_SIGNALS = /格式化|代码风格|lint|清理缓存|清理无用|重命名变量|注释调整|死代码|code format/i;
export const FEATURE_SIGNALS = /新增|新功能|支持|实现|添加|引入|上线|feature|增强|优化/i;

export function judgeChangeKind(feature, changes) {
  const s = `${feature}\n${changes.join('\n')}`;
  if (isDocsOnlyText(s)) return 'docs';
  if (FIX_SIGNALS.test(s)) return 'fix';
  if (CHORE_SIGNALS.test(s) && !FEATURE_SIGNALS.test(s)) return 'chore';
  if (UI_HINTS.test(s) || INTERACTION_SIGNALS.test(s)) return 'ui';
  return 'feature';
}

export const KIND_LABEL = {
  feature: '新增/扩展功能 —— 对外行为变了，文档必须跟上',
  fix: 'BUG 修复 —— 把「原来是什么样」修掉了，文档里描述旧行为的地方就是错的',
  ui: '界面/交互改动 —— 界面契约（入口、状态、主题）变了，技术栈文档要跟上',
  docs: '文档本身的编写/同步',
  chore: '纯内部整理 —— 无对外行为变化，通常只需在更新记录留一条',
};

function primaryDocRel(p) {
  if (p.techDocs) return p.techDocs;
  return (p.docs ?? []).find((rel) => !/readme/i.test(rel)) ?? '';
}

export function pickDocTargets(root, keys, feature, changes, maxTargets) {
  const hay = `${feature}\n${changes.join('\n')}`;
  const tokens = featureTokens(feature, changes);
  const perProject = [];
  const missing = [];
  for (const key of keys) {
    const p = findProject(key);
    if (!p) continue;
    const dir = projectDir(root, p);
    const idx = getProjectDocs(root, p);
    const changedRel = changes.filter((c) => changeBelongsToProject(c, p, root)).map((c) => projectRelativeChange(c, p, root)).filter(Boolean);
    const setsByRel = new Map(idx.sets.map((s) => [s.rel, s]));
    const per = [];

    for (const rel of changedRel) {
      if (!/\.md$/i.test(rel)) continue;
      const direct = [...idx.chapterFiles, ...idx.changelogFiles].find(
        (f) => !f.isChangelog && projectRelativePath(root, p, f.abs) === rel,
      );
      if (!direct) continue;
      per.push({
        project: key,
        rel,
        abs: direct.abs,
        why: '本次直接改到的章节',
        kind: 'chapter',
        file: direct,
        score: 999,
        source: 0,
      });
    }

    const addChapterSet = (set, why) => {
      if (!set) return;
      const selected = selectChapterFiles(set, tokens, changedRel, 3);
      for (const item of selected) {
        if (per.some((t) => t.abs === item.file.abs)) continue;
        per.push({
          project: key,
          rel: projectRelativePath(root, p, item.file.abs),
          abs: item.file.abs,
          why,
          kind: 'chapter',
          file: item.file,
          score: item.score,
          source: item.source,
        });
      }
      const changelogs = set.changelogs ?? [];
      const latest = changelogs[changelogs.length - 1];
      if (latest && !per.some((t) => t.abs === latest.abs)) {
        const isVolume = changelogs.length > 1 || /\/99-[^/]*(变更记录|更新记录|changelog)\//i.test(toPosix(latest.rel));
        const nextEntry = Math.max(
          0,
          ...changelogs.flatMap((f) =>
            f.sections
              .map((s) => /^(\d{1,4})\s*[·.]/.exec(s.title))
              .filter(Boolean)
              .map((m) => Number(m[1])),
          ),
        ) + 1;
        const index = changelogs.find((f) => Number(f.num) === 0 || /索引|index/i.test(f.chapterTitle));
        per.push({
          project: key,
          rel: projectRelativePath(root, p, latest.abs),
          abs: latest.abs,
          why: isVolume
            ? '变更流水按卷写在 99-变更记录/ 的最新一卷（正文只留稳定结论）'
            : '变更流水统一写在 99 变更记录（正文只留稳定结论，正文不写「本轮」）',
          kind: 'changelog',
          file: latest,
          changelogStyle: isVolume ? 'volume' : 'date',
          changelogNext: nextEntry,
          ...(index ? { changelogIndexRel: projectRelativePath(root, p, index.abs) } : {}),
          score: 0,
          source: 0,
        });
      }
    };

    const addLegacy = (rel, why) => {
      if (!rel) return;
      const full = join(dir, rel);
      if (!existsSync(full)) {
        const tag = `${key}:${rel}`;
        if (!missing.includes(tag)) missing.push(tag);
        return;
      }
      if (per.some((t) => t.abs === full)) return;
      per.push({ project: key, rel, abs: full, why });
    };

    const resolveSpec = (spec, why) => {
      if (spec === '@tech') {
        if (idx.sets.length) {
          for (const set of idx.sets) addChapterSet(set, why);
          return;
        }
        const rel = primaryDocRel(p);
        if (rel) addLegacy(rel, why);
        return;
      }
      const full = join(dir, spec);
      let st;
      try {
        st = statSync(full);
      } catch {
        const tag = `${key}:${spec}`;
        if (!missing.includes(tag)) missing.push(tag);
        return;
      }
      if (st.isDirectory()) {
        const set = setsByRel.get(toPosix(spec).replace(/\/+$/, ''));
        if (set) addChapterSet(set, why);
        else {
          const found = idx.sets.find((s) => s.rel === spec || s.rel.startsWith(`${toPosix(spec)}/`));
          if (found) addChapterSet(found, why);
          else addLegacy(primaryDocRel(p), why);
        }
        return;
      }
      addLegacy(spec, why);
    };

    for (const rule of DOC_RULES) {
      if (!rule.when.test(hay)) continue;
      for (const spec of rule.docs[key] ?? []) resolveSpec(spec, rule.why);
    }
    if (per.length === 0) {
      if (idx.sets.length) for (const set of idx.sets) addChapterSet(set, '该端技术文档（未命中具体规则时的兜底）');
      else {
        const rel = primaryDocRel(p);
        if (rel) addLegacy(rel, '该端主文档（未命中具体规则时的兜底）');
      }
    }
    const chapterTargets = per.filter((t) => t.kind !== 'changelog');
    const changelogTargets = per.filter((t) => t.kind === 'changelog');
    const ordered = [...chapterTargets.slice(0, 1), ...changelogTargets, ...chapterTargets.slice(1)];
    perProject.push(ordered.slice(0, 4));
  }

  const picked = [];
  const cap = Math.max(1, maxTargets);
  for (let i = 0; picked.length < cap; i++) {
    let added = false;
    for (const list of perProject) {
      if (i >= list.length || picked.length >= cap) continue;
      picked.push(list[i]);
      added = true;
    }
    if (!added) break;
  }
  picked.sort((a, b) => Number(a.kind === 'changelog') - Number(b.kind === 'changelog'));
  return { picked, missing, tokens };
}

export function executeDocsync(args = {}, opts = {}) {
  const base = opts.workspaceRoot;
  const docsyncMaxTargets = opts.docsyncMaxTargets ?? 4;
  const feature = String(args.feature || '').trim();
  const changes = (args.changes || []).map((c) => String(c)).filter(Boolean);
  const requestedKind = args.kind === undefined || args.kind === 'auto' ? '' : String(args.kind);
  const kind = KIND_LABEL[requestedKind] ? requestedKind : judgeChangeKind(feature, changes);

  const keys = new Set();
  if (args.project) keys.add(args.project);
  for (const c of changes) {
    const norm = c.replace(/\\/g, '/').toLowerCase();
    for (const p of PROJECTS) {
      // 声明目录名 + 磁盘上的真实目录名（repos 覆盖 / 大小写差异都算数）
      const dirs = [p.dir.toLowerCase(), basename(projectDir(base, p)).toLowerCase()];
      if (dirs.some((dir) => norm.startsWith(`${dir}/`) || norm.includes(`/${dir}/`))) keys.add(p.key);
    }
  }
  if (keys.size === 0) {
    for (const k of routeRequest(feature, { docs: kind === 'docs' }).keys) keys.add(k);
  }

  const required = kind !== 'chore';
  const { picked, missing, tokens } = required
    ? pickDocTargets(base, [...keys], feature, changes, docsyncMaxTargets)
    : { picked: [], missing: [], tokens: [] };

  const targets = picked.map((t) => {
    const p = findProject(t.project);
    const rel = `${p.dir}/${t.rel}`;
    if ((t.kind === 'chapter' || t.kind === 'changelog') && t.file) {
      const file = t.file;
      if (file.isChangelog) {
        if (t.changelogStyle === 'volume') {
          const entry = `## ${t.changelogNext} · ${feature.slice(0, 60)}`;
          const line = file.lineCount;
          return {
            project: t.project,
            dir: p.dir,
            rel,
            path: t.abs,
            role: 'changelog',
            sections: ['变更记录（分卷）'],
            edit: {
              mode: 'append',
              line,
              entry,
              action:
                `在最新卷末尾（第 ${line} 行后）追加「${entry}」+ 按该卷体例补小节` +
                (t.changelogIndexRel ? `；并在 ${t.changelogIndexRel} 的分卷表/章号映射补一行` : ''),
            },
            why: t.why,
          };
        }
        const first = file.sections[0];
        const line = first ? Math.max(1, first.line - 1) : 2;
        const entry = `## ${localDateStamp()} · ${feature.slice(0, 60)}`;
        return {
          project: t.project,
          dir: p.dir,
          rel,
          path: t.abs,
          role: 'changelog',
          sections: ['变更记录（日期倒序）'],
          edit: {
            mode: 'prepend',
            line,
            entry,
            action: `在引言之后、最新条目之前（第 ${line} 行后）插入「${entry}」+ 一条变更点`,
          },
          why: t.why,
        };
      }
      const changedRel = changes
        .filter((c) => changeBelongsToProject(c, p, base))
        .map((c) => projectRelativeChange(c, p, base))
        .filter(Boolean);
      const plan = planChapterEdit(file, tokens, changedRel, feature, kind);
      return {
        project: t.project,
        dir: p.dir,
        rel,
        path: t.abs,
        role: file.isAppendix ? 'appendix' : 'module',
        chapter: file.num,
        chapterTitle: file.chapterTitle,
        sections: plan.mode === 'existing' ? [plan.section] : [],
        edit: plan,
        addFiles: missingFrontmatterFiles(file, changedRel),
        why: t.why,
      };
    }
    const sections = pickSections(t.abs, tokens);
    return {
      project: t.project,
      dir: p.dir,
      rel,
      path: t.abs,
      sections: sections.length ? sections : ['（标题未命中关键词：先看目录再定位）'],
      why: t.why,
    };
  });

  const hasChapterTargets = targets.some((t) => t.chapter || t.role === 'changelog');
  const writingRules = hasChapterTargets
    ? [
        '章节文件 `NN-标题.md`：新增模块取下一个空号；H1 用 `# NN 标题`；frontmatter 写 module / level / files / related。',
        '小节 `## NN.M 标题`，编号在本章内连续；标题前一行加 `<a id="slug"></a>`；跨文档链接只认显式锚点：`./NN-标题.md#anchor`。',
        '新增小节骨架：`### 职责与边界` / `### 关键文件` / `### 主流程` / `### 设计决策` / `### 陷阱与约定` / `### 自测点`（按需取舍）。',
        '正文只写稳定结论；本轮改了什么只进 99 变更记录（日期倒序、最新在上），正文不写「本轮」。',
        'frontmatter.files 补本次源文件，related 补关联章节；新增 DI 注册 / 内置方案 / 清单项时同步 14 附录。',
      ]
    : undefined;

  const checklist = required
    ? [
        ...targets.map((t) => {
          if (t.role === 'changelog') return `${t.rel} → ${t.edit.action}`;
          if (t.edit?.mode === 'new') {
            return `${t.rel} → 新增「## ${t.edit.num} ${t.edit.title}」，标题前一行加 <a id="${t.edit.anchor}"></a>（第 ${t.edit.line} 行后）`;
          }
          if (t.edit?.mode === 'existing') return `${t.rel} → 改「${t.edit.section}」`;
          if (t.edit?.mode === 'chapter') return `${t.rel} → ${t.edit.action}`;
          return `${t.rel} → 改「${(t.sections || []).join(' / ')}」`;
        }),
        '逐篇核对文档里的命令 / 路径 / 版本号 / 端口 / 端点是否仍与代码一致',
        hasChapterTargets
          ? 'frontmatter.files 补本次源文件；related 补关联章；新模块取下一个空号 NN'
          : '有「## 更新记录」的文档补一条本轮条目（日期 + 变更点）',
        hasChapterTargets
          ? '改完用 kirara_docs mode=map 复查编号 / 锚点 / 断链'
          : '改完用 kirara_docs 按关键词复查，确认新行为已写进文档',
      ]
    : ['若该文档有「## 更新记录」章节，补一条内部整理说明即可；正文不需要改'];

  return {
    required,
    kind,
    reason: required
      ? `${KIND_LABEL[kind]}；判定：feature「${feature.slice(0, 40)}」${changes.length ? ` + ${changes.length} 个变更路径` : ''}`
      : `${KIND_LABEL.chore}；未命中新功能 / 修复 / 界面信号 ⇒ 不要求改正文。`,
    targets,
    checklist,
    missing: missing.slice(0, 3),
    ...(writingRules ? { writingRules } : {}),
    nextAction: targets.length
      ? targets.some((t) => t.edit)
        ? '按 targets 的 edit.action 逐篇编辑（新增小节先加 anchor）；纯文档改动不需要 kirara_build，改完在 kirara_summary 的 docs 里记一笔。'
        : '按 targets 的章节/段落建议逐篇编辑；纯文档改动不需要 kirara_build，改完在 kirara_summary 的 docs 里记一笔。'
      : '本轮无需更新正文文档；按清单收尾即可。',
  };
}
