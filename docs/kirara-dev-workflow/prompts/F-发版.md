# 任务：发版检查与打标（v0.4.0 / 0.4.1）

> 前置：批次 2（会话 D）与批次 3 文档（会话 E）都已完成，六条夹具全绿，工作区干净。
> 工作目录：C:\Users\lpais\Documents\My Project\Kirara Server Project\dsh-plugin-kirara-dev

## 1. 发版前最后一次全绿

```powershell
cd 'C:\Users\lpais\Documents\My Project\Kirara Server Project\dsh-plugin-kirara-dev'
$env:DSH_PROFILE = 'desktop-017'
$node = $env:DSH_NODE_EXECUTABLE
& $node --no-warnings scripts/handoff-test.mjs
& $node --no-warnings scripts/selftest.mjs
& $node --no-warnings scripts/doc-layer-test.mjs
& $node --no-warnings scripts/cache-budget.mjs
& $node --no-warnings scripts/host-dispatch.mjs --host (Join-Path $env:DSH_INSTALL_DIR 'node_modules')
& $node --no-warnings scripts/update-e2e.mjs
& $node scripts/deploy.mjs --check
```

另外两条与自更新有关的，发版前必须绿：`update-e2e.mjs`（离线 18 项）与 `check-kernel-parity.mjs`（与 theme 仓库内核一致）。

## 2. 写发版印章

```powershell
& $node scripts/stamp.mjs          # 写入 lib/build-info.js 的 BUNDLED_SHA
& $node scripts/stamp.mjs --check   # 只校验
```

约定（从历史提交可验证）：印章提交里写的是**上一提交**（实现提交）的 sha，所以顺序是
"先提交代码 → 再 stamp → 再提交印章 → 在印章提交上打 tag"。

## 3. 部署并确认

```powershell
& $node scripts/deploy.mjs
& $node scripts/deploy.mjs --check
```

`deploy --check` 必须打印"不变量全部满足"，并确认实现层字节数与 `lib/impl.js` 一致。

## 4. 打标

```powershell
git tag -a v0.4.0 -m "v0.4.0 — 外部强模型交接（kirara_handoff）"
git describe --tags --always
```

版本号以 `package.json` 为准（批次 2 若升到 0.4.1，tag 就用 0.4.1，两处必须一致）。

## 5. 推送（网络可能不通）

上一轮实测：`github.com:443` 时通时断，`codeload.github.com` 正常。先试：

```powershell
git push origin main --tags
```

失败就给用户**两条可粘贴的命令**（在他本地终端重试）：

```text
cd "C:\Users\lpais\Documents\My Project\Kirara Server Project\dsh-plugin-kirara-dev"
git push origin main --tags
```

不要改成 force push，不要改写历史。

## 6. 验收清单

- [ ] 七条夹具全绿（含 update-e2e 与 check-kernel-parity）
- [ ] `BUNDLED_SHA` == 实现提交的 sha（不是印章提交自己的 sha）
- [ ] `deploy.mjs --check` 通过
- [ ] `git tag` 存在且指向印章提交
- [ ] 推送成功，或已把两条手动命令交给用户
- [ ] 记录：版本号、tag、commit sha、profile 版本

## 7. 交付

回执写：版本号 / tag / 印章 sha / 七条夹具结果 / 推送是否成功 / 遗留问题。
**不要**重启 DSH —— 用户会在需要时自己重启；本任务只保证磁盘上的副本是最新的。
