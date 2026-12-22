/**
 * Single source of truth for Kirara's three repositories, build/release specs,
 * safety rules, and platform-aware command builders.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadWorkspaceConfig } from './workspace.js';

export const IOS_SIGNALS = /\bios\b|iphone|ipad|xcode|swiftui|swiftc|simctl|wkwebview|devicehub|模拟器|双端|苹果端/i;

export const PROJECTS = [
  {
    key: 'desktop',
    dir: 'Kirara_Server_Studio',
    title: 'Kirara_Server_Studio WinUI 3 桌面客户端',
    stack: 'WinUI 3 (Windows App SDK 2.3.1) + C# 13 + .NET 10 + CommunityToolkit.Mvvm 8.4 + LiteDB',
    tfm: 'net10.0-windows10.0.19041.0',
    build: {
      cmd: 'dotnet',
      args: ['build', 'Kirara_Server_Studio.slnx', '-c', 'Debug', '-p:Platform=x64', '--nologo'],
    },
    publish: { cmd: 'dotnet', args: ['publish', '-c', 'Release', '-p:Platform=x64'] },
    specs: 'Kirara_Server_Studio.slnx',
    docs: ['docs/技术栈文档'],
    techDocs: 'docs/技术栈文档',
    constraints: [
      'WebView2 的 EnsureCoreWebView2Async() 必须在 UI 线程调用',
      'WinUI3 的 PasswordBox 不支持直接 MVVM 绑定，需 code-behind 中转',
      'app.manifest 的 requireAdministrator 不可移除（TAP/Wintun 网卡需要）',
      'XAML 主题色必须用 {StaticResource KiraraAccentColorBrush}，禁止 {ThemeResource SystemAccentColor}（加载期固化）',
      '图标字体必须用 {StaticResource KiraraIconFontFamily}，禁止硬编码 Segoe Fluent Icons / Segoe MDL2 Assets',
      '新集合索引须在 AppDatabase.Initialize() 集中注册（用户切换重开库后必须重建）',
    ],
    release: {
      versionFrom: [
        {
          label: 'installer/Kirara_Server_Setup.iss（MyAppVersion）',
          file: 'installer/Kirara_Server_Setup.iss',
          re: /#define\s+MyAppVersion\s+"([^"]+)"/,
        },
        {
          label: 'Kirara_Server_Studio.csproj（<Version>）',
          file: 'Kirara_Server_Studio.csproj',
          re: /<Version>([^<]+)<\/Version>/,
        },
      ],
      bump: 'none',
      publish: { script: 'tools/publish_all.ps1' },
      package: {
        mode: 'collect',
        from: { dir: 'bin/installer', re: /^Kirara_Server_Studio_Setup_x64\.exe$/i },
        outName: 'Kirara_Server_Studio_Setup_x64_v{version}.exe',
      },
      readme: ['README.md', 'README.en.md'],
    },
  },
  {
    key: 'api',
    dir: 'Kirara_Server-API',
    title: 'Kirara_Server-API 后端服务',
    stack: 'ASP.NET Core 10 + Aspire 13.2.4 + PostgreSQL 16/EF Core 10 + Redis + MinIO + SignalR',
    build: {
      cmd: 'dotnet',
      args: ['build', 'Kirara_Server-API.Server/Kirara_Server-API.Server.csproj', '-c', 'Debug', '--nologo'],
    },
    run: { cmd: 'dotnet', args: ['run', '--project', 'Kirara_Server-API.AppHost'] },
    specs: 'Kirara_Server-API.slnx',
    docs: ['docs/技术栈文档'],
    techDocs: 'docs/技术栈文档',
    constraints: [
      '统一响应格式 ApiResponse<T>：{ success, data, timestamp } / { success, error, timestamp }',
      '客户端接入遵循「新建 Remote*Service 实现 I*Service + DI 替换注册」，无需改 ViewModel/UI',
      '数据库初始化走手动 SQL：psql -h localhost -p 5888 -U kirara -d kirara -f docs/sql/init.sql',
    ],
    release: {
      // 分章重构后技术栈文档里不再有 `kirara-api:X.Y.Z` 字面量，版本真相落在 compose 与 .env 模板
      // （`.env` 本身 gitignore、不在仓库里，只能当部署期覆盖，不能当版本源）。
      versionFrom: [
        {
          label: 'docker-compose.yml（KIRARA_API_IMAGE_TAG 默认回退）',
          file: 'docker-compose.yml',
          re: /KIRARA_API_IMAGE_TAG:-(\d+\.\d+\.\d+)/,
        },
        {
          label: '.env.example（KIRARA_API_IMAGE_TAG）',
          file: '.env.example',
          re: /^\s*KIRARA_API_IMAGE_TAG=(\d+\.\d+\.\d+)\s*$/m,
        },
      ],
      bump: 'patch',
      package: {
        mode: 'docker-tar',
        image: 'kirara-api',
        tarName: 'kirara-api-{version}.tar',
        precheck: {
          cmd: 'dotnet',
          args: ['build', 'Kirara_Server-API.Server/Kirara_Server-API.Server.csproj', '-c', 'Release', '--nologo'],
        },
      },
      preflight: [{ kind: 'docker', why: 'docker build / docker save 需要 Docker 守护进程在运行' }],
      readme: [],
    },
  },
  {
    key: 'media',
    dir: 'Kirara_Media',
    title: 'Kirara_Media 双端客户端（Android + iOS）',
    stack:
      'Kotlin Multiplatform + Compose Multiplatform 共享 UI（:shared）+ Koin；Android 壳 Jetpack Compose + Hilt + OkHttp + Coil，iOS 壳 SwiftUI + WKWebView',
    build: {
      cmd: 'gradlew.bat',
      args: ['assembleDebug', '--console=plain'],
    },
    apk: 'app/build/outputs/apk/debug/app-debug.apk',
    specs: 'settings.gradle.kts',
    docs: ['app/docs/技术栈文档', 'README.md', 'iosApp/README.md'],
    techDocs: 'app/docs/技术栈文档',
    constraints: [
      '不跑单元测试（用户明确要求）：验证 = 构建 + 实机/模拟器验证',
      'versionCode 每次对外发布必须递增；覆盖升级须用同一 release keystore 签名',
      'Gradle 9.6.0 / JDK 17 / Android SDK 37；依赖走阿里云镜像',
      '构建后清理用 gradlew --stop（安全，只影响 Gradle）',
      'iOS 目标只有 iosArm64 + iosSimulatorArm64 —— 不要加 iosX64（CMP≥1.11 / Coil≥3.5 已停发该变体）',
      '版本锁 kotlin 2.2.21 / CMP 1.10.3 / ktor 3.3.0 / coil 3.3.0：Apple klib ABI ≤ 2.2.0，升任一都要连 Kotlin 一起升',
      ':shared 的 iOS framework 必须在 build.gradle.kts 里显式 binaries.framework 声明，否则 linkDebugFramework* 任务根本不存在',
    ],
    ios: {
      title: 'iOS（SwiftUI 薄壳 iosApp + :shared 的 CMP UI）',
      bundleId: 'com.akeno6388.kirara.media.ios',
      targets: ['iosArm64', 'iosSimulatorArm64'],
      versionLock: 'kotlin 2.2.21 / CMP 1.10.3 / ktor 3.3.0 / coil 3.3.0（Apple klib ABI ≤ 2.2.0）',
      klibTasks: [':shared:compileKotlinIosArm64', ':shared:compileKotlinIosSimulatorArm64'],
      linkTasks: [':shared:linkDebugFrameworkIosSimulatorArm64', ':shared:linkDebugFrameworkIosArm64'],
      script: 'iosApp/run-simulator.sh',
      device: 'iPhone 18 Pro',
      evidenceDir: 'iosApp/.tmp/ios-evidence',
      shots: ['01-login.png', '02-logged-in.png', '03-wkwebview.png', '04-wkwebview-clean.png'],
      javaHome: '~/Developer/jdk-21.0.13+9/Contents/Home',
      simGui: '/Applications/Xcode.app/Contents/Applications/DeviceHub.app',
      docs: [
        'app/docs/Kirara Media iOS P0 Mac 执行清单.md',
        'app/docs/Kirara Media iOS 迁移路线.md',
        'iosApp/README.md',
      ],
      pitfalls: [
        'Xcode 的 Run Script 不读 ~/.zshrc：Compile Kotlin Framework 阶段必须显式 export JAVA_HOME',
        'Kotlin 的 initKoinIos() 在 Swift 里叫 doInitKoinIos()（Kotlin/Native 给 init 前缀加 do）',
        '本机没有 Simulator.app：模拟器 GUI 是 Xcode 27 的 DeviceHub.app；可复现取证只走 simctl + 截图',
        'simctl 不能打字也不能点击：键盘 / IME / 手动登录只能 DeviceHub 人肉复核',
        'WKWebView：setCookie 必须等回调再 load；Cookie 不需要 flush（Android 才需要）',
        '路由钩子必须 documentStart 注入，pushState + replaceState 都监听，且只认「最后一个」事件',
        '原生视图宿主页里别用状态对象当 LaunchedEffect 的 key（协程会被取消，日志只剩第一行）',
        'NS_ENUM 在 Kotlin/Native 是枚举类（WKUserScriptInjectionTime.Xxx）；NSDate.distantPast 要单独 import',
        'HTTP 4xx/5xx 不走 didFailNavigation，要读 decidePolicyForNavigationResponse 的 statusCode',
      ],
    },
    release: {
      versionFrom: [
        { label: 'app/build.gradle.kts（versionName）', file: 'app/build.gradle.kts', re: /versionName\s*=\s*"([^"]*)"/ },
      ],
      bump: 'none',
      publish: { script: 'tools/build_release.ps1', versionArg: '-Version', outputArg: '-OutputDir' },
      package: {
        mode: 'script',
        outName: 'Kirara_Media_v{version}.apk',
        from: { re: /\.apk$/i },
      },
      preflight: [
        {
          kind: 'file',
          file: 'keystore.properties',
          why: 'release 包必须用固定 keystore 签名，否则无法覆盖安装已装的正式版',
        },
      ],
      readme: ['README.md'],
    },
  },
];

export const SAFETY_RULES = [
  '禁止按进程名批量杀 dotnet.exe —— VS Code C# Dev Kit 依赖它（CPS 宿主 + MSBuild 节点），误杀会导致语言服务反复重建 / VS Code 内存飙升',
  '禁止运行 dotnet build-server shutdown —— 会关闭 VS Code 复用的 MSBuild 节点，触发 C# 扩展全项目重载',
  '正确做法：只停止自己启动的进程（端口→PID→进程树），或直接 kill 对应终端会话',
  'gradlew --stop 只影响 Gradle，安全',
  '构建/测试完成后清理后台进程',
];

export const VISION_PROVIDER = 'chatecnu';
export const VISION_MODEL = 'ecnu-plus';

export function projectDir(root, project) {
  const cfg = loadWorkspaceConfig(root);
  const custom = cfg?.repos?.[project.key];
  if (typeof custom === 'string' && custom.trim()) {
    return join(root, custom.trim());
  }
  const declared = join(root, project.dir);
  if (existsSync(declared)) return declared;
  const lowered = join(root, project.dir.toLowerCase());
  if (existsSync(lowered)) return lowered;
  return declared;
}

export function findProject(key) {
  return PROJECTS.find((p) => p.key === key);
}

export function gradleInvocation(args, platform = process.platform) {
  return platform === 'win32' ? { cmd: 'gradlew.bat', args } : { cmd: 'sh', args: ['./gradlew', ...args] };
}

export function expandHome(p) {
  const s = String(p || '');
  if (!s.startsWith('~')) return s;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return `${home}${s.slice(1)}`;
}

export function gradleStep(args, platform = process.platform) {
  const inv = gradleInvocation(args, platform);
  return { cmd: inv.cmd, args: inv.args, line: `${inv.cmd} ${inv.args.join(' ')}`, macLine: `./gradlew ${args.join(' ')}` };
}

export function iosPlan(ios, repoDir, platform = process.platform) {
  const evidence = join(repoDir, ios.evidenceDir);
  return {
    klib: gradleStep([...ios.klibTasks, '--console=plain'], platform),
    link: gradleStep([...ios.linkTasks, '--console=plain'], platform),
    script: { cmd: 'bash', args: [ios.script], line: `bash ${ios.script}`, macLine: `bash ${ios.script}` },
    evidence,
    screenshots: ios.shots.map((s) => join(evidence, s)),
    logPath: `xcrun simctl get_app_container booted ${ios.bundleId} data/Documents/kirara.log`,
    runnableHere: platform === 'darwin',
    simGui: ios.simGui,
  };
}

/**
 * 平台感知的构建命令行（brief / prompt 的「构建命令」用）。
 *
 * `p.build.cmd` 登记的是 Windows 形态（`gradlew.bat`）；直接拼给外部实现者，
 * macOS 上会照着跑一条不存在的命令（4 次真实外协的 brief 4/4 都是 `gradlew.bat`）。
 * gradle 项目在非 Windows 上走 `gradleInvocation`，其余工具链原样返回。
 */
export function buildCommandLine(p, args = p.build.args, platform = process.platform) {
  if (p.build.cmd === 'gradlew.bat') {
    const inv = gradleInvocation(args, platform);
    return `${inv.cmd} ${inv.args.join(' ')}`;
  }
  return `${p.build.cmd} ${args.join(' ')}`;
}

export function buildLineFor(p, platform = process.platform) {
  const base = `${p.build.cmd} ${p.build.args.join(' ')}`;
  if (!p.ios) return base;
  if (platform === 'darwin') {
    const plan = iosPlan(p.ios, '', platform);
    return (
      `${plan.klib.macLine}（klib 门禁）→ ${plan.link.macLine}（链接）` +
      `→ ${plan.script.macLine}（模拟器自检 + 截图）`
    );
  }
  return (
    `${base}（Android） | iOS: ${p.build.cmd} ${p.ios.klibTasks.join(' ')}` +
    '（Windows 只能编 klib）；链接 / Xcode 出包 / 模拟器自检只能在 macOS'
  );
}

export function powershellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  for (const c of [
    join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join(sysRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]) {
    if (existsSync(c)) return c;
  }
  return 'powershell.exe';
}

export function powershellArgs(scriptRel, extra = []) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptRel, ...extra];
}

export function listScreenshots(dir, max = 8) {
  try {
    return readdirSync(dir)
      .filter((n) => /\.(png|jpe?g)$/i.test(n))
      .sort()
      .slice(0, max)
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}
