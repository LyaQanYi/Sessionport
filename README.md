# Sessionport

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml/badge.svg)](https://github.com/LyaQanYi/Sessionport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/sesport.svg)](https://www.npmjs.com/package/sesport)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Move a live AI coding-agent session from one CLI to another — and keep going.**
A conversation started in Kimi Code becomes a Claude Code session you can `/resume`.
Not a pasted transcript, not a summarized context blob: a native session the target CLI loads by itself.

> **Status: alpha.** Twelve adapters — **all 12 readable and writable**: `claude-code`,
> `claude-desktop` (Code read/write, Cowork read-only), `command-code`, `dsh`, `codex`, `opencode`,
> `kimi-code`, `cursor`, `qoder`, `step-code`, `workbuddy` (read/write), and
> `antigravity` (native read + official degraded context handoff write). Any harness can also export/import portable `.ir.json` files.
> Every export prints exactly what it lost.
> Design notes: [DESIGN.md](./DESIGN.md). Format research: [research/](./research/).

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

The desktop app is distributed separately as an unsigned macOS `.dmg`/`.zip` or Windows NSIS `.exe` installer
(see the releases page, or run `pnpm dist:desktop` / `pnpm dist:desktop:win` from a checkout).

## Quick start

Requires **Node.js >= 24** (TypeScript sources run directly via built-in type stripping; no build step).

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

## Supported agents

| Agent | Read | Write | Resume verified | Against |
|---|---|---|---|---|
| Kimi Code | ✅ `state.json` + `agents/*/wire.jsonl` | ✅ v2 session dir + `--register` index | ✅ offline CLI `session list / fork / export` smoke | CLI 2.8.1 / format v2 |
| Cursor | ✅ `state.vscdb` composerData/bubbleId | ✅ new composer + headers | ✅ app-visible; native tool cards incl. read + edit diff (CDP-verified 2026-10-30) | 3.27.22 |
| Qoder | ✅ `~/.qoder-cn/projects/*.jsonl` | ✅ new transcript file | ✅ Qoder SDK `listSessions/listSubagents` (matrix; desktop task list is server-backed) | 1.1.75-hotfix.1 |
| Step Code | ✅ `~/.stepcode/agent/sessions/--<cwd>--/*.jsonl` | ✅ v3 JSONL + `web-workspaces.json` registration | ✅ structural + native CLI `--export` load smoke | 1.0.0 |
| WorkBuddy | ✅ `~/.workbuddy/projects/*.jsonl` | ✅ OpenAI Responses JSONL + subagents + `--register` `workbuddy.db` | ✅ structural + roundtrip + `--register` smoke | 5.11.3 |
| Antigravity | ✅ `brain/*/logs/transcript_full.jsonl` + `conversation_summaries.db` | ⚠️ degraded context handoff (`.md` + `.ir.json` + optional `CreateConversation` API) | ⚠️ official starter handoff (`App/IDE` + `agy` CLI; no `merge-back`) | App 2.35.2 / CLI |
| Claude Code | ✅ `~/.claude/projects/**/*.jsonl` | ✅ JSONL session files | ✅ `claude --resume` TUI (matrix) | CLI 2.1.312 |
| Claude Desktop | ✅ `claude-code-sessions` + Cowork `local-agent-mode-sessions` | ✅ Code mode (`jsonl` + `local_*.json`); Cowork read-only | ✅ structural + entrypoint / metadata checks | Desktop (Code read/write) |
| Command Code | ✅ `projects/<slug>/<uuid>.jsonl` | ✅ + desktop registration | ✅ `cmd -p --session` (matrix, opt-in smoke) | 1.86.1 |
| DeepSeek Harness | ✅ multi-frame zstd event log | ✅ native workspace layout | ✅ headless load (matrix) | 0.2.2-rc.1 (format v4) |
| Codex | ✅ `sessions/**/rollout-*.jsonl` | ✅ + `threads` / index registration | ✅ `codex exec resume` | 0.167.0 |
| opencode | ✅ `opencode export` JSON | ✅ `opencode import` | ✅ `opencode run --session` | 1.19.5 |

> **Platform status:** Core, adapter, CLI, and Desktop unit tests plus Windows NSIS `.exe` packaging pass on
> `windows-latest` CI; live native `--resume` checks against installed Windows harnesses remain to be
> verified in real Windows environments.

Sub-agent sessions: pass `--include-children`. DSH and Claude Code keep the native parent/child tree
(Claude Code writes `<sessionId>/subagents/agent-<id>.jsonl` + `meta.json`); Command Code has no parent
concept, so children are written as independent sessions (content preserved, relationship reported as lost).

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
tools (`claude-code`, `codex`, `opencode`, `cursor`, `command-code`, `qoder`, `kimi-code`, `workbuddy`, `step-code`), with every rewrite or fallback
recorded in the loss list; pass `--raw-tools` to keep source tool names unchanged.

## Commands

```
sessionport inspect <source>
sessionport export <source> [--out session.ir.json]   # portable IR export (alias of pull)
sessionport export --all|--agent <agent> [--cwd <dir>] --out <backup.zip|dir>
                                                     # batch export multiple sessions into a portable .zip (or folder)
sessionport pull   <source> [--out ir.json]
sessionport push   <source|archive.zip|dir> --to <agent> [options]  # accepts harness source, .ir.json, .zip, or folder
sessionport sync   <source|archive.zip|dir> --to <agent> [options]
sessionport merge-back <source> --from <agent> [--append-diverged]
sessionport undo   [<opId>] [--list] [--dry-run]
sessionport status [--state <dir>] [--json]
sessionport doctor [--agent <agent>] [--json] [--report]
sessionport verify --agent <agent> [options]
```

Sources: `kimi:<dir>`, `claude:<path|id>`, `claude-desktop:<path|id>`, `commandcode:<path|id>`, `dsh:<dir>`, `codex:<path|id>`,
`opencode:<path|id>`, `cursor:<composerId>`, `qoder:<path|id>`, `step-code:<path|id>`, `workbuddy:<path|id>`, `antigravity:<path|id>`, an `.ir.json` / IR `.json` file, or a `.zip` batch archive.
Targets: `claude-code`, `claude-desktop`, `command-code`, `dsh`, `codex`, `opencode`, `kimi-code`, `cursor` (needs `--confirm-real`), `qoder`, `step-code`, `workbuddy`, `antigravity` (context handoff).

Cross-machine migration & batch safety: pass repeatable `--map-cwd <oldPrefix=newPrefix>` (with longest-prefix matching and segment boundaries) plus optional `--cwd <fallbackDir>` when importing on a different machine. Batch `push`/`sync` supports `--on-diverged skip|fork|force`, records per-item `sync` anchors, and wraps the entire batch in a single pre-write snapshot so one `sessionport undo` reverts the whole batch cleanly.

Registers into the target app instead of just writing files: `--register` (Command Code desktop list / DSH workspace /
Codex `threads` + `session_index.jsonl` / Kimi Code `session_index.jsonl` + `projects.json` / WorkBuddy `workbuddy.db` / Step Code `web-workspaces.json`). Pass `--raw-tools` on `push`/`sync`/`merge-back` to disable cross-agent
tool normalization. Real writes record a pre-write backup in `~/.sessionport/history/<opId>/` so `sessionport undo`
can restore modified files, `registry.json`, and Cursor composer keys; `merge-back` (or `sync --merge-back`)
incrementally merges target-side follow-up turns back into the source session (with lossless native tail-append on
`claude-code`, `codex`, `command-code`, and `step-code`), and `sessionport status` shows live sync state and suggested next commands across all registered pairs.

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

ZCode and Qoder ship their own migration flows, which also carry memories/MCP/skills and are
maintained by the vendor. Prefer them when available:

```bash
sessionport import --into zcode claude:<id>     [--open] [--verify]
sessionport import --into qoder workbuddy:<id>  [--open] [--verify]
```

| Pair | Official path | Sessionport role |
|---|---|---|
| Claude Code → ZCode | ZCode onboarding / Settings → migrate sessions (scans `~/.claude/projects`) | ensure the Claude transcript exists, guide, verify against `tasks-index.sqlite` |
| WorkBuddy → Qoder | Qoder Settings → Data import → WorkBuddy | confirm the source store, guide, verify against `~/.qoder-cn/projects` |
| Claude Code → Cursor | none (only a feature request) | direct write: `push --to cursor --confirm-real` |

Details and evidence: [research/official-import-paths.md](./research/official-import-paths.md).

## Desktop app (early)

An Electron shell lives in `apps/desktop` — the renderer never touches the filesystem; all adapter work happens in
the main process (which imports the same `@sessionport/*` packages as the CLI).

```bash
pnpm install
pnpm dev:desktop     # electron-vite dev (opens a window)
pnpm build:desktop   # production bundles -> apps/desktop/out

# distribute: unsigned macOS .app + dmg + zip, or Windows NSIS setup .exe under apps/desktop/release
pnpm dist:desktop
pnpm dist:desktop:win
pnpm --dir apps/desktop dist:dir   # unpacked .app only, faster

# headless smoke (no window; useful in CI)
cd apps/desktop && SESSIONPORT_SMOKE=1 ./node_modules/.bin/electron .
```

The packaged apps are unsigned by default (`mac.identity: null` on macOS, unsigned NSIS installer on Windows):
on macOS, first launch needs right-click → Open or `xattr -dr com.apple.quarantine`; on Windows, SmartScreen
may prompt before allowing the installer to run.

Current screens: session browser (all agents, with multi-select batch export to `.zip`), reader (IR events, notices, resume command), and migration with
dry-run loss preview before writing — supporting portable `.ir.json` single-file export/import, `.zip` batch import with per-session checklist & atomic batch undo, and cross-machine `cwd` path prefix remapping. The reader also lists sub-agent sessions (e.g. Claude Code's on-disk
subagent transcripts) and lets you drill into each one. Press **⌘K** (Ctrl+K) anywhere for a command palette:
search sessions across every harness, jump to a page, refresh the list or switch the theme.
IPC is a small typed allow-list with zod validation in the main process.

The UI is bilingual (zh-CN / en-US): it follows the system language by default and Settings → Language can
pin one; the choice is stored locally and applies immediately (loss/notice descriptions are translated by code).

The migration page also lists the vendor's own import flows (ZCode ← Claude Code, Qoder ← WorkBuddy)
with a one-click "open app" and a "verify import" button that reads the target app's own store, plus a
persistent backup & undo history panel at the bottom for one-click rollback across recent writes.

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
├── core/                 # IR schema, loss collector, sync registry, sync planning
├── adapters/
│   ├── kimi-code/        # read/write/verify + index registration
│   ├── claude-code/      # read/write/verify + claude-desktop read/write
│   ├── command-code/     # read/write/verify + desktop registration
│   ├── dsh/              # read/write/verify + workspace registration
│   ├── codex/            # read/write/verify + threads registration
│   ├── opencode/         # read/write/verify + import/export
│   ├── cursor/           # read/write/verify (state.vscdb composerData/bubbleId)
│   ├── qoder/            # read/write/verify (projects/<slug>/<uuid>.jsonl)
│   ├── step-code/        # read/write/verify + workspace registration
│   ├── workbuddy/        # read/write/verify + workbuddy.db registration
│   └── antigravity/      # read/write-handoff/verify (transcript_full.jsonl + handoff/API)
├── cli/                  # inspect / export / pull / push / sync / merge-back / undo / status / doctor / verify
└── e2e fixtures live in each adapter’s test/ folder

apps/
└── desktop/              # Electron shell (React + Vite + Tailwind + TanStack Query)
```

## Development

```bash
pnpm install
node --test packages/core/test/*.test.ts packages/adapters/*/test/*.test.ts packages/cli/test/*.test.ts
```

Live resume smoke tests are gated (they cost real model calls):

```bash
SESSIONPORT_CC_RESUME=1     pnpm test   # Command Code
SESSIONPORT_CODEX_RESUME=1  pnpm test   # Codex
SESSIONPORT_OPENCODE_RESUME=1 SESSIONPORT_OPENCODE_MODEL=opencode-go/glm-5.2 pnpm test   # opencode
```

## Contributing & security

Adapter contributions must include golden fixtures with the CLI version they were verified against —
see [CONTRIBUTING.md](./CONTRIBUTING.md). Please report vulnerabilities per [SECURITY.md](./SECURITY.md).

Session logs contain prompts, code, and sometimes secrets: Sessionport is local-first with zero telemetry.

## License

[Apache-2.0](./LICENSE).