# 决策记录：拆分国际版 `qoder` 与国内版 `qoder-cn`，共享单包实现并分两步支持 Desktop 注册

- **日期**：2026-12-03
- **状态**：已采纳（第一步、第二步均已实施并验证）
- **关联范围**：`@sessionport/adapter-qoder`、`@sessionport/core`、`@sessionport/cli` (`sesport`)、`apps/desktop`、`research/qoder-format.md`

---

## 背景

1. **国际版与国内版目录及模型配置不同**
   - 早期逆向仅针对国内版 **Qoder CN**（`~/.qoder-cn/projects/`、`QODERCN_CONFIG_DIR`、默认模型 `qfmodel`、`Qoder CN.app`）。
   - 国际版 **Qoder** 实测（`Qoder.app` `0.6.1` / `qodercli 1.1.103`）使用 `~/.qoder/projects/`（`QODER_CONFIG_DIR`）、默认模型 `qmodel_latest` 以及 `qoder` 命令入口；两者可在同一台机器上并存。
   - 若只保留单个 `qoder` 适配器并默认写死 `~/.qoder-cn`，在本机安装国际版 Qoder 时会误判为「未安装 / 0 会话」，且无法区分 `push --to` 目标以及在两版之间互迁。
2. **CLI 与 Desktop 共用 JSONL 正文，但 Desktop 侧栏读 `main.sqlite`**
   - 实测国际版 `~/Library/Application Support/com.qoder.app.stable/main.sqlite` 后确认：Desktop 的全部会话同样落在 `~/.qoder/projects/<projectKey>/<sessionId>.jsonl`，而 Desktop 侧栏列表与消息视图额外读取 `main.sqlite` 中的 `workspaces`、`chat_sessions`、`chat_session_messages`。
   - 此外，`Qoder.app` 壳版本号（`0.6.1`）与 CLI 协议版本（`1.1.103`）处于不同版本体系，`doctor` 先查 `.app` 会导致误报低于基线。

## 备选方案

1. **方案 A：仅保留单一 `qoder` 适配器并做启发式目录合并**
   - 缺点：国际版与国内版共存时无法精确控制导出写入目录与默认模型（`qmodel_latest` vs `qfmodel`），也无法原生支持 `qoder <-> qoder-cn` 互迁。
2. **方案 B：拆分为 4 个独立适配器（`qoder` / `qoder-desktop` / `qoder-cn` / `qoder-cn-desktop`）**
   - 缺点：Desktop 与 CLI 的会话文件同在 `projects/<projectKey>/<sessionId>.jsonl`，拆出 Desktop 适配器会导致读取列表出现重复会话，且与 Codex / Command Code / WorkBuddy / Step Code 采用 `--register` 登记桌面列表的架构不一致。
3. **方案 C：拆分为 `qoder`（国际版）与 `qoder-cn`（国内版）2 个适配器，共享 `packages/adapters/qoder` 实现；Desktop 可见性走同一适配器的 `--register`（本方案）**
   - 类比 `packages/adapters/claude-code` 同时导出 `claudeCodeAdapter` 与 `claudeDesktopAdapter` 的模式，通过 `variant: 'qoder' | 'qoder-cn'` 参数化路径、环境变量、默认模型、`resumeHint` 与 `doctor` 基线，核心 JSONL 读写/校验逻辑零重复。

## 最终决定

按两步推进执行方案 C：

1. **第一步（本轮完成）**：
   - 将 `AgentId` 拆分为 `qoder`（国际版 `~/.qoder`、`QODER_CONFIG_DIR`、`qmodel_latest`）与 `qoder-cn`（国内版 `~/.qoder-cn`、`QODERCN_CONFIG_DIR`、`qfmodel`），由 `packages/adapters/qoder` 同包导出 `qoderAdapter` 与 `qoderCnAdapter` 及其对应读写验证函数。
   - 兼容 Qoder `1.1.96+` 新增的 `file-history-snapshot` 元数据行（记录为 `qoder.file-snapshots-skipped` info notice），避免误报未知行告警。
   - 调整 `packages/core/src/doctor.ts` 对 `qoder` / `qoder-cn` 均优先探测 CLI 版本（`qoder` / `qodercli`、`qodercn`），再回落到 `.app` 包版本，避免 Electron 壳版本（`0.6.1`）与 CLI 基线（`1.1.x`）混淆。
   - 同步更新 CLI（`--to`、`source` 前缀、自动识别、官方 `import`、列表与校验）以及桌面端双版本目录探测与迁移路由。
2. **第二步（本轮完成，含 Desktop UI 点击加载实测修正）**：
   - **实测纠偏**：首次仅登记 `workspaces` + `chat_sessions` 并留空 `chat_session_messages` 后，Qoder Desktop 0.6.1 侧栏可见标题，但点击进入时触发的是 `chatSessions.open`（`readApplicationOpenReadModel` → `historyReader.readPage`），直接读取 `chat_session_messages`（`renderedMessageCount: 0`），不会自动从 `.jsonl` 水合（`openUseCase.execute()` 仅由内置迁移的 `preloadImportedTranscript` 触发）。
   - 因此在 [register.ts](../../packages/adapters/qoder/src/register.ts) 补全完整四表协同写入：
     - **写 `workspaces` + `chat_sessions`**：复用既有未归档、未删除的本地工作区，按 `PRAGMA table_info` 动态兼容上游 `additional_direcotries` 拼写与不同版本列集合；
     - **直写 `chat_session_messages`（v2）+ `chat_session_search_segments`**：通过 `projectQoderRowsToDesktopMessages(rows)` 将 JSONL 行投影为 Qoder v2 Envelope（`source = 'cli-import'`、`payload_schema_version = 2`、`payload_bytes`、`payload_hash = sha256(payloadJson)`，按单轮聚合 `thinking` / `text` / `tool` + `tool_result`），并同步写入搜索索引段；同 ID 覆盖重注册时先清空旧消息及 calibration 缓存再重写入。
     - **隔离 `--home` 安全护栏**：若调用方指定非默认 `--home` 但未传 `--user-data-dir`（及对应环境变量），自动跳过真实桌面库写入并记录 `qoder.desktop-register-skipped`，避免污染用户本机 Qoder Desktop 侧栏。
     - 同步打通 `verify` 的 `desktop-registered` 检查（含非空会话消息数校验）、CLI `--register` / `--user-data-dir`、桌面端服务转发及英文 loss 文案。

## 取舍与影响范围

- **取舍**：`source.agent` 与迁移历史按 `qoder` / `qoder-cn` 分开登记；两端共用的无损工具集合与 loss code 前缀保持统一使用 `qoder.*`，减少不必要的 i18n 重复词条，仅在写入 `qoder.model-pinned` 与 `qoder.cross-agent-import` 文案中区分目标显示名称；桌面注册直接按 Qoder 0.6.1 的 `BsxyMaxJ.js` v2 schema 写入 `chat_session_messages`（含精确 `payload_hash` 与搜索段）并按列集合动态过滤，既保证点击侧栏秒开即现历史对话，也保持对缺少消息表/老版本 schema 的向后兼容。
- **影响范围**：`AgentId` 为 13 个，`--register` 现已覆盖 `dsh`、`command-code`、`kimi-code`、`workbuddy`、`step-code`、`qoder` 与 `qoder-cn`，影响 `packages/adapters/qoder`、`packages/cli`、`apps/desktop` 及其单测与格式文档。
