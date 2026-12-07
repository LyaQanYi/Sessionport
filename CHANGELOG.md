# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to this project are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are pre-1.0.

## [0.1.23] — 2026-12-07

npm: `sesport@0.1.23` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.23` GitHub release.

### Added

- **Add built-in GitHub Releases self-updater in Desktop (`Settings → About`) and `SHA256SUMS.txt` release manifest.**
  - Added `.github/workflows/release.yml` generation of `SHA256SUMS.txt` across all desktop release artifacts prior to GitHub Release creation.
  - Added `apps/desktop/src/main/updater.ts` (zero new third-party runtime dependencies) supporting `Stable` / `Beta` channel selection without forced downgrade, SemVer 2.0.0 ordering, platform/arch asset resolution (including macOS `x64` `*-mac.zip`), strict HTTPS host & redirect allowlist validation, and streaming SHA-256 verification.
  - On packaged, writable macOS `.app` installs, extracts verified `.zip` updates with `/usr/bin/ditto`, verifies `/usr/bin/codesign --verify --deep --strict`, atomically swaps the `.app` bundle, and relaunches via `open -n`; cleanly falls back to downloading and opening `.dmg` installers when unpackaged, on `/Volumes`, under App Translocation, or when `SHA256SUMS.txt` is absent (SHA-256 or codesign mismatches abort immediately).
  - On Windows, verifies SHA-256 when `SHA256SUMS.txt` is present, spawns the NSIS `.exe` installer detached, and exits cleanly for installation.
  - Wired typed IPC allowlist (`updater:check`, `updater:downloadAndInstall`, `updater:openRelease`, `updater:progress`) and upgraded **Settings → About** with GitHub repository link, version badge, check-for-updates button, locale-aware release notes preview, live progress bar, sidebar update pill, `Stable` / `Beta` selector, and an opt-in 12-hour startup auto-check switch (**off by default**, suppressed in `SESSIONPORT_SMOKE=1`).
  - Added offline unit tests in `apps/desktop/test/updater.test.ts`, ADR `docs/decisions/2026-12-07-desktop-self-update-without-developer-id.md`, and updated bilingual README Desktop sections.

### Changed

- **Update Desktop application icons** (`apps/desktop/build/icon.icns`, `icon.ico`, `icon.png`, commit `d6a73f1`) and refreshed `v0.1.23` Desktop screenshots.

## [0.1.22] — 2026-12-07

npm: `sesport@0.1.22` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.22` GitHub release.

### Fixed

- **Fix Codex `0.174.0` cross-agent import visibility and turns rendering (including Devin → Codex).**
  - Enabled `event_msg` UI mirror emission by default (`emitUiEvents: true` in
    `packages/adapters/codex/src/write.ts`, emitting `task_started`, `user_message`,
    `agent_reasoning`, `agent_message`, and `task_complete`) so imported sessions appear in
    Codex `app-server` / Desktop `thread/list` and populate turns on `thread/read` and
    `thread/resume` without duplicating events on `readCodexSession`.
  - Added `detectCodexModelProvider(home)` reading top-level `model_provider` from
    `$CODEX_HOME/config.toml` (falling back to `state_5.sqlite` `threads`, then `'openai'`)
    instead of hardcoding `'custom'`.
  - Updated `state_5.sqlite` `threads` registration via `PRAGMA table_info(threads)` dynamic
    column matching to write JSON `sandbox_policy` (`'{"type":"disabled"}'`), `cliVersion`
    `'0.174.0'`, and Codex `0.174.0` optional columns (`thread_source`, `preview`, `name`,
    `originator`, `created_at_ms`, `updated_at_ms`, `recency_at`, `recency_at_ms`), and replaced
    POSIX string slicing with `dirname` / `join`.
  - Updated `HARNESS_BASELINES.codex` (`packages/core/src/doctor.ts`) and README baseline to
    `0.174.0`, added §5 in `research/codex-format.md`, and added unit tests plus an isolated live
    `codex app-server` `thread/list` / `thread/read` / `thread/resume` smoke test.
- **Fixed Windows path assertions in `packages/adapters/devin/test/devin.test.ts`** (commit `1708337`).

### Changed

- **Add macOS deep ad-hoc signing (`afterPack`) and automatic Desktop first-launch guidance.**
  - Added `apps/desktop/scripts/after-pack.cjs` (wired in `apps/desktop/electron-builder.yml`
    and `.github/workflows/ci.yml`) running `codesign --force --deep --sign -` plus
    `codesign --verify --deep --strict` when `CSC_LINK` is unset so Apple Silicon builds no longer
    report broken-signature "damaged app" errors after clearing quarantine.
  - Updated `scripts/extract-changelog.mjs` and bilingual READMEs (`README.md`, `README.zh-CN.md`)
    to include macOS Sequoia (15+) `xattr -cr` / System Settings and Windows SmartScreen
    first-launch instructions in every GitHub Release.
  - Refreshed `v0.1.22` Desktop screenshots.

## [0.1.21] — 2026-12-07

npm: `sesport@0.1.21` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.21` GitHub release.

### Added

- **Add unified Devin (`devin`) adapter for Devin CLI and Devin Desktop (14 harnesses total, all readable and writable).**
  - Added `@sessionport/adapter-devin` (`packages/adapters/devin`) targeting the shared SQLite
    store at `~/.local/share/devin/cli/sessions.db` (`$XDG_DATA_HOME/devin/cli/sessions.db`,
    Windows `%APPDATA%\devin\cli\sessions.db` / `%LOCALAPPDATA%\devin\cli\sessions.db`, env
    overrides `CHISEL_SESSION_DB`, `DEVIN_SESSIONS_DIR`, `SESSIONPORT_DEVIN_HOME`) used by both
    Devin CLI (`3000.15.14`) and Devin Desktop (`3.15.14`).
  - Implemented full SQLite `sessions` + `message_nodes` forest + `subagent_heads` reader/writer
    (including 21-step `refinery_schema_history`, `app_state`, and `message_search` FTS5 triggers),
    lossless `appendDevinDelta` tail-append for `merge-back`, `--keep-thinking` compatibility
    with `devin acp --process-model in-process` (`thinking.signature: ""`,
    `signature_type: "anthropic"`, `is_stale: true`), structural checks, and live
    `verify --agent devin --resume` (`devin acp session/load`) smoke verification.
  - Wired `devin` (plus `devin-cli` / `devin-desktop` source prefixes and aliases) into
    `@sessionport/core` (`ir.ts`, `sessions.ts`, `merge.ts`, bidirectional `tools.ts` normalization
    for `exec`/`read`/`write`/`edit`/`grep`/`find_file_by_name`/`todo_write`, and `doctor.ts`
    `HARNESS_BASELINES`), CLI, and Desktop (`DevinIcon`, i18n, and 14-harness UI), along with
    non-destructive backup/undo guards so `undo` never copies or deletes the shared `sessions.db`.
  - Added `research/devin-format.md`, `docs/decisions/2026-12-07-devin-cli-desktop-shared-adapter.md`,
    updated bilingual READMEs, refreshed `v0.1.21` Desktop screenshots, and added unit, integration,
    and Desktop tests.

## [0.1.20] — 2026-12-05

npm: `sesport@0.1.20` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.20` GitHub release.

### Added

- **Add Codex (`codex`) to official import reuse.**
  - Expanded `OFFICIAL_IMPORTS` (`packages/core/src/official.ts`) with `'codex'` (`sources:
    ['claude-code', 'claude-desktop', 'cursor']`), matching Codex Desktop's Settings → Data &
    Privacy → Import (`externalAgentConfig/*`).
  - Added source store validation (`~/.claude/projects`, Claude Desktop `local-agent-mode-sessions` /
    `claude-code-sessions`, Cursor `state.vscdb`) in `planOfficialImport`, dynamic `PRAGMA
    table_info(threads)` inspection against `~/.codex/state_5.sqlite` in `verifyOfficialImport`,
    and macOS bundle ID launch (`open -b com.openai.codex`) across CLI and Desktop IPC.
  - Updated CLI `import --into codex`, Desktop Migrate page bilingual Official Import guides,
    `research/official-import-paths.md`, bilingual READMEs, and `packages/cli/test/official.test.ts`.

### Fixed

- **Fixed Windows path separator assertions in `packages/adapters/qoder/test/register.test.ts`**
  (commit `c971afb`).

## [0.1.19] — 2026-12-05

npm: `sesport@0.1.19` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.19` GitHub release.

### Fixed

- **Preserve Claude Code `ai-title` and multi-block first prompts during read/list/migration.**
  - Updated `packages/adapters/claude-code/src/read.ts`, `list.ts`, and `desktop.ts` to parse
    Claude Code 2.1.x `{ type: 'ai-title', aiTitle }` records (no longer ignored) with priority
    `custom-title > ai-title > summary > agent-name > first user text` (and right after
    Desktop's `local_*.json` title for Claude Desktop).
  - Fixed `extractHeadMeta` in `list.ts` to keep the **last** (most recent) title record per
    head/tail slice instead of the first, matching `read.ts` last-wins semantics.
  - Updated `realUserText` (`read.ts`) and `firstUserText` (`list.ts`) to filter injected XML
    wrapper blocks (such as `<ide_opened_file>...</ide_opened_file>`) and interrupt markers
    per content block rather than discarding the entire multi-block first user message and
    falling through to later messages like `"Try Again"`.
  - Added regression tests in `packages/adapters/claude-code/test/read.test.ts` and
    `list.test.ts`.

## [0.1.18] — 2026-12-04

npm: `sesport@0.1.18` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.18` GitHub release.

### Added

- **Extend Qoder / Qoder CN official import reuse to Codex and Cursor.**
  - Expanded `OFFICIAL_IMPORTS` (`packages/core/src/official.ts`) for `qoder` and `qoder-cn` from
    `['workbuddy']` to `['workbuddy', 'codex', 'cursor']` (verified against Qoder Desktop `0.6.2`).
  - Updated `planOfficialImport` to validate and prepare Codex (`$CODEX_HOME` / `~/.codex`
    `sessions` and `archived_sessions`) and Cursor (`state.vscdb`, cross-platform defaults plus
    `--home` / `nativePath` overrides) with source-specific guidance steps, and broadened
    `verifyOfficialImport` header scanning to 10 lines with `row.cwd` fallback.
  - Updated CLI `import` hints, Desktop Migrate page bilingual Official Import guides
    (auto-matching Codex and Cursor sessions for one-click verification),
    `research/official-import-paths.md`, bilingual READMEs, and `packages/cli/test/official.test.ts`.

## [0.1.17] — 2026-12-04

npm: `sesport@0.1.17` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.17` GitHub release.

### Added

- **Split Qoder into International (`qoder`) and China (`qoder-cn`) adapters (13 harnesses total, all readable and writable).**
  - Parameterized `@sessionport/adapter-qoder` for `~/.qoder` (`qmodel_latest`, `qoder --resume`) vs
    `~/.qoder-cn` (`qfmodel`, `qodercn --resume`), wired across CLI, Desktop UI, `doctor` baselines
    (`CLI 1.1.103` / `CLI 1.1.75-hotfix.1`, probing CLI before app bundles), tool normalization,
    and official WorkBuddy import verification.
  - Added graceful skipping of `file-history-snapshot` transcript records (`qoder.file-snapshots-skipped`).
- **Native Qoder / Qoder CN Desktop `main.sqlite` registration (`--register`).**
  - Added transactional `registerQoderSession` / `registerQoderCnSession` (`packages/adapters/qoder/src/register.ts`)
    populating `workspaces` (`ws_<sha256>` local target), `chat_sessions` (dynamic column detection),
    v2 `chat_session_messages` (`payload_schema_version = 2`, `source = 'cli-import'`, exact UTF-8
    byte length & SHA-256 hash, per-turn text/thinking/tool projection), and
    `chat_session_search_segments` so migrated sessions appear in the Qoder Desktop sidebar and
    open with full messages.
  - Added `--user-data-dir` / env overrides, isolated-`--home` safety guard
    (`qoder.desktop-register-skipped`), structured error notices (`qoder.desktop-register-failed`),
    and `verify` checks for non-empty `chat_session_messages`.
- **Project collaboration guide & format documentation.**
  - Added `AGENTS.md`, `docs/decisions/2026-12-03-qoder-international-cn-split.md`, and updated
    `research/qoder-format.md` (§13.5).

### Fixed

- **Desktop Sessions group header collapse/expand.** Fixed key mismatch (`row.key` with `header|`
  prefix vs `row.groupId`) in `apps/desktop/src/renderer/src/pages/SessionsPage.tsx` so clicking
  individual project/time headers collapses and expands rows in sync with "Collapse all / Expand
  all", and stripped stale `header|` entries from `localStorage`.

## [0.1.16] — 2026-12-03

npm: `sesport@0.1.16` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.16` GitHub release.

### Added

- **All 12 harnesses now readable and writable (full cross-harness portability).**
  - New **Step Code** (`step-code`) read/write/verify adapter
    (`~/.stepcode/agent/sessions/--<cwd>--/*.jsonl` + `web-workspaces.json` registration,
    bidirectional tool normalization, lossless `appendDelta`, and native `--export` smoke check).
  - Added native writers, `appendDelta`, `countTarget`, and registration support for
    **Kimi Code** (`kimi-code`, v2 layout + `session_index.jsonl` / `projects.json`),
    **Claude Desktop** (`claude-desktop`, Code mode `jsonl` + `local_*.json`; Cowork kept read-only),
    and **WorkBuddy** (`workbuddy`, OpenAI Responses JSONL + subagents + `--register` `workbuddy.db`
    SQLite upsert).
- **Portable `.ir.json` single-file and `.zip` batch export/import, cross-machine `cwd` remapping, and atomic batch undo.**
  - Added zero-dependency ZIP32 codec with Zip-Slip path-traversal & size-limit protection,
    `manifest.json` + `sessions/*.ir.json` archive format (plus raw-zipped `.ir.json` fallback),
    and segment-boundary longest-prefix `cwd` path remapping (`packages/core/src/archive.ts`).
  - Added `beginBatchBackup` and `action: 'batch-import'` in `packages/core/src/history.ts` so
    an entire batch import rolls back in one `undo` (restoring modified files, pre-batch
    `registry.json`, and reverse-order Cursor composer backups).
  - CLI: added `export` alias, batch `export --all|--agent <agent> [--cwd <dir>] --out <backup.zip|dir>`,
    batch `push`/`sync` for `.zip` archives and directories with `--map-cwd <old=new>`,
    `--on-diverged skip|fork|force`, and batch `undo`.
  - Desktop: added Sessions multi-select batch `.zip` export, Sessions/Reader single `.ir.json`
    export, Migrate unified `.ir.json`/`.zip` import with session checklist, interactive `cwd`
    prefix remapping (with detected `cwd` quick-fill and folder picker), batch preview/write/undo,
    and expandable batch records in Backup History.
- **Harness version drift `doctor` & GitHub issue templates.**
  - Added `sessionport doctor [--agent] [--json] [--report]` (sanitized Markdown diagnostics without
    local home paths), CLI/Desktop version drift warnings before migration, and GitHub
    `bug_report.yml` / `format_drift.yml` issue templates.

### Changed

- **Sidebar filters to enabled harnesses only.** Desktop sidebar now displays only harnesses
  enabled by the user (auto-detected from local data directories on first run, toggleable in
  Settings).

## [0.1.15] — 2026-11-30

npm: `sesport@0.1.15` (bins `sesport` / `sesp` / `sessionport`). Desktop macOS dmg/zip and
Windows NSIS setup exe attached to the `v0.1.15` GitHub release.

### Added

- **Windows cross-platform support and NSIS installer packaging.**
  - Added cross-platform path helpers (`expandHome`, `isAbsolutePath`, `pathBaseName`,
    `fileUriToPath`) in `@sessionport/core` and updated all adapters, CLI, and Desktop main
    process to support Windows path separators, `%APPDATA%` / `%LOCALAPPDATA%` / `%USERPROFILE%`
    data roots, Windows `cmd.exe` / `pwsh.exe` tool classification, and `file://` URI handling.
  - Added 7-size Windows app icon (`apps/desktop/build/icon.ico`), `electron-builder` NSIS
    packaging (`dist:win` / `dist:desktop:win`), native window chrome on Windows, and updated
    `.github/workflows/ci.yml` (`windows-latest` test matrix + Windows packaging) and
    `.github/workflows/release.yml` (macOS + Windows parallel builds with unified GitHub Release).

### Changed

- **Updated Desktop screenshots in README.** Refreshed desktop screenshots for `v0.1.14` and
  showcased Dark and Light mode previews side by side in `README.md` and `README.zh-CN.md`.

### Fixed

- **Windows path compatibility in adapters.** Fixed Codex `archived_sessions/` detection across
  `/` and `\` separators, Command Code path joining via `node:path`, and POSIX/Windows `file://`
  URI parsing in Antigravity and Cursor adapters.

## [0.1.14] — 2026-11-28

npm: `sesport@0.1.14` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.14` GitHub release.

### Added

- **Antigravity two-way adapter: native read + official degraded context handoff write (CLI + Desktop).**
  Added `packages/adapters/antigravity` (`antigravity:` / `agy:` prefixes):
  - **Native read & verification**: merges `~/.gemini/antigravity` (App/IDE) and
    `~/.gemini/antigravity-cli` (`agy` CLI) transcripts (`transcript_full.jsonl` with
    `transcript.jsonl` fallback), SQLite summaries/archive/parent links, `.pbtxt` annotation
    titles, `invoke_subagent` + swarm children, structural verification (`verify --agent antigravity`),
    and tool normalization (`run_command`, `read_file`/`view_file`, `write_file`/`write_to_file`,
    `edit_file`/`replace_file_content`, `grep_search`, `find_by_name`, `list_dir`, `update_steps`).
  - **Official degraded context handoff write (`--to antigravity`)**: generates a local markdown
    handoff document plus lossless `.ir.json` archive under `<home>/scratch/sessionport-handoffs/`
    and optionally invokes `ConversationService/CreateConversation` when `ANTIGRAVITY_LS_ADDRESS`
    and `ANTIGRAVITY_CSRF_TOKEN` are present (with automatic workspace `project_id` lookup,
    `--handoff-only` / Desktop checkbox fallback, copy-prompt & Open Antigravity actions, explicit
    degradation losses, and `supportsInPlaceRewrite: false` to prevent `merge-back`).
- **Separate read-only `claude-desktop` adapter.** Added `packages/adapters/claude-code/src/desktop.ts`
  and registered `claude-desktop` in core, CLI, and Desktop to scan macOS/desktop `Claude-3p` /
  `Claude` `claude-code-sessions` and `local-agent-mode-sessions` Cowork transcripts independently,
  while excluding `claude-desktop*` entrypoints and Desktop-claimed sessions from `claude-code`.
- **Unified multi-level expandable session tree and unlimited listing.** Added
  `apps/desktop/src/renderer/src/sessionTree.ts` with cycle-safe forest construction,
  ancestor-preserving search filtering, level-by-level expansion with indent guide lines and
  nested-count pills in `SessionsPage.tsx`, and root-session counts across Sidebar, `AgentsPage`,
  `CommandPalette`, and `MigratePage`. Desktop `listSessions()` now loads without truncation
  (`limit: null, includeChildren: true`), and the CLI supports `--limit 0` for unlimited listing.

### Changed

- **Desktop UI redesign, official harness icons, unified Settings, and `Sessionport` branding.**
  Redesigned `ReaderPage` (paired tool cards, safe markdown rendering, and search/filter bar),
  redesigned `MigratePage` (searchable source session picker, clearer layout, state hygiene, and
  tokens), polished macOS window chrome and overview pages, replaced custom harness icons with
  official harness icons, removed duplicate session filter pills, merged Harness and data directories
  into a unified **Harnesses & data directories** card in `SettingsPage`, and standardized
  user-facing branding to `Sessionport`.

### Fixed

- **Codex session discovery and subagent mounting.** Added multi-frame-safe zstd decompression for
  `.jsonl.zst`, `archived_sessions/` scanning, `<threadId>_<segId>` paginated rollout grouping with
  `ordinal` deduplication, read-only `state_5.sqlite` enrichment, Guardian filtering, and spawned
  subagent mounting (`bundle.children` and `includeChildren`).
- **Cursor session discovery and subagent mounting.** Filtered empty draft/ghost `composerHeaders`
  via `hasCursorDbContent`, added `agent-transcripts` and `chats/*/meta.json` fallback discovery
  (`packages/adapters/cursor/src/transcript.ts`), and mounted subagent parent chains when
  `includeChildren: true`.

## [0.1.13] — 2026-11-26

npm: `sesport@0.1.13` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.13` GitHub release.

### Added

- **Pre-write backup journal & `sessionport undo` (including surgical Cursor SQLite restore).**
  Added `packages/core/src/history.ts`: real writes across `push`, `sync`, `merge-back`, and
  desktop migration automatically snapshot pre-existing target files and `registry.json` under
  `~/.sessionport/history/<opId>/` (keeping the newest 50 records). `sessionport undo [<opId>]`
  (`--list`, `--dry-run`) and the desktop success-card Undo button atomically restore overwritten
  files, remove newly created files, restore `registry.json`, and run transactional key-level
  rollback (`restoreCursorBackup`) for Cursor composers in `state.vscdb`.
- **Bidirectional incremental `merge-back` with lossless native tail-append.** Added
  `packages/core/src/merge.ts`, `AgentAdapter.appendDelta`, and `appendClaudeDelta` /
  `appendCodexDelta` / `appendCommandCodeDelta` so target-side follow-up turns can be merged back
  to the original session via `sessionport merge-back <source> --from <target>`,
  `sessionport sync ... --merge-back`, or the desktop diverged card (`--append-diverged` when both
  sides advanced) while preserving original `thinking` signatures, Codex `encrypted_content` /
  `paginated` ordinals, and Command Code v3 headers byte-for-byte.
- **`sessionport status` CLI command.** Added `sessionport status [--state <dir>] [--json]` in
  `packages/cli/src/index.ts` to inspect every entry in `registry.json`, recompute live sync state
  (`up-to-date` / `refresh` / `fresh` / `diverged` / `source-missing`), and surface actionable
  next-step hints (`sync`, `merge-back`, or `sync --fork`).
- **Desktop backup history & undo panel and native `merge-back` verification.** Added a persistent
  Backup & undo history card at the bottom of `MigratePage.tsx` (wired to `history:list` /
  `history:undo` with bilingual zh-CN/en-US UI) and verified real-CLI native resume loading on
  `appendDelta` outputs (`codex-cli 0.171.0` `verify` 13/13 PASS + `codex exec resume --json`
  `thread.started`/`turn.started`; Claude Code `2.1.330` `verify` 11/11 PASS + `claude --resume` TUI
  rendering appended turns and normalized `Bash(pwd)` card).

## [0.1.12] — 2026-11-26

npm: `sesport@0.1.12` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.12` GitHub release.

### Added

- **Cross-agent tool semantic normalization (enabled by default; `--raw-tools` to opt out).**
  `packages/core/src/tools.ts` classifies common coding tools (`shell`, `read`, `write`, `edit`,
  `patch`, `grep`, `glob`, `list`, `todo`) and renders target-native tool calls for `claude-code`,
  `codex` (including `custom_tool_call` `apply_patch`), `opencode`, `cursor` fallback,
  `command-code`, and `qoder`, while preserving native-named tools and recording
  `<prefix>.tool-normalized` / `<prefix>.tool-unmapped` info entries in the loss list.
- **`AgentAdapter` contract, CLI registry, and desktop adapter migration.** Added `AgentAdapter` in
  `packages/core/src/adapter.ts` with adapter implementations across all 9 harnesses, lazy
  registry dispatch in `packages/cli/src/adapters.ts` and `apps/desktop/src/main/adapters.ts`, and
  the cross-agent tool-normalization toggle on the desktop migration page.

### Changed

- **Codex 0.169+ / 0.171 runtime noise classification.** Classified
  `inter_agent_communication_metadata`, `response_item:additional_tools`,
  `response_item:configuration_update`, `response_item:agent_message`, and
  `additional_context_tool_output` ambient `function_call_output` rows without `call_id` into
  structured counters and info notices instead of `unknown-line` / `orphan-tool-result` warnings.
- **Cursor 3.31.15 desktop rendering re-verified (2026-11-21).** Re-checked a freshly pushed
  229-bubble session and the 4-tools regression composer in a `sandbox-exec`-isolated copy of
  Cursor 3.31.15 via CDP and visual screenshot inspection: human messages, assistant markdown,
  shell cards, read rows, red/green edit diff cards, grep rows, thinking rows, and turn summaries
  all render cleanly; `_v=18` and chunked header migration remain unchanged, and post-open
  `verify --agent cursor` (35/35 PASS) plus `readCursorSession` (333 events) continue to pass.
  Notes: `research/cursor-ui-2026-11-21.md`.

### Fixed

- **Desktop `cursor` / `qoder` target routing, DSH `migrate:run` forwarding, and `app:openPath`.**
  Replaced legacy desktop `writeTarget` / `countTargetUnits` switches (which lacked `cursor` /
  `qoder` branches and fell through to `opencode`) with unified `AgentAdapter` dispatch, forwarded
  DSH compression/summary flags in `migrate:run`, and added `cursor` / `qoder` / `workbuddy` keys to
  `app:openPath`.
- **Codex `custom_tool_call` / `custom_tool_call_output` read, write, and verify support.** Codex
  0.169+ emits `custom_tool_call` (such as `exec` and `apply_patch`) in rollouts; the Codex
  reader now parses them with raw string inputs instead of skipping them as unknown lines, the
  writer emits `custom_tool_call` / `custom_tool_call_output`, and `verifyCodexSession` checks
  their pairing and string input shape.
- **Cursor `--keep-injected` CLI forwarding.** Fixed a flag typo (`keep-inject` → `keepInjected`)
  when passing `--keep-injected` to the Cursor adapter.
- **Claude writer tool-result pairing and empty `tool_use_id` orphan handling.** `repairToolPairs`
  now merges synthesized missing `tool_result` blocks into the immediately following `user`
  tool-result row instead of splicing a separate `user` row ahead of it, and downgrades orphan
  `tool_result` blocks whose `callId` is an empty string (`""`) to text.

## [0.1.11] — 2026-11-21

npm: `sesport@0.1.11` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.11` GitHub release.

### Changed

- **Matrix re-run against the current targets (2026-11-09).** Twelve pairs: all structurally PASS.
  Native loads re-confirmed for DSH (0.2.2-rc.1), opencode (1.19.5), Codex (0.167.0) and Kimi → DSH;
  the Qoder pairs report a clean skip (app no longer installed) instead of failing, the Claude TUI
  checks report an environment skip (the host cannot allocate a pty), and Cursor stays manual (last
  rendering check 3.27.22, current app 3.29.9). The auto source picker fired for real: the pinned
  Codex session had been cleaned up, so pair `codex-claude` ran against a fresh 46-event session.
  Notes: `research/verification-matrix-2026-11-09.md`.

### Fixed

- **opencode 2.x compatibility (`2.2.7`) while keeping 1.x support.** Upgrading from opencode 1.19.x
  to 2.2.x changed three things at once: (1) CLI commands moved under `session` (`opencode session
  export` / `opencode session import`, no `--pure`), and require `--standalone` so isolated
  `XDG_DATA_HOME`/`OPENCODE_DB` calls do not collide with the managed background service on port
  49374; (2) export/import JSON switched from `{ info: { directory, version }, messages: [{ info,
  parts }] }` to a flat v2 event shape (`info.location.directory`, typed `messages[]` with
  `assistant.content[]`, object-only `tool.state.input`, and `completed`/`error` tool states —
  `running`/`pending` are rejected with 400); (3) sessions moved from table `session` to
  `session_v2`. The adapter now locates OpenCode.app's bundled `opencode-cli` on macOS when
  `opencode` is not on `PATH`, detects CLI major version (with v2 → v1 fallback if `--version` is
  unavailable), reads/writes/verifies both v1 and v2 export JSON, omits `info.model` on v2 unless
  explicitly specified (matching the "do not migrate model binding" policy), lists both `session_v2`
  and `session`, and passes `claude-opencode` in `verify-matrix.mjs` plus real 343-event import and
  `opencode run --standalone --session` load verification.
- **Codex 0.169+ reader compatibility & tool-pairing notices.** Codex 0.169+ dropped the `" for <dir>"`
  suffix from injected AGENTS.md user messages (`# AGENTS.md instructions\n\n<INSTRUCTIONS>`), which
  caused both `read` and `list` to miss `synthetic` detection; both now share
  `isCodexInjectedUserText()`. `readCodexSession()` also now reports unmatched `function_call`
  entries (`codex.tool-without-output`, warning — common in interrupted turns and forked subagent
  rollouts) and orphan `function_call_output` entries (`codex.orphan-tool-result`, warning), and
  `codex/test/read.test.ts` adds offline fixtures plus exact balance assertions on real rollouts.
- **Kimi Code 2.6.x wire event coverage.** Added Kimi 2.5/2.6 runtime events
  (`permission.record_approval_result`, `task.started`, `task.terminated`, `task.waitDelivered`,
  `changeNotifier.snapshot`, `turn.step.retrying`, `environment.set_binding`,
  `tool_select.initialized`, `tools.update_store`) to the runtime-event skip list and treated
  `turn.steer` as a prompt echo (with undo turn tracking), eliminating false `kimi.unknown-event`
  warnings on 2.6.3 sessions; updated the matrix Kimi sample to a 2.6.3 session (867 events).
- **Codex 0.167 resume compatibility in the matrix.** `codex exec resume` now goes through an
  app-server that validates the transcript's `model_provider` against `config.toml`. An isolated
  `CODEX_HOME` without one fails with `modelProviderNotConfigured` before `thread.started`, so the
  check copied the real `~/.codex/config.toml` in (without credentials) and the thread loads again;
  the model call is still stopped by a 401 and costs nothing.

## [0.1.10] — 2026-11-09

npm: `sesport@0.1.10` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.10` GitHub release.

### Added

- **`--synthesize-agent-calls` for the claude-code target.** Sources that store a sub-agent as an
  independent session (DSH does) have no tool call in the parent, so the sidecar transcript was written
  but stayed invisible in Claude Code's UI. With `--include-children --synthesize-agent-calls` (off by
  default) the writer inserts one synthetic `Agent` tool_use/tool_result pair per unlinked child at the
  child's start time, which gives the row the `toolUseResult.agentId` Claude links the sidecar by. The
  fabricated pair is reported as `claude.subagent-agent-call-synthesized` (info) instead of the old
  `claude.subagent-unlinked` warning. Covered by a children test and a real DSH session with two
  sub-agents (verify PASS, readback `viaToolCallId` matches the meta); desktop rendering of the linked
  sidecar is still a manual check.
- **Matrix verifies the Qoder target through the real SDK.** Qoder's desktop has no headless entry, so the
  matrix used to report it as manual. `scripts/qoder-sdk-probe.mjs` runs under Qoder's own Electron Node (the
  SDK lives in `app.asar`) against the isolated home and reports `listSessions`/`getSessionMessages`/
  `listSubagents` counts — the same API the desktop main process calls, so a pass means the app can list the
  session and its sub-agents. Both pairs now pass: 341 messages / 4 subagents and 661 messages / 11 subagents.
- **Matrix covers the Command Code target (opt-in).** `claude-commandcode` writes a transcript into an
  isolated home, verifies it structurally (18 PASS) and — only with `--command-code-smoke` — resumes it
  with the CLI bundled in the desktop app (1.86.1). The check copies the real `~/.commandcode`
  credentials into `.tmp/matrix/commandcode-home` so the CLI never writes the user's directory, and
  treats an authentication rejection as a load success: with the expired credential the transcript
  loads, the turn starts and the model call stops at 401 with zero tokens.
- **Matrix is self-describing and survives stale inputs.** It captures the installed target versions
  into `.tmp/matrix/versions.json` and prints them above the result table, a single-pair run merges into
  `.tmp/matrix/results.json` instead of replacing the other pairs, and each pair pins its source session
  while auto-picking the newest qualifying one when that session has been cleaned up (root, unarchived,
  within `--max-age-days`, real cwd, `>= --min-events` events; `mode: auto` and the reason are written to
  `results.json`, and a pair with nothing usable is reported as `skip` with a full rejection trail).
  `--sources-only` previews the choice and `--no-auto` disables the fallback. The Claude TUI check no
  longer treats a host out of ptys as a product failure: it clears the stale log, detects the `expect`
  stderr, retries 5s × 3, then records `env: no more ptys` as a skip.

### Changed

- **Matrix re-run against the current targets (2026-10-30).** Twelve pairs: all structurally PASS and
  eleven native checks PASS at Claude Code 2.1.312 / Codex 0.165.0 / opencode 1.19.5 / DSH 0.2.1-rc.3 /
  qodercli 1.1.75-hotfix.1 / Kimi Code 2.4.0 (Command Code needs `--command-code-smoke`; only Cursor
  stays manual). Cursor 3.27.22's desktop rendering was confirmed through a CDP-driven copy of the app
  (human/assistant text, shell cards, read rows, edit diffs, turn summaries; the default "Worked for"
  folding is native 3.27 behaviour). Kimi Code joins the matrix as a source (`kimi-claude`, `kimi-dsh`
  reading a real 2.4.0 session), the Codex sample grew from 14 to 38 events (two tool calls), and the
  DSH→Claude source was replaced after the old session was cleaned up. Remaining boundaries (Qoder GUI
  not opened, Cursor fine-grained UI actions untested, DSH→Claude sidecar rendering in the Claude UI,
  Kimi `changeNotifier.snapshot` unknown event): `research/verification-matrix-2026-10-30.md`.

### Fixed

- **Cursor: verify and read handle 3.27's chunked header migration.** Cursor 3.27 moves
  `fullConversationHeadersOnly` into `headerLog` + `composerConvHeaders:<id>:<6-digit>` chunks the first
  time it opens a composer, so `verify --agent cursor` reported `conversation-headers (0 条)`,
  `no-orphan-bubbles (orphan=229)` and `bubble-count (db=229 headers=0)` on every session the app had
  opened. `readMigratedConversationHeaders()` now reassembles the chunks and both the verifier and the
  reader fall back to them; a regression test simulates a 4/4/1 split. Evidence and the full field
  table: `research/cursor-headers.md` §8.

## [0.1.9] — 2026-10-30

npm: `sesport@0.1.9` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.9` GitHub release.

### Added

- **Verification matrix: opencode and Codex targets.** `pnpm matrix` now covers nine pairs and six
  targets. opencode checks run in an isolated `XDG_DATA_HOME` (CLI `--home` now maps to it) and are
  loaded back with the real `opencode export`; Codex checks use `CODEX_HOME=<iso> codex exec resume
  --json`, accepting the `thread.started` event that arrives before the isolated home's missing
  credentials produce a 401 (so no model spend). All nine pairs pass structurally and six have native
  target loads; notes in `research/verification-matrix-2026-10-29.md`.

### Fixed

- **Desktop: the sidebar no longer shows a hardcoded `v0.0.0`.** The footer now renders the version
  reported by the main process (`app.getVersion()` via the paths IPC), which tracks
  `apps/desktop/package.json`, so a packaged build shows its real version.

## [0.1.8] — 2026-10-29

npm: `sesport@0.1.8` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.8` GitHub release.

### Added

- **Cursor writer: native tool cards for shell / read / grep / glob / ls / delete.** Tool bubbles now
  carry `toolFormerData.toolCallBinary` (base64 of `agent.v1.ToolCall`) for every branch Cursor
  renders natively: `shell_tool_call` (1), `delete_tool_call` (3), `glob_tool_call` (4),
  `grep_tool_call` (5), `read_tool_call` (8), `edit_tool_call` (12, already shipped) and
  `ls_tool_call` (13). Encoders write the minimal schema-valid shape — args carry
  `command`/`path`/`pattern`/`output_mode`, results carry `exit_code`+`stdout`,
  `total_lines`+`path`, per-file grep hit counts, glob file lists, an `LsDirectoryTreeNode` tree,
  or the delete success/fileNotFound/error oneof. File bodies are deliberately not written: the app
  clears `ReadToolSuccess.content` and the edit before/after full contents before storing too, and
  grep gets counts but not matched line text, so nothing is fabricated. `verifyCursorSession`'s
  `toolformer-edit-binary` is now `toolformer-tool-call-binary`: every binary must decode, its oneof
  branch must match the `tool` enum and its key fields must agree with `params`; bubbles without a
  binary (native imports, edit/write without a diff) stay valid. Real-copy regression: a DSH session
  (853 bubbles / 461 tool bubbles) pushed into `.tmp/cursor-app-test` yields 321 binaries
  (shell 183, grep 86, read 52) and 31/31 verify checks PASS. Schema table and boundaries:
  `research/cursor-toolformer.md` §3.1/§3.2. Desktop card rendering is **not** verified — Cursor has
  no headless entry.

### Fixed

- **Cursor writer: read（以及 grep/glob/ls/delete）卡片不再整行消失。**
  `composerData.fullConversationHeadersOnly` now writes native-shaped `grouping` for every bubble:
  human/AI text (`hasText` / `isShortPlainText` / `textPreview` /
  `isKeptFinalAiVisibleOutsideWorkedForGroup`), thinking (`capabilityType: 30`) and tool headers
  (`capabilityType: 15`, `toolCallCase`, `toolDisplayPath`, `isToolGroupable`, `shellStatus`,
  `editLines*`). Cursor loads bubbles through these headers (`getInitialMessages`) and then recomputes
  grouping from each bubble (`rck()` / `kms()`); the old headers only carried
  `toolFormerTool/Status/toolCallId`, so read rows collapsed into a worked-for group without a case or
  path and disappeared, while shell/edit still rendered through their own paths. Headers are now
  one-per-bubble in write order with `type`/`createdAt` matching the bubble; human bubbles also carry
  `startedAtMs`/`completedAtMs` like native samples. `verifyCursorSession` gained
  `headers-count`, `headers-bubble-timestamps`, `headers-text-grouping` and
  `headers-tool-grouping` (cross-checks `toolCallCase`/`toolDisplayPath` against `toolFormerData` and
  the decoded `toolCallBinary`). Field table, bundle evidence and boundaries:
  `research/cursor-headers.md`. Tests: 225 total / 218 pass / 7 skipped (3 new header tests); real-copy
  composer `11eb7e0d-bc75-4764-afb3-0dd475058bd4` (8 headers, shell/read/grep/edit) and real composer
  `99c1076b-1ee2-48c6-9994-02f931778ccc` both verify 35/35 PASS. Desktop rendering of the read row is
  still a human restart check — Cursor has no headless render entry.

- **Reproducible verification matrix (`pnpm matrix`).** A script writes each source→target pair into an
  isolated target home and then loads the result with the target itself where an entry point exists:
  `claude --resume` TUI (expect + Ctrl+O capture), DSH headless (`--json --session-id`), and structural +
  SDK checks for Cursor/Qoder (no headless entry). Latest run covers 7 pairs: all structural PASS, four
  native loads (Claude ×3, DSH ×1). Results and known boundaries:
  `research/verification-matrix-2026-10-29.md`.

## [0.1.7] — 2026-10-28

npm: `sesport@0.1.7` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.7` GitHub release.

### Added

- **Cursor writer: edit cards now render diffs in the desktop app.** Edit bubbles write
  `toolFormerData.toolCallBinary` (base64 of the `agent.v1.ToolCall` edit branch:
  `edit_tool_call.args.path` + `result.success{path, lines_added, lines_removed, diff_string}`) next to
  `additionalData.precomputedDiff`. Cursor only decodes the tool call from that binary when it loads a
  composer; without it the bubble degrades to a plain "Edited <file>" summary and the diff is never
  shown. `verifyCursorSession` gained `toolformer-edit-binary`; unit tests cover the encoder/decoder and
  the existing diff round-trip now asserts the binary payload. Verified visually: the real composer shows
  `README.md +1 −1` cards with red/green lines and a working diff viewer.

- **Qoder writer: native subagent write-back.** With `--include-children`,
  `writeQoderSession` now writes each IR child as
  `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl` plus
  `agent-<agentId>.meta.json` (`agentType` / `toolUseId?` / `description` /
  `invocationName`), matching the real qodercli 1.1.69 layout. Every row carries
  `sessionId` (the parent session), `agentId` and `isSidechain: true`; linked children
  add `parent_tool_use_id`. Child transcripts contain only `user`/`assistant` rows
  (no `active-leaf`/`last-prompt` control rows), the first user row uses the string
  `content` form observed in real files, and assistant rows keep the native snake-case
  `session_id`. `agentId` reuses the source `nativeSessionId` when legal
  (`^[A-Za-z0-9][A-Za-z0-9_-]*$`, ≤64 chars) and falls back to a salted sha256 prefix.
  `toolUseId` is only written when the parent transcript actually contains that
  `Agent` tool_use; otherwise the child is reported as `qoder.subagent-unlinked`
  (warning) instead of being linked to a non-existent call. `QODER_CAPS.subagents`
  is now `true`; the main transcript is unchanged.
- **Qoder reader: subagent title/profile from meta.json.** `readQoderSession` now maps
  `meta.json`'s `description` to the child title and `agentType` to
  `session.meta.profile` (previously the title fell back to the first user line and
  profile was unset). `verifyQoderSession` gained per-child checks (JSONL parses,
  `isSidechain`/`agentId`, parentUuid chain, parent session id, tool pairing,
  `meta.json` fields, and `meta.toolUseId` ↔ `parent_tool_use_id` ↔ parent transcript
  `tool_use`) plus optional `expectedChildren` meta matching;
  `verifyQoderRoundTrip` now also compares the written children (count / title /
  profile / via). Subagent runtimes stay honest: `subagents/task-*.json` is not
  written (it is transient CLI task bookkeeping and is not read by
  `listSubagents`/`getSubagentMessages`), and desktop UI rendering is unverified.

### Notes

- **Qoder desktop task list is not fed by local JSONL (2026-10-28 observation).** A valid imported
  session (with a linked subagent, `verify` all PASS) written into the real `~/.qoder-cn/projects` did
  not show up in the desktop workspace task list ("暂无任务"), while the Qoder SDK read the same file and
  its subagents fine. The UI has server-paginated task-list strings ("正在加载更多任务"), so local
  JSONL imports are CLI/SDK-visible only; the desktop UI limitation is recorded in
  `research/qoder-format.md` §4/§9.7.
- Verified against real Qoder data and the real Qoder SDK (asar, read-only): a real
  Qoder→Qoder import keeps `aExplore-…` agent ids and the SDK returns the linked
  `parent_tool_use_id`; a real WorkBuddy session with 11 subagents imports into an
  isolated Qoder home, reads back 11 children with matching titles, and passes
  `verify --agent qoder` (104 checks). `pnpm test` is 206 tests / 199 pass / 7 skip
  (7 new tests). See `research/qoder-format.md` §5/§6.1/§7.2.

## [0.1.6] — 2026-10-28

npm: `sesport@0.1.6` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.6` GitHub release.

### Added

- **Claude Code reader: Edit/Write patches become IR `diff` blocks.** `toolUseResult.structuredPatch`
  (real Claude 2.1.312 field) is converted into a unified diff (`--- a/<repo-relative path>` +
  `@@ -old,count +new,count @@` + hunk lines) and appended to the `tool_result` event while keeping the
  original text. This gives Cursor's `additionalData.precomputedDiff` writeback a real source: a real
  Claude session with two edits imports into Cursor with `toolformer-edit-diff (withDiff=2 bad=0)` and
  reads back both diff blocks. See `research/claude-code-edit-patches.md`.

## [0.1.5] — 2026-10-28

npm: `sesport@0.1.5` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.5` GitHub release.

### Added

- **Desktop ⌘K command palette.** Search sessions across every handled harness (title / path / agent /
  session id, tiered fuzzy match), jump to pages, refresh the session list, or cycle the theme — with
  keyboard navigation, aria roles and bilingual strings. A `SESSIONPORT_SMOKE_PALETTE` hook makes the
  palette screenshottable in headless mode.
- **Cursor writer: edit/write diff fidelity.** IR `tool_result` 里的 `{type:'diff'}` block 现在
  会编码成 Cursor 3.25.9 原生的 `additionalData.precomputedDiff`（`{lines,hasChanges}`，含跨
  hunk 的 `isSyntheticUnchanged` 空行），并给 header grouping 补 `editLinesAdded`/`editLinesRemoved`；
  reader 会把原生 `precomputedDiff` 还原成 IR `diff` block。没有 diff 时仍只写路径/结果并显式记
  `cursor.edit-diff-unavailable`。不写 `beforeContentId`/`afterContentId`/`composer.content` 全文
  blob（IR 没有可靠全文来源）。结构已验证；Cursor 无 headless 入口，UI diff 卡片未验证。详见
  `research/cursor-toolformer.md` §1.2。

### Changed

- **Claude Code writer**: children without a matching parent `Agent` tool_use (e.g. DSH imports, where
  subagents are independent sessions) now report a `claude.subagent-unlinked` warning instead of
  silently writing sidecars that the CLI will not surface under the parent conversation.
- **Docs**: `research/dogfooding-2026-10-28.md` records three real migrations done with the published
  0.1.4 CLI (Claude Code → DSH, WorkBuddy → Qoder, DSH → Claude Code), including the Qoder children gap.

## [0.1.4] — 2026-10-28

npm: `sesport@0.1.4` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.4` GitHub release.

### Added

- **Claude Code: subagent calls now render in the CLI.** Parent `tool_result` rows for subagents carry a
  Claude-shaped `toolUseResult` including `totalToolUseCount`, `totalDurationMs`, `totalTokens` and a full
  `usage` object; `claude --resume` now shows `Done (N tool uses · X tokens · Ys)` under each Agent call
  (and `Prompt:` / `Response:` in `Ctrl+O` transcript mode). `verifyClaudeSession` checks the link plus
  the stats fields.

### Notes

- Subagent token counts are estimated from transcript text length (the IR has no usage data); tool-use
  counts and durations are real. Claude shows the subagent prompt/response summary, not its full message list.
  See `research/claude-code-subagents.md` for the exact `toolUseResult` field requirements.

## [0.1.3] — 2026-10-26

npm: `sesport@0.1.3` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.3` GitHub release.

### Fixed

- `push --to claude-code --include-children` now forwards the flag (it was silently dropped, so
  children were never written), and `sync --to claude-code --home <dir>` maps to the adapter's
  `configDir` instead of ignoring the override and writing to `~/.claude`.

### Added

- **Claude Code writer: native subagent write-back.** With `--include-children`, `writeClaudeSession`
  now writes each IR child as `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl` plus
  `agent-<agentId>.meta.json` (`agentType` / `description` / `requestShape: foreground` /
  `requestNonInteractive: true` / `spawnDepth: 1` / `toolUseId`), instead of standalone top-level
  sessions. Every row carries `isSidechain: true` + `agentId`, the main `sessionId`, and a
  self-contained `parentUuid` chain. `readClaudeSession` restores the same children
  (title / profile / viaToolCallId); `verifyClaudeSession` checks the new files (including
  `expectedChildren` meta correspondence), and `CLAUDE_CAPS.subagents` is now `true`. The
  `claude.subagent-separate-session` loss is gone; unverified UI/resume behavior is reported as an
  info loss instead.

## [0.1.1] — 2026-10-22

First public release.

- npm package is **`sesport`** (`sesp` was rejected by npm as "too similar to existing packages"),
  with bins `sesport` / `sesp` / `sessionport`. The registry treats the CI publish as a staged
  release; the final `latest` tag points at `0.1.1`.
- GitHub repo: <https://github.com/LyaQanYi/Sessionport>; desktop dmg/zip attached to the
  `v0.1.1` GitHub release.

## [0.1.2] — 2026-10-22

npm: `sesport@0.1.2` (bins `sesport` / `sesp` / `sessionport`). Desktop dmg/zip attached to the
`v0.1.2` GitHub release; the app version is now aligned with the release version.

### Added

- **`pnpm typecheck` works and runs in CI.** `typescript` / `@types/node` are declared at the workspace
  root, and core exports a discriminated `IrEventInput` union so adapters no longer rely on
  `Omit<IrEvent, ...>` (which collapsed every event kind to its common fields). The fix surfaced and
  fixed two real bugs: opencode `verify` used a missing import, and the DSH header-frame check printed
  `NaN bytes`.
- **Desktop reader: sub-agent sessions.** Sessions that carry children (Claude Code's on-disk subagent
  transcripts, DSH's native sub agents, ...) now show a sub-agent list in the reader; clicking one loads its
  transcript with a "back to main session" action. The IPC read channel gains an optional `childId`.
- **Docs**: Chinese translations of [README](README.zh-CN.md), [CONTRIBUTING](CONTRIBUTING.zh-CN.md)
  and [SECURITY](SECURITY.zh-CN.md); English stays the default and each page links to the other.
- **Cursor: tool calls are now written as native `toolFormerData`** (previously dropped). Bubble
  values in `state.vscdb` are JSON, not protobuf — only `toolCallBinary` is protobuf, while
  `params`/`result` are protobuf-JSON strings. Shell/read/edit/write/grep/glob/list/delete/todo map
  to Cursor's native tools; a `tool_call` + `tool_result` pair becomes one capability-15 bubble;
  unsupported tools and orphan results stay explicit losses. IR round-trips through a
  `_sessionport` passthrough key that Cursor's loader ignores. `toolCallBinary` is deliberately not
  generated and edit diffs are unavailable; shell tool cards were manually confirmed to render
  command + output in Cursor 3.25.9. See `research/cursor-toolformer.md`.
- **Desktop i18n (zh-CN / en-US)**: zero-dependency dictionary (225 UI keys, typed so the English
  dictionary cannot drift), structured main-process error codes (`AppError` → `code`/`params`),
  English mappings for all current loss/notice codes, and Settings → Language
  (follow system / 中文 / English) persisted in localStorage. Also fixed two pre-existing main-process
  bugs found on the way: `spawn` and `existsSync` were used in `ipc.ts` without imports.

- **Claude Code reader: on-disk subagent transcripts.** Real Claude stores each subagent as
  `<sessionId>/subagents/agent-<agentId>.jsonl` (workflows nested one level deeper, with a
  `journal.jsonl`); these are now read as child sessions and take precedence over the in-file
  `isSidechain` mirror rows. `meta.json` supplies the child title (`description`), profile
  (`agentType`) and `viaToolCallId` (`toolUseId`); workflow labels become titles when there is no
  description. Verified on real data: a 101-subagent session reads in ~0.3 s.
  See `research/claude-code-subagents.md`.

## [0.1.0] — 2026-10-20

### Added

- **IR v0.1 + loss accounting**: append-only event stream with chained parents, plus a
  two-sided loss model (read notices vs export losses, split into accepted trade-offs
  and capability gaps).
- **Adapters (read/write/verify)**
  - Kimi Code (read)
  - Claude Code (write, resume verified)
  - Command Code (read/write, desktop registration, resume verified)
  - DeepSeek Harness (read/write, native workspace layout, headless replay verified)
  - Codex (read/write, threads + session index registration, resume verified)
  - opencode (read/write via export/import, resume verified)
  - Cursor (read/write: composerData/bubbleId keys in state.vscdb; imported composers are
    enumerated on restart — no headless resume, continuing is a manual send)
  - Qoder (read/write: ~/.qoder-cn/projects/*.jsonl; imported sessions verified through Qoder's
    own SDK listSessions/getSessionInfo/getSessionMessages)
  - WorkBuddy (read: ~/.workbuddy/projects/*.jsonl plus subagent transcripts)
  - Claude Code now also reads (readClaudeSession / listClaudeSessions), so it can be a
    migration source (e.g. Claude Code → Cursor).
  - Claude Code reader: in-file `isSidechain` rows are grouped into child sessions (agentId or
    parentUuid connectivity) instead of being skipped; main-session events stay byte-identical.
- **CLI**: `inspect`, `pull`, `push`, `sync`, `verify`, `list` with a sync registry
  and `import --into zcode|qoder` for reusing the target apps' own official migration flows
- **Desktop**: DSH import-mode selector (compressed / full / slim) and summary-engine selector
  (extractive / Claude / Codex, LLM opt-in) wired through preview + run;
  official-import cards on the migration page (open the target app, verify against its
  own store) alongside the direct-write loss-preview flow
  (`~/.sessionport/registry.json`) that refuses to overwrite turns added in the target app
  unless `--fork` or `--force`.
- **Desktop app** (`apps/desktop`, Electron 44): harness-centric sidebar, virtualised session
  browser grouped by project/time, transcript reader with notices and paged loading, and a
  migration flow with dry-run loss preview plus fresh/up-to-date/refresh/diverged decisions.
  Light and dark themes, adapters overview, settings with data-directory detection.
- **DSH `--slim` import**: truncates tool output/arguments, keeps only recent steps' tool events and drops
  reasoning for oversized sessions (each cut recorded as a loss), so migrations stay inside the target
  model's context window.
- **DSH `--summary-llm claude|codex` / `--summary-cmd`**: optional multi-round LLM summarization for compact
  imports, reusing an already-authenticated local CLI (prompt over stdin, extractive fallback on failure).
- **DSH `--compact` import**: keeps the full event log and writes a native DSH compaction chain
  (`compaction/start` → `summary` → checkpoint with `surfaceOp: replace` → `compaction/end`), so the model
  sees a summary plus recent steps while the whole history remains in the log and can be compacted again.
- **Distribution**: unsigned macOS `.app`/`.dmg` via electron-builder
  (`pnpm dist:desktop`), plus a CI packaging job.
- **Docs**: README, DESIGN decision log, CONTRIBUTING (adapter contract), SECURITY,
  ACKNOWLEDGEMENTS, and per-format research notes under `research/`.

### Notes

- Model bindings are intentionally not migrated; the target keeps its own default model.
- No telemetry; everything is local-first.