# Sessionport

[English](README.md) | **简体中文**

[![CI](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml/badge.svg)](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/sesport.svg)](https://www.npmjs.com/package/sesport)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**把一个正在进行的 AI 编程会话，从一家 CLI 搬到另一家，并且能接着聊。**
在 Kimi Code 里开始的对话，可以变成 Claude Code 里能用 `/resume` 接着聊的原生会话。
不是粘贴转录，也不是注入一段摘要：目标 CLI 会像对待自己的会话一样把它加载起来。

> **状态：alpha。** 十四个适配器——**14 家全部支持读写**：`claude-code`、`claude-desktop`（Code 读写 / Cowork 只读）、`codex`、`cursor`、
> `antigravity`（原生读取 + 官方安全上下文交接写入）、`opencode`、`devin`（读写）、`kimi-code`、`dsh`、`qoder`、`qoder-cn`、
> `workbuddy`、`command-code`、`step-code`；任意 harness 均可导出/导入可移植的 `.ir.json` 单会话文件与 `.zip` 批量归档。每次导出都会明确列出丢了什么。
> 设计说明：[DESIGN.md](./DESIGN.md)。格式研究：[research/](./research/)。更新日志：[CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md)（[English](./CHANGELOG.md)）。

## 为什么

每家 agent CLI 都把对话历史存在自己的私有格式里。换工具就意味着丢掉上下文。
现有工具要么只做单向翻译，要么把摘要重新灌进去。Sessionport 两者都不做：

- **IR**：归一化的追加式事件流（`message` / `reasoning` / `tool_call` / `tool_result` / `boundary`），用 `parentId` 串成链。
- **适配器**：每家 agent 一个，只负责 `native -> IR` 和 `IR -> native`。
- **损失清单**：每次导出都会报告哪些内容没能保留，以及它是「设计取舍」还是「能力缺口」。
- **原生 resume**：唯一真正重要的验收标准——目标 CLI 必须能加载这个会话并继续对话。

## 安装

需要 **Node.js >= 24**（TypeScript 源码由 Node 的类型擦除直接执行；发布到 npm 的 CLI 是单个打包好的 JS 文件）。

```bash
npm install -g sesport          # 命令：sesport / sesp / sessionport
sesport inspect "kimi:./session_.../"
```

桌面端单独以 ad-hoc 签名（未经过 Apple 公证）的 macOS `.dmg`/`.zip` 或未签名 Windows NSIS `.exe` 安装包分发（见
[releases 页面](https://github.com/LyaQanYi/Sessionport/releases)，或在 checkout 里跑
`pnpm dist:desktop` / `pnpm dist:desktop:win`；macOS 15+ 首次打开需运行
`xattr -cr /Applications/Sessionport.app` 或在系统设置中放行）。

## 快速开始

```bash
# 从仓库源码使用（开发 / 改适配器）：
git clone https://github.com/LyaQanYi/Sessionport && cd Sessionport
pnpm install

# 1. 这个会话里有什么？
node packages/cli/src/index.ts inspect "kimi:./session_fdefc84f-.../"

# 2. 搬运它（为目标 CLI 写出一个原生会话）
node packages/cli/src/index.ts push "kimi:./session_fdefc84f-.../" --to claude-code

# 3. 证明目标端能 resume（会真实调用模型）
node packages/cli/src/index.ts verify --agent claude-code --cwd /path/to/project --id <session-id> --resume

# 完整链路（双向）一条命令跑完：
./scripts/demo.sh              # Kimi -> Claude Code
./scripts/demo-interop.sh      # Command Code <-> DeepSeek Harness
```

### 安全重推（sync）

`sync` 不会悄悄覆盖你在目标 app 里新增的对话：

```bash
node packages/cli/src/index.ts sync "dsh:<session-dir>" --to command-code --register
```

| 情况 | 行为 |
|---|---|
| 首次推送 / 目标文件不存在 | 新建写入 |
| 源端与目标端都没变 | **不写**（幂等） |
| 源端有新增、目标端没动 | 重写并更新 registry |
| **目标端有新增**（你在目标端接着聊了） | **拒绝**；`--fork` 另建会话，`--force` 覆盖 |

状态保存在 `~/.sessionport/registry.json`（用 `--state <dir>` 覆盖）。

### 批量导出与跨机迁移

```bash
# 导出全部可读会话（或指定单一 harness / 单个项目）为可移植 .zip
sesport export --all --out ./sessionport-backup.zip
sesport export --agent claude-code --cwd /Users/alice/repo --out ./repo-sessions.zip

# 在另一台机器导入并重映射 cwd 路径前缀（一次 undo 即可回滚整批操作）
sesport push ./sessionport-backup.zip --to codex --register \
  --map-cwd /Users/alice/repo=/Users/bob/repo --cwd /Users/bob/workspace
sesport undo
```

## 支持的 agent

| Agent | 读 | 写 | Resume 验证 | 验证版本 |
|---|---|---|---|---|
| Claude Code | ✅ `~/.claude/projects/**/*.jsonl` | ✅ JSONL 会话文件 | ✅ `claude --resume` TUI（矩阵） | CLI 2.1.312 |
| Claude Desktop | ✅ `claude-code-sessions` + Cowork `local-agent-mode-sessions` | ✅ Code 模式（`jsonl` + `local_*.json`）；Cowork 只读 | ✅ 结构 + entrypoint / 元数据校验 | Desktop（Code 读写） |
| Codex | ✅ `sessions/**/rollout-*.jsonl` | ✅ + `threads` / index 注册 | ✅ `codex exec resume` + `app-server` | 0.174.0 |
| Cursor | ✅ `state.vscdb` composerData/bubbleId | ✅ 新建 composer + headers | ✅ app 内可见；原生工具卡片（含 read）+ 编辑 diff（2026-10-30 CDP 验证） | 3.27.22 |
| Antigravity | ✅ `brain/*/logs/transcript_full.jsonl` + `conversation_summaries.db` | ⚠️ 降级上下文交接（`.md` + `.ir.json` + 可选 `CreateConversation` API） | ⚠️ 官方安全交接入口（App/IDE + `agy` CLI；不支持 `merge-back`） | App 2.35.2 / CLI |
| OpenCode | ✅ `opencode export` JSON | ✅ `opencode import` | ✅ `opencode run --session` | 1.19.5 |
| Devin | ✅ `~/.local/share/devin/cli/sessions.db`（CLI 与 Desktop 共用） | ✅ `sessions` + `message_nodes` 森林 + `subagent_heads` | ✅ 结构校验 + `devin acp session/load` 冒烟 | CLI 3000.15.14 / Desktop 3.15.14 |
| Kimi Code | ✅ `state.json` + `agents/*/wire.jsonl` | ✅ v2 会话目录 + `--register` 索引 | ✅ 离线 CLI `session list / fork / export` 冒烟 | CLI 2.8.1 / format v2 |
| DeepSeek Harness | ✅ 多帧 zstd 事件日志 | ✅ 原生 workspace 布局 | ✅ 无头加载（矩阵） | 0.2.2-rc.1（format v4） |
| Qoder | ✅ `~/.qoder/projects/*.jsonl` | ✅ transcript JSONL + 子代理 + `--register` `main.sqlite`（workspaces / chat_sessions / v2 messages） | ✅ Qoder SDK `listSessions/listSubagents` + Desktop 0.6.1 UI 加载 | CLI 1.1.103 |
| Qoder CN | ✅ `~/.qoder-cn/projects/*.jsonl` | ✅ transcript JSONL + 子代理 + `--register` `main.sqlite`（workspaces / chat_sessions / v2 messages） | ✅ Qoder SDK `listSessions/listSubagents`（矩阵） | CLI 1.1.75-hotfix.1 |
| WorkBuddy | ✅ `~/.workbuddy/projects/*.jsonl` | ✅ OpenAI Responses JSONL + 子代理 + `--register` `workbuddy.db` | ✅ 结构校验 + 往返读写 + `--register` 冒烟 | 5.11.3 |
| Command Code | ✅ `projects/<slug>/<uuid>.jsonl` | ✅ + 桌面端注册 | ✅ `cmd -p --session`（矩阵，可选冒烟） | 1.86.1 |
| Step Code | ✅ `~/.stepcode/agent/sessions/--<cwd>--/*.jsonl` | ✅ v3 JSONL + `web-workspaces.json` 注册 | ✅ 结构校验 + 原生 CLI `--export` 加载冒烟 | 1.0.0 |

> **平台支持状态**：Core、各适配器、CLI 与桌面端单测以及 Windows NSIS `.exe` 打包已在
> `windows-latest` CI 通过；在真实 Windows 环境下对应客户端的实机 `--resume` 验证仍有待补充。

子代理会话：加 `--include-children`。`claude-code`、`claude-desktop`、`dsh`、`kimi-code`、`qoder`、`qoder-cn`、`workbuddy`、
`step-code` 和 `devin` 会保留原生父子结构或关联（例如 Claude Code / Qoder / Qoder CN / WorkBuddy 写入 `<sessionId>/subagents/agent-<id>.jsonl`，
Kimi Code 写入子代理 wire 日志，Step Code 写入 `origin: "subagent"` 与 `parentSessionId`，Devin 写入 `subagent_heads` 链）；`command-code` 没有父子概念，
子代理会被写成独立会话（内容保留，父子关系记入损失清单）。

有些源会把子代理存成独立会话、父会话里没有对应的工具调用（例如 DSH）。Claude Code 的 UI 只会在派生它的
`Agent` 调用下显示 sidecar transcript，直接写入会导致界面上看不见这些子代理。开启 `--synthesize-agent-calls`
（仅限 `claude-code` 目标，默认关闭）时，会在子代理开始时间点向父会话插入一对合成的 `Agent` tool_use/tool_result，
让 UI 能点进 sidecar；这对调用在源端并不存在，会记为一条 info 级损失（`claude.subagent-agent-call-synthesized`）。

验证可复现：`pnpm matrix` 会把每对迁移写进隔离目标目录，再尽量用目标端自己的入口加载
（`claude --resume` TUI、DSH headless、Cursor/Qoder 结构 + SDK），并记录已安装的目标版本（`versions.json`）以便追溯；
单对重跑会合并进已有结果而不会整份覆盖。每对组合默认固定一条源会话，当源会话已被清理时脚本会自动挑选最新一条满足条件的会话
（根会话、未归档、近期、真实 cwd、`>= 20` 事件），在 `results.json` 中记录 `mode: auto` 与原因，无合适会话时标记为 `skip`；
传入 `--sources-only` 可预览选择结果。最近一次结果：
[research/verification-matrix-2026-11-09.md](research/verification-matrix-2026-11-09.md)
（2026-10-30 基线：[verification-matrix-2026-10-30.md](research/verification-matrix-2026-10-30.md)）。
该轮运行覆盖 12 组迁移（5 个源 agent 到 7 个目标端，含 Kimi Code 作为源端），表格中的「验证版本」即每行结论最后确认时对应的版本：
2026-11-09 全量复跑了结构校验，原生加载在当前宿主机允许的范围内再次确认（Claude TUI 检查因无法分配 pty、Qoder 本机未再安装而记为 skip，而非失败）；
Codex 0.167 在隔离目录中需要 `config.toml`（脚本会复制脱敏配置），Cursor 的界面渲染自 3.27.22 后未再重测。

## 保真度是怎么算的

读和写是不对称的，所以损失分两类记录：

- **notices**（每个会话、读取时）：源端有、但 IR 没有建模的东西——UI 镜像、运行时/配置事件、
  harness 注入的消息、被回滚的轮次。
- **losses**（每次导出、写入时）：IR 有、但目标端表达不了的东西。

损失分为**可接受的设计取舍**（根本没有对应映射，或我们有意不搬——例如模型绑定永远不迁移，目标端用自己的默认模型和
system prompt）和**可修的能力缺口**（无 sidechain 的目标端的子代理关系、图片附件、分支边界）。
详见 [DESIGN.md §6.1](./DESIGN.md)。

跨端导出时，常见工具调用（shell/read/write/edit/grep/glob/list/todo）默认会改写为目标端原生工具
（`claude-code`、`claude-desktop`、`codex`、`opencode`、`cursor`、`command-code`、`qoder`、`qoder-cn`、`kimi-code`、`workbuddy`、`step-code`、`devin`），
改写与未命中条目均会写入损失清单；传 `--raw-tools` 可保留源端原始工具名。

## 命令

```
sessionport inspect    <source>
sessionport list       [--agent <agent>] [--limit <n>] [--json]
sessionport export     <source> [--out session.ir.json]   # 导出可移植 IR 文件（等同 pull）
sessionport export     --all|--agent <agent> [--cwd <dir>] --out <backup.zip|dir>
                                                          # 批量导出多个会话为 .zip 压缩包或归档目录
sessionport pull       <source> [--out ir.json]
sessionport push       <source|archive.zip|dir> --to <agent> [options]  # 支持 harness 源、.ir.json、.zip 或归档目录
sessionport sync       <source|archive.zip|dir> --to <agent> [options]
sessionport merge-back <source> --from <agent> [--append-diverged]
sessionport undo       [<opId>] [--list] [--dry-run]
sessionport status     [--state <dir>] [--json]
sessionport doctor     [--agent <agent>] [--json] [--report]
sessionport verify     --agent <agent> [options]
sessionport import     --into <zcode|qoder|qoder-cn|codex> <source> [--open] [--verify]
```

源：`kimi:<目录>`、`claude:<路径|id>`、`claude-desktop:<路径|id>`、`commandcode:<路径|id>`、`dsh:<目录>`、`codex:<路径|id>`、
`opencode:<路径|id>`、`cursor:<composerId>`、`qoder:<路径|id>`、`qoder-cn:<路径|id>`、`step-code:<路径|id>`、`workbuddy:<路径|id>`、`devin:<id|db#id>`、`antigravity:<路径|id>`，`.ir.json` / IR `.json` 文件，或 `.zip` 批量归档 / 导出目录。
目标：`claude-code`、`claude-desktop`、`command-code`、`dsh`、`codex`、`opencode`、`kimi-code`、`cursor`（写真实库需 `--confirm-real`）、`qoder`、`qoder-cn`、`step-code`、`workbuddy`、`devin`、`antigravity`（上下文交接）。

换机迁移与批量安全：跨电脑迁移可重复传入 `--map-cwd <旧前缀=新前缀>`（按路径段边界最长前缀匹配）以及回退 `--cwd <目录>`；批量导入支持 `--on-diverged skip|fork|force`，每条独立登记 `sync` 锚点并归入同一个整批快照，运行一次 `sessionport undo` 即可撤销整批导入。

不只写文件，还注册进目标 app：`--register`（Command Code 桌面列表 / DSH workspace /
Codex `threads` + `session_index.jsonl` / Kimi Code `session_index.jsonl` + `projects.json` / WorkBuddy `workbuddy.db` / Step Code `web-workspaces.json` / Qoder & Qoder CN `main.sqlite`（`workspaces` + `chat_sessions` + v2 `chat_session_messages`，可用 `--user-data-dir` 覆盖））。在 `push`/`sync`/`merge-back` 时传 `--raw-tools` 可关闭工具语义归一。
每次真实写入前会自动把目标原文件与 `registry.json` 备份到 `~/.sessionport/history/<opId>/`，支持用
`sessionport undo`（及桌面端一键撤销）回滚；当在目标 app 里继续聊过之后，可用 `merge-back` 或
`sync --merge-back` 把新增轮次增量合回源端（`claude-code` / `claude-desktop` / `codex` / `command-code` / `kimi-code` / `workbuddy` / `step-code` / `devin` 走原生尾部追加），并用 `sessionport status` 一览所有已登记会话的实时同步状态与建议操作。

`doctor` 与版本漂移检测：`sessionport doctor [--agent <agent>] [--json] [--report]` 会探测本机已安装的各 harness 版本，并与 Sessionport 已验证基线对比。当检测到本机版本高于或低于已验证版本时，CLI（`push`/`sync`，可用 `--no-version-check` 跳过）与桌面端均会给出非阻塞提示；加 `--report` 会输出不含本地 home 路径的脱敏 Markdown 诊断块，方便直接贴进 GitHub 格式漂移 Issue。

大会话：`dsh` 目标支持 `--slim`——截断工具结果/参数、较早的 step 只保留消息、丢弃 reasoning，
让导入的会话装进目标模型的上下文窗口（每一处裁剪都会进损失清单）。

桌面端迁移页同样暴露了跨源工具归一开关，并对 `dsh` 目标提供模式选择（压缩 / 全量 / 精简）与摘要引擎选择
（抽取式 / Claude / Codex）—— LLM 摘要保持可选，默认抽取式。

`--compact` 是「日志无损」的变体：完整事件日志全部保留，并写入**DSH 原生 compaction 链**
（`compaction/start` → `compaction/summary` → checkpoint `surfaceOp: replace` → `compaction/end`），
模型只看到摘要 + 最近的 step。历史仍可回溯，之后还能被 DSH 再次压缩。摘要默认抽取式；
`--summary-llm claude|codex` 会复用本机已登录的 CLI 做多轮 LLM 摘要（先分段摘要、再合并，直到放进预算）。

### 复用目标端的官方导入

ZCode、Qoder 和 Codex 桌面端自带迁移流程，还能带上记忆/MCP/技能（Codex 还支持 Config、AGENTS.md、Hooks 等），并由厂商维护。能用就用官方：

```bash
sessionport import --into zcode    claude:<id>     [--open] [--verify]
sessionport import --into qoder    workbuddy:<id>  [--open] [--verify]   # 也支持 codex:<id> / cursor:<id>
sessionport import --into qoder-cn workbuddy:<id>  [--open] [--verify]   # 也支持 codex:<id> / cursor:<id>
sessionport import --into codex    claude:<id>     [--open] [--verify]   # 也支持 claude-desktop:<id> / cursor:<id>
```

| 组合 | 官方路径 | Sessionport 的角色 |
|---|---|---|
| Claude Code → ZCode | ZCode 首次引导 / 设置 → 迁移会话（扫描 `~/.claude/projects`） | 确保 Claude transcript 存在、给出步骤、对着 `tasks-index.sqlite` 验证 |
| WorkBuddy / Codex / Cursor → Qoder / Qoder CN | Qoder / Qoder CN 设置 → 数据导入 → WorkBuddy / Codex / Cursor | 确认源数据、给出步骤、对着 `~/.qoder/projects` 或 `~/.qoder-cn/projects` 验证 |
| Claude Code / Claude Desktop / Cursor → Codex | Codex 桌面端 设置 → 数据与隐私 → 导入 → 从其他 AI 应用导入 | 确认源数据、打开 Codex 桌面端、对着 `~/.codex/state_5.sqlite` 验证 |
| Claude Code → Cursor | 无（只有 feature request） | 直接写：`push --to cursor --confirm-real` |

细节与证据：[research/official-import-paths.md](./research/official-import-paths.md)。

## 桌面端

Electron 壳在 `apps/desktop`——渲染进程不碰文件系统，所有 adapter 工作都在主进程里做
（主进程直接 import 与 CLI 相同的 `@sessionport/*` 包）。

```bash
pnpm install
pnpm dev:desktop     # electron-vite 开发（开窗口）
pnpm build:desktop   # 生产构建 -> apps/desktop/out

# 打包：apps/desktop/release 下的 ad-hoc 签名 macOS (.app / dmg / zip) 或未签名 Windows NSIS 安装包 (.exe)
pnpm dist:desktop
pnpm dist:desktop:win
pnpm --dir apps/desktop dist:dir   # 只产出未压缩 .app，更快

# 无头冒烟（不开窗口，CI 可用）
cd apps/desktop && SESSIONPORT_SMOKE=1 ./node_modules/.bin/electron .
```

打包产物默认不接入付费签名证书（macOS 保持 `mac.identity: null` 并通过 `afterPack` 补做深度 ad-hoc 签名、未做 Apple 公证；Windows 为未签名 NSIS 安装包）：
macOS Sequoia（15+）已不再支持“右键 → 打开”直接绕过 Gatekeeper，拖入 `/Applications` 后请执行
`xattr -cr /Applications/Sessionport.app`，或打开「系统设置 → 隐私与安全性」点击「仍要打开」；Windows 首次运行可能弹出 SmartScreen 提示，点击「更多信息 → 仍要运行」即可。

当前界面包括：**会话**浏览页（支持多选批量打包导出 `.zip` 以及单条导出 `.ir.json`）、**阅读器**（IR 事件流、notices、单条导出 `.ir.json`、resume 命令，并可逐条点进 Claude Code 落盘的子代理会话）、**适配器**、**设置**和**迁移**页。
迁移页提供统一的 `.ir.json` / `.zip` 导入入口，支持按会话勾选清单、交互式 `cwd` 路径前缀重映射（含已检测 `cwd` 快捷填充与目录选择器）、写入前 dry-run 损失预览，以及迁移前 harness 版本漂移告警。
任何页面按 **⌘K**（Ctrl+K）可打开命令面板：跨 harness 搜索会话、跳转页面、刷新列表或切换主题；IPC 是主进程里一份很小的类型化白名单，带 zod 校验。

界面支持中英双语（zh-CN / en-US）：默认跟随系统语言，设置 → 语言可以固定其中一种；
选择存在本地、立即生效（损失/提示文案按 code 翻译）。

迁移页还会列出厂商自己的导入流程（ZCode ← Claude Code、Qoder / Qoder CN ← WorkBuddy / Codex / Cursor、Codex ← Claude Code / Claude Desktop / Cursor），
带「一键打开 app」和「验证导入」按钮（直接读目标 app 自己的存储），并在底部提供常驻的**备份与撤销历史**面板，支持展开查看批量导入记录并对近期写入一键整批回滚。

**设置 → 关于** 内置了基于 GitHub Releases 的应用内更新器（支持 **稳定版 / Beta** 渠道切换且切回稳定版绝不强制降级；每 12 小时自动检查默认关闭，严格 opt-in）。已安装且目录可写的 macOS 正式包会在严格校验 `SHA256SUMS.txt` 与 `codesign` 完整性后原地替换 `.app` 并重启；在开发态、`/Volumes/` 只读映像、App Translocation 或缺少校验清单时安全降级为打开 `.dmg` 安装包（Windows 端校验可选 `SHA256SUMS.txt` 后拉起 NSIS `.exe` 安装器）。

| 会话浏览（深色） | 会话浏览（浅色） |
|---|---|
| ![会话浏览（深色）](docs/desktop-sessions.png) | ![会话浏览（浅色）](docs/desktop-sessions-light.png) |

| 适配器（深色） | 适配器（浅色） |
|---|---|
| ![适配器（深色）](docs/desktop-agents.png) | ![适配器（浅色）](docs/desktop-agents-light.png) |

| 设置（深色） | 设置（浅色） |
|---|---|
| ![设置（深色）](docs/desktop-settings.png) | ![设置（浅色）](docs/desktop-settings-light.png) |

| 阅读器（深色） | 阅读器（浅色） |
|---|---|
| ![阅读器（深色）](docs/desktop-reader.png) | ![阅读器（浅色）](docs/desktop-reader-light.png) |

| 迁移（深色） | 迁移（浅色） |
|---|---|
| ![迁移（深色）](docs/desktop-migrate.png) | ![迁移（浅色）](docs/desktop-migrate-light.png) |

| 命令面板 · ⌘K（深色） | 命令面板 · ⌘K（浅色） |
|---|---|
| ![命令面板（深色）](docs/desktop-palette.png) | ![命令面板（浅色）](docs/desktop-palette-light.png) |

_会话可以按项目或时间分组；侧栏只列出你启用的 harness（首次启动自动检测已安装的数据目录，
可在设置里开关），设置固定在底部。浅色/深色主题跟随系统。UI 设计语言参考：
[ACKNOWLEDGEMENTS.md](./ACKNOWLEDGEMENTS.md)。_

## 架构

```
packages/
├── core/                 # IR schema、损失收集、工具归一、ZIP32 归档与 cwd 重映射、sync registry/规划、撤销历史、doctor
├── adapters/
│   ├── kimi-code/        # 读/写/verify + 索引注册
│   ├── claude-code/      # 读/写/verify + claude-desktop 读写
│   ├── command-code/     # 读/写/verify + 桌面端注册
│   ├── dsh/              # 读/写/verify + workspace 注册
│   ├── codex/            # 读/写/verify + threads 注册
│   ├── opencode/         # 读/写/verify + import/export
│   ├── cursor/           # 读/写/verify（state.vscdb composerData/bubbleId）
│   ├── qoder/            # 读/写/verify + Desktop main.sqlite 注册（qoder + qoder-cn）
│   ├── step-code/        # 读/写/verify + workspace 注册
│   ├── workbuddy/        # 读/写/verify + workbuddy.db 注册
│   ├── devin/            # 读/写/verify + 子代理（CLI/Desktop 共用 sessions.db）
│   └── antigravity/      # 读/交接写/verify（transcript_full.jsonl + handoff/API）
├── cli/                  # inspect / list / export / pull / push / sync / merge-back / undo / status / doctor / verify / import
└── e2e fixtures 放在各 adapter 的 test/ 下

apps/
└── desktop/              # Electron 壳（React + Vite + Tailwind + TanStack Query）
```

## 开发

```bash
pnpm install
pnpm test           # core、各适配器与 CLI 测试
pnpm test:desktop   # 桌面端单元测试与服务测试
pnpm typecheck
```

真实 resume 冒烟测试是门控的（会真实调用模型）：

```bash
SESSIONPORT_CC_RESUME=1     pnpm test   # Command Code
SESSIONPORT_CODEX_RESUME=1  pnpm test   # Codex
SESSIONPORT_OPENCODE_RESUME=1 SESSIONPORT_OPENCODE_MODEL=opencode-go/glm-5.2 pnpm test   # opencode
```

## 贡献与安全

新增适配器必须附带基准 fixtures，并注明验证时使用的 CLI 版本——见 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)（[English](./CONTRIBUTING.md)）。
遇到上游 harness 格式变化（format drift）时，请运行 `sessionport doctor --report` 并将脱敏诊断输出贴入格式漂移 GitHub Issue 模板。
漏洞请按 [SECURITY.zh-CN.md](./SECURITY.zh-CN.md)（[English](./SECURITY.md)）报告。各版本更新记录见 [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md)（[English](./CHANGELOG.md)）。

会话日志包含 prompt、代码，有时还有密钥：Sessionport 是本地优先、零遥测的。

## License

[Apache-2.0](./LICENSE)。
