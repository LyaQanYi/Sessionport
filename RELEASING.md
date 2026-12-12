# Releasing

Sessionport ships two distribution artifacts for every `vX.Y.Z` release:

1. **npm CLI package (`sesport`)**: published from `packages/cli` as a **single bundled ESM JS file**
   (`packages/cli/dist/index.js`, bins `sesport` / `sesp` / `sessionport`, zero third-party runtime
   dependencies) because Node.js type stripping does not support `.ts` files inside `node_modules`.
2. **Electron Desktop app (`apps/desktop`)**:
   - **macOS**: deep ad-hoc signed `.dmg` and `.zip` (`mac.identity: null`, non-notarized).
   - **Windows**: unsigned NSIS `*-setup.exe` installer.
   - **`SHA256SUMS.txt`**: SHA-256 checksums for all release assets (verified by the desktop updater).

For the full repository release wrap-up checklist (bilingual READMEs, `docs/` & ADR records,
`HARNESS_BASELINES`, and refreshing the 12 desktop screenshots under `docs/desktop-*.png`), see
[AGENTS.md](./AGENTS.md).

## 1. Version, changelogs & docs alignment

1. Align `"version"` across all three `package.json` files:
   - `package.json`
   - `packages/cli/package.json`
   - `apps/desktop/package.json`
2. Add matching `## [X.Y.Z] — YYYY-MM-DD` sections to **both** changelogs:
   - `CHANGELOG.md` (English)
   - `CHANGELOG.zh-CN.md` (Simplified Chinese)
3. Update bilingual `README.md` / `README.zh-CN.md`, `docs/` (including `docs/decisions/`), and
   `research/` / `packages/core/src/doctor.ts` (`HARNESS_BASELINES`) as needed. If desktop UI or
   adapter capabilities changed, refresh the 12 `docs/desktop-*.png` screenshots (dark & light)
   following `AGENTS.md`.

## 2. Local pre-flight checks

Run all verification checks locally before tagging:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm --dir apps/desktop typecheck
pnpm test
pnpm test:desktop
pnpm build:desktop
pnpm pack:check
node scripts/extract-changelog.mjs --strict v<version>
```

- `pnpm pack:check` builds `packages/cli/dist/index.js` (`scripts/build-cli.mjs`), prepares
  `LICENSE` / `NOTICE` / `README.md` (`scripts/prepare-npm.mjs`), and packs
  `.tmp/pack/sesport-<version>.tgz`.
- Verify the packed CLI tarball in a scratch directory:

```bash
mkdir -p /tmp/sp-install && cd /tmp/sp-install
npm init -y && npm install /path/to/Sessionport/.tmp/pack/sesport-<version>.tgz
./node_modules/.bin/sesport --help
```

- `node scripts/extract-changelog.mjs --strict v<version>` must exit `0` and output `## 简体中文`,
  `## English`, desktop first-launch notes, and the `**Full Changelog**` compare link.

## 3. Tag & push

```bash
git commit -am 'release: v<version>'
git tag v<version>
git push origin main --tags
```

## 4. Automated CI release (`.github/workflows/release.yml`)

Pushing a `v*` tag triggers `.github/workflows/release.yml` (manual `workflow_dispatch` runs
`preflight` and `publish-npm` only, without creating a GitHub Release):

- **`preflight`** (`ubuntu-latest`): runs `pnpm typecheck`, `pnpm --dir apps/desktop typecheck`,
  `pnpm test`, `pnpm test:desktop`, `pnpm pack:check`, verifies that `package.json`,
  `packages/cli/package.json`, and `apps/desktop/package.json` all match the `vX.Y.Z` tag, and runs
  `node scripts/extract-changelog.mjs --strict <tag>`. All downstream release jobs depend on
  `preflight`.
- **`publish-npm`** (`needs: [preflight]`): builds the bundled CLI, prepares package files, and
  publishes `sesport` to npm when `NPM_TOKEN` is configured.
- **`desktop-dmg`** (`needs: [preflight]`, `macos-latest`, tags only): runs `pnpm --dir apps/desktop dist`
  and uploads `*.dmg` and `*.zip`.
- **`desktop-win`** (`needs: [preflight]`, `windows-latest`, tags only): runs
  `pnpm --dir apps/desktop dist:win` (`CSC_IDENTITY_AUTO_DISCOVERY=false`) and uploads `*.exe`.
- **`github-release`** (`needs: [preflight, desktop-dmg, desktop-win]`, tags only): downloads all
  desktop artifacts, generates `SHA256SUMS.txt`, extracts bilingual release notes with
  `node scripts/extract-changelog.mjs --strict <tag> --out release-notes.md`, and publishes the
  GitHub Release with all desktop assets and `SHA256SUMS.txt`.

## 5. Manual fallback

```bash
# Publish CLI to npm
NODE_AUTH_TOKEN=... pnpm publish:cli

# Build desktop artifacts (macOS on macOS, Windows on Windows)
pnpm dist:desktop
pnpm dist:desktop:win

# Generate checksums and bilingual release notes, then create the GitHub Release
(cd apps/desktop/release && LC_ALL=C bash -c 'for f in *.dmg *.zip *.exe; do [ -f "$f" ] && sha256sum "$f"; done' > SHA256SUMS.txt)
node scripts/extract-changelog.mjs --strict v<version> --out .tmp/release-notes.md
gh release create v<version> --title v<version> --notes-file .tmp/release-notes.md \
  apps/desktop/release/*.dmg apps/desktop/release/*.zip apps/desktop/release/*.exe apps/desktop/release/SHA256SUMS.txt
```
