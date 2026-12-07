# 更新日志

[English](CHANGELOG.md) | **简体中文**

本项目的所有重要变更均记录于此。格式参考
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/)；当前处于 pre-1.0 阶段。

## [0.1.23] — 2026-12-07

npm：`sesport@0.1.23`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.23`。

### 新增

- **在桌面端（`设置 → 关于`）内置基于 GitHub Releases 的应用内更新器，并在发版流程新增 `SHA256SUMS.txt` 校验清单。**
  - 在 `.github/workflows/release.yml` 中为全部桌面端安装包产物统一生成 `SHA256SUMS.txt` 并随 Release 一并上传。
  - 新增 `apps/desktop/src/main/updater.ts`（零新增第三方运行时依赖），支持 **稳定版（Stable）/ 测试版（Beta）** 渠道选择且切回稳定版绝不强制降级，完整实现 SemVer 2.0.0 比较、平台与架构安装包匹配（含 macOS `x64` 不带 `-x64` 后缀的 `*-mac.zip`）、下载域名及每一跳重定向白名单校验与流式 SHA-256 摘要校验。
  - 在目录可写的 macOS 正式 `.app` 安装环境中，下载 `.zip` 并依次通过 `SHA256SUMS.txt` 校验、`/usr/bin/ditto` 解压与 `/usr/bin/codesign --verify --deep --strict` 签名完整性校验后，通过位置参数执行 `.app` 原子替换并 `open -n` 重启；在开发模式、`/Volumes` 只读磁盘映像、App Translocation 或缺失 `SHA256SUMS.txt` 时安全降级为下载并打开 `.dmg` 安装包（哈希或签名不匹配则直接报错中止）。
  - 在 Windows 端于存在 `SHA256SUMS.txt` 时校验安装包 SHA-256，随后分离拉起 NSIS `.exe` 安装程序并退出主进程。
  - 打通 IPC 校验通道（`updater:check`、`updater:downloadAndInstall`、`updater:openRelease`、`updater:progress`）与「设置 → 关于」界面：包含 GitHub 仓库入口、版本徽标、检查更新按钮、双语发布说明裁剪预览、下载进度条、侧栏更新提示胶囊、更新渠道下拉框及默认严格关闭的 12 小时启动自动检查开关（`SESSIONPORT_SMOKE=1` 下自动禁止联网）。
  - 补充离线单元测试 `apps/desktop/test/updater.test.ts`、架构决策记录 `docs/decisions/2026-12-07-desktop-self-update-without-developer-id.md` 并同步更新双语 README 桌面端章节。

### 变更

- **更新桌面端应用图标**（`apps/desktop/build/icon.icns`、`icon.ico`、`icon.png`，commit `d6a73f1`）并刷新 `v0.1.23` 桌面端截图。

## [0.1.22] — 2026-12-07

npm：`sesport@0.1.22`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.22`。

### 修复

- **修复 Codex `0.174.0` 跨源导入（含 Devin → Codex）在列表不可见与轮次缺失的问题。**
  - 在 `packages/adapters/codex/src/write.ts` 中将 UI 层 `event_msg` 镜像（`task_started`、
    `user_message`、`agent_reasoning`、`agent_message`、`task_complete`）改为默认开启
    （`emitUiEvents: true`），确保 Codex `app-server` 与桌面端在 `thread/list`、`thread/read`
    与 `thread/resume` 时能够正常显示预览和完整对话轮次（`readCodexSession` 仍跳过 `event_msg`
    不会重复）。
  - 新增 `detectCodexModelProvider(home)`，优先解析 `$CODEX_HOME/config.toml` 顶层的
    `model_provider`（依次回退至 `state_5.sqlite` `threads` 与 `'openai'`），不再写死 `'custom'`。
  - 通过 `PRAGMA table_info(threads)` 动态适配 `state_5.sqlite` `threads` 表结构：写入
    JSON `sandbox_policy`（`'{"type":"disabled"}'`）、`cliVersion` `'0.174.0'` 以及
    `thread_source`、`preview`、`name`、`originator`、`created_at_ms`、`updated_at_ms`、
    `recency_at`、`recency_at_ms` 等列，并将路径拼接统一改用 `dirname` / `join`。
  - 同步将 `HARNESS_BASELINES.codex`（`packages/core/src/doctor.ts`）与 README 基线升级至
    `0.174.0`，在 `research/codex-format.md` 新增第 5 节实测记录，并补充单测及隔离
    `codex app-server` 的 `thread/list` / `thread/read` / `thread/resume` 冒烟测试。
- **修复 Windows 下 `packages/adapters/devin/test/devin.test.ts` 的路径分隔符断言**（commit `1708337`）。

### 变更

- **新增 macOS 打包后深度 ad-hoc 签名（`afterPack`）与桌面端首次打开说明自动生成。**
  - 新增 `apps/desktop/scripts/after-pack.cjs`（接入 `apps/desktop/electron-builder.yml` 与
    `.github/workflows/ci.yml`），在未设置 `CSC_LINK` 时自动执行 `codesign --force --deep --sign -`
    与 `codesign --verify --deep --strict` 严格校验，避免 Apple Silicon 因包内签名残缺误报“已损坏”。
  - 更新 `scripts/extract-changelog.mjs` 与双语 README（`README.md`、`README.zh-CN.md`），
    在每次 GitHub Release 说明中自动附带 macOS Sequoia（15+）`xattr -cr` / 系统设置放行步骤与
    Windows SmartScreen 提示。
  - 刷新 `v0.1.22` 桌面端截图。

## [0.1.21] — 2026-12-07

npm：`sesport@0.1.21`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.21`。

### 新增

- **新增 Devin（`devin`）CLI 与 Desktop 合一适配器（共 14 个 harness，全部支持读写）。**
  - 新增 `@sessionport/adapter-devin`（`packages/adapters/devin`），统一读写 Devin CLI
    （`3000.15.14`）与 Devin Desktop（`3.15.14`）共用的本地 SQLite 数据库
    `~/.local/share/devin/cli/sessions.db`（支持 `$XDG_DATA_HOME/devin/cli/sessions.db`、
    Windows `%APPDATA%\devin\cli\sessions.db` / `%LOCALAPPDATA%\devin\cli\sessions.db` 与
    `CHISEL_SESSION_DB` / `DEVIN_SESSIONS_DIR` / `SESSIONPORT_DEVIN_HOME` 覆盖）。
  - 实现完整的 `sessions`、`message_nodes` 树形消息链与 `subagent_heads` 双向读写
    （新建库自动初始化完整 21 步 `refinery_schema_history`、`app_state` 与 `message_search`
    FTS5 触发器）、`appendDevinDelta` 原生尾部追加以支持 `merge-back`、`--keep-thinking`
    对 `devin acp --process-model in-process` 的字段兼容（`thinking.signature: ""`、
    `signature_type: "anthropic"`、`is_stale: true`）、结构化自检以及 `verify --agent devin --resume`
    （`devin acp session/load`）实机冒烟校验。
  - 在 `@sessionport/core`（`ir.ts`、`sessions.ts`、`merge.ts`、`tools.ts` 双向工具归一
    `exec`/`read`/`write`/`edit`/`grep`/`find_file_by_name`/`todo_write` 以及 `doctor.ts`
    `HARNESS_BASELINES`）、CLI 与桌面端（`DevinIcon`、双语文案及 14 端界面）接入 `devin`
    （兼容 `devin-cli` / `devin-desktop` 来源前缀与别名），并为共享 `sessions.db` 加入非破坏性备份与
    `undo` 保护（回滚不复制、不删除共享数据库）。
  - 新增 `research/devin-format.md` 与 `docs/decisions/2026-12-07-devin-cli-desktop-shared-adapter.md`，
    更新双语 README，刷新 `v0.1.21` 桌面端截图，并补充单元测试、集成测试与桌面端端到端测试。

## [0.1.20] — 2026-12-05

npm：`sesport@0.1.20`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.20`。

### 新增

- **将 Codex（`codex`）纳入官方导入复用流程。**
  - 在 `packages/core/src/official.ts` 的 `OFFICIAL_IMPORTS` 新增 `'codex'` 条目（支持来源
    `['claude-code', 'claude-desktop', 'cursor']`），对齐 Codex Desktop「设置 → 数据与隐私 → 导入」
    能力（`externalAgentConfig/*`）。
  - 为 `planOfficialImport` 增加 Claude Code（`~/.claude/projects`）、Claude Desktop / Cowork
    （`local-agent-mode-sessions` / `claude-code-sessions`）与 Cursor（`state.vscdb`）来源校验与指引，
    为 `verifyOfficialImport` 增加针对 `~/.codex/state_5.sqlite` `threads` 表的动态 `PRAGMA
    table_info(threads)` 字段适配与匹配，并在 CLI 与桌面端 IPC 增加 macOS `open -b com.openai.codex`
    启动支持。
  - 同步更新 CLI `import --into codex` 提示、桌面端迁移页「官方导入（推荐）」双语引导、
    `research/official-import-paths.md`、双语 README 与 `packages/cli/test/official.test.ts`。

### 修复

- **修复 Windows 下 `packages/adapters/qoder/test/register.test.ts` 的路径分隔符断言**（commit `c971afb`）。

## [0.1.19] — 2026-12-05

npm：`sesport@0.1.19`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.19`。

### 修复

- **修复 Claude Code 会话读取、列表与迁移时的标题丢失问题（支持 `ai-title` 与多块首条消息）。**
  - 更新 `packages/adapters/claude-code/src/read.ts`、`list.ts` 与 `desktop.ts`，解析 Claude Code
    2.1.x 的 `{ type: 'ai-title', aiTitle }` 标题行（不再忽略），统一按
    `custom-title > ai-title > summary > agent-name > 首条真实 user 文本` 顺序提取标题
    （Claude Desktop 保持 `customTitle > local_*.json 标题 > aiTitle > summary`）。
  - 修复 `list.ts` 的 `extractHeadMeta` 在同一头/尾切片内多条标题更新时保留最旧一条的问题，改为按最后出现覆盖（尾优先）。
  - 修复 `read.ts`（`realUserText`）与 `list.ts`（`firstUserText`）在解析数组型 `content` 时，因首个
    `<ide_opened_file>...</ide_opened_file>` 等注入标签块而误丢整条首条用户消息、导致回退落到后续 `"Try Again"`
    消息的问题，改为按 block 逐块过滤噪音文本。
  - 在 `packages/adapters/claude-code/test/read.test.ts` 与 `list.test.ts` 补充对应回归测试。

## [0.1.18] — 2026-12-04

npm：`sesport@0.1.18`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.18`。

### 新增

- **扩展 Qoder / Qoder CN 官方导入复用至 Codex 与 Cursor。**
  - 将 `packages/core/src/official.ts` 中 `qoder` 与 `qoder-cn` 的 `OFFICIAL_IMPORTS` 支持来源由
    `['workbuddy']` 扩展为 `['workbuddy', 'codex', 'cursor']`（基于 Qoder Desktop `0.6.2` 实测确认）。
  - 更新 `planOfficialImport` 以校验并准备 Codex（`$CODEX_HOME` / `~/.codex` 的 `sessions` 与
    `archived_sessions`）和 Cursor（跨平台默认 `state.vscdb` 及 `--home` / `nativePath` 覆盖），
    按实际来源生成引导步骤；同时将 `verifyOfficialImport` 扫描头部行数放宽至 10 行并支持 `row.cwd` 兜底。
  - 同步更新 CLI `import` 提示文案、桌面端迁移页「官方导入（推荐）」双语指南（选中 Codex / Cursor
    会话时自动匹配并解锁一键验证）、`research/official-import-paths.md`、双语 README 及
    `packages/cli/test/official.test.ts`。

## [0.1.17] — 2026-12-04

npm：`sesport@0.1.17`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.17`。

### 新增

- **将 Qoder 拆分为国际版（`qoder`）与国内版（`qoder-cn`）适配器（共 13 个 harness，全部支持读写）。**
  - 参数化 `@sessionport/adapter-qoder` 以区分 `~/.qoder`（`qmodel_latest`、`qoder --resume`）与
    `~/.qoder-cn`（`qfmodel`、`qodercn --resume`），并同步接入 CLI、桌面端界面、`doctor` 基线
    （`CLI 1.1.103` / `CLI 1.1.75-hotfix.1`，优先探测 CLI 再回退应用包）、工具语义归一以及
    WorkBuddy 官方导入验证。
  - 新增对 `file-history-snapshot` 记录的优雅跳过与显式声明（`qoder.file-snapshots-skipped`）。
- **原生 Qoder / Qoder CN 桌面端 `main.sqlite` 注册（`--register`）。**
  - 新增事务化的 `registerQoderSession` / `registerQoderCnSession`（`packages/adapters/qoder/src/register.ts`），
    写入 `workspaces`（`ws_<sha256>` 本地执行目标）、`chat_sessions`（动态列探测）、v2
    `chat_session_messages`（`payload_schema_version = 2`、`source = 'cli-import'`、精确 UTF-8
    字节长度与 SHA-256 哈希、按轮次聚合文本/思考/工具投影）以及 `chat_session_search_segments`，
    使迁移后的会话能够直接出现在 Qoder Desktop 侧边栏并完整加载对话消息。
  - 支持 `--user-data-dir` / 环境变量覆盖、隔离 `--home` 安全保护（`qoder.desktop-register-skipped`）、
    结构化错误提示（`qoder.desktop-register-failed`），以及针对非空 `chat_session_messages` 的
    `verify` 校验。
- **项目协作指南与格式文档。**
  - 新增 `AGENTS.md` 与 `docs/decisions/2026-12-03-qoder-international-cn-split.md`，并更新
    `research/qoder-format.md`（§13.5）。

### 修复

- **桌面端会话列表分组标题折叠/展开。** 修复 `apps/desktop/src/renderer/src/pages/SessionsPage.tsx`
  中分组键名不匹配问题（此前标题按钮误传/误查带 `header|` 前缀的 `row.key`，而状态与行折叠使用
  `row.groupId`），使单击单个项目/时间分组标题与工具栏"全部折叠/全部展开"完全同步，并在启动读取
  `localStorage` 时清理遗留的 `header|` 脏键。

## [0.1.16] — 2026-12-03

npm：`sesport@0.1.16`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.16`。

### 新增

- **12 家 harness 全部实现读写双向支持（全量跨端可移植）。**
  - 新增 **Step Code**（`step-code`）读写与校验适配器
    （`~/.stepcode/agent/sessions/--<cwd>--/*.jsonl` + `web-workspaces.json` 索引注册、
    双向工具语义归一、无损 `appendDelta` 以及原生 CLI `--export` 冒烟验证）。
  - 为 **Kimi Code**（`kimi-code`，v2 会话目录 + `session_index.jsonl` / `projects.json`）、
    **Claude Desktop**（`claude-desktop`，Code 模式 `jsonl` + `local_*.json`；Cowork 保持只读）
    和 **WorkBuddy**（`workbuddy`，OpenAI Responses JSONL + 子代理 + `--register` `workbuddy.db`
    SQLite upsert）补齐原生写入器、`appendDelta`、`countTarget` 与索引注册支持。
- **可移植 `.ir.json` 单文件与 `.zip` 批量导出导入、跨机 `cwd` 路径重映射与整批原子撤销。**
  - 新增零依赖 ZIP32 编解码器，内置 Zip-Slip 路径穿越拦截与大小上限防护，定义
    `manifest.json` + `sessions/*.ir.json` 归档格式（同时兼容手动打包的纯 `.ir.json` 压缩包），
    支持按路径段边界最长前缀匹配的 `cwd` 路径重映射（`packages/core/src/archive.ts`）。
  - 在 `packages/core/src/history.ts` 新增 `beginBatchBackup` 与 `action: 'batch-import'`，
    整批导入只需一次 `undo` 即可原子回滚（还原覆盖文件、恢复批前 `registry.json`，并逆序回滚 Cursor composer 快照）。
  - CLI：新增 `export` 命令别名、批量 `export --all|--agent <agent> [--cwd <dir>] --out <backup.zip|目录>`、
    支持 `.zip` 归档与批量目录的 `push`/`sync`（配合 `--map-cwd <old=new>`、`--on-diverged skip|fork|force`）
    及整批 `undo`。
  - 桌面端：会话页新增多选批量导出 `.zip`，会话页/阅读器支持单条导出 `.ir.json`，迁移页统一支持
    `.ir.json`/`.zip` 导入（含归档会话勾选清单、交互式 `cwd` 前缀规则编辑与目录浏览、批量预览/写入/撤销，
    以及备份历史卡片中可展开的批量导入明细）。
- **Harness 版本漂移诊断 `doctor` 与 GitHub Issue 模板。**
  - 新增 `sessionport doctor [--agent] [--json] [--report]`（输出不含本地家目录路径的脱敏 Markdown
    诊断块）、CLI 与桌面端迁移前版本漂移告警，以及 GitHub `bug_report.yml` / `format_drift.yml` Issue 模板。

### 变更

- **左侧栏仅展示已启用的 harness。** 桌面端侧栏现在只显示用户启用的 harness（首次运行自动探测本机已安装的数据目录，可在「设置」中随时切换）。

## [0.1.15] — 2026-11-30

npm：`sesport@0.1.15`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 与
Windows NSIS 安装包已附带于 GitHub Release `v0.1.15`。

### 新增

- **Windows 跨平台支持与 NSIS 安装包打包。**
  - 在 `@sessionport/core` 新增跨平台路径辅助函数（`expandHome`、`isAbsolutePath`、`pathBaseName`、
    `fileUriToPath`），并更新全部适配器、CLI 与桌面端主进程，完整支持 Windows 路径分隔符、`%APPDATA%` /
    `%LOCALAPPDATA%` / `%USERPROFILE%` 数据根目录、Windows `cmd.exe` / `pwsh.exe` 工具识别与 `file://` URI 解析。
  - 新增 7 种尺寸的 Windows 应用图标（`apps/desktop/build/icon.ico`）、`electron-builder` NSIS 打包配置
    （`dist:win` / `dist:desktop:win`）、Windows 原生窗口外观，并更新 `.github/workflows/ci.yml`
    （`windows-latest` 测试矩阵 + Windows 打包）和 `.github/workflows/release.yml`（macOS + Windows 并行构建并聚合为同一 GitHub Release）。

### 变更

- **更新 README 桌面端截图。** 为 `v0.1.14` 重新截取了深色与浅色模式桌面截图，并在 `README.md` 与 `README.zh-CN.md` 中并排展示。

### 修复

- **适配器 Windows 路径兼容性问题。** 修复 Codex `archived_sessions/` 在 `/` 与 `\` 分隔符下的探测逻辑、Command Code 使用 `node:path` 拼接路径，以及 Antigravity 和 Cursor 适配器对 POSIX/Windows `file://` URI 的解析。

## [0.1.14] — 2026-11-28

npm：`sesport@0.1.14`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.14`。

### 新增

- **Antigravity 双向适配器：原生读取 + 官方降级上下文交接写入（CLI + 桌面端）。**
  新增 `packages/adapters/antigravity`（`antigravity:` / `agy:` 前缀）：
  - **原生读取与校验**：合并读取 `~/.gemini/antigravity`（App/IDE）与 `~/.gemini/antigravity-cli`（`agy` CLI）的对话转录（优先 `transcript_full.jsonl`，缺失时回退 `transcript.jsonl`）、SQLite 摘要/归档/父子关系、`.pbtxt` 标题注解、`invoke_subagent` 与 swarm 子会话，并支持结构校验（`verify --agent antigravity`）与工具归一（`run_command`、`read_file`/`view_file`、`write_file`/`write_to_file`、`edit_file`/`replace_file_content`、`grep_search`、`find_by_name`、`list_dir`、`update_steps`）。
  - **官方降级上下文交接写入（`--to antigravity`）**：在 `<home>/scratch/sessionport-handoffs/` 生成本地 Markdown 交接文档与无损 `.ir.json` 归档；若检测到 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`，会自动查询 workspace `project_id` 并调用 `ConversationService/CreateConversation` 创建新对话（支持 `--handoff-only` / 桌面端复选框切换仅写本地文件、复制续聊提示词、一键打开 Antigravity、显式降级损失记录，且设置 `supportsInPlaceRewrite: false` 防止 `merge-back`）。
- **独立只读 `claude-desktop` 适配器。** 新增 `packages/adapters/claude-code/src/desktop.ts` 并在 core、CLI 与桌面端注册 `claude-desktop`，独立扫描 macOS/桌面端 `Claude-3p` / `Claude` 的 `claude-code-sessions` 与 Cowork `local-agent-mode-sessions` 会话，同时将 `claude-desktop*` entrypoint 及桌面端已认领会话从 `claude-code` 中隔离，避免串台。
- **统一多级可展开会话树与全量无截断列表。** 新增 `apps/desktop/src/renderer/src/sessionTree.ts`，实现防环森林构建、搜索命中叶子时保留祖先路径、`SessionsPage.tsx` 逐层展开与缩进辅助线及子会话计数胶囊，以及侧栏、`AgentsPage`、`CommandPalette` 和 `MigratePage` 中的根会话计数。桌面端 `listSessions()` 现在全量加载（`limit: null, includeChildren: true`），CLI 也支持 `--limit 0` 不截断输出。

### 变更

- **桌面端 UI 重构、官方 Harness 图标、统一设置页与 `Sessionport` 品牌统一。**
  重构 `ReaderPage`（工具调用与结果配对卡片、安全 Markdown 渲染、搜索/筛选栏）与 `MigratePage`（可搜索源会话选择器、更清晰布局与状态清理），打磨 macOS 窗口样式与概览页，使用各家官方图标替换自定义图标，移除重复会话筛选胶囊，在 `SettingsPage` 合并 Harness 开关与数据目录为「Harness 与数据目录」卡片，并统一对外品牌名称为 `Sessionport`。

### 修复

- **Codex 会话发现与子代理挂载。** 为 `.jsonl.zst` 增加多帧 zstd 解压支持，补齐 `archived_sessions/` 扫描、`<threadId>_<segId>` 分段 rollout 按 `ordinal` 去重聚合、只读 `state_5.sqlite` 元数据补充、Guardian 过滤及 spawned 子代理挂载（`bundle.children` 与 `includeChildren`）。
- **Cursor 会话发现与子代理挂载。** 通过 `hasCursorDbContent` 过滤空草稿/幽灵 `composerHeaders`，新增 `agent-transcripts` 与 `chats/*/meta.json` 回退发现（`packages/adapters/cursor/src/transcript.ts`），并在 `includeChildren: true` 时挂载子代理父子链。

## [0.1.13] — 2026-11-26

npm：`sesport@0.1.13`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.13`。

### 新增

- **写前备份日志与 `sessionport undo`（含 Cursor SQLite 事务级回滚）。**
  新增 `packages/core/src/history.ts`：`push`、`sync`、`merge-back` 与桌面迁移在真实写入前会自动把已有目标文件与 `registry.json` 快照保存到 `~/.sessionport/history/<opId>/`（默认保留最新 50 条）。`sessionport undo [<opId>]`（支持 `--list`、`--dry-run`）与桌面端成功卡片上的「撤销」按钮可原子还原被覆盖文件、删除新建文件、回滚 `registry.json`，并对 Cursor `state.vscdb` 中的 composer 执行键级事务回滚（`restoreCursorBackup`）。
- **双向增量 `merge-back` 与字节级无损尾部追加。** 新增 `packages/core/src/merge.ts`、`AgentAdapter.appendDelta` 及 `appendClaudeDelta` / `appendCodexDelta` / `appendCommandCodeDelta`，支持通过 `sessionport merge-back <source> --from <target>`、`sessionport sync ... --merge-back` 或桌面端分歧卡片将目标端新增轮次合并回原会话（双向均有推进时可传 `--append-diverged`），完整保留原有 Claude `thinking` 签名、Codex `encrypted_content`/`paginated` 序号与 Command Code v3 文件头。
- **`sessionport status` CLI 命令。** 在 `packages/cli/src/index.ts` 新增 `sessionport status [--state <dir>] [--json]`，扫描 `registry.json` 中每条记录，实时计算同步状态（`up-to-date` / `refresh` / `fresh` / `diverged` / `source-missing`）并给出可执行建议命令（`sync`、`merge-back` 或 `sync --fork`）。
- **桌面端备份历史撤销面板与原生 `merge-back` 实机验收。** 在 `MigratePage.tsx` 底部增加常驻「备份与撤销历史」面板（接入 `history:list` / `history:undo` 与中英双语文案），并在真实 CLI 上完成 `appendDelta` 输出验收（`codex-cli 0.171.0` `verify` 13/13 PASS + `codex exec resume --json` 返回 `thread.started`/`turn.started`；Claude Code `2.1.330` `verify` 11/11 PASS + `claude --resume` TUI 正确渲染追加轮次与归一后的 `Bash(pwd)` 卡片）。

## [0.1.12] — 2026-11-26

npm：`sesport@0.1.12`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.12`。

### 新增

- **跨 agent 工具语义归一（默认开启，传 `--raw-tools` 关闭）。**
  `packages/core/src/tools.ts` 识别常见编程工具（`shell`、`read`、`write`、`edit`、`patch`、`grep`、`glob`、`list`、`todo`）并改写为 `claude-code`、`codex`（含 `custom_tool_call` `apply_patch`）、`opencode`、`cursor` 回退格式、`command-code` 与 `qoder` 的原生调用形式，保留本端已原生命名工具，并将归一化与未映射项记入损失清单（`<prefix>.tool-normalized` / `<prefix>.tool-unmapped`）。
- **`AgentAdapter` 统一契约、CLI 注册表与桌面端适配器分发。** 在 `packages/core/src/adapter.ts` 定义 `AgentAdapter` 并为当时全部 9 家 harness 实现适配器，在 `packages/cli/src/adapters.ts` 与 `apps/desktop/src/main/adapters.ts` 改为按需懒加载分发，同时在桌面端迁移页增加跨源工具归一开关。

### 变更

- **Codex 0.169+ / 0.171 运行时噪音事件归类。** 将 `inter_agent_communication_metadata`、`response_item:additional_tools`、`response_item:configuration_update`、`response_item:agent_message` 及缺少 `call_id` 的环境类 `function_call_output`（`additional_context_tool_output`）归类为结构化计数与 info 提示，不再误报 `unknown-line` 或 `orphan-tool-result` 警告。
- **Cursor 3.31.15 桌面端渲染复验（2026-11-21）。** 在 `sandbox-exec` 隔离的 Cursor 3.31.15 副本中通过 CDP 与截图复验新推送的 229 气泡会话及 4 工具回归 composer：用户消息、助手 Markdown、shell 卡片、read 行、红绿 edit diff 卡片、grep 行、thinking 行与轮次摘要均渲染正常；`_v=18` 与分片 header 迁移保持稳定，打开后 `verify --agent cursor`（35/35 PASS）及 `readCursorSession`（333 事件）仍全部通过。记录见 `research/cursor-ui-2026-11-21.md`。

### 修复

- **桌面端 `cursor` / `qoder` 目标路由、DSH `migrate:run` 参数透传与 `app:openPath`。** 使用统一 `AgentAdapter` 分发替换原先缺少 `cursor`/`qoder` 分支而误落到 `opencode` 的旧 switch 逻辑，修复 `migrate:run` 透传 DSH 压缩/摘要选项，并为 `app:openPath` 补全 `cursor`、`qoder` 与 `workbuddy` 目录键。
- **Codex `custom_tool_call` / `custom_tool_call_output` 读写与校验支持。** Codex 0.169+ 会在 rollout 中写入 `custom_tool_call`（如 `exec` 与 `apply_patch`）；读取器现支持直接解析字符串入参而不再跳过为未知行，写入器同步输出对应格式，且 `verifyCodexSession` 校验其配对与字符串输入结构。
- **Cursor `--keep-injected` CLI 参数透传。** 修复传递该选项给 Cursor 适配器时的拼写错误（`keep-inject` → `keepInjected`）。
- **Claude 写入器工具结果配对与空 `tool_use_id` 孤立处理。** `repairToolPairs` 现会把补全的缺失 `tool_result` 合并到紧随其后的 `user` tool-result 行中，不再单独前插一行，并将 `callId` 为空字符串（`""`）的孤立 `tool_result` 降级为文本。

## [0.1.11] — 2026-11-21

npm：`sesport@0.1.11`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.11`。

### 变更

- **针对最新目标版本的矩阵复测（2026-11-09）。** 12 组配对全部结构自检 PASS。在 DSH（0.2.2-rc.1）、opencode（1.19.5）、Codex（0.167.0）和 Kimi → DSH 上再次完成原生加载确认；Qoder 组因本机已卸载改为清晰跳过（skip），Claude TUI 组因宿主环境无法分配 pty 标记为环境跳过，Cursor 保持人工检查（上次渲染验证 3.27.22，当前 app 3.29.9）。自动源选择器首次触发实效：原固定的 Codex 会话已被清理，脚本自动改选新的 46 事件会话跑通 `codex-claude`。记录见 `research/verification-matrix-2026-11-09.md`。

### 修复

- **兼容 opencode 2.x（`2.2.7`）同时保留 1.x 支持。** 从 opencode 1.19.x 升到 2.2.x 同时改动了三处：(1) CLI 命令移至 `session` 子命令下（`opencode session export` / `opencode session import`，去掉了 `--pure`），且隔离测试必须传 `--standalone` 以避免与 49374 端口后台服务冲突；(2) 导入导出 JSON 从 `{ info: { directory, version }, messages: [{ info, parts }] }` 改为扁平 v2 事件格式（`info.location.directory`、带类型的 `messages[]`、`assistant.content[]`、要求对象形态的 `tool.state.input`，以及仅接受 `completed`/`error` 状态）；(3) 数据库表由 `session` 迁至 `session_v2`。适配器现支持在 macOS 未把 `opencode` 加入 `PATH` 时自动定位 `OpenCode.app` 内置 `opencode-cli`，探测 CLI 主版本（不可用时自动 v2 → v1 回退），读写与校验同时覆盖 v1 与 v2 JSON，v2 下未显式指定时省略 `info.model`（与不迁移模型绑定策略一致），并同时扫描 `session_v2` 与 `session` 表；`verify-matrix.mjs` 中的 `claude-opencode` 及 343 事件真实导入 + `opencode run --standalone --session` 加载校验均通过。
- **Codex 0.169+ 读取兼容性与工具配对提示。** Codex 0.169+ 移除了注入型 `AGENTS.md` 用户消息首行的 `" for <dir>"` 后缀（变为 `# AGENTS.md instructions\n\n<INSTRUCTIONS>`），导致原读取与列表逻辑漏判 `synthetic`；现统一共享 `isCodexInjectedUserText()`。同时 `readCodexSession()` 会报告未匹配输出的 `function_call`（`codex.tool-without-output`，warning，常见于中断轮次与 fork 子代理）及孤立的 `function_call_output`（`codex.orphan-tool-result`，warning），`codex/test/read.test.ts` 补齐了离线 fixture 与真实 rollout 配对平衡断言。
- **Kimi Code 2.6.x wire 事件覆盖。** 将 Kimi 2.5/2.6 新增的运行时事件（`permission.record_approval_result`、`task.started`、`task.terminated`、`task.waitDelivered`、`changeNotifier.snapshot`、`turn.step.retrying`、`environment.set_binding`、`tool_select.initialized`、`tools.update_store`）加入忽略列表，并将 `turn.steer` 视为提示回显（配合 undo 轮次追踪），消除 2.6.3 会话中的误报 `kimi.unknown-event` 警告；矩阵里的 Kimi 样本同步更新为 2.6.3（867 事件）。
- **矩阵中 Codex 0.167 resume 兼容性。** `codex exec resume` 现经由 app-server 校验转录里的 `model_provider` 与 `config.toml`。隔离的 `CODEX_HOME` 若缺少配置文件会在 `thread.started` 前报错 `modelProviderNotConfigured`，测试改为从本机 `~/.codex/config.toml` 复制配置（不含凭证），使线程得以正常加载并在 401 鉴权拦截处零费用终止。

## [0.1.10] — 2026-11-09

npm：`sesport@0.1.10`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.10`。

### 新增

- **为 `claude-code` 目标新增 `--synthesize-agent-calls`。** 部分源端把子代理存成独立会话（如 DSH），父会话中缺少触发子代理的工具调用，导致 sidecar 文件虽然写出但在 Claude Code UI 中不可见。在启用 `--include-children --synthesize-agent-calls`（默认关闭）时，写入器会在每个未关联子会话的起始时间点插入一对合成的 `Agent` tool_use/tool_result 供 Claude UI 通过 `toolUseResult.agentId` 挂接 sidecar，并在损失清单记录 `claude.subagent-agent-call-synthesized`（info）以替代原先的 `claude.subagent-unlinked` 警告。已有 children 单测与含两个子代理的真实 DSH 会话（verify PASS、回读 `viaToolCallId` 与 meta 一致）覆盖；Claude UI 中的实际点击渲染仍需手工确认。
- **矩阵通过真实 Qoder SDK 验证 Qoder 目标。** Qoder 桌面端没有无头入口，过去矩阵只能标记为人工检查。`scripts/qoder-sdk-probe.mjs` 现使用 Qoder 自带 Electron Node（加载 `app.asar` 内置 SDK）在隔离目录上调用与桌面主进程相同的 `listSessions`/`getSessionMessages`/`listSubagents` 接口。两组配对均通过：分别读回 341 消息 / 4 子代理 与 661 消息 / 11 子代理。
- **矩阵覆盖 Command Code 目标（可选开关）。** `claude-commandcode` 会把会话写进隔离目录、执行结构校验（18 PASS），并仅在传入 `--command-code-smoke` 时调用桌面端内置 CLI（1.86.1）尝试 resume。检查会复制 `~/.commandcode` 凭证到 `.tmp/matrix/commandcode-home` 以免污染用户真实目录，并以「过期凭证下正常加载转录、开启轮次并在 401 处零 token 中止」作为加载成功的验收基准。
- **验证矩阵自描述与陈旧源自动兜底。** 矩阵会自动采集目标端本机安装版本到 `.tmp/matrix/versions.json` 并展示在结果表上方；单组运行改为增量合并进 `.tmp/matrix/results.json`；当固定源会话已被清理时自动挑选最新一条合格会话（根会话、未归档、在 `--max-age-days` 内、有真实 cwd 且事件数 >= `--min-events`），记录 `mode: auto` 与原因，找不到时标为 `skip`；支持 `--sources-only` 与 `--no-auto`。Claude TUI 检查遇到宿主无法分配 pty 时会清理旧日志、识别 `expect` 错误、间隔 5 秒重试 3 次后计为 `env: no more ptys` 跳过。

### 变更

- **针对当前目标版本重跑验证矩阵（2026-10-30）。** 12 组配对结构自检全部 PASS，11 项原生加载检查 PASS（Claude Code 2.1.312 / Codex 0.165.0 / opencode 1.19.5 / DSH 0.2.1-rc.3 / qodercli 1.1.75-hotfix.1 / Kimi Code 2.4.0；Command Code 需 `--command-code-smoke`，Cursor 保持手工检查）。通过 CDP 操控的 Cursor 3.27.22 副本确认桌面渲染表现（用户/助手文本、shell 卡片、read 行、edit diff、轮次摘要，及 3.27 默认折叠的 "Worked for"）。Kimi Code 2.4.0 真实会话接入矩阵源端（`kimi-claude`、`kimi-dsh`）。详见 `research/verification-matrix-2026-10-30.md`。

### 修复

- **Cursor：读取与校验适配 3.27 分片 header 迁移。** Cursor 3.27 首次打开 composer 时会把 `fullConversationHeadersOnly` 迁移为 `headerLog` + `composerConvHeaders:<id>:<6-digit>` 分片键，导致原先 `verify --agent cursor` 误报 `conversation-headers (0 条)`、`no-orphan-bubbles` 与 `bubble-count`。新增 `readMigratedConversationHeaders()` 重组这些分片键，读取器与校验器均已回退适配，并补齐 4/4/1 分片单测。字段实证见 `research/cursor-headers.md` 第 8 节。

## [0.1.9] — 2026-10-30

npm：`sesport@0.1.9`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.9`。

### 新增

- **验证矩阵纳入 opencode 与 Codex 目标。** `pnpm matrix` 扩展至 9 组配对、6 个目标端：opencode 测试运行在隔离 `XDG_DATA_HOME`（CLI `--home` 现直接映射到该变量）并用真实 `opencode export` 回读校验；Codex 测试运行 `CODEX_HOME=<iso> codex exec resume --json`，接收到达 401 鉴权前的 `thread.started` 事件即可零费用确认加载。9 组结构全部 PASS，6 组完成原生目标端加载；详见 `research/verification-matrix-2026-10-29.md`。

### 修复

- **桌面端侧栏版本号不再硬编码为 `v0.0.0`。** 底部版本号改由主进程通过 paths IPC 返回 `app.getVersion()`，与 `apps/desktop/package.json` 保持同步。

## [0.1.8] — 2026-10-29

npm：`sesport@0.1.8`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.8`。

### 新增

- **Cursor 写入器：支持 shell / read / grep / glob / ls / delete 原生工具卡片。** 工具气泡现会为 Cursor 原生渲染的所有分支生成 `toolFormerData.toolCallBinary`（`agent.v1.ToolCall` 的 base64 编码）：`shell_tool_call` (1)、`delete_tool_call` (3)、`glob_tool_call` (4)、`grep_tool_call` (5)、`read_tool_call` (8)、`edit_tool_call` (12，前版已支持) 与 `ls_tool_call` (13)。编码只写入最小合法 schema，故意不伪造文件正文内容与 grep 匹配行原文。`verifyCursorSession` 的校验项升级为 `toolformer-tool-call-binary`（解码并核对 enum 分支及关键参数字段）。真实副本回归测试（853 气泡 / 461 工具气泡的 DSH 会话写入 `.tmp/cursor-app-test`）生成 321 条二进制载荷，31/31 校验全部 PASS。详见 `research/cursor-toolformer.md` 3.1/3.2 节（Cursor 无无头渲染入口，桌面端渲染未自动验证）。

### 修复

- **Cursor 写入器：read（以及 grep/glob/ls/delete）卡片不再整行消失。**
  `composerData.fullConversationHeadersOnly` 现会按原生形态为每个气泡写入完整的 `grouping` 字段：人类/AI 文本（`hasText` / `isShortPlainText` / `textPreview` / `isKeptFinalAiVisibleOutsideWorkedForGroup`）、思考块（`capabilityType: 30`）以及工具头（`capabilityType: 15`、`toolCallCase`、`toolDisplayPath`、`isToolGroupable`、`shellStatus`、`editLines*`），解决原先因头信息缺失导致 read 行在 worked-for 分组中被折叠消失的问题。`verifyCursorSession` 新增 `headers-count`、`headers-bubble-timestamps`、`headers-text-grouping` 与 `headers-tool-grouping` 交叉校验，真实 composer 样本 `11eb7e0d-...` 与 `99c1076b-...` 均以 35/35 PASS；详见 `research/cursor-headers.md`。

- **可复现验证矩阵脚本（`pnpm matrix`）。** 自动把各组源→目标会话写入隔离目录并尽量用目标客户端原生入口加载校验：`claude --resume` TUI（expect + Ctrl+O 捕获）、DSH 无头模式（`--json --session-id`）以及 Cursor/Qoder 结构+SDK 检查。最新运行覆盖 7 组配对：结构全部 PASS，4 组原生加载（Claude ×3、DSH ×1）。详见 `research/verification-matrix-2026-10-29.md`。

## [0.1.7] — 2026-10-28

npm：`sesport@0.1.7`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.7`。

### 新增

- **Cursor 写入器：桌面端 edit 卡片现可渲染 diff 视图。** 编辑工具气泡除 `additionalData.precomputedDiff` 外，还会写入对应的 `toolFormerData.toolCallBinary`（`agent.v1.ToolCall` 的 `edit_tool_call` 分支），使 Cursor 加载 composer 时能正常解码并渲染 `README.md +1 −1` 红绿对比行与 diff 查看器；`verifyCursorSession` 新增 `toolformer-edit-binary` 校验。
- **Qoder 写入器：原生子代理目录写回。** 传 `--include-children` 时，`writeQoderSession` 会在 `<projectDir>/<sessionId>/subagents/` 下写入 `agent-<agentId>.jsonl` 与 `agent-<agentId>.meta.json`（含 `agentType` / `toolUseId?` / `description` / `invocationName`），还原真实 qodercli 1.1.69 目录结构；若父会话缺失对应的 `Agent` 工具调用，则报 `qoder.subagent-unlinked` 警告而不伪造关联，`QODER_CAPS.subagents` 变为 `true`。
- **Qoder 读取器：从 `meta.json` 提取子代理标题与 profile。** `readQoderSession` 现将 `meta.json` 中的 `description` 映射为子会话标题、`agentType` 映射为 `session.meta.profile`；`verifyQoderSession` 新增逐个子代理链条、`meta.json` 与 `parent_tool_use_id` 一致性检查。

### 说明

- **Qoder 桌面端任务列表不读取本地 JSONL（2026-10-28 实测）。** 写回真实 `~/.qoder-cn/projects` 且 104 项 SDK 自检全过的会话不会出现在桌面工作区「暂无任务」列表中（该列表由服务端分页接口驱动），本地导入仅对 Qoder CLI / SDK 可见，已记录于 `research/qoder-format.md`。
- 实测真实 Qoder 与 WorkBuddy（含 11 个子代理）导入隔离 Qoder 目录后，子代理数量、标题与 `verify --agent qoder`（104 项检查）全部通过；`pnpm test` 达到 206 测试 / 199 通过 / 7 跳过。

## [0.1.6] — 2026-10-28

npm：`sesport@0.1.6`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.6`。

### 新增

- **Claude Code 读取器：将 Edit/Write patch 解析为 IR `diff` 块。** 把 Claude 2.1.312 真实的 `toolUseResult.structuredPatch` 字段转换为标准 unified diff（`--- a/<仓库相对路径>` + `@@ ... @@` + hunk 行）附加到 `tool_result` 事件上并保留原始文本，为 Cursor `precomputedDiff` 写回提供真实数据来源（含两次编辑的 Claude 会话导入 Cursor 后 `toolformer-edit-diff` 检查 `withDiff=2 bad=0`）。详见 `research/claude-code-edit-patches.md`。

## [0.1.5] — 2026-10-28

npm：`sesport@0.1.5`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.5`。

### 新增

- **桌面端 ⌘K 命令面板。** 支持跨全量 harness 按标题 / 路径 / agent / session id 进行分档模糊搜索、一键跳转页面、刷新会话列表或循环切换主题，支持键盘上下选择、ARIA 无障碍角色与中英双语，并提供无头截图钩子 `SESSIONPORT_SMOKE_PALETTE`。
- **Cursor 写入器：edit/write diff 保真写回。** IR `tool_result` 中的 `{type:'diff'}` block 现可编码为 Cursor 3.25.9 原生的 `additionalData.precomputedDiff` 并补全 header `editLinesAdded`/`editLinesRemoved`，读取器亦可无损读回；缺失 diff 时明确记录 `cursor.edit-diff-unavailable` 损失项而不伪造全文 blob。详见 `research/cursor-toolformer.md` 1.2 节。

### 变更

- **Claude Code 写入器**：对于在父会话中找不到 `Agent` tool_use 的子会话（如 DSH 导出结果），会在损失清单显式记录 `claude.subagent-unlinked` 警告。
- **文档**：新增 `research/dogfooding-2026-10-28.md`，记录使用已发布 `0.1.4` CLI 完成的三次真实迁移实测（Claude Code → DSH、WorkBuddy → Qoder、DSH → Claude Code）。

## [0.1.4] — 2026-10-28

npm：`sesport@0.1.4`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.4`。

### 新增

- **Claude Code：子代理调用现可在 CLI 中渲染摘要。** 父级子代理 `tool_result` 行现写入 Claude 格式的 `toolUseResult`（含 `totalToolUseCount`、`totalDurationMs`、`totalTokens` 与 `usage` 对象），使 `claude --resume` 在每个 Agent 调用下展示 ``Done (N tool uses · X tokens · Ys)``（在 `Ctrl+O` 模式展示 `Prompt:` / `Response:`），`verifyClaudeSession` 同步校验对应字段。

### 说明

- 子代理 token 数为按转录文本长度估算（IR 本身不含 usage），工具调用次数与耗时来自真实记录；Claude UI 仅展示子代理摘要而非完整消息明细，详细字段约定见 `research/claude-code-subagents.md`。

## [0.1.3] — 2026-10-26

npm：`sesport@0.1.3`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.3`。

### 修复

- 修复 `push --to claude-code --include-children` 未透传参数导致从未写入子会话的问题，以及 `sync --to claude-code --home <dir>` 忽略覆盖目录仍写往 `~/.claude` 的问题。

### 新增

- **Claude Code 写入器：原生子代理目录写回。** 开启 `--include-children` 时，`writeClaudeSession` 现将每个 IR 子会话写入 `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl` 与 `agent-<agentId>.meta.json`（含 `isSidechain: true` + `agentId` 与独立的 `parentUuid` 链），取代先前写为独立顶层会话的做法；`readClaudeSession` 与 `verifyClaudeSession` 均可完整还原和校验，`CLAUDE_CAPS.subagents` 升级为 `true`。

## [0.1.2] — 2026-10-22

npm：`sesport@0.1.2`（命令入口 `sesport` / `sesp` / `sessionport`）。macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.2`，桌面应用版本号已与发布版本对齐。

### 新增

- **修复 `pnpm typecheck` 并接入 CI。** 在工作区根目录声明 `typescript` / `@types/node`，在 core 中导出按 `kind` 判别的 `IrEventInput` 联合类型替代原先会坍缩特异字段的 `Omit<IrEvent, ...>`，并顺带修复 opencode `verify` 缺漏导入与 DSH 头检查输出 `NaN bytes` 两个隐患。
- **桌面阅读器支持浏览子代理会话。** 带有子会话的会话会在阅读器中展示子代理列表，支持一键下钻阅读及返回主会话，IPC 读取通道增加可选参数 `childId`。
- **文档**：补齐 [README](README.zh-CN.md)、[CONTRIBUTING](CONTRIBUTING.zh-CN.md) 与 [SECURITY](SECURITY.zh-CN.md) 的简体中文版本并相互链接。
- **Cursor：支持以原生 `toolFormerData` 写回工具调用。** 为常用工具生成 `capabilityType: 15` 气泡，同时把完整 IR 上下文保存在 Cursor 忽略的 `_sessionport` 键中以便无损往返；已在 Cursor 3.25.9 实机确认 shell 卡片渲染命令与输出，详见 `research/cursor-toolformer.md`。
- **桌面端中英双语（zh-CN / en-US）**：内置零依赖强类型双语词典（225 条 UI 文案）、主进程结构化错误码 `AppError`、全量 loss/notice 英文映射以及「设置 → 语言」持久化切换，并修复了 `ipc.ts` 中两处遗漏导入的 bug。
- **Claude Code 读取器支持磁盘 `subagents/` 转录。** 优先读取 `<sessionId>/subagents/agent-<agentId>.jsonl` 及嵌套 `workflows/` 目录，从 `meta.json` 提取标题/profile/`viaToolCallId`，101 个子代理会话约 0.3 秒即可读取完成，详见 `research/claude-code-subagents.md`。

## [0.1.1] — 2026-10-22

首次公开发布。

- npm 包名为 **`sesport`**（`sesp` 因与已有包名过于相似被 npm 拒绝），提供 `sesport` / `sesp` / `sessionport` 命令别名，`latest` 标签指向 `0.1.1`。
- GitHub 仓库：<https://github.com/LyaQanYi/Sessionport>；macOS 桌面端 dmg/zip 已附带于 GitHub Release `v0.1.1`。

## [0.1.0] — 2026-10-20

### 新增

- **IR v0.1 与双向损失模型**：定义带 `parentId` 链的追加式归一化事件流，区分读取期 `notices` 与写入期 `losses`（设计取舍与能力缺口）。
- **首批适配器（读 / 写 / 校验）**：
  - Kimi Code（读）
  - Claude Code（读/写/resume 验证，含按 `agentId`/`parentUuid` 分组 `isSidechain` 子会话）
  - Command Code（读/写/桌面注册/resume 验证）
  - DeepSeek Harness（读/写/原生 workspace 布局/无头回放验证）
  - Codex（读/写/`threads` 与索引注册/resume 验证）
  - opencode（通过 `export`/`import` 读写与 resume 验证）
  - Cursor（`state.vscdb` composerData/bubbleId 读写）
  - Qoder（`~/.qoder-cn/projects/*.jsonl` 读写与 SDK 验证）
  - WorkBuddy（`~/.workbuddy/projects/*.jsonl` 与子代理读取）
- **CLI**：提供 `inspect`、`pull`、`push`、`sync`、`verify`、`list`（含同步状态 registry），以及复用官方导入流程的 `import --into zcode|qoder`。
- **桌面端（Electron 44）**：基于 harness 的侧栏导航、按项目/时间分组的虚拟滚动会话浏览器、IR 阅读器、带 dry-run 损失预览与 `fresh`/`up-to-date`/`refresh`/`diverged` 决策的迁移流、深浅主题跟随系统、适配器概览、数据目录自动探测及官方导入辅助卡片。
- **DSH 大会话策略（`--compact` / `--slim` / `--summary-llm`）**：支持日志无损的原生 compaction 链压缩、外部已登录 CLI 多轮 LLM 摘要以及极限精简模式。
- **分发与文档**：基于 `electron-builder` 打包未签名 macOS `.app`/`.dmg` 与 CI 打包任务；完善 README、DESIGN、CONTRIBUTING、SECURITY、ACKNOWLEDGEMENTS 与 `research/` 格式研究文档。

### 说明

- 出于设计约定，模型绑定刻意不随会话迁移，目标端沿用自身默认模型。
- 全流程本地优先，零遥测上传。
