# ADR: 安全边界加固、核心可靠性原语与跨适配器一致性收口

- **日期**：2026-12-12
- **状态**：已实施（Accepted & Implemented）
- **涉及范围**：`@sessionport/core`、全部 12 个适配器包（`packages/adapters/*`）、`@sessionport/cli`（`sesport`）、`apps/desktop`、`.github/workflows/*`、`scripts/*`、`SECURITY.md`、`RELEASING.md`

---

## 1. 背景

在 `v0.1.23` 的全仓只读安全与工程评估中，确认了若干高危安全边界与跨模块一致性问题：

1. **Electron IPC 与自动更新器信任边界过宽**：Renderer 可直传任意 `summaryCommand` 触发 Shell 执行、直传任意 GitHub CDN URL / 省略 `SHA256SUMS.txt` 绕过更新校验、直传任意 `outPath` / `filePath` / `stateHome` 读写删文件，且打包版未守卫 `ELECTRON_RENDERER_URL` / `SESSIONPORT_SMOKE*` 并缺少 CSP 与 `will-navigate` 拦截。
2. **适配器本地文件与网络边界缺口**：`command-code` / `step-code` 会直接读取 IR `image.ref` 指向的本地任意路径并 Base64 内联；`antigravity` 未校验 `lsAddress` 为回环地址且存在环境变量默认触发（opt-out）行为；8 个适配器存在 Session/Agent ID 路径穿越；`opencode` Windows 执行路径存在 `cmd.exe /d /c` 注入风险；`archive.ts` 存在清单重复引用内存放大 DoS；`ReaderBlocks.tsx` `HEADING_RE` 与 `renderInline` 存在 ReDoS / 平方退化。
3. **跨适配器数据一致性与可靠性短板**：`dsh` `sync` 单位与 `countTarget` 不一致必报 `diverged`；`codex` `appendCodexDelta` 破坏 `.jsonl.zst`；`command-code` `dryRun: true` 仍写活库；`merge.ts` 位置 ID 误锚定与重复短消息丢轮次；`registry.json` 非原子写 + 非 LIFO 撤销抹除较新记录；`tools.ts` `kimi-code`/`step-code` 秒级 `timeout` 被当成毫秒；6/8 SQLite 适配器缺 `PRAGMA busy_timeout`；9 个适配器存在静默丢数据；CLI `sync`/`merge-back --to cursor` 绕过 `--confirm-real`、`verify` 静默回落 DSH、缺少 `--version` 与子命令 `--help`；`release.yml` 缺少前置测试/打包/严格 Changelog 门禁。

---

## 2. 备选方案与权衡

### 2.1 Electron IPC 摘要命令与文件访问
- **方案 A**：继续允许 Renderer 传入字符串命令或任意路径，在主进程做黑名单过滤。
  - *否决原因*：黑名单无法抵御 Shell 元字符与路径变体，难以验证完备性。
- **方案 B（采用）**：白名单 + 主进程托管状态。
  - IPC 彻底移除 `summaryCommand` 字符串，改为严格枚举 `summaryEngine: z.enum(['claude', 'codex'])`，在 `dsh/src/write.ts` 以 `shell: false` 固定参数执行（CLI 端保留 `--summary-cmd` 向后兼容）。
  - 自动更新器由主进程 `checkForUpdates` 缓存官方 `LyaQanYi/Sessionport` Release 资产，Renderer 仅传版本/tag；全平台强制 `SHA256SUMS.txt` 校验。
  - 移除 IPC 侧 Renderer 可直传的 `outPath` / `stateHome`；6 个文件读取通道改用仅由 `dialog.showOpenDialog` 登记的主进程 `FileReadAllowlist`。

### 2.2 IR `image.ref` 本地路径与 Antigravity 本地 API
- **方案 A**：保持静默读取本地绝对路径与环境变量自动触发 API。
  - *否决原因*：导入不可信 `.ir.json`/`.zip` 时会造成本机敏感文件外泄，且违背 `AGENTS.md` 核心原则 #1（Local-first、仅用户显式 opt-in 才发起网络交互）。
- **方案 B（采用）**：
  - `command-code` 与 `step-code` 默认禁止读取本地任意绝对路径（降级为文本引用并写入 `LossCollector`），仅保留白名单 MIME（`png/jpeg/gif/webp`）且不超过 10 MiB 的 `data:image/*;base64,...` 内联图片。
  - `antigravity` 强制通过 `isLoopbackUrl` 校验回环地址，并将 `CreateConversation` API 改为显式 opt-in（`createConversation === true && handoffOnly !== true`），CLI 配套 `--create-conversation`，桌面端默认 `handoffOnly = true`。

### 2.3 核心可靠性原语下沉与差量撤销
- **方案 A**：在各适配器分别修补临时文件、锁与 `PRAGMA busy_timeout`。
  - *否决原因*：容易遗漏且跨平台退避/清理语义难以一致。
- **方案 B（采用）**：在 `@sessionport/core` 新增零第三方依赖共享原语（`isSafePathSegment` / `assertSafePathSegment` / `isLoopbackUrl`、`writeFileAtomic` / `writeFileAtomicAsync` / `withStateLock` / `readFileHead`、`openSqliteSafe` / `hasSqliteTable` / `runSqliteTransaction`），统一服务全部 12 个适配器与 CLI；`history.ts` 改为记录并回滚按 `refKey` 粒度的 `RegistryDeltaEntry[]`，避免非 LIFO 撤销抹除较新同步记录。

---

## 3. 最终决定与关键影响

1. **安全边界全面收紧（可能涉及的显式行为变化）**：
   - Antigravity 本地 API 调用改为显式 opt-in（API 传 `createConversation: true`，CLI 传 `--create-conversation`），仅允许回环地址。
   - `command-code` / `step-code` 不再隐式读取本地绝对路径图片文件；不可信 IR 中的本地路径将降级为文本引用并显式报告损耗。
   - Desktop 自动更新全平台强制要求 `SHA256SUMS.txt`；IPC 严格拒绝未通过文件对话框授权的 `filePath` 以及 Renderer 传入的 `summaryCommand`/`outPath`/`stateHome`。
   - CLI `sync --to cursor` 与 `merge-back --to cursor` 与 `push` 对齐，写入真实 Cursor DB 时必须显式传入 `--confirm-real`；`verify --agent <unknown>` 改为明确报错退出而非回落 DSH。
2. **数据一致性与核心算法升级**：
   - `dsh` `sync` 统一以原生行计数；`codex` 原地安全解压-追加-重压缩 `.jsonl.zst`；`command-code` `dryRun` 不再触碰活库；`cursor` / `command-code` 默认备份迁至 `sessionportHome()/backups/*`。
   - `merge.ts` 锚点同时校验 `id` 与 `hash` 并采用自适应窗口哈希；`tools.ts` 统一毫秒内部单位（`timeoutMs`）与严格键集比对；所有发现的静默丢数据点补齐 `LossCollector` 与英文 `dataMessages.ts` 映射。
3. **发布与 CI 门禁**：
   - `.github/workflows/release.yml` 增加前置 `preflight` Job（类型检查、全量测试、`pack:check`、三处版本号与 tag 一致性、`extract-changelog.mjs --strict`），不通过则阻断发布。

---

## 4. 后续演进（Phase 2 / Phase 3 留待后续版本）

- 将 `packages/core/src/sessions.ts` 反向导入 12 个适配器重构为声明式 `AdapterRegistry` + 共享编排层（消除循环依赖与 CLI/Desktop 编排重复）。
- 落地 `sessionport scan` 脱敏引擎与 IR `v0.2` 内联二进制资产/分支元数据规范。
