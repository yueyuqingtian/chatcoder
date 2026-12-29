# 发布流程

推送 tag 即发布：GitHub Actions 在 Windows 机器上完整打包、自检、发布到 GitHub Releases，
自建更新源由服务器定时直接从 GitHub 拉取，本机全程不需要打包环境、不需要服务器凭据。

```
提交版本号与更新内容 → git push origin v<版本>
        │
        ▼
GitHub Actions（.github/workflows/release.yml，windows-latest）
  build-release.ps1 -CI：桌面操控内核 / ripgrep / 厂商运行时 → 纯 Vue 前端审计 → Rust release --locked
                       → 更新说明（CHANGELOG 当前版本区块）→ electron-builder → 安装包自检
  发布：先建草稿、上传三件套（安装包 / blockmap / latest.yml），再公开
        │
        ▼
自建源服务器（/opt/chatcoder-updates/sync-updates.sh，systemd 定时器每 5 分钟）
  比对 GitHub 最新正式版的 latest.yml → 有新版本：下载 → sha512 校验 → 原子部署 → 刷新更新历史 → 清理旧版本
        │
        ▼
客户端：镜像 → 自建源（快速通道）→ GitHub，三条线路拿到的都是同一份安装包与更新说明；
镜像线路走本机直连、只用一个连接（gh-proxy 对多连接并发会降速）
```

## 发一个新版本

1. 把 `package.json` 的 `version` 改成新版本号，`CHANGELOG.md` 写好对应的 `## v<版本>` 区块（规范见 AGENTS.md 第 3 节），提交并推送。
2. 打 tag 并推送：

   ```bash
   git tag v0.9.1
   git push origin v0.9.1
   ```

3. 在仓库的 Actions 页查看「发布安装包」，约 30～40 分钟完成。tag 与 `package.json` 版本不一致、`CHANGELOG.md` 缺少该版本区块时会在第一步直接失败，不会产出半成品。
4. 发布完成后最多 5 分钟，自建源会自动拉到新版本；客户端每 20 分钟检查一次更新。

版本号带 `-`（如 `v1.0.0-beta.1`）时会发布为预发布版：GitHub 上可见，但不会成为「最新正式版」，自建源与客户端都不会推送它。

## 手动重跑 / 只打包不发布

Actions →「发布安装包」→ Run workflow：

- 填已有的 tag：按该 tag 重新打包，并覆盖同名 Release 的资产与说明；
- 不填 tag：只打包当前分支，三件套作为本次运行的 Artifacts 保留 7 天，不发布。

## 凭据与发布配置

新版安装包不携带模型账号、真实数据库、旧 Python 后端或 `.env`；模型凭据由使用者在本地配置。旧版的 SERVER_ENV 打包参数不再适用，不要将密钥作为公共安装包的默认配置。

## 自建更新源（一次性安装）

服务器上装好定时同步后，发版不再需要任何本机操作：

```bash
python tools/sync-updates.py --install
```

它会把 `tools/server-sync-updates.sh` 装到服务器的 `/opt/chatcoder-updates/sync-updates.sh`，并启用 systemd 定时器
`chatcoder-updates.timer`（没有 systemd 时写 cron）。每次只取 GitHub 上约 1KB 的 `latest.yml` 比对版本，没有新版本就立即退出。

常用命令（服务器上）：

```bash
systemctl list-timers chatcoder-updates.timer        # 下次执行时间
journalctl -u chatcoder-updates -n 50                # 最近的同步日志
/opt/chatcoder-updates/sync-updates.sh               # 立即同步一次
```

不想等定时器时，也可以在本机立即触发一次（顺带把服务器上的脚本更新为仓库最新版）：

```bash
python tools/sync-updates.py --version 0.9.1
```

额外的国内下载镜像（对象存储 / CDN）通过环境变量 `EXTRA_MIRRORS` 写进 `latest.yml` 的 `mirrors`，客户端无需发版即可使用，
见 `tools/server-sync-updates.sh` 文件头说明。

## 本地打包（兜底）

GitHub Actions 不可用时，本地仍可完整打包或发布，流程与 CI 完全一致：

```powershell
powershell -ExecutionPolicy Bypass -File build-release.ps1            # 只打包
powershell -ExecutionPolicy Bypass -File build-release.ps1 -Publish   # 打包并发布（需 gh auth login）
```

产物目录取 `package.json` 的 `build.directories.output`。本地构建依赖与 CI 一致：根目录、`client/`、`frontend/` 分别 npm ci，Rust 依赖由 `server-rs/Cargo.lock` 锁定。

`npm run dist` 与 `npm run build:all` 调用同一正式打包脚本；`npm run dist:dir` 仅生成 `<版本产物目录>-dir/win-unpacked`，不生成或发布安装器和更新文件，且运行时仍使用正式版身份。

直接运行根目录 electron-builder 或旧 `tools/run-desktop-builder.cjs` 已被禁止。老版 React+Python 仅作对照，不能产出与正式版同名的安装器。

## 发布前的自动检查

| 检查 | 位置 | 拦住什么 |
|---|---|---|
| tag 与版本号一致、CHANGELOG 有本版本区块 | 工作流第一步 | 发错版本、没有更新说明 |
| 设计规范守卫（`npm run lint:design`） | 前端构建 | 新增非令牌圆角、字面量过渡时长、左侧装饰色条、原生 title |
| Vue 审计、Rust 正式产物、桌面操控内核和厂商运行时齐全 | build-release.ps1 | 混入旧运行时、桌面能力或供应商运行时缺失 |
| 正式版自检（`tools/verify-package.cjs --release`） | electron-builder 之后 | 错误主入口/版本/发布身份、Rust 指纹不匹配、旧 Python 残留、模块/资源缺失 |
| latest.yml 版本号与更新说明 | electron-builder 之后 | 客户端检查不到新版本、看不到「更新了什么」 |
