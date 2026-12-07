# Devin CLI / Desktop 本机存储格式与适配器说明

实测版本：**Devin CLI `3000.15.14`**（commit `cfa79668e1a5`）/ **Devin Desktop `3.15.14`**（macOS `/Applications/Devin.app`，`CFBundleIdentifier: com.exafunction.windsurf`，`product.json` 内 `applicationName: "devin-desktop"`）。

---

## 1. CLI 与 Desktop 是否共用存储

结论：**本地会话完全共用同一个 SQLite 数据库**，无需像 `claude-code` / `claude-desktop` 那样拆成两个适配器：

- `/Applications/Devin.app` 在 `Contents/Resources/app/extensions/windsurf/devin/bin/devin` 内嵌完整 `devin` CLI（Rust `chisel` / `affogato` 引擎），桌面端本地对话通过后台 `devin daemon` / `devin acp` 驱动。
- 两者读写同一主数据库：
  - **macOS / Linux**：`${XDG_DATA_HOME:-~/.local/share}/devin/cli/sessions.db`
  - **Windows**：`%APPDATA%\devin\cli\sessions.db`（备选 `%LOCALAPPDATA%\devin\cli\sessions.db` / `~/.local/share/devin/cli/sessions.db`）
  - **环境变量覆盖**：`CHISEL_SESSION_DB`（直接指向 `.db` 文件）、`DEVIN_SESSIONS_DIR`（目录）；Sessionport 另支持 `SESSIONPORT_DEVIN_HOME`。
- **桌面端私有缓存与云端会话差异**：
  - `~/Library/Application Support/Devin/User/acp-messages/*.db` 与 `User/globalStorage/state.vscdb` 里的 `windsurf.acp.messageStore.session.acp/devin-cli/<id>`、`devin.desktopShell.localSessionAnnotations.<org>` 属于桌面 UI 缓存与折叠/归档标注，不是主数据源。
  - Devin Cloud 远端会话（`devin-cloud/devin-*`）托管于云端，不落本地 `sessions.db`，不在本机适配器范围内。

---

## 2. `sessions.db` SQLite Schema（`refinery` v21）

关键表结构如下（外键启用，WAL 模式）：

1. **`refinery_schema_history` & `app_state`**：
   - `refinery_schema_history` 记录 `1..21` 共 21 步迁移与 checksum；新库初始化时写入 `schema_compat_version = '0'` 到 `app_state`。
2. **`sessions`**：
   - 主键 `id`（常见为 `<adj>-<noun>` slug 或自定义 ID）。
   - `working_directory`、`backend_type`（通常 `'windsurf'`）、`model`、`agent_mode`（`auto` / `accept-edits` / `smart` / `bypass` 等）。
   - `created_at` / `last_activity_at`：Unix **秒级**整数。
   - `title`、`main_chain_id`（指向主链最后一条 `message_nodes.node_id`）、`hidden`（`0` 为可见）。
3. **`message_nodes`**：
   - `(session_id, node_id)` 唯一键，通过 `parent_node_id` 构成消息森林（`NULL` 为根节点）。
   - `created_at`：Unix 秒级整数。
   - `metadata`（JSON）：含 `summarized_from`（指向被压缩前的节点）、`is_system_prefix`、`num_tokens_preceding`、`extensions`。
   - `chat_message`（JSON）：
     - `role: 'system'`：运行时注入上下文或压缩摘要（`metadata.extensions['devin-rs/summary']`）。
     - `role: 'user'`：真实用户输入标有 `metadata.is_user_input === true`；`telemetry.source === 'cache_keepalive'` / `barista/prompt_cache_footer` 为 prompt cache 保活占位行。
     - `role: 'assistant'`：包含 `content`、可选 `thinking`、可选 `tool_calls: Array<{ id, name, arguments, index, kind: 'function' }>`。
     - `role: 'tool'`：包含 `tool_call_id`、`content`、`metadata.extensions['chisel/tool_result_meta']`（`{ success, failure_reason?, kind }`）及可选 `chisel/tool_failure`、`subagent/agent_id`。
   - 配套触发器 `message_search_after_insert/delete/update` 将 `assistant` 与 `is_user_input = 1` 的 `user` 文本同步至 `message_search` FTS5 虚表。
4. **`subagent_heads`**：
   - `(session_id, agent_id)` -> `chain_node_id` + `updated_at`（Unix 秒），指向同一 `message_nodes` 表中从 `parent_node_id = NULL` 起步的独立子代理链（在主链之外，通常由主链 `tool` 消息的 `metadata.extensions['subagent/agent_id']` 与 `system` 消息的 `subagent/profile_name` 关联）。

### 实测 `thinking` 反序列化约束

针对真实 `devin 3000.15.14` 实测 `devin acp --process-model in-process`（`initialize` -> `session/list` -> `session/load`）发现：

- Rust 端反序列化 `chat_message.thinking` 时，要求 **`signature` 必须是 `string`（不能省略，也不能为 `null`）**；若为 `null` 或缺省，`session/load` 会直接返回 `-32603 Internal error`。
- 跨源保留明文推理时写入 `{ thinking, signature: "", signature_type: "anthropic", is_stale: true }` 后，`session/load` 正常通过并回放 `session/update: agent_thought_chunk`。

---

## 3. 内置工具归一（`packages/core/src/tools.ts`）

| Devin 原生工具 | 关键参数 | CanonicalTool | `tool_result_meta.kind` |
|---|---|---|---|
| `exec` | `command`, `workdir`, `timeout`（毫秒） | `shell` / `list` | `execute` |
| `read` | `file_path`, `offset`, `limit` | `read` | `read` |
| `write` | `file_path`, `content` | `write` | `edit` |
| `edit` | `file_path`, `old_string`, `new_string` | `edit` | `edit` |
| `grep` | `pattern`, `path`, `glob_pattern`, `output_mode`, `case_insensitive` | `grep` | `search` |
| `find_file_by_name` | `pattern`, `path` | `glob` | `search` |
| `todo_write` | `todos`（`{ content, status }`） | `todo` | `other` |

其余专属工具（`get_output`、`kill_shell`、`run_subagent`、`read_subagent`、`sidekick`、`ask_user_question`、`web_search`、`webfetch`、`code_search`、`request_scope`）在保留原名时记为原生工具或未映射记录。

---

## 4. 恢复与验收方式

- **CLI 恢复**：`devin -r <sessionId>`（在对应 `working_directory` 下；桌面端同一工作区侧栏也会读取同一 `sessions.db`）。
- **无头验收**：`sessionport verify --agent devin --id <sessionId> [--resume]`
  - 结构校验检查 DB schema、`main_chain_id` 无环连通、`chat_message` JSON 合法性、`thinking.signature` 非 `null` 字符串不变量与 `subagent_heads` 有效性。
  - `--resume` 启动隔离环境变量（`CHISEL_SESSION_DB` / `DEVIN_SESSIONS_DIR`）的 `devin acp --process-model in-process`，实测 `session/list` 与 `session/load` 能否无错回放全部事件。
