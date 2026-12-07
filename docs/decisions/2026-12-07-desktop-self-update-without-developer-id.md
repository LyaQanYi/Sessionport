# 桌面端 GitHub Releases 自更新设计决策（无 Developer ID 签名环境）

- **日期**：2026-12-07
- **状态**：已采纳（Implemented on `main`）
- **关联模块**：
  - [`.github/workflows/release.yml`](../../.github/workflows/release.yml)
  - [`apps/desktop/src/main/updater.ts`](../../apps/desktop/src/main/updater.ts)
  - [`apps/desktop/src/main/ipc.ts`](../../apps/desktop/src/main/ipc.ts)
  - [`apps/desktop/src/renderer/src/updatePreferences.ts`](../../apps/desktop/src/renderer/src/updatePreferences.ts)
  - [`apps/desktop/src/renderer/src/pages/SettingsPage.tsx`](../../apps/desktop/src/renderer/src/pages/SettingsPage.tsx)

## 背景

Sessionport Desktop 当前通过 GitHub Actions 在无 Apple Developer ID / Windows Authenticode 商业代码签名证书的情况下发布桌面安装包：

- **macOS**：`electron-builder.yml` 保持 `mac.identity: null`，通过 `afterPack` 脚本执行深度 ad-hoc 签名（`codesign --sign -`），生成 `arm64` / `x64` 的 `.dmg` 与 `*-mac.zip`；
- **Windows**：构建未签名的 `*-win-x64-setup.exe`（NSIS 安装包）。

用户希望在桌面端 **设置 → 关于** 页面提供「检查更新」、更新渠道选择（稳定版 / Beta）及自动检查开关，并能一键安装更新。同时 `AGENTS.md` 明确要求：**Local-first、零遥测、最小运行时依赖**。

## 备选方案

1. **接入 `electron-updater`（Squirrel.Mac + NSIS）**：
   - 优点：Electron 生态标准方案。
   - 缺点：引入额外第三方运行时依赖；需要上传并维护 `latest-mac.yml` / `latest.yml` metadata；最关键的是 **macOS Squirrel.Mac 在没有有效 Apple Developer ID 签名时会直接拒绝静默更新**，无法在 ad-hoc 签名下完成 `.app` 替换，反而带来复杂的报错路径。
2. **仅打开浏览器跳转到 GitHub Releases**：
   - 优点：实现最简单、零风险。
   - 缺点：体验割裂，用户仍需手工分辨 `arm64-mac.zip` / `x64.dmg` / `win-x64-setup.exe`，缺少进度展示与统一校验。
3. **内置轻量 GitHub Releases API 检查 + `SHA256SUMS.txt` 校验 + 平台感知安装/降级（采用方案）**：
   - 仅使用 Node 24 内置 `fetch`、`node:crypto`、`node:fs`、`node:child_process`（零新增依赖）；
   - CI Release 流水线统一为全部构建产物生成并附带 `SHA256SUMS.txt`；
   - macOS 已安装 `.app` 包在完整通过 **HTTPS 白名单跳转检查 → `SHA256SUMS.txt` 摘要校验 → `/usr/bin/codesign --verify --deep --strict`** 后执行原子替换并 `open -n` 重启；
   - 在开发模式、只读卷（`/Volumes/...`）、App Translocation（`/AppTranslocation/`）、目标目录不可写或旧版缺失 `SHA256SUMS.txt` 时，安全降级为下载并打开 `.dmg`（有 `SHA256SUMS.txt` 时仍强制校验）；
   - Windows 校验可选 `SHA256SUMS.txt` 后拉起 NSIS `.exe` 并退出进程以便安装程序覆盖文件。

## 最终决定

采纳 **方案 3**：

1. **隐私与默认关闭原则**：启动自动检查开关（`sessionport.updatePrefs.autoCheck`）**默认关闭（opt-in）**；仅当用户主动点击「检查更新」或显式打开开关后（每隔 12 小时）才请求 GitHub Releases API；`SESSIONPORT_SMOKE=1` 下严格禁止自动联网。
2. **渠道策略与无降级切换**：`Stable` 仅选择正式版本（同时过滤 `prerelease === true` 与含 SemVer 预发布后缀的 tag）；`Beta` 选择全部发布中 SemVer 最高版本；从 Beta 切回 Stable 只清零陈旧推荐结果，**绝不强制降级**。
3. **安全边界**：
   - 资产下载、Redirect 每一跳均强制通过 `isTrustedDownloadUrl` 校验（仅放行本仓库 GitHub Release 路径及 GitHub 官方资产 CDN），External URL 通过 `isTrustedReleasePageUrl` 校验；
   - 若 Release 附带 `SHA256SUMS.txt` 但文件校验不匹配（`updater.checksumMismatch`）或 `codesign --verify --deep --strict` 不通过（`updater.codesignFailed`），直接中止安装并删除临时文件，**不降级放行**；
   - macOS `.app` 替换通过 `/bin/sh -c ... "$1" "$2" "$3" "$4"` 位置传参完成，绝不向 shell 命令行拼接路径字符串，且保留迁移失败时的 backup 回滚逻辑。
4. **CLI 保持纯粹**：不在 `sesport` CLI 中增加联网自更新命令，CLI 更新继续由包管理器（`npm` / `pnpm`）管理。

## 取舍与影响范围

- **正面收益**：在无需付费 Apple Developer 证书的前提下提供完整的应用内更新体验、零新增第三方运行时依赖、清晰的中英双语发布说明裁剪（自动剥离重复的首次打开提醒与对比页尾注）以及完备的离线单元测试。
- **已知取舍**：
  - 既有的 `v0.1.22` 及更早历史版本 Release 未包含 `SHA256SUMS.txt`，若用户从旧版本升级到无 `SHA256SUMS.txt` 的早期目标版本，macOS 端会自动降级为打开 `.dmg` 手动拖入（从引入 CI 修改后的下一版起将全量带有 `SHA256SUMS.txt`）；
  - 未经过 Apple 公证的 `.dmg` 降级路径仍保留了 Gatekeeper `xattr -cr /Applications/Sessionport.app` / Privacy & Security 提示说明。
