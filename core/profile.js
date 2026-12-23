/**
 * Project profile and dead-link self-check (supports single-repo checkouts).
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { docsForProject } from './docs.js';
import {
  buildLineFor,
  getProjects,
  getSafetyRules,
  iosPlan,
  projectDir,
  unknownProjectMessage,
} from './projects.js';
import { loadContract } from './contract.js';
import { resolveWorkspaceRoot } from './workspace.js';

const CHAPTER_FILE_RE = /^(\d{1,3})-(.+)\.md$/i;

function hasValidChapterFiles(dirAbs) {
  try {
    return readdirSync(dirAbs, { withFileTypes: true }).some((e) => {
      if (!e.isFile()) return false;
      const m = CHAPTER_FILE_RE.exec(e.name);
      if (!m) return false;
      const num = Number(m[1]);
      return num >= 1 && num < 90;
    });
  } catch {
    return false;
  }
}

/**
 * 死链自检那一行的「下一步」指向真正持有这份清单的地方：有合同改 devloop.yml，没有合同改内置预设。
 * 抽成纯函数是为了让两种来源都能被夹具覆盖（DSH 适配层只负责把它拼进那一行）。
 */
export function docIssuesHint(contractSource) {
  return contractSource === 'contract' ? 'devloop.yml' : '内置预设 core/presets/kirara.json';
}

export function executeProfile(args = {}, opts = {}) {
  const base = resolveWorkspaceRoot(opts);
  const platform = opts.platform || process.platform;
  // loadContract 只为拿到「真值来自哪」：项目清单本身仍走 getProjects（合同坏了要抛错，不能悄悄回落预设）。
  const contract = loadContract(base);
  const all = getProjects(base);
  if (args.project && !all.some((p) => p.key === args.project)) {
    throw new Error(unknownProjectMessage(args.project, base));
  }
  const wanted = args.project ? all.filter((p) => p.key === args.project) : all;
  const missing = [];
  const docIssues = [];
  const wantDoc = new Set(wanted.map((p) => p.key));

  for (const p of all) {
    if (!wantDoc.has(p.key)) continue;
    const dir = projectDir(base, p);
    if (!existsSync(dir)) continue; // Single-repo fallback: uncloned repos don't trigger doc dead-link false alarms
    for (const rel of [...new Set([...(p.docs ?? []), ...(p.techDocs ? [p.techDocs] : [])])]) {
      if (!rel) continue;
      const full = join(dir, rel);
      let issue = '';
      try {
        const st = statSync(full);
        if (st.isDirectory() && !hasValidChapterFiles(full)) {
          issue = `${p.key}: ${rel}（空目录或无有效章节）`;
        } else if (!st.isFile() && !st.isDirectory()) {
          issue = `${p.key}: ${rel}`;
        }
      } catch {
        issue = `${p.key}: ${rel}`;
      }
      if (!issue) continue;
      if (!docIssues.includes(issue)) docIssues.push(issue);
      if (docIssues.length >= 6) break;
    }
  }

  const projects = wanted.map((p) => {
    const dir = projectDir(base, p);
    const present = existsSync(dir);
    if (!present) missing.push(p.dir);
    return {
      key: p.key,
      title: p.title,
      dir,
      stack: p.stack,
      tfm: p.tfm ?? null,
      buildLine: buildLineFor(p, platform),
      build: p.build,
      publish: p.publish ?? null,
      run: p.run ?? null,
      apk: p.apk ?? null,
      specs: p.specs,
      docs: present ? docsForProject(base, p, false, '') : [],
      constraints: p.constraints,
      ...(p.ios
        ? {
            ios: {
              title: p.ios.title,
              bundleId: p.ios.bundleId,
              targets: p.ios.targets,
              versionLock: p.ios.versionLock,
              klibLine: `klib 门禁 ${p.build.cmd} ${p.ios.klibTasks.join(' ')}（Windows 也能跑，抓 iOS 侧 API 不存在）`,
              macLine:
                `链接 / 出包 / 模拟器自检仅 macOS：${iosPlan(p.ios, dir, platform).script.line}（设备 ${p.ios.device}，` +
                `截图落 ${p.ios.evidenceDir}）`,
              device: p.ios.device,
              evidenceDir: p.ios.evidenceDir,
              simGui: p.ios.simGui,
              javaHome: p.ios.javaHome,
              pitfalls: p.ios.pitfalls,
              docs: p.ios.docs,
            },
          }
        : {}),
      present,
      checkoutStatus: present ? 'checked_out' : 'not_checked_out',
      // 能力位（而不是项目名）决定渲染层给不给「界面改动先走 kirara_ui」这一行。
      uiLoop: Boolean(p.uiLoop),
    };
  });

  return {
    workspaceRoot: base,
    contractSource: contract.source,
    ...(contract.source === 'contract' ? { contractFile: contract.file } : {}),
    projects,
    safetyRules: getSafetyRules(base),
    workflow: [
      '1. interpret — 读画像 + kirara_docs 检索，确定涉及端与影响面',
      '2. route — kirara_start 定路线：docs（纯 md / 免构建）、small（构建成功即完成）、full（需实机验证）',
      '3. 若需要用户拍板：不要猜，用内置 ask_user_question 挂起提问',
      '4. develop — 按约束改代码；纯文档变更直接改 md',
      '5. build — kirara_build 构建验证；mode=docs 不构建，mode=small 构建成功即结束',
      ...(all.some((p) => p.uiLoop)
        ? [`5.5（仅 ${all.find((p) => p.uiLoop).key} 的界面改动）kirara_ui 实时视觉环：plan → shot → 看图改 → review；收敛后再 build`]
        : []),
      '6. verify — kirara_verify 产出分步测试清单；UI 改动必经截图复核（purpose=ui-design）',
      '7. docsync — kirara_docsync 判断并同步 docs/ 下的 md：新功能 / BUG 修复都要走',
      '8. summary — kirara_summary 汇总变更/构建/清单/已同步文档/遗留风险',
    ],
    missing,
    ...(docIssues.length ? { docIssues } : {}),
  };
}
