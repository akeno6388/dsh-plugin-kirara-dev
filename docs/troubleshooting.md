# 故障排查

## 先判断插件到底加载了没

不要押在插件检查器上 —— 某些会话的工具表里根本没有 `cordis_inspect_*`。**验收要建立在会话自己
能观察到的证据上**：

1. 工具表里有 11 个 `kirara_*`：`kirara_start` / `kirara_profile` / `kirara_docs` / `kirara_handoff` /
   `kirara_build` / `kirara_verify` / `kirara_docsync` / `kirara_release_notes` / `kirara_release` /
   `kirara_summary` / `kirara_ui`
2. **真调一次看返回值**：`kirara_profile({ project: 'desktop' })` 应给出正确的 `workspaceRoot` 与
   `buildLine`；`kirara_docs({ keywords: ['Kirara'] })` 应命中真实文档路径；
   `kirara_docsync({ feature: '修复登录失败', changes: [] })` 应给出文档清单而不是报错；
   `kirara_release({ project: 'desktop', dryRun: true })` 应给出步骤表而不是报错（**别用真发布验证**）
3. **同一会话里内置 `read` / `pwsh` 正常** —— 下面那个「所有工具调用全崩」的事故里，
   它们是和 `kirara_*` 一起崩的

工具**总数不是判据**。会话形态不同，工具数量会浮动，只要 `kirara_*` 十一个齐全即为通过。

### 重启后的验收

1. 工具表里十一个 `kirara_*` 全部出现（不必数总数）
2. 在同一会话里调一次内置 `read` 或 `pwsh`；若 `pwsh` 只报
   `Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(<目录>)`，
   那是沙箱 ACL 的前置条件问题，与插件无关，见下文
3. `kirara_profile({})` 应返回 `workspaceRoot`、`projects = desktop, api, media`、`missing = []`，
   且三条构建命令与 [架构与项目画像](architecture.md) 里列的一致

还崩 `prepare` 的话，跑到插件目录执行 `node scripts\deploy.mjs --check` —— 它会直接指出
profile 里残留的宿主包副本，那就是根因。

### 如果能用插件检查器

它返回宿主 `Tool` 注册表的权威列表（"Return every Tool schema currently callable by this Agent"）：

```
cordis_inspect_query({ platform: 'host', provider: 'Tool', method: 'listTools' })
```

价值在于**能区分两种失败**：

| `listTools` 结果 | 含义 | 该查什么 |
| --- | --- | --- |
| 有 `cordis_inspect_*`、无 `kirara_*` | 运行时正常，插件没被加载 | bundle 声明 / profile 依赖 / 补丁文件路径 |
| 连 `cordis_inspect_*` 都异常 | 会话或检查器本身有问题 | 与插件无关，先修会话 |

比看进程启动时间靠谱 —— 它是运行时的自我报告，不是外部推断。

## 事故一：所有工具调用崩在 `Cannot read properties of undefined (reading 'prepare')`

**现象**：启用插件后，某个会话里**所有**工具调用全部崩掉 —— 包括内置的 `read` 和 `pwsh`。
模型于是反复重试并烧光上下文，整个开发流程中断。

**曾被怀疑但被证伪的方向**：旧会话历史固化了工具名快照，与当前注册表不一致。
实测崩溃会话的注册表里根本没有 `kirara_*`，照样崩；改会话历史也没用。

**真实根因**：

```
插件 package.json 把 @deepseek-ai/dsh-tools / schemastery 声明成 dependencies
        ↓  pnpm install（nodeLinker: hoisted）
profiles/desktop/node_modules/@deepseek-ai/ 出现 6 个物理副本
        （dsh-tools / schemastery / dsh-brand / dsh-util-values / cosmokit / @standard-schema-spec）
        ↓  app-boot routeScoped()：物理候选存在 ⇒ kind:'native'（本地赢过拦截）
宿主加载了第二份 dsh-tools（tools 服务来自 profile 副本）
        而 dsh-agent-loop 用的是安装目录那一份
        ↓  TOOL_RUNTIME_SCHEDULER = Symbol('@deepseek-ai/dsh-tools.scheduler') 是模块私有
两个 Symbol ≠ 同一个 ⇒ registry[SYMBOL] === undefined
        ↓  dsh-agent-loop 每次派发
ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare(call.exec)  ⇒  undefined.prepare(...)
```

关键是它**与插件是否在 bundles 里无关** —— 只要那几份物理副本还留在 profile，就会持续崩。

**修复**：

1. `package.json`：`dependencies` → **`peerDependencies`**
2. 清空 profile 的 `node_modules` 重装：`Packages: -6`，`@deepseek-ai/` 与 `@standard-schema/`
   直接消失；`pnpm-lock.yaml` 从 3332 B 缩到 800 B，两个宿主包从 `dependencies` 段移到
   kirara 条目的 `peerDependencies:` 段
3. 加硬性不变量（`deploy.mjs` 断言）：profile 副本的 Node 解析路径里不得存在任何宿主包候选；
   lockfile 也不得把宿主包记成运行期依赖

**可复用的结论**：插件对宿主包声明 `dependencies` 会通过包管理器的提升机制**静默污染宿主 profile**；
`routeScoped` 里「物理副本优先于拦截」使这个污染不可逆地分裂模块身份；而模块身份分裂的唯一表征
是一个 `undefined` 的属性读取。假 `ctx` 的自测永远看不到这一层 —— 所以后来补了 `contract-test.mjs`。

## 事故二：`tool "kirara_build" returned invalid output`

**现象**：`kirara_build project=api` 在 DSH 里 **100% 失败**，返回

```text
Error: tool "kirara_build" returned invalid output: value is not lossless JSON
```

文案带 `tool "…"` 前缀，看着像 harness 自己的毛病，实际是**插件返回值违规**。
当时 API 构建本身是成功的，所以现场表现是「构建明明过了，工具却报错」。

**影响面**：项目表里只有 media 声明了 `apk`，而 `artifact` 仅在 APK 真实存在时才赋值，
所以 api / desktop 这两端的构建验证从来没成功返回过；另一条触发路径是
`exitCode: r.code ?? undefined`，超时或启动失败时 `code` 为 `null`，连 media 的超时路径也一起坏掉。

**宿主的判定**（`@deepseek-ai/dsh-util-values` 的 `walkJsonValue`）：

| 返回形状 | lossless 快照 | output schema |
| --- | --- | --- |
| 缺键（条件展开省略） | ✅ | ✅ |
| `exitCode: undefined` | ❌ `snapshotJsonValue` 返回 `undefined` | ❌ `"value" must be a lossless JSON object` |
| `exitCode: null` | ✅ | ❌ `"value.exitCode" must be an integer` |
| 嵌套 `undefined` / 数组洞 / `NaN` | ❌ | ❌ |

对象分支是**逐键 visit** 的，值为 `undefined` 的自有可枚举键会直接判负 ——
不存在「`JSON.stringify` 会顺手丢掉」的侥幸。

**修复**：可选键一律**整键省略**，不要赋 `undefined`：

```js
...(r.code == null ? {} : { exitCode: r.code }),
...(artifact === undefined ? {} : { artifact }),
```

不能用 `?? null` 兜 —— `exitCode` 在 schema 里声明为 `integer`，`null` 会被 `must be an integer`
拒掉。同文件其他几处的 `apk: p.apk ?? null` 之所以合法，是因为那些键的 schema 允许 `null`。

**为什么自测没抓到**：两个盲点同时生效。`selftest.mjs` 直调 `execute()`，绕过了宿主的快照与 schema
校验，本地 `exit=0` 而宿主必拒；`contract-test.mjs` 当时只对 `kirara_profile` 做了完整 dispatch，
而它的返回值恰好干净 —— 夹具只检查 `prepare()` 的形状，从不检查返回值。

## 事故三：`kirara_verify` 每次都返回 invalid output

修完 `kirara_build` 后，`kirara_verify` 的收尾仍是旧写法：

```js
return Promise.resolve({ skipped: false, steps, howToInstall, screenshotReview });
//                                                                 ^^^^^^^^^^^^^^^^
//                            无 screenshots 时恒为 undefined ⇒ 整个调用被宿主拒收
```

`mode=full` 且没传 `screenshots` 就必现；`mode=small` 走提前 return，反而侥幸正常。

**为什么上一条的新守卫没拦住**（两条守卫同时有缝）：

1. `contract-test.mjs` 确实派发了 `kirara_verify`，但 `sampleFor` 给 `mode` 造的样本是 `'auto'`，
   而「是否生成截图协议」只取决于 `screenshots` —— 参数组合恰好绕开了出错的那条分支。
   **「派发过了」不等于「覆盖到了」。**
2. 静态审计正则是 `/^\s*(\w+):[^,\n]*?\bundefined\b\s*,?\s*$/`，要求 `undefined` 之后必须是逗号
   或行尾。事故那行是 `screenshotReview });` —— `undefined` 后面直接跟 `}`，整条被正则漏掉，
   于是 4 个 ✓ 全绿而 bug 健在。

**修复**同事故二的手法：

```js
return Promise.resolve({
  skipped: false,
  steps,
  howToInstall,
  ...(screenshotReview ? { screenshotReview } : {}),
});
```

**加固后的守卫**：运行时显式补两种入参（无截图 / 带截图），断言协议段出现时机与 `screenshots`
一致、正文不得出现 `undefined` 字样；静态审计正则放宽，补上「裸标识符后跟 `}` / `)`」这一形态。

**后续增量（同一个坑的第三、四、五个入口）**：`kirara_verify` 新增了 `needScreenshots`，
`kirara_docsync` 新增了 `missing`，发布链路又一口气加了四个（`logTail` / `artifact` / `sha256` /
`checksumFile`）—— 全都是「条件成立才有」的可选键。
所以 `contract-test.mjs` 的 §6.5 现在按参数组合逐条派发：

| 入参 | 断言 |
| --- | --- |
| `full` 无截图（summary 不含界面词） | `screenshotReview` 整体省略、`needScreenshots` 不出现 |
| `full` + `screenshots` | `screenshotReview` 出现且 `purpose` 正确 |
| `full` + 界面词 summary（不传 `purpose`） | `needScreenshots` **必须**出现（模型忘传 purpose 时的兜底） |
| `mode=docs` | 走 `skipped`，两个可选键都不出现 |
| `kirara_docsync` 在空文档 root 下 | `targets` 为空但 `missing` 非空，仍是合法 JSON |
| `kirara_release` 在空 root 下（解析不出版本号） | 走 `blocked` 分支，四个可选键**一个都不出现** |
| `kirara_release` 真发布（假发布脚本 + 临时目录） | `artifact` / `sha256` / `checksumFile` / `logTail` 全部出现，且产物、校验码与磁盘上的一致 |

**可复用的结论**：每加一个「条件成立才有」的返回字段，就多一个 `undefined` 入口。
加字段时同时把入参组合写进 §6.5 —— 「派发过了」不等于「覆盖到了」。

## 事故四：会话里 `pwsh` 全崩于 `SetNamedSecurityInfoW failed (Win32 5)`

**现象**（工作区在 `D:` 盘）：会话里所有 `pwsh` 调用失败，哪怕只有 `Get-Location`：

```text
Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(<工作区根>)
```

而 `kirara_*` 十一个工具完全正常 —— 它们走自己的子进程、**不经过沙箱**，所以那段时间反而是唯一
还能干活的工具。同一台机器上，工作区在 `C:` 用户目录的会话从不报这个错。

**根因**（DSH 自带 `dsh-sandbox-windows-acl` 的文档原文）：

> Granted directories must be caller-owned and grant `WRITE_OWNER` — the owner's implicit rights
> cover only `READ_CONTROL` and `WRITE_DAC`; the label lives in the SACL, so the combined apply
> additionally needs `WRITE_OWNER` (a Full-control directory, the normal workspace case, has it).
> A directory whose DACL grants only Modify now fails the grant loudly.

`D:` 卷根目录的默认继承 ACL 只给子目录 `Authenticated Users:(M)`（Modify），没有 `WRITE_OWNER`；
`C:\Users\<你>` 树默认带当前用户 `(F)`。沙箱要在工作区根上写完整性标签（SACL，需 `WRITE_OWNER`），
于是必崩。

**修复**：用 DSH 官方技能 `diagnose-windows-sandbox-acl`，诊断加修复一条命令，不需要提权、不需要 UAC。
对**失败路径（也就是工作区根）**执行，`-AllowRoot` 与 `-Path` 相同即可自我修复。
每个「非系统卷上的工作区根」各修一次，父目录也要。

**无需重启 DSH** —— 授权失败不会被缓存，下次调用重新物化即成功。

> 顺带排除一个假嫌疑：没装 PowerShell 7 不是原因。`pwsh` 工具会自动回落到 Windows PowerShell 5.1，
> `dsh-pwsh-local` 的解析顺序是 `%ProgramFiles%\PowerShell\7\pwsh.exe` → `PATH` 里的 `pwsh.exe`
> → `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` → `pwsh`。

## 常见故障速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 工具表里没有 `kirara_*` | bundle 未注册，或 DSH 没重启 | 检查 profile 的 `dsh.profile.bundles`，完全重启 DSH，开新会话 |
| 工具调用全崩在 `undefined.prepare` | profile 里有宿主包物理副本 | `node scripts\deploy.mjs --check` 定位，然后重新部署 |
| 工具返回 `value is not lossless JSON` | 返回值里有值为 `undefined` 的自有键 | 改成整键条件展开 |
| `kirara_profile` 的 `workspaceRoot` 不对 | 没配置也没设 `DSH_WORKSPACE` | 在 profile 的 `cordis.patch.yml` 里覆盖，或设环境变量；0.5.0 起显式根必须自带标记（`.kirara-workspace.json`、`devloop.yml` 或至少一个已知子仓库），`npm run doctor` 的第 2b 项会指出被跳过的根 |
| 所有 `kirara_*` 工具都报「`<路径>/devloop.yml` 合同不合法」 | 工作区根的合同写坏了（YAML 语法或字段形状）。有合同时它是唯一真值，**不会**静默回落预设 | 按报错里的文件名、行号与逐条原因修；`npm run doctor` 的第 0 项列出同样的原因；想临时回到内置预设就把它改名或挪走 |
| 工具报「未知子项目：x（可选：…）」 | `project` 参数不再有 schema 枚举，合法值由合同决定 | 用 `kirara_profile` 看当前工作区的项目 key，或直接照报错里列出的填 |
| `kirara_build` 报「未知构建目标：x（… 可选：auto, …）」 | `target` 填了项目没声明的目标；单目标项目只有 `auto` / `default` | 照报错里列出的合法值填；多目标项目的目标名 `kirara_start` 会列出 |
| 放了 `devloop.yml` 之后三端行为变了 | 有合同时内置预设**整表被遮蔽**，只编排合同里声明的项目 | 把 desktop / api / media 也写进合同（照抄 `docs/examples/devloop.yml`），或删掉合同回落预设 |
| 改了 `devloop.yml` 但行为没变 | 合同按 mtime + 文件大小缓存；改错了文件 | 确认改的是**工作区根**那份（不是仓库里的 `docs/examples/devloop.yml`）；同一毫秒内做了等长改写时缓存不会失效，再改一个字符即可 |
| `pwsh` 报 `SetNamedSecurityInfoW failed` | 工作区目录缺「当前用户完全控制」ACE | 跑 `diagnose-windows-sandbox-acl` |
| 改了源码但行为没变 | `file:` 安装是拷贝，副本没刷新 | `node scripts\deploy.mjs` |
| 明明是改文档，却被判成 `full`/`small` 要构建 | `mode=docs` 的判定词表刻意保守（缺「章节/段落」这类结构词） | 显式传 `mode: 'docs'` |
| `kirara_verify` 反复要求先给截图 | **不是故障**：UI 改动必经截图（`needScreenshots`），不看图就改样式等于盲改 | 截图后带 `purpose: 'ui-design'` 再调一次 |
| `kirara_docsync` 推荐的文档打不开 | 规则命中了不存在的路径（项目表 `docs` 里的死链） | 看返回里的 `missing` 字段，修 `devloop.yml`（或内置预设）里该项目的 `docs` / `docRules[].docs` |
| `kirara_docs({ mode: 'map' })` 只列单篇、不显示章节 | 该目录不满足分章集判定：需要 **≥2 个 `NN-标题.md`（01–89）**；`99-变更记录/` 是流水卷，不算模块章 | 补模块章，或确认 `techDocs` / `docs` 指到了分章集目录；规则见[写作规范](doc-conventions.md) |
| `kirara_docs({ mode: 'section' })` 找不到小节 | 传了自动锚点（如 `#03.2`），或该 H2 前没有显式 `<a id>` | 先 `mode=map, chapter='03'` 看节号与锚点；给目标 H2 前补 `<a id="slug"></a>` |
| `mode=map` 末尾的审计一直报断链 | 文档集不完整（例如 `Kirara_Server_Studio` 当前缺 `12-应用与下载管理.md` / `13-构建发布与安装.md`） | 补齐缺失章，或把引用改成现有章/锚点；审计只报事实，不会自动改文档 |
| 工具 schema 字节数超了 `cache-budget` 基线 | 新增工具或把 description 写胖了 | 跑 `node scripts\cache-budget.mjs`，确认增量值得后再改 `BUDGET` |
| `kirara_release` 发布 api 报「Docker 守护进程不可用」 | Docker Desktop 没在运行（探针读的是 `npipe:////./pipe/dockerDesktopLinuxEngine`） | 启动 Docker Desktop 等它就绪再跑。这是**发布前**的拦截，不是跑到一半失败 |
| `kirara_release` 发布 media 报「keystore.properties 不存在」 | 签名配置缺失，gradle 跑到 release 变体才会报错 | 补上 `Kirara_Media/keystore.properties`（`storeFile` / `storePassword` / `keyAlias` / `keyPassword`） |
| `kirara_release` 说「README 自上个版本以来没有任何改动」 | **不是故障**：发布门禁。desktop / media 默认不递增版本号，所以「README 里有这个版本号」不算证据 | 用 `kirara_release_notes` 取「新增功能」写进 README 并提交；确实不用改就 `force: true`（会留痕） |
| `kirara_release` 说「README 未更新到本版本」 | README 里还写着**上一个**版本号，它明显在跟版本却没跟上 | 把 README 里的版本号与新增功能一起更新 |
| `kirara_release_notes` 的区间大得离谱 | 该仓库没有任何版本 tag，退回了首个提交（后端仓库就是） | 用 `from` 显式收窄；或给发布打 tag |
| `kirara_release` 报「脚本产出的校验码与实际不一致」 | 产物在写校验码之后又被改动，或脚本本身有问题 | 查 `tools/build_release.ps1`；**不要**改成照抄脚本给的哈希 |
| `kirara_release` 报「找不到产物」 | 发布脚本改了输出文件名或目录，与项目表 `release.package.from` 的正则对不上 | 改 `devloop.yml`（或内置预设）里该项目的 `release.package.from`（正则 + 目录），别改工具逻辑 |
| `kirara_build` 对 media 报 `exit=9009` / `JAVA_HOME is not set` | **不是插件故障**：宿主进程的 PATH 里没有 `java`，`gradlew.bat` 内部空转 | 给 DSH 的启动环境设 `JAVA_HOME`（JDK 17+），或在有 JDK 的终端里先跑一次 |
| `kirara_build({ project: 'media', target: 'ios' })` 在 Windows 上「只跑了 klib」 | **设计如此**：链接 / 出包 / 模拟器自检只有 macOS 能做 | 看返回的 `macCommands`，在 Mac 上照抄执行；这是交接，不是失败 |
| 在 Mac 上 `target=android` 构建失败 | 那台机器没装 Android SDK（P0 清单 §9.2-⑤ 实测） | Android 回归回 Windows；Mac 上默认走 `target=ios` |
| `target=ios` 说构建 PASS 但没截到图 | `run-simulator.sh` 装 App 或启动失败（脚本自己会打 `❌`），或 `KIRARA_OUT` 指向了别处 | 看 `verdicts` 与日志尾部；截图目录是 `iosApp/.tmp/ios-evidence/` |
| iOS 清单里让人「开 DeviceHub」 | **不是故障**：`simctl` 不能打字/点击，键盘/IME/手动登录只能人肉 | `open /Applications/Xcode.app/Contents/Applications/DeviceHub.app` |

## 事故六：contract-test 在本机宿主上整段失败（与插件改动无关）

现象（2026-11 实测）：`node scripts/contract-test.mjs --from source` 在第 2 节就红 ——

```
✓ ToolRuntime 已作为 ctx.tools 服务挂载
✗ TOOL_RUNTIME_SCHEDULER 可解析且带 prepare()
     这正是事故里为 undefined 的那个查表结果
```

后面所有 `prepare()` 都变成 `Cannot read properties of undefined (reading 'prepare')`。

**先确认它不是你的改动**：把 `lib/impl.js` 临时还原成 HEAD 再跑一遍，现象一样 ⇒ 是宿主版本与
夹具假设不一致（本机宿主 `dsh-tools` 为 `0.2.2-rc.1`，`ctx.tools[TOOL_RUNTIME_SCHEDULER]` 不再
是夹具期望的那个查表方式）。此时**不要**去改插件的返回值形状来「迁就」测试，那会把真机正常、
夹具全红的局面反过来变成真机全崩。

根因（2026-11 查清）：0.2.2-rc.1 起宿主把执行路径改成
**`ToolsService.setExecutor()` + `@deepseek-ai/dsh-tool-executor-native`**，
`TOOL_RUNTIME_SCHEDULER` 这个符号**不再导出**，于是 `contract-test.mjs` 里
`ctx.tools[TOOL_RUNTIME_SCHEDULER]` 恒为 `undefined`，后续所有 `prepare()` 全部炸掉。
`contract-test` 因此在本机宿主上已整体失效（它守的契约本身仍然有效，只是取执行器的方式过期了）。

替代的回归路径（四条都能跑，**发版前四条全绿**）：

1. `node scripts/selftest.mjs` —— 工具业务逻辑（假 ctx）；
2. `node scripts/cache-budget.mjs` —— 工具目录字节 + 每个工具的输出预算；
3. `node scripts/host-dispatch.mjs` —— **走现行宿主 API 的真派发**：真实 cordis `Context` +
   `ToolsService` + native 执行器，把 11 个工具挨个派发一遍，命中 iOS 分支
   （`target=ios` 的 `macCommands`、media 的 iOS 清单、`profile` 的 `ios` 块）。它守的正是
   「返回值被宿主拒收」这件事（lossless JSON + `output.schema`），**新增可选键的那一轮必跑**；
4. 在真实 DSH 会话里直接调 `kirara_*` —— 唯一能证明「GUI 那条链路也接受」的路径。

`host-dispatch.mjs` 自己踩过的两个坑，记下来免得重犯：

| 坑 | 现象 | 原因与解法 |
| --- | --- | --- |
| `DSH_PROFILE` 猜成 `desktop` | 找不到已部署副本，静默改测源码树，等于没验部署 | profile 目录名是 `desktop-017` 这类带序号的。优先读宿主导出的 `DSH_PROFILE_DIR`，再用 `DSH_HOME`/`DSH_PROFILE` 拼，`--from source` 才显式测源码 |
| 派发时没给 `signal` | `Tool batch execution failed | cause=Cannot read properties of undefined (reading 'aborted')` | `pipeline.js` 的 `runGroup` 直接读 `signal.aborted`，必须传 `new AbortController().signal` |

另外：`node` 在 stderr 打 `DEP0190`（fixture 里 `spawn` 带 `shell: true`）会让 PowerShell
把成功当成失败 —— 脚本自身退出码是 0，用 `$LASTEXITCODE` 判，或加 `--no-warnings`。

## 事故五：发布链路开发中契约测试抓出来的两个 bug

两个 bug 都**不会被自测发现**，都是 §6.7（发布链路端到端）第一次跑就红的。记在这里是因为
它们的形态会重复出现。

### 5.1 局部变量与闭包配置常量同名 ⇒ `Cannot access 'logTail' before initialization`

现象：发布真的成功了 —— 产物改名、搬到输出目录、SHA256 也写对了 —— 但工具返回
`isError=true`，报的是 TDZ。

```js
// apply() 闭包里已有：const logTail = config.buildLogTailLines ?? 25;
execute(...) {
  const logTail = log.trim()
    ? clampText(tail(log.trim(), logTail) ...)   // ← 这里引用的 logTail 是它自己
    : '';
}
```

`const` 的初始化式里引用同名变量会命中暂时性死区，直接抛错。**写法上完全合法、eslint 未必报**，
而且它只在「日志非空」这条分支上炸 —— 所以只用 dryRun（不产生日志）自测时一切正常。

**修复**：局部变量改名（`releaseLogTail`），并在旁边写明为什么不能叫 `logTail`。

**可复用的结论**：闭包里已经有 `x` 时，`execute` 内部不要再声明 `x`。
这类 bug 的可观测面很窄（特定分支 + 返回阶段），只有**真派发 + 真产物**的夹具能稳定抓到。

### 5.2 发布门禁的「平凡通过」

第一版 README 门禁只认一个证据：README 里有没有本版本号。

```js
const gate = mentionsVersion ? 'ok' : mentionsPrevious ? 'stale' : 'unverifiable';
```

看起来没问题，实际上对 desktop / media **形同虚设** —— 这两端的默认行为是「版本号不变、重新打包」，
于是 `version === previousVersion`，README 里那个号很可能上个迭代就写进去了，
门禁照样放行。契约测试里「把 README 改回上一个版本号，发布应当被拦下」那条断言直接红了：
工具返回的是 `✅ 发布完成`。

**根因**：拿「字符串里出现过版本号」当作「本轮写了 README」的证据，而这两件事没有因果关系。

**修复**：引入 git 证据 —— `git log <上个版本 tag>..HEAD -- <README>` 是否非空。
「自上个版本以来 README 被改过没有」是不能平凡满足的。三级判定（`ok` / `stale` + `unchanged` /
`unverifiable`）见 [架构与项目画像](architecture.md#readme-门禁)。

**可复用的结论**：门禁 / 校验的价值取决于**它的证据能否被平凡满足**。
写门禁时先问一句「不干活能不能过」，答案若是「能」，那它只是个装饰。
反过来的边界也要留：证据**拿不到**时（未跟踪的 README、仓库没有 tag）只提醒不拦人 ——
一个永远拦人的门禁，结局一定是被 `force` 绕过。

