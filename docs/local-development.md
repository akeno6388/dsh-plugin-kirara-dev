# 本地开发

面向插件本体的开发。只想装上用的话看 [README](../README.md) 就够了。

DSH 的 desktop profile 由 Electron 独占，`dsh --profile desktop` 会被拒绝，所以迭代时用 `scripts/`
下的自检夹具，把反馈环从「重启 DSH」缩到秒级。

## 挂载到 profile

插件以 **profile bundle** 形式挂载。DSH 的组合顺序是：
`package.json` 的 `dsh.profile.bundles`（按序）→ 用户 `cordis.patch.yml` → `--patch` 覆盖层。

### 1. 让 profile 依赖本插件

编辑 `$DSH_HOME/profiles/desktop/package.json`：

```json
{
  "name": "dsh-profile-desktop",
  "private": true,
  "dependencies": {
    "@kirara/dsh-plugin-kirara-dev": "file:<工作区根>/dsh-plugin-kirara-dev"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@kirara/dsh-plugin-kirara-dev"
      ]
    }
  }
}
```

`dependencies` 与 `bundles` 是两件事：前者只负责把文件物化到 `node_modules`，后者才决定
「启动时加载哪些插件」。只写 `dependencies` 不写 `bundles`，插件会静默不生效。

`file:` 会被 pnpm 物化进 `profiles/desktop/node_modules/@kirara/…`，改完源码必须重新部署，
否则 DSH 跑的仍是旧副本。

### ⚠️ 同一文件系统上 pnpm 用的是硬链接，不是拷贝（2026-12-23 实测）

`file:` 指向目录时，pnpm 把源码树里的文件**硬链接**进 profile —— 部署副本与源码树**共享 inode**。
两条后果：

- **就地改写源码会立刻改掉部署副本**（保留 inode 的写，如脚本里 `open(path, 'w')`）；新文件不会出现在副本里，
  被原子替换（写临时文件再 rename）的文件也不会。于是「源码树是新版本、部署副本是旧版本」的混合状态会自己长出来 ——
  副本里只要有一个模块 `import` 了副本中不存在的新文件，插件就整体加载失败。
- **`deploy.mjs --check` 的第 3 项对硬链接的文件恒为一致**（同一个 inode，内容不可能不同）。
  它只能发现「副本里缺失的新文件」和「被原子替换过、已经脱离硬链接的文件」，发现不了已经漏进去的改动。

要拿到真正独立的快照：部署后把副本里的文件逐个换成独立 inode（写临时文件再 rename），再跑 `--check`。
部署脚本目前不做这一步（待办）。

想避免拷贝，可以把规格改成 `link:<工作区根>/dsh-plugin-kirara-dev`：
pnpm 会建符号链接，`app-boot` 的 `linkedProfileRoots()` 专门识别这种形态（`link:` 不复制，
永远指向源码）。代价是每次启动都从源码目录加载，换之前先跑 `node scripts/mount-check.mjs`。

上面这段 JSON 也可以交给脚本幂等完成（依赖条目得先手加）：

```powershell
node scripts/deploy.mjs --enable    # 追加到 bundles 末尾
node scripts/deploy.mjs --disable   # 临时摘除（隔离插件排查时不必手改 JSON）
```

### 2. 物化 profile 依赖树

`profiles/desktop` 是 pnpm workspace（`nodeLinker: hoisted`），需要让 pnpm 把 bundle 铺到
`profiles/desktop/node_modules`。DSH 自带 pnpm（系统 PATH 上没有），用 Node 跑它即可 —— 把第一段换成本机 DSH 的安装目录：

```powershell
node "<DSH 安装目录>\resources\runtime\pnpm\bin\pnpm.cjs" `
  install --dir "$env:USERPROFILE\.dsh\profiles\desktop" --no-frozen-lockfile
```

更省事的做法是直接跑仓库里的部署脚本，它会先清空 `node_modules`、再重装、然后校验不变量
（`file:` 安装是拷贝，pnpm 不会主动重建被改动过的副本 —— 实测「Already up to date」会骗过你）：

```powershell
node scripts/deploy.mjs           # 重新部署 + 校验
node scripts/deploy.mjs --check   # 只校验，不写入
```

pnpm 会报 `Issues with peer dependencies found` —— 这是**预期**的，宿主包不该被装进 profile。

可用环境变量覆盖：`DSH_HOME`（默认按 `resolveDshHome()` 探测：`EduWork-ECNU` 安装根下的
`data\eduwork-chatecnu-electron\dsh` → `%APPDATA%\eduwork-chatecnu-electron\dsh` → `~/.dsh`）、
`DSH_PROFILE_DIR`（profile 的绝对目录，DSH 会话里自动给出）、`DSH_PROFILE`（默认 `desktop`）、
`DSH_PNPM`（pnpm.cjs 绝对路径）。

#### `DSH_PROFILE` 与真实目录名不一致（已自动兜底）

`DSH_PROFILE` 的默认值是 `desktop`，但**实际目录名不一定叫这个** —— 新版 DSH 的 profile 目录会带后缀，
本机是 `desktop-017`。以前指错目录时脚本不会报「目录不存在」，而是对着那个空目录跑完一整套校验，
输出一堆「缺失 / 未登记 / package.json 缺失」—— 全是**假警报**。

现在 `resolvePaths()` 按三步定目录，前一步不成立才看下一步：

1. `DSH_PROFILE_DIR`（DSH 会话里由宿主给出，最准，桌面包就是靠它把 `desktop` 指到 `desktop-017`）；
2. `DSH_PROFILE` 同名目录**真的存在**；
3. 按 `desktop*` 前缀在 `profiles/` 下发现（`desktop` 不存在才不会命中空壳）。

`--check` 与部署走同一套解析，输出里会回显最终使用的 `profileDir`，对不上就是解析没命中，不是 Profile 坏了。

```powershell
$env:DSH_HOME\profiles | Get-ChildItem -Directory | Select-Object -ExpandProperty Name   # 查真实 profile 名
```

#### pnpm 的查找顺序

`findPnpm()` 依次看：`DSH_PNPM` → macOS 的 `/Applications/EduWork-ECNU.app/...` →
**`DSH_INSTALL_DIR`（运行中的 DSH 安装目录）** → `<安装根>\resources\runtime\pnpm\bin\pnpm.cjs` 与
`<安装根>\resources\product\<槽位>\node_modules\pnpm\bin\pnpm.cjs`（安装根 = `~\EduWork-ECNU` 与
`%LOCALAPPDATA%\Programs\EduWork-ECNU`，槽位名动态枚举）→ 最后才在 `%LOCALAPPDATA%`、`%LOCALAPPDATA%\Programs`、
`C:\Program Files` 里按 `deepseek|dsh` 匹配目录再拼 `resources\runtime\pnpm\bin\pnpm.cjs`。

从源码目录跑的 DSH（例如本机的 `…\EduWork-ECNU\resources\product\d\`）现在能自动命中；
只有装在非常规位置时才需要显式指定：

```powershell
$env:DSH_PNPM = '<DSH 安装目录>\node_modules\pnpm\bin\pnpm.cjs'
```

#### ⚠️ `#main` 会走 SSH，GitHub 443 还会抖

依赖写成 commit SHA 时 pnpm 不需要解析 ref，直接下 codeload 压缩包；写成分支名（`#main`）时 pnpm 会先
`git ls-remote`，而且会把地址规范化成 `git+ssh://git@github.com/…` —— 没配 SSH key 直接
`Host key verification failed`。要在本机跟 `main`，先加这两条 git 配置（详见
[README](../README.md) 安装一节的《跟 `main`：先掰掉 ssh》）：

```powershell
git config --global --add 'url.https://github.com/.insteadOf' 'git+ssh://git@github.com/'
git config --global --add 'url.https://github.com/.insteadOf' 'ssh://git@github.com/'
```

另外 GitHub 的 443 时通时断：实测**同一条** `git ls-remote` 2 秒通、21 秒超时都出现过。
`deploy.mjs` 失败不一定是你配置错了，重试一次；连续失败再排查。

### 3. 生效

```
node scripts\deploy.mjs --enable   # 1) 挂进 bundles（已挂则无操作）
node scripts\deploy.mjs            # 2) 重新部署最新源码 + 校验不变量
node scripts\mount-check.mjs       # 3) 挂载路径检查（内部串 contract-test）
node scripts\host-dispatch.mjs --host <宿主 node_modules>   # 4) 真宿主派发一遍
# 5) 完全退出 DSH 再重新启动 —— 然后在「新会话」里验收
```

**必须开新会话**：旧会话的历史消息里已经录下了修复前的失败工具调用，以及那份残缺的工具名快照，
旧记录无法修复，只会在新会话里干净地重建。

## 自检夹具

按「抓哪一类失败面」分工，五条主力 + 若干专项：

| 脚本 | 覆盖的失败面 | 是否走宿主真实代码 |
| --- | --- | --- |
| `selftest.mjs` | 工具**业务逻辑**：注册 + 逐个执行（含一次真实 `dotnet build`）、`mode=docs` 判定的三类反例、`needScreenshots` 兜底、`kirara_docsync` 的变化定性、发布链路（三端 `release_notes` + `dryRun` 计划 + 一个**合成 git 仓库**钉住提交分类与去重规则）、实时视觉环的闭环判据与接线（未闭环时 start/verify/summary 是否点名、配了 `uiMcp*` 才注册 MCP） | ✗ 假 `ctx.tools` |
| `deploy.mjs` | **部署形态**：profile 副本 == 源码、profile 里无宿主包副本 | ✗ 只做文件/清单断言 |
| `mount-check.mjs` | **解析归层**：复现 `routeScoped` 的两锚点判定 + 清单形态 | ✗ 模拟判定 |
| `contract-test.mjs` | **真实调度链路**：真 `cordis.Context` + 真 `ToolRuntime`，逐个 `prepare()`。⚠️ **本机宿主上已整段失效** —— 它查的 `TOOL_RUNTIME_SCHEDULER` 从 0.2.2-rc.1 起不再导出，见 [事故六](troubleshooting.md) | ✓ 全真（但取执行器的方式过期） |
| `host-dispatch.mjs` | **真宿主派发**（顶 `contract-test` 的位置）：真 `Context` + `ToolsService` + `@deepseek-ai/dsh-tool-executor-native`，把 11 个工具挨个派发，含 iOS 分支（`target=ios` 的 `macCommands`、media 的 iOS 验证清单、`profile` 的 `ios` 块）与分章文档的 `map` / `section` / 章节插入计划分支，`kirara_start` 的 `detail=full` / `detail=route` 两条返回形状，`kirara_handoff` 的 open / close 两条路（`handoffDir` 指到临时目录，不写真实工作区），以及 `kirara_ui` 的 plan/status/review 三个分支 | ✓ 全真（**现行** API） |
| `doc-layer-test.mjs` | **分章文档层**：临时工作区造「单卷 99」与「多卷 99」两种形态，断言发现规则、map/search/section、frontmatter.files 选章、既有/新增小节、BUG 修复不新开小节、历史编号 +1、00 索引提示、结构审计 | ✗ 假 `ctx.tools` |
| `handoff-test.mjs` | **外部交接**：临时工作区造一个「够真」的 `Kirara_Media`，断言 brief 九节齐全且都有正文、含**本机平台**的构建命令与 `SAFETY_RULES`、`inline` 两条返回预算、回执的两种形态（裸 JSON / ```json 围栏）、缺必填项拒收且不写 `report.json`、缺失截图点名、`runId` 路径穿越被拒、连续 `open` 不覆盖；0.5.0 起再加：三道门禁（交接窗口 / 需求原文冲突 / 工作区根不一致）、截图逐字节重复、`build=skipped` 却复跑通过、`blocked` 缺 `blockedBy`、`latest.json` 增补字段、显式 mode 的判定依据 | ✗ 假 `ctx.tools` |
| `cache-budget.mjs` | **前缀缓存预算**：工具目录逐字节稳定 + 描述无易变内容 + 每个工具的返回值不超预算 + `kirara_ui` 的环语义（采纳截图编号、未修项不算闭环、零截图不算闭环） | ✗ 假 `ctx.tools`（含一次假 `gradlew` / `gradlew.bat` 真派发） |
| `tests/*.test.mjs`（`npm test`） | **单测**：交接窗口硬门禁（布窗 / 越界拒绝 / `force` / 多 agent 隔离 / 落盘 / TTL）、方案 A 状态机、MCP server 与无头委派、工作区根解析与平台矩阵、setup CLI（含 `--doctor`）、`devloop.yml` 合同（临时工作区 + 两个虚构项目零代码改动跑通 profile / start / docs / docsync / verify / build / release，输出里不出现内置预设的字面量；合同不合法按「文件名 + 逐条原因」报错；没有合同时回落预设；样例文件与预设逐字段一致）、`core/yaml-lite.js`（支持的子集、带行号的报错、emitter 往返） | ✗ 假 `ctx` / 沙箱 |
| `npm run fixtures` | 串起全部**无宿主依赖**的夹具：`npm test` + `handoff-test` + `doc-layer-test` + `cache-budget` + `check-kernel-parity` | ✗ |
| `contract-test.mjs` 的 §6.5 | **可选键边界**：`artifact` / `screenshotReview` / `needScreenshots` 三类条件展开键，以及 `mode=docs` 的短路分支 | ✓ 全真 |
| `contract-test.mjs` 的 §6.7 | **发布链路端到端**：临时仓库 + 假发布脚本，但真找产物、真改名、真搬目录、真算 SHA256、真写 `.sha256`；以及 README 门禁的拦下 / `force` 放行 / 提交后自动放行三段行为 | ✓ 全真 |

```powershell
node scripts\deploy.mjs          # 部署最新源码到 profile + 校验不变量
node scripts\selftest.mjs        # 工具级自检
node scripts\doc-layer-test.mjs  # 分章文档层回归（发现 / map / search / section / 选章 / 插入计划 / 审计）
node scripts\handoff-test.mjs    # 外部交接回归（brief 九节 / 预算 / 回执校验 / 路径穿越）
node scripts\host-dispatch.mjs --host <宿主 node_modules>   # 真宿主派发（含 iOS、detail=route 与 handoff）
node scripts\mount-check.mjs     # 挂载路径检查（内部会串 contract-test.mjs）
node scripts\contract-test.mjs   # 真实契约测试（本机宿主上已失效，见事故六）
node scripts\cache-budget.mjs    # 前缀缓存预算回归（改 description / 输出预算后必跑）
npm test                      # 单测（交接窗口 / 方案 A / MCP / 工作区根 / setup CLI）
npm run fixtures              # 上面这些无宿主依赖的夹具一次跑完（含内核一致性）
```

### 为什么要有 `cache-budget.mjs`

这个插件对 DSH 前缀缓存的全部影响面只有两处，而且都能被机器检查：工具目录必须逐字节固定
（否则 DSH 开新 request series 并原地改写系统提示节点，整段前缀作废），以及每个工具的返回值
必须有硬预算（否则上下文更快触到压缩阈值，而 compaction 同样作废整段前缀）。机制细节见
[README「前缀缓存与上下文预算」](../README.md#前缀缓存与上下文预算为什么输出压得这么小)。

夹具里写死的预算常量是**回归基线**：改了插件默认值就得显式改它，否则夹具会拦下来。
当前基线（`cache-budget.mjs` 的 `BUDGET`）：

| 常量 | 值 | 实测 | 说明 |
| --- | --- | --- | --- |
| `toolSchemaBytes` | 12000 | 11952（11 个工具） | 8 个工具时 6496；`kirara_release` + `kirara_release_notes` 带来 +2565；media 双端 +402；2026-11 分章文档层 +903；同月实时视觉环 `kirara_ui` +1397；交接那一轮 −620（删 `kirara_route`）+133（`kirara_start` 的 `detail`）+889（`kirara_handoff`），实测到 11988；2026-12-22 收口 −308（压缩 `kirara_handoff` / `kirara_release` / `kirara_docs` 的描述）+105（`kirara_summary` 的 `openIssues`），实测 11785；2026-12-23 声明层 +167（`project` / `target` 去掉枚举后改用说明文字：`kirara_profile` +106、`kirara_build` +57、`kirara_verify` +36、`kirara_ui` +24、`kirara_docsync` +9、`kirara_docs` +1、`kirara_summary` −18、`kirara_release_notes` −17、`kirara_release` −31）。**余量 48 字节** —— 想再往 description 里加字，先确认值不值一次前缀抖动，并且同一轮里删掉等量字数（别抬基线） |
| `docsRenderChars` | 4400 | 3869（search）/ 3817（section）/ 1645（map） | 宽泛关键词 + `maxHits=40`；section 的正文上限是 `docsBudgetChars − 300` |
| `buildRenderChars` | 5600 | 5197 | 200 行 × 400 字符的假构建日志 |
| `startRenderChars` | 1400 | 1302 | 长需求 + `auto`（含 UI + 文档同步两条额外步骤）。iOS 那条步骤只在命中 `IOS_SIGNALS` 时出现，本用例不计入 |
| `verifyRenderChars` | 2200 | 2121 | `purpose=ui-design` + 截图，协议最长（2026-11 加「视觉环未闭环」那一步后抬高，协议被截断即失效） |
| `verifyIosRenderChars` | 2100 | 2045 | media 的 **iOS** 清单（模拟器自检 + DeviceHub 两步比 Android 多）；这条路径在 Windows 上也能被夹具走到（summary 里带 iOS 词即可），因为 `screenshotReview.instruction` 是要被原样执行的提示词，被截断即失效 |
| `docsyncRenderChars` | 2500 | 1827 | 三端混合、4 篇目标（含分章插入计划与写法规则） |
| `uiRenderChars` | 2800 | 1290（plan）/ 602（review） | `uiLoopBudgetChars=2600` + 截断提示；plan 是最长分支（设备 + MCP 行 + 5 步 + 8 条设计轴） |
| `narrativeHardCap` | 2400 | 2444（含截断说明） | `textBudgetChars` 默认值；原 1600，因为 UI 设计复核协议被截断即失效 |
| `releaseNotesRenderChars` | 3600 | 2590 | `releaseNotesBudgetChars`（3200）+ 头部；取后端仓库这个最大区间 |
| `releaseRenderChars` | 3400 | 251 | `releaseBudgetChars`（3000）+ 头部；`dryRun` 计划 |
| `releaseNotesHardCap` / `releaseHardCap` | 3200 / 3000 | 3244 / 3044 | 这两个是有意做得比 `narrativeHardCap` 宽的：产出是提交清单与步骤表，压到 2400 会把「需人工判断」桶整个挤掉 |

`kirara_start` 的 1400 只剩不到 100 字符余量；`kirara_profile` 在「临时根 + 内置预设三端」下实测 1141（预算 1200），
40 个项目的合同实测 2443 —— 超过 `narrativeHardCap` 时按截断提示收口，不会无限膨胀。
往 `steps` 里再加一条就会红，这是有意的 —— 流程说明每次调用都会重放进上下文，它是最该被盯住的一段。

### 为什么 `contract-test.mjs` 才是关键

`selftest.mjs` 用假的 `ctx.tools.register`，**从不经过宿主的 `ToolRuntime`** —— 这正是
「自测全绿、真机全崩」的盲区。`contract-test.mjs` 补上这一环：

```text
=== 2. 真实 cordis Context + ToolRuntime ===
  ✓ ToolRuntime 已作为 ctx.tools 服务挂载
  ✓ TOOL_RUNTIME_SCHEDULER 可解析且带 prepare()
=== 3. 加载插件并 apply() ===
  ✓ apply(ctx, config) 未抛异常
  ✓ 真实 ToolRuntime 里找到全部 11 个 kirara_* 定义
=== 4. 真实调度器 prepare()（每个工具） ===
  ✓ kirara_start: prepare → dispatch      arguments = {"request":"…"}
  ✓ kirara_profile: prepare → dispatch    arguments = {}
  …
=== 5. presentCall() 视图形状 ===
  ✓ 十一个全部 card=generic / title 非空 / kind ∈ ToolCallKind
=== 6. 完整链路 prepare → dispatch → finish（kirara_profile） ===
  ✓ 工具体执行成功（isError 非 true）
=== 6.5 工具返回值 lossless JSON 边界（11 个工具真派发） ===
  ✓ 返回值可被宿主接受
  ✓ kirara_build 构建成功但无 APK: 返回值为 lossless JSON    exit=0、无产物 ⇒ artifact 必须省略而不是 undefined
  ✓ kirara_verify full 无截图（screenshotReview 必须整体省略）: 通过
  ✓ kirara_start @ 提及类请求: 未降级为 small       mode=full
  ✓ lib/impl.js 没有「显式赋 undefined」的返回字段
=== 6.6 端到端真构建 kirara_build api（可选，加 --live-build） ===
  ✓ 真实 api 构建经宿主返回      ✅ 构建成功 — api  (1.4s, exit=0)
=== 6.7 发布链路端到端（假发布脚本 + 真实文件系统） ===
  ✓ desktop 产物已按 _v<版本> 命名并落到输出目录   Kirara_Server_Studio_Setup_x64_v1.6.6.exe
  ✓ desktop 校验码是 sha256sum 格式（HASH *文件名）
  ✓ README 本轮没更新过时：发布被门禁拦下
  ✓ README 改动提交进本轮区间后自动放行（无需 force）
  ✓ media 脚本没留校验码时由插件补写，不出现半成品
  ✓ media 校验码与实际不符时判定失败
=== 7. 模块身份唯一性 ===
  ✓ profile 里没有 dsh-tools 副本        ✓ profile 的 @deepseek-ai/ 为空
```

它通过 `scripts/host-interception.mjs`（Node 的 `module.register` 解析钩子）复现了宿主的拦截语义：
宿主作用域内的包名一律指向宿主那一份，本地候选不参与 —— 这正是 `routeScoped` 在「无物理候选」时的行为。
**被测入口默认是 profile 里已部署的副本**，不是源码树。

第 6.5 节用**临时 workspaceRoot + 假 `gradlew.bat`** 把 `kirara_build` 真派发一遍
（毫秒级、不碰任何真实工具链），因为「构建完成但没有产物」正是 media 的真实失败面。
它同时把其他 6 个工具也真派发一次 —— 返回值边界是全工具的共性约束。

### ⚠️ 这份夹具在 0.2.2-rc.1 起的宿主上会整段红

上面第 2 节的两行 `TOOL_RUNTIME_SCHEDULER 可解析且带 prepare()` 就是分水岭：宿主把执行路径改成了
`ToolsService.setExecutor()` + `@deepseek-ai/dsh-tool-executor-native`，那个符号不再导出 ⇒
`ctx.tools[TOOL_RUNTIME_SCHEDULER]` 恒为 `undefined`，后面所有 `prepare()` 全崩。
**还原 `lib/impl.js` 到 HEAD 也一样红**，所以它不是插件回归。诊断与处理见
[troubleshooting 事故六](troubleshooting.md)。

该位置现在由 `host-dispatch.mjs` 顶替（现行 API，真派发）：

```text
=== 被测对象 ===
  插件入口  : …\profiles\desktop-017\node_modules\@kirara\dsh-plugin-kirara-dev\lib\impl.js（profile 已部署副本）
  宿主包目录: …\EduWork-ECNU\resources\product\d\node_modules
  ✓ 真实 cordis Context + ToolsService + native 执行器已就位

=== 真宿主派发 14 次（含 iOS 与分章文档分支）===
  ✓ kirara_profile({"project":"media"}): 宿主接受返回值
  ✓ kirara_build({"project":"media","target":"ios-klib"}): 宿主接受返回值
      ❌ 构建失败 — media(ios-klib)  (0.1s, exit=9009)      ← 本机没 JDK；业务失败，契约仍成立
  …
✅ 真宿主全部接受（可选键均按条件展开，无显式 undefined）
```

## `selftest.mjs` 输出样例

```text
=== 0. kirara_start（一句话启动，两种走向都要对） ===
[a] 小功能 auto      -> mode = small | blocked = false
[b] 破坏性 auto     -> mode = full  | blocked = true
[c] 空请求          -> blocked = true | decisions = 1
[d] docsToRead 条数 = 1 | 每端最多 4 篇 = true
…
ok = true  exit = 0  duration = 2.3s
=== 全部工具执行完毕，插件自检通过 ===
```

## A / C 面：MCP server、setup CLI、skills 与无头 profile

`core/` 拆出来之后，同一套业务核心多了几个入口。它们都不进 DSH 的工具目录（不影响前缀缓存）：

| 面 | 入口 | 覆盖 |
| --- | --- | --- |
| C1：MCP 直调 | `mcp/server.js`（`kirara-mcp` bin，零依赖 stdio） | 10 个工具：`profile` / `docs` / `start` / `build` / `docsync` / `release_notes` / handoff 的 `pickup` / `submit_receipt` / `status` / `delegate`。不暴露 `kirara_release`（发布留在 DSH 侧） |
| C2：无头委派 | `core/delegate.js` + `profiles/headless-{ro,docs}.patch.yml` | `kirara_delegate_dsh`：把只读审查 / 批量文档同步交给本地无头 DSH（任务经 stdin 喂进去） |
| 安装 / 体检 | `bin/kirara-setup.js`（`npm run setup` / `npm run doctor`） | 写 Antigravity 的 `mcp_config.json`、装 skills、写 `~/.kirara-dev/config.json` 与 `.kirara-workspace.json`；`--doctor` 跑 7 项检查：第 0 项查 `devloop.yml` 合同（不合法直接报红并列出原因），另有「配置的 workspaceRoot 是否自带标记」与一次真实的 MCP stdio 握手 |
| Skills | `skills/kirara-pickup`、`skills/kirara-dsh` | Antigravity 侧接单 + 回执（方案 A）、发起无头委派（方案 C2） |

本轮**不做**、留给后续的边界：MCP server 没有并发锁 / 取消 / schema 强校验；setup CLI 遇到损坏的配置会直接重写；
委派输出没有硬上限。这些在 DSH 侧都有对应约束，MCP 侧目前靠调用方自觉。

## 部署不变量

`deploy.mjs --check` 断言的内容，共 9 项：

| # | 不变量 | 为什么必须有 |
| --- | --- | --- |
| 0 | profile 已登记本插件（`dependencies` 里有） | 没登记就物化不到 `node_modules` |
| 1 | 插件清单：宿主包**不是** `dependencies` | 否则 pnpm 会把宿主包铺进 profile |
| 1-peers | 插件清单：宿主包**声明为** `peerDependencies` | 声明不对的话宿主 runtime resolution 不会为它们做拦截 |
| 1b | lockfile 不把宿主包当运行期依赖 | 锁文件是最终的安装意图，残留旧锁会诱导后来者把 `dependencies` 加回去 |
| 1c | 插件清单：展示元信息可解析（`exports["./locale/*.json"]` + `locale/en.json`） | 这条最容易静默失效，DSH 只会「当作没有元信息」、列表回退显示原始包名，不报任何错 |
| 2 | profile 的 `node_modules` 下没有 `@deepseek-ai` / `@standard-schema` 物理副本 | 模块身份唯一性的结构性兜底 |
| 3 | profile 副本与源码**逐字节一致**（`package.json`、`lib/{index,impl,update,client,build-info}.js`、`core/` 整棵树（含 `presets/kirara.json`）、`cordis.patch.yml`、`README.md`、`locale/*.json`） | `file:` 安装是**拷贝**，不是软链 |
| 4 | 从副本入口 `require.resolve.paths()` 扫不到任何宿主包候选 | 运行时解析路径必须落在宿主侧 |
| 5 | 副本 `lib/index.js`（引导层）存在且 > 512 B、`lib/impl.js`（实现层）> 1024 B | 防「假装部署成功」的空文件或空壳 |

任一项失败 ⇒ exit 1。

⚠️ 第 3 项的比对清单**不覆盖** `lib/manifest.js`、`lib/prompts.js`、`mcp/`、`bin/`、`skills/`、`profiles/`：
这些也在 `package.json` 的 `files` 里（`node scripts/deploy.mjs` 重新部署会整包拷过去），但 `--check` 不会替你发现它们漂移。
自更新同样只覆盖 `lib/` / `core/` / `locale/`。

`bundles` 里是否包含本插件**不算失败项**。它由 `printReport()` 单独以 `!` 开头提示，
因为「没挂载」不等于「坏了」——`--check` 仍然返回成功。

## 改完代码怎么生效

| 改了什么 | 怎么生效 |
| --- | --- |
| `lib/impl.js`（DSH 适配层）或 `core/*.js`（业务核心） | **在插件详情页点「同步更新」**（或 `node scripts/deploy.mjs` 重新部署）—— 引导层会热重载它，不需要重启 DSH |
| `lib/index.js`（引导层）/ `lib/update.js`（内核） | `node scripts/deploy.mjs` 重新部署 + **完全重启 DSH**（引导层必须是启动时加载的那份） |
| `cordis.patch.yml` / `package.json` | 重新部署 + **完全重启 DSH**（这两个只在启动时读一次） |
| `lib/client.js`（浏览器半边） | 同步更新/重新部署后**刷新一次页面** |
| 工作区根的 `devloop.yml`（项目合同） | **下一次工具调用**就生效（按 mtime + 文件大小缓存），不需要部署也不需要重启；写坏了工具会带着文件名与逐条原因报错，`npm run doctor` 的第 0 项也会报红 |
| `core/presets/kirara.json`（内置预设） | 同 `core/*.js` —— 改它属于改代码，要部署 |
| `mcp/` / `bin/` / `skills/` / `profiles/` | `node scripts/deploy.mjs` 重新部署 + **完全重启 DSH**（自更新不覆盖这四个目录，`--check` 也不比对它们） |
| 任一工具的 description / 参数 / 输出预算 | 先跑 `node scripts/cache-budget.mjs`，同步 `BUDGET` 基线，再部署 |
| `locale/{zh,en}.json` | 重新部署（`deploy.mjs` 逐字节比对，漂移只会静默显示旧文案） |
| 想验证本轮改动是否真的进了 profile | `node scripts/deploy.mjs --check`（有漂移 exit 1） |
| 想验证自更新链路本身 | `node scripts/update-e2e.mjs`（离线，18 项断言）、`node scripts/update-live-check.mjs`（联网打真 GitHub）、`node scripts/check-kernel-parity.mjs`（两仓库内核一致） |
| 想验证插件管理页里的控件 | `node scripts/client-panel-test.mjs`（无浏览器；`--dump` 直接打印会渲染出的 HTML） |

**改完在任何会话里都建议先跑一遍五条夹具**：`selftest` 抓业务逻辑、`doc-layer-test` 抓分章文档的
发现/选章/插入计划、`cache-budget` 抓前缀缓存与输出预算、`host-dispatch` 抓「真宿主接受返回值」、
`contract-test --from source` 抓调度链路契约（本机宿主上这份因 `TOOL_RUNTIME_SCHEDULER` 已废弃而整段失败
—— 见 [troubleshooting 事故六](troubleshooting.md#事故六contract-test-在本机宿主上整段失败与插件改动无关)，
用 `host-dispatch` 顶它的位置）。前四条都过再部署，能省掉一轮「重启 DSH 才发现又崩了」。

```powershell
node --no-warnings scripts/selftest.mjs
node --no-warnings scripts/doc-layer-test.mjs
node --no-warnings scripts/cache-budget.mjs
node --no-warnings scripts/host-dispatch.mjs --host <宿主 node_modules 绝对路径>
node scripts/deploy.mjs          # 部署
node scripts/deploy.mjs --check  # 确认 profile 副本与源码逐字节一致
```

`--no-warnings` 不是洁癖：Node 的 `DEP0190`（fixture 里的 `spawn(..., { shell: true })`）写在 stderr，
PowerShell 会把它当成失败，把成功的夹具判成红的。

`host-dispatch.mjs` 需要宿主包目录 —— 插件自己没有 `node_modules`，宿主包由 DSH 运行时拦截提供。
本机是 `C:\Users\lpais\EduWork-ECNU\resources\product\d\node_modules`；也可以设 `DSH_HOST_NODE_MODULES`。
它默认测 **profile 里已部署的副本**（那才是会话真正加载的东西），`--from source` 才测源码树。
