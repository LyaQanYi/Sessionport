# 官方会话导入路径调研（2026-10-21）

结论：**ZCode、Qoder 与 Codex 各自内置了官方会话导入**，可直接复用；**Cursor 没有**（社区 feature request）。
四者的官方入口目前主要面向 GUI 操作（Codex 桌面端底层走内部 app-server RPC `externalAgentConfig/*`，同样无面向用户的 CLI import 子命令/深链），因此 sessionport 的策略是「准备源 → 引导操作 → 事后验证」。

## 1. 结论矩阵

| 目标 | 官方支持 | 机制 | 官方读取的源 | 落库位置 | 触发方式 |
| --- | --- | --- | --- | --- | --- |
| ZCode 3.15.3 | ✅ | 内置 Claude Code 迁移 | `~/.claude/projects`（及 CLAUDE_CONFIG_DIR / HOME） | `~/.zcode/v2/tasks-index.sqlite` 的 `tasks` 表（含 `migration_source`） | 首次引导「迁移会话数据」/ 设置 → 迁移会话数据（GUI） |
| Qoder 0.6.2 / Qoder CN | ✅ | 设置 → 数据导入 | `~/.workbuddy`、`~/.codex`（`$CODEX_HOME`）、Cursor `state.vscdb`（以及 Kiro IDE 等来源） | `~/.qoder/projects/<projectKey>/<uuid>.jsonl` 或 `~/.qoder-cn/projects/<projectKey>/<uuid>.jsonl` | 设置 → 数据导入 → 选择来源 → 开始导入（GUI） |
| Codex Desktop | ✅ | 设置 → 数据与隐私 → 导入 | Claude Code、Claude Desktop / Cowork、Cursor | `~/.codex/state_5.sqlite`（`threads`、`external_agent_config_imports`）+ `~/.codex/sessions/`（与 Codex CLI 共用） | 设置 → 数据与隐私 → 导入 → 从其他 AI 应用导入（GUI） |
| Cursor 3.25.9 | ❌ | 无 | — | — | 官方论坛只有 feature request；需要直接写 `state.vscdb` |

## 2. 证据

### ZCode [实测]

- `/Applications/ZCode.app` 3.15.3（`dev.zcode.app`）。
- 解包 `app.asar` 后，`out/main/chunk-ZCWQ2IP2.js` 中存在 `ClaudeNativeSessionImportRepo`：

      getNativeProjectsRoots(){ let t=new Set; t.add(Mw()); ... [...t].map(a=>lr(a,".claude","projects")) }
      readJsonLinesFileHead(...)   // 读 Claude transcript 头部
      shouldIgnoreClaudeNativeTranscriptDir(...)  // 跳过 subagents/worktree

- 渲染层 i18n：`occupationOnboarding.migration` = 「迁移会话数据」，`occupationOnboarding.migrationDescription` = 「从 Claude Code 迁移历史会话数据」；
  另有 `settings.migration.reason.session_not_found_or_workspace_mismatch` 等失败原因文案，说明在设置里也有迁移入口。
- 导入结果落在 `~/.zcode/v2/tasks-index.sqlite`：`tasks` 表有 `migration_source`、`workspace_path`、`task_id` 等列。
- ZCode CLI（`Resources/glm/zcode.cjs`，0.16.9）只有 `--resume`/`--continue`/`-p`/`tui`/`app-server`，**没有 import/migrate 子命令**。

### Qoder [实测]

- `/Applications/Qoder CN.app` 0.4.8（`com.qodercn.app.stable`）。
- 解包 `app.asar` 后，主进程 `electronMain.js` 里存在 WorkBuddy 来源识别与导入逻辑：

      Lhe={quest:..., qoderWork:..., workbuddy:dhe}
      YAe=/(?:~\/|\$HOME\/|%USERPROFILE%[\\\/]|Path\.home\(\)\s*\/\s*)\.(?:workbuddy(?:-ai)?|codebuddy)(?:[\\\/]|\b)/iu

- 渲染层 i18n（`out/renderer/assets/DIR8HOYO.js`）：`importDataAction`「导入数据」、`importStart`「开始导入」、
  `importSessionsViewInSettings`「可在设置 - 数据导入中查看进度」、`importSessionsStartedInBackground`、
  `importSessionsNothing`、`importSessionToStore` 等；导入项包含会话、MCP 连接器、记忆（`importMcpAllFailed` / `importMemoryAllFailed`）。
- 官方导入器自己扫描来源 app 的本地数据，写入 `~/.qoder-cn/projects`；不需要第三方写它的格式。
- Qoder 没有独立 CLI（`qodercli` 是内置 agent runtime），也没有 import 深链。

- **补充（2026-12-04，基于 `/Applications/Qoder.app` `0.6.2` 实测）**：
  - 解包 `app.asar` 后，`out/main/chunks/DHDYjwhj.js` 与 `out/renderer/assets/D1wVF1_s.js` 证实 Qoder 的「设置 → 数据导入」除了 WorkBuddy（`workbuddy`）外，还原生支持 **Codex**（`product="codex"`，扫描 `CODEX_HOME` / `~/.codex` 下的 `sessions/` 与 `archived_sessions/`）与 **Cursor**（`product="cursor"`，读取 `state.vscdb`），同时也支持 Kiro IDE（`kiroIde`）及 Qoder Quest / QoderWork 等内部来源；不仅迁移会话，还可同步迁移 MCP / 记忆 / 技能。

### Codex [实测]

- 本机实测入口：`/Applications/ChatGPT.app`（macOS bundle ID `com.openai.codex`；Codex Desktop 路由 `/settings/import`，设置 → 数据与隐私 → 导入 → 从其他 AI 应用导入）。
- 解包 `app.asar` 与 `webview.asar` 后，渲染层与 app-server RPC 定义确认：
  - 来源支持枚举：`claude-code`（Claude Code）、`claude-cowork`（Claude Cowork / Claude Desktop）、`cursor`（Cursor）。
  - 协议入口：`externalAgentConfig/detect` 检测可导入项目，`externalAgentConfig/import/*` 执行导入；可导入项类型覆盖 `CONFIG`、`AGENTS_MD`、`SKILLS`、`COMMANDS`、`SUBAGENTS`、`HOOKS`、`PLUGINS`、`MCP_SERVER_CONFIG`、`MEMORY`、`SESSIONS`。
- Codex Desktop 与 Codex CLI **共用 `~/.codex`（`$CODEX_HOME`）**：会话索引落在 `~/.codex/state_5.sqlite`（含 `threads` 与 `external_agent_config_imports` 表），rollout 文件落在 `~/.codex/sessions/`，CLI 与桌面端可互见，无需像 Claude Code / Claude Desktop 那样拆成两个适配器。

### Cursor [实测 + 官方文档 + 仓库]

**官方文档**：cursor.com/llms.txt 全量索引里没有任何「会话导入」文档；只有
`/help/getting-started/migrate-vscode`、`migrate-jetbrains`（迁移设置/扩展）和 Cloud Agent API 的
environment history（远端环境历史，不是本地 chat）。结论：**没有文档化的 Claude Code/Codex 会话导入**。

**但 Cursor 3.25.9 里有开发者导入命令**（`f1` 默认 true，命令面板可见，category=Developer）：

- `developer.exportChat` — `Export Chat (Developer)`：把当前 composer 导出成 **Cursor Chat export JSON**，
  结构为 `{ version: 1, name, conversationState: base64(protobuf), blobs: { key: base64 } }`。
- `developer.importChat` — `Import Chat... (Developer)`：选择上述 `.json` 导入当前 workspace
  （必须已打开文件夹；只接受 `version === 1`，导入后 `openComposer` 打开）。
- `developer.bulkImportChats` — `Bulk Import Chats from Directory... (Developer)`：选一个目录批量导入
  目录下所有 `.json` 导出。

**这说明**：Cursor 有官方导入面，但只吃 **Cursor 自己导出的 protobuf 格式**，不是 Claude Code transcript。

**但它们是开发者命令，正式版不可用** [实测]：

- `developer.exportChat`：`f1:!1`（命令面板隐藏），前置条件 `isDevelopment || isDevUser`；菜单项只在
  `editor scheme == composer` 且 dev 上下文为真时注入编辑器标题菜单。
- `developer.importChat` / `bulkImportChats`：同样带 `isDevelopment || isDevUser` 前置条件。
- 本机正式版 Cursor 3.25.9 中，命令面板搜不到 Export/Import Chat（已验证），也没有设置项可以打开。
- 想验证这条路径，需要以**扩展开发模式**启动 Cursor（`--extensionDevelopmentPath=...`）让 `isDevelopment` 为真，
  或者伪造 `isDevUser` 存储标记（不建议改正式 profile）。因此**官方导入不是稳定的用户级集成面**。

所以 Claude Code → Cursor 目前仍**没有原生导入**；论坛帖只是 feature request（Cursor 员工回复认可，未提供 API），
社区插件（0smboy/agent-migration-cursor-plugin）依旧 patch 私有 `state.vscdb`。

**结论**：官方导入路径在正式版被开发者门槛挡住，暂不作为 sessionport 的方案；继续使用已验证的
直接写入 `state.vscdb`（`push --to cursor --confirm-real`）。若未来 Cursor 把导入转为用户功能，再切回官方入口。

**补充（2026-10-21，拿到真实样本后）**：导出 JSON 的格式已解析，见
[cursor-chat-export-format.md](./cursor-chat-export-format.md)。结论不变：导出格式可逆向、但从 IR 生成
成本高且导入仍 dev-only，因此不推进官方导入。

## 3. sessionport 如何复用

新增命令（不重复实现官方逻辑，只做「准备 + 引导 + 验证」）：

    sessionport import --into zcode    claude:<id>                                  [--open] [--verify]
    sessionport import --into qoder    <workbuddy|codex|cursor>:<id|path>           [--open] [--verify]
    sessionport import --into qoder-cn <workbuddy|codex|cursor>:<id|path>           [--open] [--verify]
    sessionport import --into codex    <claude|claude-desktop|cursor>:<id|path>     [--open] [--verify]
    sessionport import --into cursor   claude:<id>                                  # 说明无原生 Claude 导入；Cursor 的 Developer Import Chat 只吃它自己的导出格式

- ZCode：确认 Claude transcript 已在 `~/.claude/projects`（源就是 Claude Code 时无需写任何东西），打印官方迁移步骤；
  `--verify` 读 `tasks-index.sqlite`，按 cwd/标题匹配已导入任务。
- Qoder / Qoder CN：确认 `~/.workbuddy/projects`、`~/.codex/sessions`（或 `archived_sessions`）或 Cursor `state.vscdb` 存在，打印「设置 → 数据导入 → 选择对应来源 → 开始导入」；
  `--verify` 扫 `~/.qoder/projects`（或 `~/.qoder-cn/projects`），按 cwd/标题匹配新导入的 transcript。
- Codex：确认 Claude Code（`~/.claude/projects`）、Claude Desktop / Cowork（`local-agent-mode-sessions` / `claude-code-sessions`）或 Cursor `state.vscdb` 存在，打印「设置 → 数据与隐私 → 导入 → 从其他 AI 应用导入」指引；
  `--open` 在 macOS 优先通过 bundle ID `com.openai.codex` 拉起桌面端，`--verify` 查询 `~/.codex/state_5.sqlite` 的 `threads` 表按 cwd/标题匹配新导入会话。
- 官方导入比我们直接写目标格式更完整（Qoder / Codex 还能带 MCP/记忆/技能/规则等），所以**优先引导官方路径**；
  `push --to qoder` / `push --to qoder-cn` / `push --to codex` 仍作为其它源或无 GUI 环境的直接迁移路径。

## 4. 后续可做

- 若官方暴露 CLI/IPC（例如 ZCode `app-server` 或 Qoder 内部 IPC），把 `import` 从「引导」升级为「直接调用」；
- ZCode 的 `tasks-index.sqlite` 写入路径可作为无 GUI 兜底方案调研（注意 vendor 兼容性风险）；
- Qoder 导入还包含 MCP/记忆，可在验证阶段一并统计（`importMcpSkippedDetail` 等）。

## 5. 参考

- Cursor 论坛 feature request: https://forum.cursor.com/t/native-agent-history-import-importer-api-for-claude-code-codex-and-cursor-sessions/164604
- 同类开源项目（Claude Code/Codex/ZCode 六向迁移）: https://github.com/llxgdtop/Agent-Session-Migration
- Qoder + Claude 桥接项目: https://github.com/ranxianglei/qoder-claude-bridge