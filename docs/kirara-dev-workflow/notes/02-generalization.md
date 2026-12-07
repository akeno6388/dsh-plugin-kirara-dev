# 02 · 通用 agent 开发工作流协议（初稿）

> 这不是对 `dsh-plugin-kirara-dev`（下称 **P0**）的复述，而是一份「下周就照着改」的施工方案。标 ⚠ 的都是本次**只读核实过**的现场事实（附路径 / 行号），可直接当改造动因。
> 工具账目以代码为准：`lib/impl.js` 里是 **11** 个工具（`start / profile / docs / route / build / verify / summary / docsync / release_notes / release / ui`）。README 同时出现过「十个」「十一个」，任务卡写 14 —— 后面一律按 11 算。

## 0. 三个最重要的判断

| # | 判断 | 依据 | 对方案的要求 |
| --- | --- | --- | --- |
| 1 | P0 的资产是 **6 条不变量**，不是 11 个工具 | 三端命令/路径/包名只对 Kirara 成立；不猜、闭环保真、门禁不对称、预算硬上限、目录逐字节稳定、命令即真值，四端都成立 | 通用层先落不变量；工具只是载体 |
| 2 | 泛化的形态是 **声明 + 注入 + 编排** | 工具目录常驻 11553 字节，每次增删都使整段前缀缓存作废（`architecture.md` §前缀缓存契约） | 事实进 `devloop.yml`，实现方式进 recipe，并行进 subagent |
| 3 | 插件不该被推翻，该被**降级** | P0 约 9 成代码是「Kirara 事实 + 通用规则」的混合物，分离后绝大部分可复用 | 阶段 3 退化为 preset（`presets/kirara.devloop.yml` + 3 个 recipe） |

## 1. 事实基线：P0 固化了什么

四层职责正好是分离的切面：**事实层**（`PROJECTS`：`dir/build/run/specs/docs/techDocs/constraints/ios/release`）100% 项目相关；**规则层**（`ROUTE_SIGNALS · UI_HINTS · INTERACTION_SIGNALS · DESTRUCTIVE_SIGNALS · DOC_* · DOC_RULES`）词表项目相关、结构通用；**机制层**（三档模式判定、返回值预算、lossless JSON、证据闭环、分章文档发现与审计）100% 通用；**动作层**（11 个 `execute`）壳通用、里面的命令与路径项目相关。

| 不变量 | P0 出处 | 丢掉的后果 |
| --- | --- | --- |
| 不猜 | 版本号解析不出 → `blocked`；空 request → 追问 | agent 编个版本号发布出去，事后无法追溯 |
| 闭环保真 | `closed = shots≥1 ∧ iterations≥1 ∧ openIssues=0`，证据是文件不是自述 | 「已看过界面」变成无法证伪的话 |
| 门禁不对称 | 误判 `small` 会跳过验收，误判 `full` 只多走一遍 ⇒ 词表宁滥勿缺 | 词表越调越松，最后没人信 |
| 预算硬上限 | 每工具一个 `*BudgetChars`，超限明说「被截断，请收窄」 | 返回值把上下文推到 compaction，再触发整段前缀作废 |
| 目录逐字节稳定 | 工具名/描述/参数是启动期字面量，探测结果只进返回值 | 一次探测就让整段请求缓存失效 |
| 命令即真值 | 命令带 `why`（`-p:Platform=x64`、单项目 4.2s vs 整解 11s） | agent 退回现场试错，成本转嫁给人 |

## 2. 分离清单：项目相关 vs 通用

### 2.1 项目相关 —— 必须搬进声明文件

| 资产 | P0 位置（`lib/impl.js`） | 声明字段 |
| --- | --- | --- |
| 三端目录名（大小写敏感） | `dir: 'Kirara_Server_Studio'` L173 · `'Kirara_Server-API'` L238 · `'Kirara_Media'` L300 | `projects[].dir` |
| 构建 / 运行 / 打包命令 | `build · run · publish` | `commands.build / run / package` |
| 解决方案与工程文件 | `specs` | `projects[].specs` |
| 文档根与技术栈主文档 | `docs` · `techDocs` | `docs.root` · `docs.entry` |
| 硬约束（统一响应格式 / DI 替换 / SQL 初始化） | `constraints` | `projects[].constraints` |
| iOS 半边（klib / link / 自检脚本 / 模拟器 / bundleId / pitfalls） | `PROJECTS.media.ios` | `platforms.ios` |
| 版本来源 / 递增 / 产物命名 / 前置条件 / 门禁 README | `PROJECTS[].release` | `projects[].release` |
| 进程清理红线里的 dotnet 条目 | `SAFETY_RULES` | `safety.cleanup` · `projects[].safety` |
| API 文档名硬编码 | `DOC_RULES` L2436 | `docs.rules[].target`（glob 而非字面量） |
| 视觉复核模型 | `VISION_PROVIDER / VISION_MODEL` | `capabilities.vision.model` |

### 2.2 半通用 —— 骨架保留，词表外置

| 资产 | 处理方式 |
| --- | --- |
| 四张路由词表 | `routing.signals<端>` 可覆盖，内置 `default_signal_pack` 兜底 |
| `DOC_RULES`（变化特征 → 文档） | 结构与优先级保留，条目变 `docs.rules[]` |
| `FIX / CHORE / FEATURE_SIGNALS` | 变 `docs.kind_signals`，默认值来自默认包 |
| 三档真值表 `A ∧ (B∨C) ∧ (¬D∨C)` | 公式进协议层，词表可覆盖 |
| 发布三模式 `collect / script / docker-tar` | 保留为 `release.package.mode` 枚举 |
| 分章发现规则（≥2 个 `NN-标题.md`） | `docs.discovery: chaptered`，不含任何项目路径 |

### 2.3 通用 —— 进协议层，不进声明

预算裁剪顺序、lossless JSON（可选键条件展开）、证据闭环判据、phase 状态机、`blocked` 语义、四档降级阶梯、recipe 选择算法、subagent 回传契约、`devloop check` 校验规则、结构审计规则表。

### 2.4 三分法判据（对任何新资产问三句）

1. **换一个仓库还成立吗？** 成立 → 通用。2. **它是「某台机器 / 某个产品」的现实吗？** 是 → 声明。3. **它约束「agent 怎么决定」还是「项目事实是什么」？** 前者 → 通用，后者 → 声明。
三句都答不上来的，默认当项目相关 —— 写错的代价只是多一行 YAML，而不是让通用层带上隐式假设。

### 2.5 ⚠ 反证一：三端已经不够用

workspace 现有 **4** 个产品仓：`kirara_server_studio / kirara_server-api / kirara_media / kirara_server_app`。第 4 个（Avalonia 桌面端）已自带闭环：`automation/scripts/` 14 个脚本（`run-visual-check / build / launch / inspect-ui / capture / get-control-property / invoke-safe-control / app-evidence / collect-report / stop-app` …）、`automation/config/automation.json`（含 `safeInteractions` 白名单与 `forbiddenActions`）、`.agents/skills/` 下 3 个 SKILL 包。⇒ P0 硬编码 3 端的 `PROJECTS` **今天**就服务不了第 4 个产品。而它的做法（skill 注入 + agent 现场跑脚本 + 证据落盘）恰是本方案 §5 想要的形态，**通用层的第一个验收场景就选它**：不改一行协议代码，只写 `devloop.yml` 并复用已有 skill。

### 2.6 ⚠ 反证二：硬编码文档路径已静默失效

| 声明位置 | 硬编码值 | 现状 |
| --- | --- | --- |
| `PROJECTS.api.docs[0]` L256 | `docs/Kirara Server API 完整文档.md` | **不存在** |
| `PROJECTS.api.docs[1] / techDocs` L257,259 | `docs/服务端后端系统技术栈.md` | **不存在** |
| `PROJECTS.api.release.versionFrom.file` L272 | 同上（§13.0 docker tag） | **不存在 ⇒ 版本号读不到** |
| `PROJECTS.media.docs / techDocs` L317,323 | `app/docs/Kirara Media 安卓版技术栈文档.md` | **不存在** |
| `DOC_RULES.api-surface` L2436 | `docs/Kirara Server API 完整文档.md` | **不存在 ⇒ 推荐是死链** |

现场实况：`kirara_server-api/docs/` 只剩 `sql/` 与 `技术栈文档/`（14 章 + `99-变更记录/`）；`kirara_media/app/docs/技术栈文档/` 已完成分章（13 章 + 99）；只有 `kirara_server_studio/docs/技术栈文档/` 与登记一致。只读推演（**未执行工具**）：① `kirara_docs({project:'api'})` 仍可能靠自动发现捞到内容，但死链会被 `docsync` 报 `missing`；② `kirara_release({project:'api'})` 按「解析不出不猜，直接 blocked」⇒ 现在只能显式传 `version`；③ **一次仓库演进（单篇 → 分章）同时打穿检索、文档落点、版本来源三条链路**。

⇒ 对策：`docs.root` 只声明目录 + `discovery`，具体 .md 由发现规则解析；`version_from` 用 `file_glob` 而非精确路径；`devloop check` 把「声明路径不存在」判 **FAIL** 而非 warning。

## 3. 工作空间规范：`.dsh/devloop.yml` v1

### 3.1 四条设计原则

1. **声明事实，不做决定** —— 该不该构建、要不要真机，由协议层按 §2.2 判定；声明只写「这台机器上的事实」。
2. **命令必须是可执行真值** —— 每条带 `why`（平台、耗时、坑）；没有 `why` 的命令等于诱因，agent 会自己编一条。
3. **缺字段 = `blocked`** —— 不设「聪明默认值」：默认值猜错时，错误会以「构建成功」的形态流到后面。
4. **一份事实两个视图** —— `devloop.yml` 给机器读（schema 严格可校验），`AGENTS.md` 给人读（讲为什么、讲坑）；冲突时以 `devloop.yml` 为准。

### 3.2 完整示例（`schema_version: 1`，三类项目各一）

```yaml
# .dsh/devloop.yml —— 多仓联调放 workspace 根，单仓项目放仓库根
schema_version: 1
workspace_root: .

protocol:
  phases: [route, build, verify, docsync, release, summary]
  mode_rules:                    # 与 P0 等价的三档判定
    docs_only: "DOC_TARGET & (DOC_ACTION | DOC_STRUCTURE) & (!CODE_OBJECT | DOC_STRUCTURE)"
    force_full: [ui, interaction, destructive, db_schema]
  output_budget: { text_chars: 2400, docs_chars: 4000, log_lines: 25, log_line_chars: 300, dir_bytes: 12000 }
  evidence_root: .dsh/devloop/evidence

projects:
  # ---- 类 1：原生桌面（dotnet + 安装包）----
  - key: desktop
    kind: native-desktop
    dir: kirara_server_studio
    title: Kirara Server Studio（WinUI 3）
    commands:
      build: { cmd: dotnet, args: [build, Kirara_Server_Studio.slnx, -c, Debug, -p:Platform=x64, --nologo],
               why: "slnx 只注册 x64，不传平台必挂" }
      package: { mode: collect, script: tools/publish_all.ps1,
                 from: { dir: bin/installer, re: "^Kirara_Server_Studio_Setup_x64\\.exe$" } }
    artifacts: [bin/Debug/net10.0-windows10.0.19041.0/]
    docs: { root: docs/技术栈文档, discovery: chaptered }
    verify: { need: device-manual, screenshot_for: [ui, interaction] }
    release:
      version_from: [{ file: installer/Kirara_Server_Setup.iss, re: "AppVersion=(\\d+\\.\\d+\\.\\d+)" },
                     { file: Kirara_Server_Studio/Kirara_Server_Studio.csproj, re: "<Version>(\\d+\\.\\d+\\.\\d+)</Version>" }]
      bump: none                  # 版本不变、重新打包；两处不一致即判失败
      readme: [README.md]
    safety: { cleanup: ["禁止按进程名批量杀 dotnet.exe", "禁止 dotnet build-server shutdown"] }

  # ---- 类 2：后端服务（docker 镜像 tar）----
  - key: api
    kind: backend-service
    dir: kirara_server-api
    commands:
      build: { cmd: dotnet, args: [build, Kirara_Server-API.Server/Kirara_Server-API.Server.csproj, -c, Debug, --nologo],
               why: "单项目带出 Core/Infra/Shared：4.2s vs 整解 11s" }
      run: { cmd: dotnet, args: [run, --project, Kirara_Server-API.AppHost] }
    docs: { root: docs/技术栈文档, discovery: chaptered }
    verify: { need: api-smoke, contract: docs/技术栈文档/05-接口通用规范.md }
    release:
      version_from: [{ file_glob: "docs/**/*.md", re: "kirara-api:(\\d+\\.\\d+\\.\\d+)", pick: max }]
      bump: patch
      package: { mode: docker-tar, image: kirara-api, tar: "kirara-api-{version}.tar", extra_tags: [latest] }
      preflight: [{ kind: docker, why: "docker build / save 需要守护进程在跑" }]
      readme: []                  # 没 README 的端跳过，而不是写一个不存在的路径
    safety: { forbidden: ["docker system prune", "docker volume rm"] }

  # ---- 类 3：移动双端（平台轴，不是两个端）----
  - key: mobile
    kind: mobile-dual
    dir: kirara_media
    platforms:
      android:
        commands: { build: { cmd: gradlew.bat, args: [assembleDebug, --console=plain] } }
        artifacts: [app/build/outputs/apk/debug/app-debug.apk]
        verify: { need: device-visual, recipe: android-visual-loop }
        device: { provider: adb, list: "adb devices -l", shot: "adb exec-out screencap -p",
                  input: "adb shell input tap {x} {y}",
                  why: "screencap 必须走二进制管道，当字符串解码会得到坏图且不报错" }
      ios:
        host: darwin              # 只有 macOS 能链接 / 出包 / 跑模拟器
        commands:
          gate: { cmd: ./gradlew, args: [":shared:compileKotlinIosArm64", ":shared:compileKotlinIosSimulatorArm64"] }
          link: { cmd: ./gradlew, args: [":shared:linkDebugFrameworkIosSimulatorArm64"] }
          verify: { script: iosApp/run-simulator.sh, env: { KIRARA_IOS_SELFTEST: "1" } }
        device: { provider: simctl, list: "xcrun simctl list devices booted",
                  shot: "xcrun simctl io {udid} screenshot {out}", input: null,
                  pitfall: "simctl 不能点按 / 打字 ⇒ 需 xcode-mcp 或人肉复核" }
    docs: { root: app/docs/技术栈文档, discovery: chaptered }
    release:
      version_from: [{ file: app/build.gradle.kts, re: "versionName = \"([^\"]+)\"" }]
      bump: none
      package: { mode: script, script: tools/build_release.ps1, args: ["-Version", "{version}"] }
    safety: { cleanup: ["收尾用 gradlew --stop"] }

safety:
  global_forbidden:
    - 按进程名批量 kill 编译器 / IDE 语言服务进程
    - 未经声明修改全局环境变量、git config、全局工具链
    - 在未列入 safe_interactions 的控件上提交表单或写入凭据
  require_evidence: [build, visual, release]   # 没证据文件不许宣称完成

recipes:                       # 只引用，不内联
  - id: android-visual-loop
  - id: web-e2e
  - id: build-fix
```

### 3.3 必须声明的字段（校验口径）

| 字段 | 必填 | 作用 | 校验 |
| --- | --- | --- | --- |
| `schema_version` / `protocol.output_budget` | 是 | 协议版本与上下文预算 | 可解析；`dir_bytes` ≥ 实际工具目录字节数 |
| `projects[].key / kind / dir` | 是 | 端标识与目录 | `dir` 必须存在，**大小写按声明值比对**（Windows 不豁免） |
| `projects[].commands.build` | 是 | 构建入口 | `cmd` 能在 PATH 或相对路径解析 |
| `projects[].artifacts` | 构建端 | 「产物真生成了」的判据 | 目录或 glob 至少一条命中 |
| `projects[].verify.need` | 是 | 验证形态 | 枚举 `build-only / api-smoke / device-manual / device-visual` |
| `projects[].docs.root` | 建议 | 文档根 | 存在；`chaptered` 时需 ≥2 个 `NN-*.md` |
| `projects[].release.*` | 要发版必填 | 版本与产物 | `version_from` 至少一条能解析出号 |
| `projects[].safety` / `safety.global_forbidden` | 是 | 该端与全局红线 | 非空；且不与 `commands` 自相矛盾 |
| `projects[].platforms` | 双端必填 | 平台轴 | 每个平台独立 `host` 与 `commands` |
| `recipes[].id` | 是 | 引用 | 对应 `.dsh/devloop/recipes/<id>.yml` 存在 |

### 3.4 `devloop check` —— 8 条机器校验（阶段 1 的第一个交付物）

1. YAML 解析 + schema 校验；2. 每个 `projects[].dir` 存在（**大小写敏感**）；3. 每条 `commands.*.cmd` 可解析；4. `docs.root` 与 `discovery` 约束一致；5. `release.version_from` 每条至少命中一次正则；6. `artifacts` 父目录可写；7. `safety.*` 非空且不与 `commands` 冲突；8. `recipes[].id` 全部有文件。
退出码：`0` 全绿 / `1` 有 FAIL（阻断开工）/ `2` 仅 WARN。**第 5 条若只给 WARN，§2.6 的三条死链就会继续沉默** —— 这正是要避免的失败模式。

## 4. MCP 能力矩阵

### 4.1 矩阵：能力 → 探测 → 降级

| 能力 | 用来做什么 | 典型提供者 | 探测（无副作用） | 缺失时降级 |
| --- | --- | --- | --- | --- |
| strong-build | 真构建、拿退出码与错误行 | 宿主进程 / `dotnet · gradle · docker` | `Get-Command dotnet,gradlew.bat,docker` | 只给命令 + `why`，人跑完回填日志 |
| terminal | 任意脚本、长任务后台化 | pwsh / bash 工具 | 类存在即视为可用 | 非后台执行 + 明确超时 |
| ide | 语义重命名、调用图、inspection | jetbrains MCP | `tools.definitions()` 含 `mcp__jetbrains__*` | grep + 人工确认引用点 |
| browser | Web E2E、控制台、网络 | playwright-mcp | 同上，`mcp__playwright*` | `curl` + 人肉截图 |
| android-device | 截图、点按、UI 树 | android-mcp / `adb` | `adb devices -l` 至少一台 device | 无设备 → 人肉清单（§4.3 第 3 档） |
| ios-simulator | 截图 / 装应用 | `xcrun simctl` / xcode MCP | `xcrun simctl list devices booted` | 非 macOS → 交回 `macCommands` |
| screenshot | 任何像素证据 | 上述 + 应用自身 `--screenshot` | 跟随宿主能力 | **禁止**称「已看过」，只给 `needScreenshots` |
| vision-review | 截图复核（P0/P1 清单） | 声明 `input: [text, image]` 的模型路由 | 读 profile 的模型能力声明 | 输出复核提示词交人执行 |

### 4.2 探测三条硬规则

1. **探测结果不进工具描述** —— 工具名/描述/参数必须是启动期字面量，否则整段前缀缓存作废（P0 刻意把 `ctx.tools.definitions()` 的结果只放进返回值）。
2. **探测必须无副作用** —— `plan` 阶段不许 boot 模拟器、不许装 app、不许起服务。
3. **三态而非二态** —— `absent`（没装）/ `present-but-broken`（装了不可用，如 CDP 端口不通）/ `blocked-by-policy`（人为禁令）。二态会把「坏了」误报成「没有」，于是 agent 换一条更差的路。

```text
probe() = for cap in [build, terminal, ide, browser, android, ios, screenshot, vision]:
  state = cmd_missing ? absent : (probe_cmd.exit != 0 ? present-but-broken : present)
  append { cap, state, evidence(≤1 行), host, at } → .dsh/devloop/capabilities.json
return { cap: state } 映射；细节留文件，不进上下文
```

### 4.3 降级阶梯（四档，措辞随档位收紧）

| 档 | 判据 | 产出形态 | 允许说 | 禁止说 |
| --- | --- | --- | --- | --- |
| 1 自动闭环 | 能力齐全 + 判据可机器判定 | 证据文件 + `closed=true` | 「已闭环，证据在 <path>」 | — |
| 2 半自动 | 缺「点按」类能力但能截图 | 分步指令 + 每步截图钩子 | 「已生成 3 张图，第 2 步需你点一次」 | 「已自动操作」 |
| 3 人肉清单 | 无设备 / 无模拟器 | 步骤 + 预期结果表（`kirara_verify` 形态） | 「需人工验收：<清单>」 | 「已验证」 |
| 4 blocked | 缺工具链或前置条件 | `blocked + 缺什么 + 怎么补` | 「缺 X，补法 Y」 | 「已完成」 |

P0 已有可直接抄的实现：Windows 上 `target=ios` **不假装跑过**，退化成 klib 门禁并把 mac 命令放进 `macCommands`，`note` 写明原因。

## 5. Recipe：把「实现方式」变成可注入片段

### 5.1 为什么不是「再加 N 个工具」

| 维度 | 预置工具 | 注入 recipe |
| --- | --- | --- |
| 常驻上下文 | 每个工具 `name+description+parameters` 常驻（P0 11 个 = 11553 字节） | 目录里只占一行 `description`，加载才展开 |
| 加一个新平台 | 改代码 + 重新部署 + **整段前缀作废** | 加一个 `.yml` |
| 适配新 MCP | 改发现逻辑并重新发版 | 改 recipe 里的 `capability` 引用 |
| 可复现性 | 依赖插件版本 | 脚本落盘，可 diff、可重跑 |

### 5.2 recipe 文件格式（四段 + 预算 + 证据）

```yaml
# .dsh/devloop/recipes/android-visual-loop.yml
id: android-visual-loop
version: 1
applies_to: { project_kind: mobile-dual, platform: android }
triggers:                                  # 与 §2.2 词表同源
  any: ["界面", "布局", "配色", "字体", "图标", "动画", "通知", "@", "评论"]
  requires_capability: [android-device]
preconditions:                             # 不满足 ⇒ 不注入，直接降级到 §4.3 第 3 档
  - { check: cmd, value: adb, on_miss: degrade-3 }
  - { check: device_count, min: 1, on_miss: degrade-3 }
steps:                                     # 每步必须有 fallback
  - id: launch
    do: "装 debug apk → adb shell am start -n {bundle_id}/.MainActivity"
    success: "adb shell pidof {bundle_id} 非空"
    fallback: "记录 last-crash.txt 并跳到 diagnose"
  - id: shot
    do: "adb exec-out screencap -p 写 {evidence}/shot-{n}.png（二进制管道）"
    success: "文件存在且 > 10KB"
    fallback: "degrade-2：请人截图"
  - id: review
    do: "截图作 attachment 发视觉模型，要求 P0/P1/P2 +『改哪个文件/控件 → 改成什么』"
    success: "返回可解析的 issues 列表"
    fallback: "输出复核提示词交人执行"
  - id: fix-and-recheck
    do: "改 P0/P1 → 增量构建 → 回 shot"
success: "{shots} ≥ 1 ∧ {iterations} ≥ 1 ∧ {open_issues} = 0"
evidence: { dir: "{evidence_root}/{runId}/ui-loop", state: state.json,
            closure: "shots>=1 and iterations>=1 and open==0" }
budget: { max_rounds: 6, max_shots: 6, timeout_ms: 180000 }
handoff: "未闭环 ⇒ 写进 summary.遗留风险，禁止表述为『已完成』"
```

选择算法（实现即够）：命中触发词计 2 分、`applies_to` 匹配计 3 分、缺前置条件扣 5 分；取最高分且 > 0，否则不注入，直接走 §4.3 第 3/4 档。

### 5.3 样例 B：Web 端 E2E（形状不同：无设备，靠浏览器）

```yaml
id: web-e2e
version: 1
applies_to: { project_kind: any, has: web_surface }
triggers: { any: ["页面", "表单", "登录流", "路由", "样式"], requires_capability: [browser] }
preconditions: [{ check: cmd, value: npx, on_miss: degrade-3 }]
steps:
  - id: serve             # 先起可复现的服务，别对着随机端口跑
    do: "按 devloop.yml 的 commands.run 起服务，等 healthcheck"
    success: "GET {base}/health == 200 且在 30s 内"
    fallback: "读 logs/serve.log 前 40 行，报 blocked"
  - id: walk
    do: "browser 逐步操作；每步后 snapshot + console + 失败请求"
    success: "目标断言全部通过"
    fallback: "保存 trace 与截图，degrade-2"
  - id: pixels
    do: "关键状态各截一张，喂视觉模型，只要 P0/P1"
success: "{asserts_failed} = 0 ∧ {console_errors} = 0 ∧ {shots} ≥ 1"
evidence: { dir: "{evidence_root}/{runId}/web-e2e", state: state.json }
budget: { max_rounds: 4, timeout_ms: 120000 }
```

### 5.4 recipe 的四条写作硬规则

1. **成功判据必须是文件 / 退出码 / 计数**，不许「看起来正常」—— 无法被机器否决的判据等于没有判据。
2. **每个 step 必须写 `fallback`**；没有 fallback 的 step 会在失败时把 agent 逼回瞎猜。
3. **不许出现项目专有路径**，一律用 `{project.dir}` / `{evidence}` 占位；出现绝对路径即判不合格。
4. **回传必须带 `step_id`**，否则并行时无法定位是哪个子任务在哪个环节失败。

## 6. 子智能体编排

### 6.1 角色拓扑（写作用域两两不重叠）

| 角色 | 职责 | 可写作用域 | 依赖 | 失败回传给 |
| --- | --- | --- | --- | --- |
| lead（主 agent） | 读 `devloop.yml` → 判 mode → 派活 → 汇总 | `.dsh/devloop/plan.md` | — | 人 |
| scout 侦察 | `devloop check` + 能力探测 + 文档 map + 现状取证 | `evidence/<run>/recon/` | 无 | lead |
| builder 构建修复 | 跑构建、按错误行改码、循环到绿 | 源码子树（**不含** `docs/`、不含 `Views/ · ui/`） | scout | lead |
| ui-loop 视觉环 | 截图 → 视觉模型 → 改 P0/P1 → 重截 | `Views/ · ui/ · theme/` + `evidence/<run>/ui-loop/` | builder 绿灯 | lead |
| verifier 验收 | 人肉清单 / 视觉复核 / 复跑证据 | `evidence/<run>/verify/`（**只写证据**） | builder / ui-loop | lead |
| scribe 文档 | 选章选节、写正文、补 frontmatter、写 99 | `**/docs/**` | verifier | lead |
| releaser 发版 | 前置检查 → 打包 → 校验码 → README 门禁 | 产物目录（桌面） | verifier + scribe | lead |

三条编排规则：① **写作用域按目录切，不按文件切** —— 重叠时不允许「小心一点」，必须串行（task `blocked_by`）；② **一个角色一份 recipe**，角色不共享上下文，只共享 `capabilities.json` 与证据目录；③ **回传走固定契约，不走自然语言**：

```json
{ "role": "builder", "phase": "build", "ok": false, "step_id": "build.desktop",
  "exit_code": 1, "errors": ["CS1061 ...: 37,12"],
  "evidence": [".dsh/devloop/evidence/run-42/build.log"],
  "blocked_by": null, "next": "lead", "retry_hint": "先看 errors[0]，不要重跑整解" }
```

**禁止并行的三件事**（真冲突，不是保守）：同一项目的构建（`obj/ · bin/` 互抢）、同一设备的视觉环（应用多为单实例，如 `Global\\KiraraServerAPP.SingleInstance`）、发版（不可逆，永远独占）。

## 7. 迁移路线图

| 阶段 | 周期 | 交付物 | 验收标准（可判定） | 回滚条件 |
| --- | --- | --- | --- | --- |
| 1 插件即参考实现 | 1–2 周 | `devloop.yml` v1（4 仓）+ `devloop check` + 能力探测 + 1 个 recipe | ① `check` 对 4 仓全绿且能报出 §2.6 的三条死链；② 4 条 build 命令各跑通一次；③ **不装 P0** 时 `kirara_server_app` 视觉环跑通 1 轮（证据目录有截图 + `state.json`） | 任一仓 `check` 无法收敛 ⇒ 停在阶段 1 |
| 2 抽通用协议层 | 2–3 周 | 1 个 `devloop` 工具（`action=plan/run/evidence/verify`）+ 3 个 recipe + 编排拓扑 | ① P0 的 11 个返回值能被 1:1 复刻（golden 对比）；② 同一份 `devloop.yml` 支撑 4 个产品仓；③ 注入 recipe 后无人工提示即可完成 android 环 | golden 差异 > 5% ⇒ 改协议定义，不改工具 |
| 3 插件退化为预设 | 1 周 | `presets/kirara.devloop.yml` + recipe 集；P0 工具改为可选 | ① 卸载 P0 后装 preset 仍能跑完整流程；② 两条路径产出**同一**证据目录结构与同一 `summary` 字段 | 无替代使用率 ⇒ 保留双轨 |

阶段 2 的目录形态（先定结构再写代码）：

```text
.dsh/devloop/
├── devloop.yml          # 声明（§3）
├── capabilities.json    # 探测结果（三态 + 证据 + 机器指纹）
├── recipes/*.yml        # 注入片段（§5）
├── evidence/<runId>/    # build.log · shot-NN.png · state.json · report.md
└── plan.md              # lead 的当前计划（人可以直读）
```

**双写纪律**：阶段 1–2 期间 P0 保持只读；同一事实只允许一个来源，分歧记差异表（`字段 | P0 值 | devloop 值 | 结论 | 谁改`）并**以 `devloop.yml` 为准** —— 它是唯一能被 `check` 校验的那个。

## 8. 风险与反模式

| 风险 | 症状 | 对策 | 兜底 |
| --- | --- | --- | --- |
| 幻觉命令 | 写出不存在的参数 / 顺序错 | 命令只从 `devloop.yml` 取；§3.4 第 3 条校验可解析性 | 失败即回传 `errors[0]`，禁止「换个写法再试」 |
| 真机破坏性操作 | 清数据、卸载正式版、批量 kill | `safe_interactions` 白名单 + `forbiddenActions` 明文（照抄 `automation.json` 的形状） | 交互前后快照 diff，还原不一致即失败 |
| 构建通过 ≠ 效果正确 | 「编译过了」被当验收 | `verify.need=device-visual` 时 `require_evidence` 生效：无截图不许收尾 | `needScreenshots` 兜底（P0 已验证有效） |
| 文档漂移 | 代码改了文档没改，下一轮读过期事实 | `docsync` 给插入计划而非「去更新文档」；`check` 校验文档根 | 结构审计当 FAIL 不当 WARN |
| 证据造假 | 「已看过界面」但无文件 | 证据 = 文件 + `state.json`；未闭环直接进「遗留风险」 | 零截图即点名 |
| 预算爆炸 | 返回值把上下文推到 compaction | 每工具字符硬上限 + 截断明说 | 超限时给「怎么收窄」 |
| 门禁疲劳 | 人习惯性加 `force` | 证据不足只提醒不拦（P0 的 `unverifiable` 档）；拦下必留痕 | 统计 `force` 次数，> N 次即规则错了 |
| 并行写冲突 | 两个子 agent 改同一文件 | 写作用域按目录切 + `blocked_by` 串行 | 合并前 diff 复核由 lead 独占 |

## 9. 下周一开工（5 天，每天有可判定产出）

| 天 | 做什么 | 产出 | 判定 |
| --- | --- | --- | --- |
| D1 | 4 仓的 `devloop.yml` + `devloop check` | 声明文件 + 校验脚本 | `check` 能报出 §2.6 三条死链 |
| D2 | 能力探测三态 + `capabilities.json` | 探测脚本 | 断网 / 拔设备时状态变 `present-but-broken` 而非 `absent` |
| D3 | `android-visual-loop` recipe，复用 `kirara_server_app/automation` | recipe + 证据目录 | 未装 P0 时跑出 1 张图 + `state.json` |
| D4 | 按 §6 跑一轮真实小需求（先串行再并行） | 拓扑记录 + 回传 JSON | 每个失败都能定位到 `step_id` |
| D5 | 填差异表、阶段 1 验收、下一轮清单 | `03-*.md` 实装记录 | 阶段 1 三条验收逐条打勾 |

**待决（需要人拍板，别自己定）**：① 通用工具做成 1 个多 `action` 还是 3 个（前者省前缀，后者省参数歧义）；② `devloop.yml` 放 workspace 根还是每仓一份（跨仓发版需要根级）；③ 非 Kirara 项目是否复用 `AGENTS.md` 而非新建 `.dsh/` 目录。

> 一句话收口：**把「这个项目是什么」写进 YAML，把「这类事怎么做」写进 recipe，把「谁来做」写进任务板 —— 然后允许插件消失。**
