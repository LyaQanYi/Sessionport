# Sessionport

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml/badge.svg)](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/sesport.svg)](https://www.npmjs.com/package/sesport)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Move a live AI coding-agent session from one CLI to another — and keep going.**
A conversation started in Kimi Code becomes a Claude Code session you can `/resume`.
Not a pasted transcript, not a summarized context blob: a native session the target CLI loads by itself.

> **Status: alpha.** Fourteen adapters — **all 14 readable and writable**: `claude-code`,
> `claude-desktop` (Code read/write, Cowork read-only), `codex`, `cursor`,
> `antigravity` (native read + official degraded context handoff write), `opencode`, `devin` (read/write),
> `kimi-code`, `dsh`, `qoder`, `qoder-cn`, `workbuddy`, `command-code`, and `step-code`.
> Any harness can also export/import portable `.ir.json` files and `.zip` batch archives. Every export prints exactly what it lost.
> Design notes: [DESIGN.md](./DESIGN.md). Format research: [research/](./research/). Changelog: [CHANGELOG.md](./CHANGELOG.md).

## Why

Every agent CLI keeps its conversation history in a private format. Switching tools means losing the thread.
Existing tools either translate one direction, or re-feed a summarized context blob. Sessionport does neither:

- **IR**: a normalized append-only event stream (`message` / `reasoning` / `tool_call` / `tool_result` / `boundary`), chained by `parentId`.
- **Adapters**: one per agent, responsible only for `native -> IR` and `IR -> native`.
- **Loss list**: every export reports what could not be preserved, and whether it is a design trade-off or a known gap.
- **Native resume**: the only acceptance test that matters — the target CLI must load the session and continue it.

## Install

Requires **Node.js >= 24** (TypeScript sources are executed via Node type stripping; the published CLI is a
single bundled JS file).

```bash
npm install -g sesport          # commands: sesport / sesp / sessionport
sesport inspect "kimi:./session_.../"
```

The desktop app is distributed separately as an ad-hoc signed (non-notarized) macOS `.dmg`/`.zip` or unsigned
Windows NSIS `.exe` installer (see the [releases page](https://github.com/LyaQanYi/Sessionport/releases), or run
`pnpm dist:desktop` / `pnpm dist:desktop:win` from a checkout; macOS 15+ requires `xattr -cr /Applications/Sessionport.app`
or System Settings → Privacy & Security → Open Anyway).

## Quick start

```bash
# from a checkout (development / hacking on adapters):
git clone https://github.com/LyaQanYi/Sessionport && cd Sessionport
pnpm install

# 1. What is in this session?
node packages/cli/src/index.ts inspect "kimi:./session_fdefc84f-.../"

# 2. Port it (writes a native session for the target CLI)
node packages/cli/src/index.ts push "kimi:./session_fdefc84f-.../" --to claude-code

# 3. Prove the target can resume it (real model call)
node packages/cli/src/index.ts verify --agent claude-code --cwd /path/to/project --id <session-id> --resume

# The whole chain, both directions, in one shot:
./scripts/demo.sh              # Kimi -> Claude Code
./scripts/demo-interop.sh      # Command Code <-> DeepSeek Harness
```

### Re-push safely

`sync` never silently overwrites turns you added in the target app:

```bash
node packages/cli/src/index.ts sync "dsh:<session-dir>" --to command-code --register
```

| Situation | Behaviour |
|---|---|
| first push / target file gone | fresh write |
| source and target unchanged | **no write** (idempotent) |
| source grew, target untouched | rewrite + update registry |
| **target grew** (you continued there) | **refused**; `--fork` keeps the old session, `--force` overwrites |

State lives in `~/.sessionport/registry.json` (`--state <dir>` to override).

### Batch export & cross-machine migration

```bash
# Export all readable sessions (or one harness / one project) to a portable .zip
sesport export --all --out ./sessionport-backup.zip
sesport export --agent claude-code --cwd /Users/alice/repo --out ./repo-sessions.zip

# Import on another machine with cwd prefix remapping (one undo reverts the entire batch)
sesport push ./sessionport-backup.zip --to codex --register \
  --map-cwd /Users/alice/repo=/Users/bob/repo --cwd /Users/bob/workspace
sesport undo
```

## Supported agents

| Agent | Read | Write | Resume verified | Against |
|---|---|---|---|---|
| Claude Code | ✅ `~/.claude/projects/**/*.jsonl` | ✅ JSONL session files | ✅ `claude --resume` TUI (matrix) | CLI 2.1.312 |
| Claude Desktop | ✅ `claude-code-sessions` + Cowork `local-agent-mode-sessions` | ✅ Code mode (`jsonl` + `local_*.json`); Cowork read-only | ✅ structural + entrypoint / metadata checks | Desktop (Code read/write) |
| Codex | ✅ `sessions/**/rollout-*.jsonl` | ✅ + `threads` / index registration | ✅ `codex exec resume` + `app-server` | 0.174.0 |
| Cursor | ✅ `state.vscdb` composerData/bubbleId | ✅ new composer + headers | ✅ app-visible; native tool cards incl. read + edit diff (CDP-verified 2026-10-30) | 3.27.22 |
| Antigravity | ✅ `brain/*/logs/transcript_full.jsonl` + `conversation_summaries.db` | ⚠️ degraded context handoff (`.md` + `.ir.json` + optional `CreateConversation` API) | ⚠️ official starter handoff (`App/IDE` + `agy` CLI; no `merge-back`) | App 2.35.2 / CLI |
| OpenCode | ✅ `opencode export` JSON | ✅ `opencode import` | ✅ `opencode run --session` | 1.19.5 |
| Devin | ✅ `~/.local/share/devin/cli/sessions.db` (shared by CLI & Desktop) | ✅ `sessions` + `message_nodes` forest + `subagent_heads` | ✅ structural + `devin acp session/load` smoke | CLI 3000.15.14 / Desktop 3.15.14 |
| Kimi Code | ✅ `state.json` + `agents/*/wire.jsonl` | ✅ v2 session dir + `--register` index | ✅ offline CLI `session list / fork / export` smoke | CLI 2.8.1 / format v2 |
| DeepSeek Harness | ✅ multi-frame zstd event log | ✅ native workspace layout | ✅ headless load (matrix) | 0.2.2-rc.1 (format v4) |
| Qoder | ✅ `~/.qoder/projects/*.jsonl` | ✅ transcript JSONL + subagents + `--register` `main.sqlite` (workspaces / chat_sessions / v2 messages) | ✅ Qoder SDK `listSessions/listSubagents` + Desktop 0.6.1 UI load | CLI 1.1.103 |
| Qoder CN | ✅ `~/.qoder-cn/projects/*.jsonl` | ✅ transcript JSONL + subagents + `--register` `main.sqlite` (workspaces / chat_sessions / v2 messages) | ✅ Qoder SDK `listSessions/listSubagents` (matrix) | CLI 1.1.75-hotfix.1 |
| WorkBuddy | ✅ `~/.workbuddy/projects/*.jsonl` | ✅ OpenAI Responses JSONL + subagents + `--register` `workbuddy.db` | ✅ structural + roundtrip + `--register` smoke | 5.11.3 |
| Command Code | ✅ `projects/<slug>/<uuid>.jsonl` | ✅ + desktop registration | ✅ `cmd -p --session` (matrix, opt-in smoke) | 1.86.1 |
| Step Code | ✅ `~/.stepcode/agent/sessions/--<cwd>--/*.jsonl` | ✅ v3 JSONL + `web-workspaces.json` registration | ✅ structural + native CLI `--export` load smoke | 1.0.0 |

> **Platform status:** Core, adapter, CLI, and Desktop unit tests plus Windows NSIS `.exe` packaging pass on
> `windows-latest` CI; live native `--resume` checks against installed Windows harnesses remain to be
> verified in real Windows environments.

Sub-agent sessions: pass `--include-children`. Native subagent structure/links are preserved on
`claude-code`, `claude-desktop`, `dsh`, `kimi-code`, `qoder`, `qoder-cn`, `workbuddy`, `step-code`, and `devin` (e.g. Claude Code
/ Qoder / Qoder CN / WorkBuddy write `<sessionId>/subagents/agent-<id>.jsonl`, Kimi Code writes subagent wire logs,
Step Code writes `origin: "subagent"` with `parentSessionId`, and Devin writes `subagent_heads` chains); `command-code` has no parent concept,
so children are written as independent sessions (content preserved, parent/child relationship reported as lost).

Some sources store a sub-agent as a standalone session with no tool call in the parent (DSH does). Claude
Code's UI only shows a sidecar transcript under the `Agent` call that spawned it, so such children would be
written but invisible. `--synthesize-agent-calls` (claude-code target, off by default) inserts one synthetic
`Agent` tool_use/tool_result pair per unlinked child at the child's start time so the sidecar is reachable in
the UI; the pair does not exist in the source and is reported as an info loss
(`claude.subagent-agent-call-synthesized`).

Verification is reproducible: `pnpm matrix` writes each pair into an isolated target home and then loads the
result in the target itself where an entry point exists (`claude --resume` TUI, DSH headless, Cursor/Qoder
structural + SDK). It records the installed target versions (`versions.json`) so a result can be traced to
what it was verified against, and a single-pair run merges into the previous results instead of replacing them.
Each pair pins a source session; when that session has been cleaned up the script picks the newest qualifying
one (root session, unarchived, recent, real cwd, `>= 20` events) and records `mode: auto` plus the reason in
`results.json`, or reports the pair as `skip` when nothing qualifies. `--sources-only` previews that choice.
Latest run: [research/verification-matrix-2026-11-09.md](research/verification-matrix-2026-11-09.md)
(2026-10-30 baseline: [verification-matrix-2026-10-30.md](research/verification-matrix-2026-10-30.md)).
The latest run covers twelve pairs — seven targets across five source agents, with Kimi Code as a source.
The `Against` column is the version each row's claim was last verified against. The 2026-11-09 pass
re-ran every pair structurally; native loads were re-confirmed where the host allowed them (Claude's
TUI checks could not allocate a pty, and Qoder is no longer installed, so those pairs report a skip
rather than a failure). Codex 0.167 needs a `config.toml` in the isolated home — the matrix copies the
real one (without credentials) — and Cursor's rendering has not been re-checked since 3.27.22.

## How fidelity works

Reading and writing are asymmetric, so losses are tracked separately:

- **notices** (per session, on read): what the source had but IR does not model — UI mirrors, runtime/config events,
  harness-injected messages, reverted turns.
- **losses** (per export, on write): what IR had but the target cannot represent.

Losses are either **accepted design trade-offs** (no mapping exists, or we deliberately do not carry it — e.g. model
bindings are never migrated; the target keeps its own default model and system prompt) or **actionable capability gaps**
(sub-agent relationships on targets without sidechains, image attachments, branch boundaries). See
[DESIGN.md §6.1](./DESIGN.md).

Tool calls (shell/read/write/edit/grep/glob/list/todo) are rewritten by default to the target's native
tools (`claude-code`, `claude-desktop`, `codex`, `opencode`, `cursor`, `command-code`, `qoder`, `qoder-cn`, `kimi-code`, `workbuddy`, `step-code`, `devin`),
with every rewrite or fallback recorded in the loss list; pass `--raw-tools` to keep source tool names unchanged.

## Commands

```
sessionport inspect <source>
sessionport list    [--agent <agent>] [--limit <n>] [--json]
sessionport export  <source> [--out session.ir.json]   # portable IR export (alias of pull)
sessionport export  --all|--agent <agent> [--cwd <dir>] --out <backup.zip|dir>
                                                       # batch export multiple sessions into a portable .zip (or folder)
sessionport pull    <source> [--out ir.json]
sessionport push    <source|archive.zip|dir> --to <agent> [options]  # accepts harness source, .ir.json, .zip, or folder
sessionport sync    <source|archive.zip|dir> --to <agent> [options]
sessionport merge-back <source> --from <agent> [--append-diverged]
sessionport undo    [<opId>] [--list] [--dry-run]
sessionport status  [--state <dir>] [--json]
sessionport doctor  [--agent <agent>] [--json] [--report]
sessionport verify  --agent <agent> [options]
sessionport import  --into <zcode|qoder|qoder-cn|codex> <source> [--open] [--verify]
```

Sources: `kimi:<dir>`, `claude:<path|id>`, `claude-desktop:<path|id>`, `commandcode:<path|id>`, `dsh:<dir>`, `codex:<path|id>`,
`opencode:<path|id>`, `cursor:<composerId>`, `qoder:<path|id>`, `qoder-cn:<path|id>`, `step-code:<path|id>`, `workbuddy:<path|id>`, `devin:<id|db#id>`, `antigravity:<path|id>`, an `.ir.json` / IR `.json` file, or a `.zip` batch archive or export folder.
Targets: `claude-code`, `claude-desktop`, `command-code`, `dsh`, `codex`, `opencode`, `kimi-code`, `cursor` (needs `--confirm-real`), `qoder`, `qoder-cn`, `step-code`, `workbuddy`, `devin`, `antigravity` (context handoff).

Cross-machine migration & batch safety: pass repeatable `--map-cwd <oldPrefix=newPrefix>` (with longest-prefix matching and segment boundaries) plus optional `--cwd <fallbackDir>` when importing on a different machine. Batch `push`/`sync` supports `--on-diverged skip|fork|force`, records per-item `sync` anchors, and wraps the entire batch in a single pre-write snapshot so one `sessionport undo` reverts the whole batch cleanly.

Registers into the target app instead of just writing files: `--register` (Command Code desktop list / DSH workspace /
Codex `threads` + `session_index.jsonl` / Kimi Code `session_index.jsonl` + `projects.json` / WorkBuddy `workbuddy.db` / Step Code `web-workspaces.json` / Qoder & Qoder CN `main.sqlite` (`workspaces` + `chat_sessions` + v2 `chat_session_messages`, override with `--user-data-dir`)). Pass `--raw-tools` on `push`/`sync`/`merge-back` to disable cross-agent
tool normalization. Real writes record a pre-write backup in `~/.sessionport/history/<opId>/` so `sessionport undo`
can restore modified files, `registry.json`, and Cursor composer keys; `merge-back` (or `sync --merge-back`)
incrementally merges target-side follow-up turns back into the source session (with lossless native tail-append on
`claude-code`, `claude-desktop`, `codex`, `command-code`, `kimi-code`, `workbuddy`, `step-code`, and `devin`), and `sessionport status` shows live sync state and suggested next commands across all registered pairs.

`doctor` & version-drift checks: `sessionport doctor [--agent <agent>] [--json] [--report]` probes locally installed harness versions against Sessionport's verified baselines. Both CLI (`push`/`sync`, skip with `--no-version-check`) and Desktop display non-blocking warnings when an installed harness is newer or older than the verified version. Passing `--report` outputs a sanitized Markdown diagnostic block (without local home paths) ready to paste into a GitHub format-drift issue.

Large sessions: the `dsh` target supports `--slim` — tool results/call arguments are truncated, older steps keep
only messages, and reasoning is dropped, so the imported session fits the target model's context window
(each cut is reported in the loss list).

The desktop migration page exposes the cross-agent tool-normalization toggle alongside the `dsh` target
options (compressed / full / slim) and summary engine selector (extractive / Claude / Codex) — LLM
summaries stay opt-in and default to extractive.

`--compact` is the lossless-log variant: the full event log is kept and a **native DSH compaction chain**
(`compaction/start` → `compaction/summary` → checkpoint `surfaceOp: replace` → `compaction/end`) is written,
so the model only sees the summary plus the most recent steps. The history stays recoverable and can be
compacted again by DSH later. Summaries are extractive by default; `--summary-llm claude|codex` reuses an
already-authenticated local CLI to produce a multi-round LLM summary (segments are summarized, then merged,
until they fit the budget).

### Reuse the target's official importer

ZCode, Qoder, and Codex ship their own migration flows, which also carry memories/MCP/skills and are
maintained by the vendor. Prefer them when available:

```bash
sessionport import --into zcode    claude:<id>     [--open] [--verify]
sessionport import --into qoder    workbuddy:<id>  [--open] [--verify]   # also codex:<id> / cursor:<id>
sessionport import --into qoder-cn workbuddy:<id>  [--open] [--verify]   # also codex:<id> / cursor:<id>
sessionport import --into codex    claude:<id>     [--open] [--verify]   # also claude-desktop:<id> / cursor:<id>
```

| Pair | Official path | Sessionport role |
|---|---|---|
| Claude Code → ZCode | ZCode onboarding / Settings → migrate sessions (scans `~/.claude/projects`) | ensure the Claude transcript exists, guide, verify against `tasks-index.sqlite` |
| WorkBuddy / Codex / Cursor → Qoder / Qoder CN | Qoder / Qoder CN Settings → Data import → WorkBuddy / Codex / Cursor | confirm the source store, guide, verify against `~/.qoder/projects` or `~/.qoder-cn/projects` |
| Claude Code / Claude Desktop / Cursor → Codex | Codex Desktop Settings → Data & Privacy → Import → Import from other AI apps | confirm the source store, launch Codex Desktop, verify against `~/.codex/state_5.sqlite` |
| Claude Code → Cursor | none (only a feature request) | direct write: `push --to cursor --confirm-real` |

Details and evidence: [research/official-import-paths.md](./research/official-import-paths.md).

## Desktop app

An Electron shell lives in `apps/desktop` — the renderer never touches the filesystem; all adapter work happens in
the main process (which imports the same `@sessionport/*` packages as the CLI).

```bash
pnpm install
pnpm dev:desktop     # electron-vite dev (opens a window)
pnpm build:desktop   # production bundles -> apps/desktop/out

# distribute: ad-hoc signed macOS .app + dmg + zip, or unsigned Windows NSIS setup .exe under apps/desktop/release
pnpm dist:desktop
pnpm dist:desktop:win
pnpm --dir apps/desktop dist:dir   # unpacked .app only, faster

# headless smoke (no window; useful in CI)
cd apps/desktop && SESSIONPORT_SMOKE=1 ./node_modules/.bin/electron .
```

By default, macOS packages are deep ad-hoc signed via an `afterPack` hook (`mac.identity: null`, non-notarized)
and Windows builds produce an unsigned NSIS installer: on macOS Sequoia (15+), right-click → Open no longer
bypasses Gatekeeper, so after dragging `Sessionport.app` into `/Applications`, run
`xattr -cr /Applications/Sessionport.app` or click **Open Anyway** in **System Settings → Privacy & Security**;
on Windows, SmartScreen may prompt before allowing the installer to run (**More info → Run anyway**).

Current screens: **Sessions** browser (all harnesses, with multi-select batch `.zip` export and single-session `.ir.json` export), **Reader** (IR events, notices, single-session `.ir.json` export, resume command, and sub-agent drill-down into e.g. Claude Code's on-disk sidecars), **Adapters**, **Settings**, and **Migrate**.
Migrate supports unified `.ir.json` / `.zip` import with a per-session checklist, interactive `cwd` prefix remapping (detected `cwd` quick-fill and folder picker), dry-run loss preview before writing, and pre-migration harness version-drift warnings.
Press **⌘K** (Ctrl+K) anywhere for a command palette to search sessions across every harness, jump to a page, refresh the list, or cycle the theme. IPC is a small typed allow-list with zod validation in the main process.

The UI is bilingual (zh-CN / en-US): it follows the system language by default and Settings → Language can
pin one; the choice is stored locally and applies immediately (loss/notice descriptions are translated by code).

Migrate also lists vendor-native import flows (ZCode ← Claude Code, Qoder / Qoder CN ← WorkBuddy / Codex / Cursor, Codex ← Claude Code / Claude Desktop / Cursor) with one-click "open app" and "verify import" actions that read the target app's own store, alongside a persistent **Backup & Undo History** panel at the bottom with expandable batch records and one-click atomic batch undo.

**Settings → About** includes a local-first GitHub Releases updater (opt-in auto-check every 12 hours is **off by default**, with **Stable** / **Beta** channel switching that never forces a downgrade). On packaged macOS installs with a verified `SHA256SUMS.txt` and `codesign` seal, updates swap `.app` in place and relaunch; otherwise (dev mode, `/Volumes/`, App Translocation, or missing checksums), it downloads and opens the `.dmg` installer (and on Windows, verifies SHA-256 when available and launches the NSIS `.exe` installer).

| Session browser (Dark) | Session browser (Light) |
|---|---|
| ![session browser (dark)](docs/desktop-sessions.png) | ![session browser (light)](docs/desktop-sessions-light.png) |

| Adapters (Dark) | Adapters (Light) |
|---|---|
| ![adapters (dark)](docs/desktop-agents.png) | ![adapters (light)](docs/desktop-agents-light.png) |

| Settings (Dark) | Settings (Light) |
|---|---|
| ![settings (dark)](docs/desktop-settings.png) | ![settings (light)](docs/desktop-settings-light.png) |

| Reader (Dark) | Reader (Light) |
|---|---|
| ![reader (dark)](docs/desktop-reader.png) | ![reader (light)](docs/desktop-reader-light.png) |

| Migration (Dark) | Migration (Light) |
|---|---|
| ![migration (dark)](docs/desktop-migrate.png) | ![migration (light)](docs/desktop-migrate-light.png) |

| Command palette · ⌘K (Dark) | Command palette · ⌘K (Light) |
|---|---|
| ![command palette (dark)](docs/desktop-palette.png) | ![command palette (light)](docs/desktop-palette-light.png) |

_Sessions group by project or time; the sidebar lists only the harnesses you enabled (auto-detected
from installed data directories, toggle them in Settings), and Settings stays pinned at the bottom.
Light and dark themes follow the system. UI design language credits:
[ACKNOWLEDGEMENTS.md](./ACKNOWLEDGEMENTS.md)._

## Architecture

```
packages/
├── core/                 # IR schema, loss collector, tool normalization, ZIP32 archive & cwd remap, sync registry/planning, undo history, doctor
├── adapters/
│   ├── kimi-code/        # read/write/verify + index registration
│   ├── claude-code/      # read/write/verify + claude-desktop read/write
│   ├── command-code/     # read/write/verify + desktop registration
│   ├── dsh/              # read/write/verify + workspace registration
│   ├── codex/            # read/write/verify + threads registration
│   ├── opencode/         # read/write/verify + import/export
│   ├── cursor/           # read/write/verify (state.vscdb composerData/bubbleId)
│   ├── qoder/            # read/write/verify + Desktop main.sqlite registration (qoder + qoder-cn)
│   ├── step-code/        # read/write/verify + workspace registration
│   ├── workbuddy/        # read/write/verify + workbuddy.db registration
│   ├── devin/            # read/write/verify + subagents (shared CLI/Desktop sessions.db)
│   └── antigravity/      # read/write-handoff/verify (transcript_full.jsonl + handoff/API)
├── cli/                  # inspect / list / export / pull / push / sync / merge-back / undo / status / doctor / verify / import
└── e2e fixtures live in each adapter’s test/ folder

apps/
└── desktop/              # Electron shell (React + Vite + Tailwind + TanStack Query)
```

## Development

```bash
pnpm install
pnpm test           # core, adapter, and CLI tests
pnpm test:desktop   # desktop unit & service tests
pnpm typecheck
```

Live resume smoke tests are gated (they cost real model calls):

```bash
SESSIONPORT_CC_RESUME=1     pnpm test   # Command Code
SESSIONPORT_CODEX_RESUME=1  pnpm test   # Codex
SESSIONPORT_OPENCODE_RESUME=1 SESSIONPORT_OPENCODE_MODEL=opencode-go/glm-5.2 pnpm test   # opencode
```

## Contributing & security

Adapter contributions must include golden fixtures with the CLI version they were verified against —
see [CONTRIBUTING.md](./CONTRIBUTING.md). To report upstream harness format drift, run
`sessionport doctor --report` and paste the sanitized output into the format-drift GitHub issue template.
Please report vulnerabilities per [SECURITY.md](./SECURITY.md). Release history is documented in
[CHANGELOG.md](./CHANGELOG.md).

Session logs contain prompts, code, and sometimes secrets: Sessionport is local-first with zero telemetry.

## License

[Apache-2.0](./LICENSE).