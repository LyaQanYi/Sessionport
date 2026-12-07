# 决策记录：Devin CLI 与 Devin Desktop 合一采用单一 `devin` 适配器（共用 SQLite 数据库与非破坏性 undo 边界）

- **日期**：2026-12-07
- **状态**：已采纳并实现
- **关联范围**：`@sessionport/adapter-devin`、`@sessionport/core`、`@sessionport/cli` (`sesport`)、`apps/desktop`、`research/devin-format.md`

---

## 背景

1. **是否需要像 Claude Code / Claude Desktop 一样拆成两个适配器**
   - `claude-code`（`~/.claude/projects`）与 `claude-desktop`（`~/Library/Application Support/Claude/{claude-code-sessions,local-agent-mode-sessions}`）相互隔离，CLI 与 Desktop 列表互不通用，因此必须拆分为两个 `AgentId`。
   - 实测本机 `/Applications/Devin.app`（`3.15.14`，Windsurf 壳）与内置 `devin` CLI（`3000.15.14`）后确认：Desktop 的本地会话直接运行 `devin daemon` / `devin acp`，与终端 CLI **共同读写同一数据库** `${XDG_DATA_HOME:-~/.local/share}/devin/cli/sessions.db`（Windows 默认 `%APPDATA%\devin\cli\sessions.db`）。
   - Desktop 侧的 `User/acp-messages/*.db` 与 `User/globalStorage/state.vscdb`（`windsurf.acp.messageStore.session.acp/devin-cli/<id>`、`devin.desktopShell.localSessionAnnotations.<org>`）仅承担 UI 缓存与文件夹/归档注释；而 `devin-cloud/devin-*` 是云端托管会话，不落本地 `sessions.db`。
2. **共用 SQLite 数据库带来的备份与 `undo` 安全性问题**
   - 一个真实 `sessions.db` 往往达数百 MB，且同时容纳全部历史本地会话（并常伴随 `-wal` / `-shm`）。若按普通单文件 JSONL 适配器把它放入备份快照的 `plannedPaths` / `actualPaths`，`sessionport undo` 会把整份 `sessions.db` 还原成迁移前状态甚至删库，导致同一时期用户新产生的所有其它 Devin 会话丢失。

---

## 备选方案

1. **方案 A：拆成 `devin`（CLI）与 `devin-desktop`（Desktop）两个适配器**
   - 缺点：两者底层共用同一份 `sessions.db`，会导致 Sessionport 列表里出现成对重复会话，与 Codex（CLI 与桌面端共用 `~/.codex`）的架构先例违背。
2. **方案 B：单一 `devin` 适配器，读取/写入 `sessions.db`，并沿用 `opencode` 模式的非破坏性 undo 边界（本方案）**
   - 由 `@sessionport/adapter-devin` 统一负责 `sessions.db` 的建库初始化（完整 21 步 `refinery_schema_history` + `app_state` + FTS5 触发器）、主链与 `subagent_heads` 森林读写、`appendDevinDelta` 原生尾部追加及 `devin acp` 验收。
   - 同时保留 `devin-cli:` 与 `devin-desktop:` 作为 `devin` 的源前缀与命令行别名。
   - 在 CLI 与桌面端备份管线中与 `opencode` 一致跳过整库文件拷贝/删除（`plannedPaths = []`、`actualPaths = []`），只恢复 `registry.json` 并附带显式 caveat 说明。

---

## 最终决定

采纳方案 B：

1. 新增 `AgentId` `'devin'` 与独立包 `packages/adapters/devin`（无 `@sessionport/adapter-devin` 对其它适配器的反向依赖），暴露 `readDevinSession`、`writeDevinSession`、`appendDevinDelta`、`listDevinSessions`、`verifyDevinSession`、`verifyDevinAcpSmoke` 与 `devinAdapter`。
2. `writeDevinSession` 在保留明文 `thinking`（`--keep-thinking`）时强制写入 `{ thinking, signature: "", signature_type: "anthropic", is_stale: true }`，避免触发实测发现的 Rust `devin acp session/load` 空 `signature` 反序列化失败（`-32603`）。
3. 将 `devin` 纳入 `TOOL_TARGETS` 与 `tools.ts` 工具双向映射（`exec` / `read` / `write` / `edit` / `grep` / `find_file_by_name` / `todo_write`）。
4. 将 `devin` 列入 CLI 与桌面端共享库保护名单（`writeWithBackup`、`cmdMergeBack`、`cmdImportArchive`、`runMigration`、`runImportArchive`、`runMergeBack`），确保 `undo` 永不删除或整库覆盖 `sessions.db`。

---

## 取舍与影响范围

- **取舍**：`undo` 不自动 `DELETE` `sessions.db` 内的对应行（与 `opencode` 一致），由显式备份 caveat 提示；若需要彻底从 Devin 侧清除单个会话，可运行原生 `devin rm <id>`。Desktop 的 UI 注释/云端 `devin-cloud` 会话暂不迁移。
- **影响范围**：`AgentId` 总数由 13 个扩展为 **14 个**（全部 14 家均支持读写），涉及 `packages/adapters/devin`、`packages/core`、`packages/cli`、`apps/desktop`、`research/devin-format.md` 与双语 README。
