# 01 · kirara-dev 插件工具事实底稿

> ⚠️ **历史底稿，不要照抄。** 本文按 2026-11 的 `lib/impl.js`（5831 行，插件 0.3.0）写成，
> 行号与结构在那之后已经全部失效：重构（`7597a4c`）把实现拆进 `core/`（19 个模块），
> `lib/impl.js` 只剩 DSH 适配层；`kirara_route` 已并入 `kirara_start(detail="route")`；
> 0.5.0 又加了交接窗口硬门禁、open 前的冲突门禁与单一工作区根。
> 它保留作**追溯**（当时为什么这么判、哪些坑已经踩过）；现行事实以
> [`docs/architecture.md`](../../architecture.md)、[`docs/handoff.md`](../../handoff.md) 与代码为准。

口径：**唯一权威是代码**（`lib/impl.js`，5831 行；`lib/index.js` 只是自更新外壳）。README / docs 只作补充，冲突处见 §10。
下文的 `impl.js:NNN` 均指 `dsh-plugin-kirara-dev/lib/impl.js` 的行号。插件版本 0.3.0（`package.json:3`），发版印章 `lib/build-info.js:6`。

---

## 0 先纠四条口径（后面两份交付物最容易照抄错的地方）

1. **工具是 11 个，不是 14 个。** 名义集合 `NOMINAL_TOOLS`（impl.js:3330-3348）11 项；全文只有 11 处 `guard('<tool>', …)`（3371/3604/3725/3960/4086/4305/4587/4702/4949/5198/5483）；`scripts/cache-budget.mjs:166` 的 `EXPECTED` 也是 11 项；README:419 与 README:814 自述「十一个工具」。任务书里的「14 个」与代码不符，**不要沿用**。
2. **`lib/manifest.js` 不是工具 schema 清单。** 它只有 `digestFile / clientDigest / manifestDigest / describeApply / describeNotes`（manifest.js:24-70），用途是「自更新 apply 之后，浏览器半边是否被换掉、package.json 是否需重装」。**工具名 / description / parameters 全在 impl.js 的 `defineTool({...})` 里**（3367-5818）。描述里的「manifest.js 是最权威口径」是按文件名字面猜的，实际相反。
3. **工具小节注释编号跳号**：0 start、1 profile、2 docs、3 route、4 build、5 verify、6 summary、7 docsync、8 release_notes、9 release、**11** ui（缺 10，指 `impl.js:5476`）。这是注释序号，不影响注册顺序（注册顺序就是 `guard` 出现顺序，也即 `NOMINAL_TOOLS` 顺序）。
4. **`cordis.patch.yml:22` 写「buildLogTailLines 默认 60」，代码是 25**（impl.js:92-93）。以代码为准。同类过期说法：`docs/troubleshooting.md:190`「kirara_* 十个工具」、`docs/local-development.md:199`「10 个工具真派发」（都应是 11）。

---

## 1 横切机制（所有工具共用，先读这一节）

### 1.1 注册与「部分失败」
- `apply(ctx, config)`（3274）逐个 `guard(name, factory)` 注册：`defineTool` 会立即编译参数 schema 并校验视图形状，任一工具 DSL 写错**只记日志、不扩散**（3351-3365）。
- 收尾比对 `registered.length !== NOMINAL_TOOLS.length` 打 error（5820-5830），理由是工具集合一变，DSH 会记 `request/header` 新快照、开新 request series 并**原地改写系统提示节点**，整段前缀缓存作废（3323-3329）。
- 因此**工具名/description/parameters 必须是启动即固定的字面量**：不得含时间戳、路径、环境变量、探测结果（3341-3347、cache-budget.mjs:98-106 的 `VOLATILE_PATTERNS` 会红）。运行期只读探测结果只允许出现在 `execute()` 的返回值里。

### 1.2 根目录与配置
- `resolveRoot`：`config.workspaceRoot` → 环境变量 `DSH_WORKSPACE` → `process.cwd()`（436-442）；三端目录 = `root/<PROJECTS[].dir>`（444-446）。
- `Config`（89-164）默认值：`workspaceRoot ''`、`buildTimeoutMs 1200000`、`buildLogTailLines 25`、`buildLogLineChars 300`、`buildBudgetChars 5000`、`docsMaxHits 12`、`docsLineChars 200`、`docsBudgetChars 4000`、`textBudgetChars 2400`、`docsyncBudgetChars 2400`、`docsyncMaxTargets 4`、`releaseTimeoutMs 2400000`、`releaseBudgetChars 3000`、`releaseNotesMaxCommits 40`、`releaseNotesMaxFiles 25`、`releaseNotesBudgetChars 3200`、`releaseOutputDir ''`（空=桌面）、`uiLoopDir ''`（空=`<media>/iosApp/.tmp/ui-loop`）、`uiLoopBudgetChars 2600`、`uiLoopMaxShots 6`、`uiLoopTimeoutMs 120000`、`uiMcpServer/uiMcpCommand/uiMcpArgs ''`。
- 可选 MCP 托管：三个键都非空才 `ctx.inject(['mcpManager'], …)` 注册（3305-3321）；注册失败只 console.error，视觉环仍有 simctl/adb 兜底。
- 平台事实 `HOST_PLATFORM/IS_MAC/IS_WIN`（1461-1463）**只允许用于 execute 结果**，不得进描述（1458-1460）。

### 1.3 三道输出预算
`clampLine`（单行截断，469）、`budgetLines`（按字符预算取行，480）、`clampText`（整体截断并附说明，495）。所有 `render` 都过其中之一；`kirara_build` 还额外自造截断说明行（4264-4274）。

### 1.4 返回值铁律：可选键必须「条件展开」
宿主对返回值做 lossless JSON 快照，**任何自有可枚举键值为 `undefined` 会让整次调用被拒收**（`returned invalid output: value is not lossless JSON`）；也不能用 `null` 兜 schema 声明为 integer 的键。代码里三处显式条件展开：build 的 `artifact/screenshots/verdicts/macCommands`（4293-4297）、verify 的 `needScreenshots/screenshotReview`（4574-4580）、release 的 `logTail/artifact/sha256/checksumFile`（5466-5469）。**这是「按工具写行为」时最容易漏的一条。**
失败面总览：schema 校验失败 / 注册失败 ⇒ 该工具不存在（或调用被拒）；`execute` 抛异常 ⇒ 工具调用报错（本插件几乎不用抛，统一返回结构化 `ok:false` / `blocked` / `skipped` / `warnings`）。

---

## 2 十一个工具逐个事实

### 2.1 `kirara_start`（impl.js:3371-3601）
- **触发**：一句话需求的入口，做「解读 + 定路线」，不写业务代码。
- **入参**：`request`（必填，原样回显用于切标题）；`mode` ∈ `auto|docs|small|full`（默认 auto，见 §3）。
- **返回键**（schema 3403-3410 全必填）：`request / mode / modeWhy / reasons / targets / docsToRead / blocked / docsOnly / decisions / steps / nextAction`。
  - `targets[].key|title|dir|buildLine|apk`，media 额外有 `platforms:['android','ios'] / iosTargets / versionLock`（3482-3498）。
  - `docsToRead` 按端分组：`{project, dir, docs[]}`；纯文档模式改由 `pickDocTargets` 选出的**具体目标章**（3503-3515），否则每端取 `docsForProject(...).slice(0,4)`（3516-3524）。
  - `steps` 是字符串数组，随 mode/blocked/uiLoop/iosFocus/small 条件插入（3531-3567）。
- **硬门禁**：`request` 为空直接返回 `blocked:true` + 决策 `empty-request` + `nextAction:'STOP：先向用户追问具体需求。'`（3434-3457）。`blocked` 为真时 `nextAction` 是 `STOP：调用 ask_user_question 挂起，禁止先写代码。`（3589-3596）。
- **失败表现**：无异常路径；三端目录不存在不会在这里报（`targets` 仍给路径与命令）。

### 2.2 `kirara_profile`（3604-3722）
- **触发**：需要三端画像/构建命令/硬约束时；常被当成「本轮第一份事实」。
- **入参**：`project` 可选枚举 `desktop|api|media`（只回一端）。
- **返回键**（3620-3627）：`workspaceRoot / projects[] / safetyRules / workflow / missing`。
  - `projects[]`：`key,title,dir,stack,tfm,buildLine,build,publish,run,apk,specs,docs,constraints,present`（3662-3698）。
  - **条件键 `ios`**（仅 media，3677-3696）：`title,bundleId,targets,versionLock,klibLine,macLine,device,evidenceDir,simGui,javaHome,pitfalls,docs`。
  - `missing`：目录不存在的 `p.dir` 列表（3661）。
  - `workflow` 是 8（+1）条固定流程文本（3704-3716），第 5.5 条只属于 media 的界面改动。
- **硬门禁**：无。只做只读拼装。
- **失败表现**：目录缺失不报错，写进 `missing`；渲染体额外追加「缺失目录: …」（3649）。

### 2.3 `kirara_docs`（3725-3957）
- **触发**：替代整篇读 200 KB+ 文档；分章集先 map 再 section。
- **入参**：`mode` ∈ `search|map|section`（默认 search）；`keywords[]`（OR、大小写不敏感、CJK 子串可用）；`project`；`chapter`（如 `03`、`认证`、文件名，同时收窄 map/section）；`section`（`03.2`、锚点、标题子串，前导 `#` 会被剥掉，1420）；`file`（路径子串）；`maxHits`（默认 `docsMaxHits`=12，**上限 40**，3941）。
- **返回键**（3770-3777）：`mode / hits[] / scannedFiles / truncated` 恒有；`chapters[]` 仅 map；`section{...}` 仅 section；`warnings[]` 仅 map（有结构审计问题时）；`next` 仅在「无结果 / 无该节 / 有同名候选」时条件出现（3886、3897、3922、3934）。
  - `hits[]`（1335-1344）：`project,file,line,chapter,section[,anchor],text`（内部 `score` 出返回值前被剥掉，1358）。
  - `section`（3910-3920）：`project,file,path,chapter,num,title,anchor,line,endLine,body`；`body` 上限 `max(600, docsBudget-300)`（3902），超了置 `truncated:true`。
  - map 的 `chapters[]` 元素：`{project,rel,chapters[],changelog?,meta[],audit}`；`changelog` = `{num:'99',title:'变更记录',entries,volumes,latestVolume,latestEntry}`（1392-1403）；单篇文档以 `{project,rel,loose:true,sections,title}` 出现（1410-1413）。
- **硬门禁**：search 无 keywords 直接返回 `next:'search 模式需要 keywords；先用 mode=map…'`（3928-3936）。单节未命中返回候选 5 条（3897）。命中上限 2000 条后 `truncated`（1346-1354），每节最多 3 行同分（1323-1325）。
- **失败表现**：全部走「返回空 + next 文案」，不抛异常；坏 md 文件解析返回 null 被跳过（694-700）。

### 2.4 `kirara_route`（3960-4083）
- **触发**：只要路线不要完整开工信息（与 start 共用 `routeRequest`，2146）。
- **入参**：`request`（必填）、`mode`（**必填**枚举 `docs|small|full`，**没有 auto**，3972-3977）。
- **返回键**（3984-3990 全必填）：`mode / plan[] / targets[] / decisions[] / requiresDeviceVerification / nextStep`。
  - `targets[]`：`key,title,dir,buildLine,apk,constraints`，media 再加 `platforms:['android','ios']/iosTargets`（4017-4028）。与 start 的差别：route 多 `constraints`、**没有 `versionLock`**。
  - `requiresDeviceVerification = docsOnly ? false : (deviceRequired || !small)`（4073）。
- **硬门禁**：显式 `mode:'small'` 但请求本身需要实机 ⇒ 不算失败，但会在 `plan` 第 2 位插入一条 ⚠️ 提醒（4015、4064-4066）。
- **失败表现**：无异常；`decisions` 只要有一条 `blocking`，`nextStep` 就是 STOP 文案（4074-4076）。

### 2.5 `kirara_build`（4086-4302）
- **触发**：唯一的真实构建入口（跑在宿主子进程里，不受 pwsh 沙箱与工具超时限制，4091）。
- **入参**：`project` 必填枚举；`target` ∈ `auto|android|ios-klib|ios-framework|ios`，**仅 media 有意义**。
- **target 归一**（4156-4164）：非 media ⇒ 恒为 `android`；media 未传/auto ⇒ macOS 上 `ios`、其它平台 `android`；显式四值照用。
- **平台矩阵**（4183-4241）：
  - `ios-klib`：任何平台都跑 `gradlew :shared:compileKotlinIosArm64 :shared:compileKotlinIosSimulatorArm64`（只证明能编，不证明能链接/渲染）。
  - `ios-framework`：macOS 跑 link 任务；非 macOS 退化为 klib + `macCommands` 带上 link 的 mac 命令。
  - `ios`：macOS 跑 `bash iosApp/run-simulator.sh`，注入 `JAVA_HOME/KIRARA_DEVICE/KIRARA_OUT/KIRARA_IOS_SELFTEST=1/KIRARA_IOS_T4=1/KIRARA_IOS_T4_OVERLAY=0`（4198-4209）；非 macOS 退化为 klib + `macCommands`（cd 占位符 `cd <Kirara_Media 在 Mac 上的路径>`，4220）。
  - `android`：Windows 直接用 `gradlew.bat assembleDebug --console=plain`，非 Windows 用 `gradlew` 形式（4231-4233）。
- **返回键**（4114-4129）：`project / target / command / ok / timedOut / durationMs / errors[] / logTail` 恒有；`exitCode`、`artifact`、`screenshots`、`verdicts`、`macCommands`、`note` 条件出现（4293-4297）。
  - `ok = r.ok && !verdictFailed`——脚本自己打的 ❌ 也会把它变红（4255、4287）。
  - `artifact` 只在 media+android 且 apk 文件存在时出现（4246-4249）；`screenshots` 只在 media+macOS+target=ios 时从证据目录取 png/jpg（4251、2851-2861）。
- **硬门禁**：子项目目录不存在 ⇒ `ok:false` + `errors:['子项目目录不存在: …']`，不抛（4165-4176）。
- **失败表现**：超时 `timedOut:true`（render 显示 ⏱️）；日志三层限幅：逐行 300 字符 → 取尾 25 行 → 整体 5000 字符，且**开头必须有截断说明行**（4261-4274）。

### 2.6 `kirara_verify`（4305-4584）
- **触发**：产出「人手动执行」的分步验收清单；本插件不跑单元测试。
- **入参**：`summary`（必填，改动描述）、`project`（必填）、`mode`（必填 `docs|small|full`）、`purpose` ∈ `acceptance|ui-design`、`screenshots[]`（绝对路径）。
- **返回键**：`skipped / steps[] / reason / howToInstall / needScreenshots / screenshotReview`；schema 里只有 `skipped` 与 `steps` 必填（4349-4355），其余**条件展开**。
- **硬门禁/短路**：`mode=docs` ⇒ `skipped:true` + 原因「没有代码变更 ⇒ 不构建、不产出实机清单」（4378-4386）；`mode=small` ⇒ `skipped:true` + 「小功能免实机验证，仅需构建成功」（4387-4393）。
- **iosFocus 判定**（4401-4402）：summary 命中 `IOS_SIGNALS`，或「本机是 macOS 且没提 Android」。
- **uiWork 判定**（4405-4406）：`purpose==='ui-design'` 或 summary 命中 `UI_HINTS` / `INTERACTION_SIGNALS`。
  - uiWork 且 media：先读视觉环状态，未闭环就**多给一步**「先 `kirara_ui(action="status")` 看差什么」，期望写成 `closed=true（当前 N 张 / N 轮 / 未修 N 条）`（4411-4423）。
  - uiWork 但没传 `screenshots` ⇒ 返回 **`needScreenshots`** 文案，iOS 分支明确写「不要改成向用户要图，先 `kirara_ui({action:'shot'})` 再 `read_image`」（4555-4568）。
- **清单构成**：base 1 条 + 该端固定清单（desktop 6 条 / api 4 条 / media 分 iOS 6 条与 Android 5 条，4434-4482）；uiWork 再追加一条「改完重截、重跑本工具」的**循环收尾**（4488-4493）。`expected` 为占位对象的条目会被替换成「按本次改动补写具体期望」（4483-4486）。
- **screenshotReview**（4535-4552）：`{provider:'chatecnu', model:'ecnu-plus', purpose, task, screenshots[{path,exists}], instruction}`。协议文本按 purpose 二选一——`acceptance` 问「过没过」、`ui-design` 要求「改哪个控件 → 改成什么 + P0/P1/P2」，末尾都带「重截复核」尾巴（4519-4533）。插件**自己不调模型**（4504-4505）。
- **失败表现**：不抛；截图路径不存在只标 `exists:false`（4542-4545）。

### 2.7 `kirara_summary`（4587-4696）
- **触发**：一轮真改了代码的收尾；零变更轮次应跳过（4592）。
- **入参**：`feature/mode/changes` 必填；`docs/builds/risks` 可选。
- **返回键**：`markdown`（必填）、`deviceVerificationRequired`（必填，= `mode==='full'`，4691）。
- **核对点**：`docs` 为空且非 docs 模式时，正文直接写「⚠️ 未记录：先 `kirara_docsync`」（4676-4681）。
- **视觉环点名**（4639-4653）：仅当未 docs 且 `feature`/`changes` 命中 `UI_HINTS` 时才查环——0 张截图 ⇒ 遗留风险「本轮没有任何视觉环证据」；未闭环 ⇒ 「截图 N 张 / 迭代 N 轮 / 未修 N 条 —— 未修项清空之前不要写「已完成」」。
- **失败表现**：无异常；输出统一过 `textBudget`（4627）。

### 2.8 `kirara_docsync`（4702-4940）
- **触发**：代码改完、关轮之前必跑——文档漂移是静默的（4698-4701）。
- **入参**：`feature` 必填；`changes[]`（仓库相对路径，用来做 frontmatter.files 映射与端归属）；`kind` ∈ `auto|feature|fix|ui|docs|chore`；`project`。
- **kind 判定**（4788-4789 + 2538-2545）：显式且命中 `KIND_LABEL` 才采信，否则 `judgeChangeKind`：`isDocsOnlyText`→docs；`FIX_SIGNALS`→fix；`CHORE_SIGNALS∧¬FEATURE_SIGNALS`→chore；`UI_HINTS∨INTERACTION_SIGNALS`→ui；否则 feature。
- **端归属**（4792-4803）：`project` > changes 里的仓库目录 > `routeRequest(feature).keys`。
- **返回键**（4737-4746）：`required / kind / reason / targets[] / checklist[] / missing[] / nextAction` 恒有；`writingRules[]` 仅当目标含分章章或 99 时条件出现（4890-4898、4930）。
- `required = kind !== 'chore'`（4806）：chore 时不选目标，checklist 退化为「有更新记录就补一条」（4919）。
- `targets[]`（4813-4887）三种形态：
  - 分章章：`role:'module'|'appendix', chapter, chapterTitle, sections[], edit{...}, addFiles[], why`；
  - 变更记录：`role:'changelog', sections[], edit{mode:'append'|'prepend', line, entry, action}` + 分卷时 `changelogIndexRel`；
  - 单篇：`sections[]`（标题级建议，最多 3 条 + 「更新记录」兜底，2510-2535）。
  - `edit` 三态来自 `planChapterEdit`（1220-1259）：命中既有小节 ⇒ `mode:'existing'`；`kind==='fix'` 且没命中 ⇒ `mode:'chapter'`（**BUG 修复不新开以问题命名的小节**）；否则 `mode:'new'` 给 `## NN.M`、锚点、行号。
- **硬门禁**：无阻断，但 `missing` 会列出「规则指向但不存在的文档」（`端:相对路径`，最多回 3 条，4929）。
- **失败表现**：不抛；`reason` 里刻意避免出现 `undefined`（4785-4789 的注释说明过这个坑）。

### 2.9 `kirara_release_notes`（4949-5189）
- **触发**：发布第 0 步，取「上个版本 → HEAD」素材；README 里只允许出现新功能。
- **入参**：`project` 必填；`version`；`from`（tag 或 sha）；`bump` ∈ `none|patch|minor|major`（缺省用各端画像的 `release.bump`，5070-5071 → 5067-5070）。
- **基线优先级**（5096-5113）：显式 `from` → HEAD 祖先里版本号最大的 tag（`git tag --merged HEAD`，1668-1680）→ 首个提交（`fromKind:'root'`，并警告区间可能过大）。
- **返回键**（4982-5002 全必填）：`project/version/previousVersion/from/fromKind/to/commitCount/features/fixes/internal/ambiguous/counts/changedFiles/changedFileTotal/readme/docsToRead/instruction/warnings/nextAction`。
  - `counts` 是**真实条数**，列表本身按桶各限 40 条（5137-5140）；`changedFiles` 限 25（5174）。
  - `readme[]`：`{rel, exists, gate, headings, mentionsPrevious, mentionsVersion}`（2110-2133）。
  - `instruction` = `README_INSTRUCTION` 六条硬规则（2084-2092，第 2 条：**禁止**写 BUG 修复/内部整理/依赖升级/版本号递增）。
- **去重与分类**：按标题折叠（合并分支会把同一提交吐两遍，5123-5145）；`classifyCommit` 先认 conventional 前缀（`feat/fix/chore/docs/...`），再退关键词，最后 `ambiguous`（1756-1770）。
- **失败表现**：未知 project / 目录不存在 / 非 git 仓库 / `git log` 失败 / 无法确定 `from`，全部返回 `skeleton + warnings + nextAction`，不抛（5061-5119）。

### 2.10 `kirara_release`（5198-5474）
- **触发**：唯一有外部副作用的流程（跑真实发布脚本、搬桌面、打镜像标签，5192）。
- **入参**：`project` 必填；`version`；`bump`；`dryRun`；`force`；`outputDir`。
- **阻断项收集顺序**（5316-5386）：目录不存在 → 版本号无法确定 → 版本来源冲突 → 输出目录解析失败 → `preflight`（keystore 文件缺失 / `docker info` 不可用）→ README 门禁。
- **`blocked = blockers.length>0 || (!force && gate.length>0)`**（5386）；`force` **只**把 README 门禁降级成 `warnings`（「已被 force 跳过：…」5382-5384），**blockers 一条也不放过**；返回值里 `blockers` 仍会拼上 gate（5458）。
- **返回键**（5238-5257）：`project/version/previousVersion/bump/dryRun/blocked/blockers[]/warnings[]/steps[]/ok/errors[]/outputDir/notes/nextAction` 恒有；`logTail/artifact/sha256/checksumFile` 条件出现。
  - `steps[]`：`{id,title,command,status[,detail]}`，`status` ∈ `planned|ok|failed`（5397-5413）。
  - `artifact`：`{name,path,sizeBytes,sizeMB}`（5427），只统计真实存在且非 dryRun 的产物。
- **执行语义**：计划与真实执行**共用同一张步骤表**（`buildReleasePlan` 1840-2047，1831-1839 说明为什么）；dryRun 只打印 `planned`（5396-5398）；真实执行串行、遇非 ok 立即停（5401-5418），`nextAction` 明写「已完成的步骤会重做一遍」（5449）。
- **失败表现**：`ok:false` + `errors`（`extractErrors` 从日志挑，502-527）+ `logTail`（`tail` 25 行 → 逐行 300 → 整体 3000，5433-5441）。

### 2.11 `kirara_ui`（5483-5818）
详见 §5。入参 `action`（`plan|shot|review|status`，默认 plan）、`platform`（`auto|ios|android`，auto 时 macOS→ios 其它→android，5551）、`paths[]`（采纳已有截图，限 `uiLoopMaxShots`）、`note`、`issues[]`（限 24 条，5557）。返回键**全部必填**（5528-5539）：`action/platform/ok/text/loopDir/device/mcp[]/shots[]/iterations/shotCount/openIssues/closed`。

---

## 3 `mode = auto|docs|small|full` 的判定

### 3.1 纯文档变更 `docs`（唯一「短路」分支）
真值表（2216-2232）：`docsOnly = 文档对象 A ∧ (文档动作 B ∨ 文档结构词 C) ∧ (¬代码对象 D ∨ C)`（`isDocsOnlyText` 2247-2250）。
- A `DOC_TARGET`：文档/readme/`.md`/markdown/changelog/更新记录（2233）
- B `DOC_ACTION`：更新/同步/补充/补齐/编写/撰写/修订/整理/校对/完善/追加/翻译/归档（2234）
- C `DOC_STRUCTURE`：章节/段落/目录/条目/措辞/文案/标题/说明/描述/表格/示例/链接/错别字/排版/正文/注释（2236）
- D `DOC_CODE_OBJECT`：功能/页面/接口/端点/组件/按钮/逻辑/方法/函数/类/表结构/字段/索引/上传/下载/控件（2238）
- **刻意**不含「新增/修改/重构/实现」进 B（2228-2231）：代价不对称，宁可漏判（漏判只是多编译一次）。
命中即短路（2300-2322）：不产生破坏性/表结构/实机验证三类决策；端集合在**没有端信号**时退化为三端全看（2310）；`iosFocus` 也顺带算好（2319）。
显式 `mode=docs` 也走这条（`opts.docs`，2300）。

### 3.2 UI / 交互 ⇒ 不降级 `small`
`uiChange = uiByHints || uiBySignals || uiByInteraction`（2290-2293）——三类信号任一命中都算：
1. `UI_HINTS`（2192-2193）：界面/视觉/渲染/布局/样式/配色/颜色/主题/暗色/深色/亮色/夜间/外观/字体/图标/动画/过渡/交互/开关/弹窗/按钮/菜单/页面/设置页/首页/详情页/标签页/列表页/截图/xaml/theme/dark/light/appearance；
2. `ROUTE_SIGNALS[].ui` 命中（desktop 的「评论/首页/界面/xaml/托盘/任务栏」，media 的 `IOS_SIGNALS` 全词族，2167-2185）；
3. `INTERACTION_SIGNALS`（2200-2201）：@/提醒/通知/提及/评论/回复/点赞/收藏/分享/私信/聊天/消息/弹幕/关注/粉丝/好友/订阅/推送/收件箱/对话。
`uiChange` ⇒ `reasons` 里写明是哪一类命中（2324-2332），并追加**非阻塞**决策 `ui-verify`（2376-2383）。

### 3.3 `deviceRequired` 与最终 mode
- `deviceRequired = uiChange || keys.has('media')`（2371）。**注意：任何命中 media 端的请求都算需要实机**，哪怕只是 Android 重构——这条 README:40-47 没写（见 §10）。
- `iosFocus = keys.has('media') && IOS_SIGNALS.test(s)`（2374）。
- `kirara_start` 组装（3459-3477）：`auto` ⇒ `probe.docsOnly ? 'docs' : (blocked || probe.deviceRequired ? 'full' : 'small')`；显式 mode 原样采用。
  - `probe = routeRequest(request, {docs: args.mode==='docs'})`；`blocked = probe.decisions.some(d=>d.blocking)`（3462-3463）。
  - `small` 时用 `routeRequest(request,{small:true})` 重取一次决策，避免把实机问询算成噪声（3474-3475）。
  - **降级为 `small` 的充要条件**：非 docs ∧ 无阻塞决策 ∧ `uiChange=false` ∧ media 不在端集合。
- `modeWhy` 是给人看的判定理由，`auto` 且选了 small 时**必须**带上「自动判定可能漏判，显式传 mode=full 覆盖」的告示（3579-3581）。
- 显式 small 但请求需要实机（只可能通过 `kirara_route`，因为 start 的 auto 不会这么选）：`kirara_route` 插 ⚠️ 提醒（4015、4064-4066）。

### 3.4 决策清单（blocking 真假决定「必须挂起」）
| id | 触发 | blocking | 出现在 |
|---|---|---|---|
| `scope` | `DESTRUCTIVE_SIGNALS`（2204） | **true** | route/start |
| `schema` | `DB_ACTION ∧ DB_OBJECT`（2211/2213），并强塞 `api` 端（2350） | **true** | route/start |
| `ui-verify` | `uiChange ∧ ¬small` | false | 同左 |
| `ios-verify` | `¬small ∧ iosFocus` | false | 同左 |
| `device` | `¬small ∧ media ∧ ¬iosFocus` | false | 同左 |
| `empty-request` | start 收到空 request | **true** | start |

---

## 4 `PROJECTS` 三端画像（impl.js:170-411）

| 维度 | desktop | api | media（双端） |
|---|---|---|---|
| 目录 | `Kirara_Server_Studio` | `Kirara_Server-API` | `Kirara_Media` |
| 技术栈 | WinUI 3（Windows App SDK 2.3.1）+ C# 13 + .NET 10 + CommunityToolkit.Mvvm 8.4 + LiteDB；TFM `net10.0-windows10.0.19041.0`（175-176） | ASP.NET Core 10 + Aspire 13.2.4 + PostgreSQL 16/EF Core 10 + Redis + MinIO + SignalR（240） | KMP + CMP `:shared` + Koin；Android 壳 Compose+Hilt+OkHttp+Coil，iOS 壳 SwiftUI+WKWebView（304-305） |
| 构建命令 | `dotnet build Kirara_Server_Studio.slnx -c Debug -p:Platform=x64 --nologo`（183）——x64 是**必须**，否则 MSB1009（178-181） | `dotnet build Kirara_Server-API.Server/Kirara_Server-API.Server.csproj -c Debug --nologo`（248），只编 Server 是为快（242-246） | `gradlew.bat assembleDebug --console=plain`（308-309） |
| 运行 | 参见 verify 的「Unpackaged 启动」（4501） | `dotnet run --project Kirara_Server-API.AppHost`（250） | 装 debug apk |
| 产物 | `bin/installer/Kirara_Server_Studio_Setup_x64.exe`（230） | `kirara-api-<version>.tar`（284）+ `.sha256` | `app/build/outputs/apk/debug/app-debug.apk`（311）；release 包 `Kirara_Media_v<version>.apk`（394） |
| 验证方式 | 人肉清单（登录/首页三容器/主题/WebView2 残留进程）4436-4441 | 人肉清单（health、ApiResponse、401、升级脚本）4443-4448 | Android：真机 adb + 清单；iOS：macOS 上 `run-simulator.sh` 一条命令出「构建+装模拟器+截图+✅/❌」 |
| 发布口径 | `mode:'collect'`，跑 `tools/publish_all.ps1` 再补 `_v` 后缀搬桌面（223-232） | `mode:'docker-tar'`，多阶段 docker build（须同时打版本与 latest）→ save（281-291） | `mode:'script'`，跑 `tools/build_release.ps1 -Version … -OutputDir …`，脚本自己已产 `_v` + `.sha256`，插件只核验（388-398） |
| 版本来源 | **双源**：`installer/Kirara_Server_Setup.iss` 的 `MyAppVersion` + csproj `<Version>`，不一致即阻断（208-219） | 技术栈文档 §13.0 的 `kirara-api:X.Y.Z` 取最大（269-276） | `app/build.gradle.kts` 的 `versionName`（382-384） |
| bump 默认 | `none`（220-222） | `patch`（278-279） | `none`（385） |
| preflight | 无 | `docker info`（292） | `keystore.properties` 必须存在（401-407） |
| README 门禁对象 | `README.md` + `README.en.md`（233） | `[]`（该仓库无 README，295） | `README.md`（408） |

### 4.1 media 的 iOS 半边（`media.ios`，340-380）
- 目标只有 `iosArm64` + `iosSimulatorArm64`，**不要 iosX64**（343-344、330）。
- `klibTasks` = `:shared:compileKotlinIosArm64`、`:shared:compileKotlinIosSimulatorArm64`（347）——Windows 也能跑的最快门禁。
- `linkTasks` = `:shared:linkDebugFrameworkIosSimulatorArm64`、`:shared:linkDebugFrameworkIosArm64`（349）——只有 macOS 能跑。
- 自检脚本 `iosApp/run-simulator.sh`（351），设备 `iPhone 18 Pro`（352），截图落 `iosApp/.tmp/ios-evidence`（354），固定 4 张 `01-login.png / 02-logged-in.png / 03-wkwebview.png / 04-wkwebview-clean.png`（355）。
- `javaHome`（356）、`simGui`（本机无 Simulator.app，用 DeviceHub，358）。
- `pitfalls` 9 条（369-379）：Xcode Run Script 不读 `~/.zshrc` 要 export JAVA_HOME；`doInitKoinIos()` 前缀；无 Simulator.app；simctl 不能点击/打字；WKWebView setCookie 等回调再 load；路由钩子 documentStart + 只认最后一个事件；原生宿主页别拿状态对象当 LaunchedEffect key；NS_ENUM/distantPast 的 K/N 差异；HTTP 4xx/5xx 不走 didFailNavigation。
- `buildLineFor`（2780-2794）按宿主平台给出**两条不同命令行文本**：macOS 是 klib→link→脚本；Windows 是「Android 全量 | iOS: 只能编 klib」——把「这条命令能不能在这台机器跑」写进文本本身。

### 4.2 Android 侧的硬事实
包名 `com.akeno6388.kirara.media.debug`（2900）：`buildTypes.debug` 有 `applicationIdSuffix='.debug'`，装错变体的症状是「改了半天界面还是旧的」（2894-2899）。清理只许 `gradlew --stop`（328）。

---

## 5 `kirara_ui` 视觉环状态机

### 5.1 落点与状态文件
- 目录 `<media>/iosApp/.tmp/ui-loop`（2892、2915-2926）；仓库名大小写不敏感时自动找真实存在的那个（2918-2925）；配置 `uiLoopDir` 可覆盖。
- `state.json`（2929-2931）字段：`v, platform, startedAt, iterations, shots[], openIssues[], lastReviewAt`（2945-2953）。读坏/读不到都退化为空状态（2938-2944）；写失败吞异常（2957-2965）。
- 截图命名 `shot-NN.png`，编号由「目录里已有最大编号」与「状态里已有条数」取大者 +1（`nextShotIndex` 3252-3263、5703-5704），保证不覆盖旧证据。

### 5.2 四个 action
| action | 语义 | 是否碰设备 | `closed` 返回值 |
|---|---|---|---|
| `plan`（默认） | 发现 MCP + 探设备 + 把这一轮怎么转写成 5 步 | 探一次（只读命令） | 恒 `false`（5809） |
| `shot` | 抓一张（simctl/adb）或采纳 `paths[]` 进编号证据 | 是（无 paths 时） | 恒 `false`（5759） |
| `review` | 记一轮迭代；`issues` 非空=覆盖写入未修项，空数组=清空 | **否**（5640-5641 说明：设备掉线不该让记录失败） | `shots>0 && openIssues===0`（5638） |
| `status` | 只读汇总，供 verify/summary/人看 | 否 | 同闭环判据（5623） |

### 5.3 闭环判据（唯一真源）
`readUiLoopSummary`（2971-2985）：`closed = shots.length>0 && iterations>0 && openIssues.length===0`。
- **零截图不算闭环**（「没看过」不是「没问题」，5652-5656 会打印「还没有任何截图就宣告收敛」）。
- **未修项不清空不算闭环**（5642-5651 打印「这些条目没清空之前，本轮 UI 改动算「未收敛」」）。
- `status` 文案直接给「截图 N 张 / 迭代 N 轮 / 未修 P0-P1 N 条 → 已闭环 ✅ / 未闭环 ⚠️」（5614-5622）。
- 注意 `review` 自己是先 `iterations+1` 再算 `closed`（5629、5638），所以它的 `closed` 与 `readUiLoopSummary` 等价；而 `plan/shot` 一律 `closed:false`，不能拿它们的返回值当「已闭环」。

### 5.4 对 start / verify / summary 的硬约束
- `kirara_start`（3528-3550）：`uiLoop = uiChange && keys.includes('media')`——UI 内环**只对 media 成立**（desktop 走 Avalonia MCP 与人肉复核），且步骤里写明「先做，别等构建」。
- `kirara_route`（4041-4051）：同一条件，且在 UI 内环存在时把构建那步改写成「收敛后跑一次，作为验收而非迭代」。
- `kirara_verify`（4411-4423）：uiWork 且 media 时**先查环**，未闭环加一步「先 status 看差什么」。
- `kirara_summary`（4639-4653）：非 docs 且 feature/changes 命中 `UI_HINTS` 时查环，0 张或未闭环一律写进**遗留风险**。
- `kirara_profile`（3643-3645）：media 行的 `ui:` 提示改界面先走这个环。
- 描述级约束：`action=status` 明确写成「kirara_verify / kirara_summary 读的就是它」（5489）。

### 5.5 设备探测与 MCP 发现
- iOS：`xcrun simctl list devices -j`（3181-3205），失败给「装 Xcode / 装运行时」的具体建议；Android：`<adb> devices`（3208-3237），区分「没有设备」「有设备但 unauthorized」。
- 截图：iOS `xcrun simctl io <udid> screenshot <file>`（3242）；Android `adb -s <serial> exec-out screencap -p` 走**二进制写文件**（2993-3045、3246），因为按字符串解码会「拿到坏图且不报错」（2987-2991）。
- MCP 发现（3121-3161）：只认工具名前缀 `mcp__` 的命名空间，按名字挑 `screenshot/capture/snapshot`、`synthesize` → `tap|click|swipe` → `interaction|gesture`（driver 必须落在真正执行手势的那个上，3138-3144）、`ui_tree|hierarchy|describe_ui`、`preview`、`install/launch/run`；只有 build/log 的服务被剔除（3148-3149）。探测来源是 `ctx.tools.definitions()`（5565），读不到就按「没有 MCP」处理（5562-5568）。
- `RenderPreview` 只用于 iOS 的 SwiftUI 壳；`:shared` 的 Compose UI 仍要走 1–4 步（5769-5770、5798）。

### 5.6 八条设计轴（`UI_REVIEW_AXES`，2903-2912）
对齐与间距、字号与层级、对比度（深浅两档）、截断与溢出（长标题/0 条/99+/空态/加载态）、材质与描边（SoftGlass/KiraraChromeStyle）、触控热区 ≥44pt、状态完整性（禁用/选中/失败/网络错误）、两端一致（08.8/08.10）。`plan` 与 `shot` 的返回都会原样带上这 8 条（5609、5754、5803）。

---

## 6 分章文档层（`docs/` 目录）

### 6.1 发现规则（不写死目录名）
- 只从两处起扫：`<repo>/docs` 与 `<repo>/app/docs`，深度 2（888-891）；再叠加 `PROJECTS[].docs` 里登记的路径（892-906）。**其它目录不会被自动发现**——新增项目要在 `PROJECTS` 里登记。
- 一个目录里同时有 **≥2 个 `NN-标题.md`（1 ≤ NN < 90）** ⇒ 分章集，且**不再向下递归**（775-798、834-841）。
- 变更记录：文件名 NN 为 0 或 ≥90，或标题含「变更记录/更新记录/changelog」⇒ `changelog`（846、720-723）；`99-变更记录/` 这类**目录本身**当分章集会产出错误目标，被显式排除（784、826）。
- `docs/` 下不属于分章集的 `.md` ⇒ `loose` 单篇（877-885）；`_` 开头（`_写作规范.md` 等）不作为正文（880、1279-1281）。
- 索引缓存：`DOC_INDEX_CACHE` + `docFingerprint`（`abs:mtimeMs:size`）（585、1013-1024、1027-1038）。

### 6.2 解析出的结构（`parseDocFile`，694-772）
- frontmatter：极简 YAML，只认 `key: value`、行内 `[a, b]`、缩进 `- item`（599-641）；`bodyLine` 之后才算正文。
- 锚点：`<a id="x"></a>` / `name=` 形式（707）；`section.anchor` 取距离小节标题 ±3 行内最近的锚点（`anchorNear` 680-691）。
- 小节 = `##` 标题；编号从标题取 `NN.M`，兼容补位 `03.2a`（647-651）；`endLine` 到下一个 `##` 前一行或文件末（739）；`subheadings` 收集节内 `###`（741-743）。
- `isAppendix`：标题含 附录/清单总表/appendix（724）。
- 章号 `num` 优先取文件名，其次 H1 前缀；`chapterTitle` 去掉编号前缀（712-719）。

### 6.3 三种模式（`kirara_docs`）
- `map`（1361-1417）：章 + 节 + 锚点 + 行号；带 `changelog` 汇总（卷数/条数/最新条目）；带结构审计 `warnings`（最多 6 条，去重）；`chapter` 参数会收窄并把每节行号也打出来（3798-3803）。
- `search`（1301-1359）：跳过 frontmatter 行（1315）；每节最多 3 条（1323）；打分 = 命中词数×4 + 章名命中×12 + 节名命中×8 + `frontmatter.files` 命中×10 + 标题行×6 − changelog×3 − meta×5（1324-1334）；累计 2000 条后 `truncated`（1346-1354）；返回前按分数排序取 `maxHits`。
- `section`（1419-1448）：打分 100（号完全等）/95（锚点完全等）/90（`号 标题` 等）/80（标题等）/60+/55（包含）；未命中也给最多 5 个候选（3897、3922）。

### 6.4 结构审计（`auditChapterSet`，957-1011）
只报「会让下一轮 AI 读错/写错」的问题，收集上限 12、回传上限 8：`frontmatter`（缺）、`h1-number`（H1 未以章号开头）、`section-number`（编号开始后出现无编号 H2）、`duplicate-anchor`（同文件内重复）、`broken-link`（目标文件不存在）、`broken-anchor`（目标无该锚点）、`broken-related`（`related` 指向不存在的 md）。`meta` 文件跳过链接审计（985-987）。

### 6.5 `frontmatter.files` 选章（`selectChapterFiles`，1180-1217）
- `matchSourceFile` 打分（1067-1090）：完全等 50 / 结尾段等 45 / 同名基名 40 / 去扩展名同名 30 / **目录前缀只给 5**（避免 `app/` 让总览章永远第一）。
- 章得分 = `specific×3 + broad + token`，其中 `specific`=≥30 的匹配和（封顶 120）、`broad`=弱匹配和（封顶 30）（1092-1103、1191）。
- 排序先看 `specific` 再看 `token`；**第一张必选**，之后只收「有具体文件命中的，或标题/小节相关的」（1202-1211）；全落空退 `01` 章（1212-1215）。
- 纯文档变更会先按「本次直接改到的章」强插（score 999，2589-2605）。

### 6.6 插入计划（`kirara_docsync` 的 `edit`）
- 命中既有小节 ⇒ `mode:'existing'`：给 `section/num/title/anchor/line` 与「改「NN.M 标题」这一节（从第 L 行开始）」（1220-1232）。
- `kind==='fix'` 且未命中 ⇒ `mode:'chapter'`：**不新开以问题命名的小节**，在既有段落改写（1235-1245）。
- 其它 ⇒ `mode:'new'`：`num`=`nextSectionNumber`（本章最大 NN.M + 1，1136-1145），`anchor`=`suggestAnchor`（标题 slug，冲突加 `-2`，1147-1158），`line`=文件末行，文案给「在第 N 行后新增 `## NN.M 标题`，标题前一行加 `<a id="…"></a>`」（1246-1258）。
- `addFiles`：本次改到的源文件里，`frontmatter.files` 未覆盖（匹配分 <30）的最多 5 个（1261-1267）。

### 6.7 99 变更记录编号
- 分卷（`99-变更记录/NN-…卷.md`，由是否存在多卷或目录名判定，2624-2625）：`changelogNext` = 所有卷里 `^(\d{1,4})\s*[·.]` 的最大号 +1（2626-2634）；插入方式 `mode:'append'`、`## <next> · <feature>` 追加到 `lineCount` 行后（4819-4838），有索引文件还要在索引表补一行。
- 单卷（日期倒序）：`mode:'prepend'`、`## YYYY-MM-DD · <feature>` 插到「引言之后、最新条目之前」，行号 = 第一节行号 − 1（至少 1；无节时 2）（4840-4857、1160-1164）。
- 章号规则：`required` 时**始终**带上 99（2612-2651）；名额分配是「章在前、99 紧随第一张章」，再跨端轮转，避免 desktop 的「3 章 + 99」吃光 4 个名额（2708-2729）。

### 6.8 写作契约（`writingRules`，4890-4898，仅分章目标时返回）
`NN-标题.md` 取下一个空号、H1 用 `# NN 标题`、frontmatter 写 `module/level/files/related`；小节 `## NN.M`、标题前一行加锚点、跨文档链接只认显式锚点；新节骨架 `### 职责与边界 / 关键文件 / 主流程 / 设计决策 / 陷阱与约定 / 自测点`；正文只写稳定结论、「本轮」只进 99；`frontmatter.files` 补源文件、`related` 补关联章、新增 DI/清单项同步 14 附录。

---

## 7 发布链路

### 7.1 两段式
1. `kirara_release_notes` 出素材 + 核验 README（4949-5189）；
2. 写 README（`README_INSTRUCTION` 六条，2084-2092）——**只写新功能，BUG/修复一律不写**；
3. `kirara_release` 打包（5198-5474）。工具描述里写明「release 会拒绝在 README 还是上个版本时打包」（4953-4954、5203）。

### 7.2 README 门禁（`inspectReadme`，2110-2142）
五级判定，逐 `release.readme` 文件：
| gate | 条件 | 效果 |
|---|---|---|
| `ok` | 文本含本版本号，或 git 证据 `touched===true` | 过 |
| `stale` | 不含本版本号、但含**上一个**版本号（`previousVersion ≠ version`） | **硬拦** |
| `unchanged` | 被 git 跟踪但自分支基线以来一次没改过 | **硬拦** |
| `missing` | 画像列了但文件不存在 | **硬拦** |
| `unverifiable` | 既不写版本号、又没 git 证据（未跟踪/无 tag） | **只提醒**（5378-5380） |

- 证据采集 `collectReadmeEvidence`（2057-2074）：`tracked` = `git ls-files --error-unmatch`；`touched` = `git log --oneline --no-merges <base>..HEAD -- <rel>` 有无输出（1712-1722）。**缺键 ≠ 没改过**：拿不到证据就不写 `touched` 键，避免证据不足时误拦（2063-2066）。
- 为什么需要 `unchanged` 这一级：desktop/media 的 `bump` 是 `none`（版本号不变），只看版本号会**平凡通过**（2050-2056）。
- `force` 语义（5382-5386）：`force:true` 只把 gate 降级为 warning（「已被 force 跳过：…」），**不解除 blockers**；`blocked` 与返回值 `blockers` 都按这个口径（5458）。

### 7.3 三种 `package.mode`
- `docker-tar`（api，1848-1906）：可选 `precheck`（Release 编译）→ `docker build -t image:version -t image:latest .` → `docker save … -o <out>` → 校验 `docker save` 退出 0 但文件不存在的情况（1892）→ 写 `.sha256`。
- `collect`（desktop，1929-1957）：在 `from.dir` 里按 `from.re` 取 **mtime 最新**的一个文件 → 复制成 `outName`（`…_v{version}.exe`）→ 写 `.sha256`。
- `script`（media，1959-2046）：跑脚本 → **核验**规范名是否存在 → 不存在时用「计划期拍的 mtime 快照」找本次新增/被覆盖的候选，**唯一才改名**（多个候选直接 failed，不猜，1993-2000），`.sha256` 同名一起改；脚本没留校验码就补写（2010-2020）；改名后**重写校验文件正文里的文件名**，否则 `sha256sum -c` 永远验不过（2021-2032）；最后比对声明值与实测值（2033-2036）。

### 7.4 版本号解析（`readProjectVersion`，1627-1663）
按各端 `release.versionFrom` 的 `{label,file,re[,pick]}` 扫描；`pick:'max'` 只 api 用（文档里散落的 docker tag 取最大）；多个来源给值且互不相同 ⇒ `conflict:true` ⇒ **发布阻断**（5331-5335）、`release_notes` 只警告（5072-5078）。`bumpVersion` 支持 `none/patch/minor/major`（`BUMP_KINDS` 2077）。

### 7.5 产物命名与校验码
- `_v<version>` 是 desktop（`Kirara_Server_Studio_Setup_x64_v{version}.exe`，231）与 media（`Kirara_Media_v{version}.apk`，394）的规范；**api 的 tar 是 `kirara-api-{version}.tar`（284），没有 `_v`**——README:35「产物统一按 `_v<版本>` 命名」对 api 不成立。
- 校验文件格式：`<64位hash> *<文件名>\n`，UTF-8 **无 BOM**（`sha256sum` 兼容；带 BOM 会让 `sha256sum -c` 失败，1774-1782、1901、1952、2012、2024）。流式 SHA256（1789 起）。
- 输出目录：`outputDir` 参数 > 配置 `releaseOutputDir` > **Shell 文件夹 API 解析的桌面**（`[Environment]::GetFolderPath('Desktop')`，失败退 `~Desktop`、`~/OneDrive/Desktop`、`~/OneDrive/桌面`）（5338-5340、1806-1828）。

---

## 8 安全约束（`SAFETY_RULES` 原文，impl.js:414-420）

1. 「禁止按进程名批量杀 `dotnet.exe` —— VS Code C# Dev Kit 依赖它（CPS 宿主 + MSBuild 节点），误杀会导致语言服务反复重建 / VS Code 内存飙升」
2. 「禁止运行 `dotnet build-server shutdown` —— 会关闭 VS Code 复用的 MSBuild 节点，触发 C# 扩展全项目重载」
3. 「正确做法：只停止自己启动的进程（端口→PID→进程树），或直接 kill 对应终端会话」
4. 「`gradlew --stop` 只影响 Gradle，安全」
5. 「构建/测试完成后清理后台进程」

- 出口：`kirara_profile` 的 `safetyRules` 每次都原样回传（3703）；`kirara_summary` **刻意不再逐轮重放**这两行（4686-4688），避免重复占上下文。
- 注意：任务书里提到的「禁止占端口 / 真机卸载」**不在** `SAFETY_RULES` 里；代码里也没有对应的检查。别把口述当代码事实写进交付物。
- 另外两条与安全相关的实现事实：清理只允许 `gradlew --stop`（328，media 约束）；非 macOS 上 `target=ios*` 一律退化为 klib 而不尝试 Mac 工具链（4186-4229），避免在 Windows 上 ENOENT。

---

## 9 输出预算与基线

### 9.1 为什么必须压（前缀缓存契约，impl.js:34-53）
DSH 把 `request/header`（config + tools 快照）记进会话；工具集合或系统提示一变，`dsh-agent-loop` 开**新 request series**，`SystemPromptProjection.project()` 在 startsSeries 时**原地改写系统节点 0** ⇒ 整段历史前缀缓存作废。上下文越大越早触发 compaction，而 compaction 同样改写历史头部 ⇒ 又一次整段作废。
实测：单次 `kirara_docs` 曾返回 12.9–15.1 KB、`kirara_build` 曾 16.8 KB；69 万 token 对话上，一次 compaction 让下一条请求 `cacheRead` 从约 67 万掉到约 8.5 千（约 67 万 token 重算）（49-53、464-466、597-600）。

### 9.2 回归基线（`scripts/cache-budget.mjs`）
- `BUDGET.toolSchemaBytes = 12000`（第 58 行），实测 11 个工具 canonical schema 合计 **11553 字节**；历史：7 工具 5061 → 8 工具 6496 → 10 工具 9061 → 10 工具 10156 → 11 工具 11553（第 35-54 行、README:607）。
- 单工具 render 上限：docs 4400、build 5600、start 1400、verify 2200、verify-iOS 2100、ui 2800、docsync 2500、release 3400、release_notes 3600、narrativeHardCap 2400、releaseHardCap 3000、releaseNotesHardCap 3200（60-94）。
- `VOLATILE_PATTERNS`（98-106）：日期字面量、时刻字面量、UUID、epoch 毫秒、`now/Date.now`、绝对盘符路径、`DSH_WORKSPACE/process.env`——**出现即红**，因为它们会让 description 随机器/时间变化，进而毁掉前缀缓存。
- `EXPECTED` 工具名集合 11 项（166），不一致即判「DSH 会开新 request series」（169-174）；两次独立加载的 canonical 快照必须逐字节相等（176-183）。

### 9.3 具体截断策略
- build：逐行 300 字符 → 尾 25 行 → 整体 5000，且**开头必须自报截断**（4261-4274）。
- docs：每行 200 字符、默认 12 条命中、整体 4000，超限要告诉模型「怎么收窄」（3851-3867）。
- section：正文上限 `max(600, docsBudget-300)`（3902）。
- verify/summary/route/profile/start：整体 2400（`clampText`，3430、3650、4002、4364、4627）。
- release：整体 3000；release_notes：3200。

---

## 10 冲突与易错清单（写交付物前逐条过一遍）

| # | 说法 | 实际（代码为准） | 证据 |
|---|---|---|---|
| 1 | 14 个工具 | **11 个** | impl.js:3330-3348、cache-budget.mjs:166、README:419 |
| 2 | `lib/manifest.js` 是工具 schema/description 的权威 | 它是自更新摘要判定；schema 在 impl.js | manifest.js:1-13、44-70 |
| 3 | `buildLogTailLines` 默认 60 | **25** | impl.js:92-93 vs cordis.patch.yml:22 |
| 4 | `kirara_* 十个工具` | 11 个 | troubleshooting.md:190、local-development.md:199 |
| 5 | auto 只在「界面/交互或破坏性」时 full | 还有一条：**命中 media 端即 full**（`deviceRequired = uiChange \|\| keys.has('media')`） | impl.js:2371；README:40-47 未写 |
| 6 | 发布产物统一 `_v<版本>` | api 是 `kirara-api-{version}.tar`，无 `_v` | impl.js:284 vs README:35 |
| 7 | `kirara_route` 的 mode 也有 auto | **必填且只有 docs/small/full**，没有 auto | impl.js:3972-3977 |
| 8 | 三端都有 README 门禁 | api 的 `release.readme` 是空数组 ⇒ 该端跳过此步 | impl.js:293-295、5153-5154 |
| 9 | `force` 能跳过所有前置条件 | 只跳过 README gate，版本冲突/keystore/Docker 一律照拦 | impl.js:5382-5386、5458 |
| 10 | 「闭环」只看有没有截图 | 是 `shots>0 ∧ iterations>0 ∧ openIssues=0` 三者同时 | impl.js:2983 |
| 11 | `kirara_ui` 也能验 desktop | 只服务 media（iOS/Android）；desktop 走 Avalonia MCP 与人肉复核 | impl.js:3528-3530、5487 |
| 12 | 文档层会扫全仓库 | 只扫 `docs/`、`app/docs/`（深度 2）+ `PROJECTS[].docs` 登记项 | impl.js:888-906 |
| 13 | BUG 修复也该新增小节 | 明确不新增：`kind=fix` 走 `mode:'chapter'` 改写既有段落 | impl.js:1235-1245 |
| 14 | chore 也要改正文文档 | `required = kind !== 'chore'`，chore 只需在更新记录留一条 | impl.js:4806、4919 |
| 15 | 可选返回值可以写 `undefined` / `null` | 会整次被拒收（lossless JSON）；必须条件展开 | impl.js:4275-4282、4570-4573 |
