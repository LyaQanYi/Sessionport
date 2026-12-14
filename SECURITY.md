# Security policy

**English** | [简体中文](SECURITY.zh-CN.md)

Sessionport works on files that contain **prompts, source code, tool output, and sometimes secrets**.
It is **local-first with zero telemetry**: adapters never phone home, and no background telemetry or
analytics are ever sent.

## Network interactions (explicit / opt-in only)

Sessionport performs network requests **only** when explicitly initiated or opted into by the user:

- **Desktop update checks and downloads** (`apps/desktop`): when you check for or install updates, the
  main process queries the official GitHub Releases API (`https://api.github.com/repos/LyaQanYi/Sessionport/releases/...`)
  and downloads installers/archives exclusively from release asset URLs returned by that API response,
  with mandatory `SHA256SUMS.txt` verification on all platforms before installation.
- **Antigravity local API** (`antigravity` adapter): strictly opt-in (`createConversation` / API mode
  disabled by default; handoff-only by default). When explicitly enabled, requests are restricted to
  loopback addresses (`localhost`, `127.0.0.1`, `::1`) to call the local Antigravity Language Server
  (`CreateConversation`).
- **DSH compact summarization**:
  - CLI `--summary-llm claude|codex` or `--summary-cmd <cmd>` (opt-in) invokes a local CLI tool, which
    in turn contacts its configured model provider.
  - Desktop (`apps/desktop`) exposes only an allow-listed preset (`summaryEngine: 'claude' | 'codex'`)
    executed with `shell: false` (never an arbitrary shell command string).
- **Target agent CLIs**: resuming a migrated session (or explicitly running `verify --resume`) invokes
  the target agent CLI, which talks to its own backend.

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting on
the repository (Security → Report a vulnerability) or contact the maintainers directly. Include a
minimal reproduction and the affected adapter/version.

## Scope

In scope: path traversal or arbitrary file writes driven by session content, unsafe deserialisation or
decompression/amplification DoS of session/archive files, Electron IPC or updater boundary bypasses,
loss-of-data bugs that can destroy a user's target-side conversation, and accidental credential exposure
in reports or logs.

Out of scope: the security posture of the agent CLIs themselves, and the fact that imported sessions can
contain everything the source session contained.

## Security architecture & handling of session data

- **Read-only by default**: Sessionport opens session stores read-only during discovery/inspection and
  writes only when you run `push`, `sync`, `merge-back`, or Desktop migration/import actions.
- **Pre-write backups**: Desktop database/index registration backups (e.g., Command Code, Cursor) and
  undo snapshots are written under `sessionportHome()/backups` (default `~/.sessionport/backups`,
  overridable via `SESSIONPORT_HOME`), never inside the current working directory (`cwd/.tmp/`).
- **Sync registry**: `sessionportHome()/registry.json` (default `~/.sessionport/registry.json`) stores
  source identifiers, target paths, and event anchors — no message content. Writes use atomic temp-file
  replacement with a state lock, and corrupt files are preserved as `registry.json.corrupt.<timestamp>`
  rather than silently wiped.
- **Hardened Electron Desktop (`apps/desktop`)**:
  - The renderer never accesses the filesystem directly; all adapter work happens in the main process
    behind a small, typed, Zod-validated IPC allow-list.
  - IPC rejects arbitrary shell commands (`summaryEngine` is restricted to `'claude' | 'codex'`),
    rejects renderer-supplied `outPath` / `stateHome`, validates Antigravity `lsAddress` as loopback-only,
    and requires file/archive read paths to be explicitly authorized via main-process OS open/save dialogs.
  - Packaged builds enforce strict Content Security Policy (CSP), block external navigation
    (`will-navigate` / `will-redirect` / popup denial), and disable `ELECTRON_RENDERER_URL` and
    `SESSIONPORT_SMOKE*` hooks.
  - The auto-updater caches verified official GitHub Release metadata in the main process so the renderer
    cannot inject arbitrary download or checksum URLs, and verifies `SHA256SUMS.txt` on every platform.
  - The transcript reader renders Markdown with pure React components (zero `dangerouslySetInnerHTML`),
    safe URL validation, and linear-time heading/inline parsing to guard against XSS and ReDoS.
- **Adapter & archive boundaries**:
  - Session and agent IDs are validated as safe path segments before constructing filesystem paths.
  - Image references (`image.ref`) do not read arbitrary local files off disk; only validated inline
    image data URLs are preserved and unresolved references are explicitly recorded in `LossCollector`.
  - `.zip` session archives enforce entry-count, duplicate-path, and cumulative decoded byte limits to
    prevent zip bombs and manifest-reference amplification DoS.
- **Fixtures**: Golden fixtures committed to the repo must be sanitized; see [CONTRIBUTING.md](./CONTRIBUTING.md).
  Private real-session fixtures belong only in gitignored `fixtures/private/`.

## Hardening suggestions

- Treat exported `.ir.json` files and `.zip` archives as sensitive: they contain the full conversation
  (and any secrets that appeared in the source session). Inspect before sharing.
- Run `git diff` before committing anything that came out of a session store.
- Prefer `--dry-run` (or Desktop dry-run preview) first when pointing Sessionport at a production home
  directory.
