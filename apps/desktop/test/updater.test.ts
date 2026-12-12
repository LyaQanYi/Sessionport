import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  checkForUpdates,
  clearVerifiedReleaseCache,
  compareSemver,
  downloadAndInstallUpdate,
  downloadVerifiedAsset,
  evaluateSelfInstallCapability,
  extractReleaseNotesForLocale,
  isTrustedDownloadUrl,
  isTrustedRedirectUrl,
  isTrustedReleasePageUrl,
  parseSha256Sums,
  selectReleaseForChannel,
  selectUpdateAssets,
  type GitHubReleaseRecord,
} from '../src/main/updater.ts';
import {
  AUTO_CHECK_INTERVAL_MS,
  DEFAULT_UPDATE_PREFS,
  parseStoredUpdatePrefs,
  shouldAutoCheckUpdate,
} from '../src/renderer/src/updatePreferences.ts';

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function bytesResponse(body: Buffer | string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return new Response(new Uint8Array(buf), {
    status,
    headers: {
      'content-length': String(buf.byteLength),
      ...extraHeaders,
    },
  });
}

function redirectResponse(location: string, status = 302): Response {
  return new Response(null, {
    status,
    headers: { location },
  });
}

function makeRelease(tag: string, options: Partial<GitHubReleaseRecord> = {}): GitHubReleaseRecord {
  const ver = tag.replace(/^v/i, '');
  return {
    tag_name: tag,
    name: tag,
    prerelease: false,
    draft: false,
    html_url: `${GITHUB_REPO_URL}/releases/tag/${tag}`,
    published_at: '2026-12-07T00:00:00Z',
    body: [
      '## 简体中文',
      '',
      `- 修复若干问题 (${tag})`,
      '',
      '### 桌面端首次打开说明（ad-hoc 签名 / 未公证）',
      '',
      '- 示例说明不应出现在应用内更新摘要中。',
      '',
      '---',
      '',
      '## English',
      '',
      `- Bug fixes (${tag})`,
      '',
      '### Desktop First-Launch Notes (Ad-hoc Signed / Non-Notarized)',
      '',
      '- Should also be stripped in compact release notes.',
      '',
      '---',
      '',
      `**Full Changelog**: ${GITHUB_REPO_URL}/compare/v0.1.21...${tag}`,
    ].join('\n'),
    assets: [
      {
        name: `Sessionport-${ver}-arm64-mac.zip`,
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/Sessionport-${ver}-arm64-mac.zip`,
        size: 1024,
      },
      {
        name: `Sessionport-${ver}-arm64.dmg`,
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/Sessionport-${ver}-arm64.dmg`,
        size: 2048,
      },
      {
        name: `Sessionport-${ver}-mac.zip`,
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/Sessionport-${ver}-mac.zip`,
        size: 1024,
      },
      {
        name: `Sessionport-${ver}-x64.dmg`,
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/Sessionport-${ver}-x64.dmg`,
        size: 2048,
      },
      {
        name: `Sessionport-${ver}-win-x64-setup.exe`,
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/Sessionport-${ver}-win-x64-setup.exe`,
        size: 4096,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: `${GITHUB_REPO_URL}/releases/download/${tag}/SHA256SUMS.txt`,
        size: 256,
      },
    ],
    ...options,
  };
}

describe('compareSemver', () => {
  it('orders major, minor, patch, and prerelease segments according to SemVer 2.0.0', () => {
    assert.equal(compareSemver('0.1.23', '0.1.22'), 1);
    assert.equal(compareSemver('v0.2.0', '0.1.99'), 1);
    assert.equal(compareSemver('0.1.22', '0.1.23'), -1);
    assert.equal(compareSemver('v0.1.22+build.9', '0.1.22'), 0);
    assert.equal(compareSemver('0.1.23', '0.1.23-beta.1'), 1);
    assert.equal(compareSemver('0.1.23-beta.2', '0.1.23-beta.1'), 1);
    assert.equal(compareSemver('0.1.23-rc.1', '0.1.23-beta.9'), 1);
    assert.equal(compareSemver('0.1.23-beta.1', '0.1.23-1'), 1);
  });
});

describe('channel & asset selection', () => {
  it('filters drafts and prereleases on stable while allowing latest prerelease on beta', () => {
    const releases: GitHubReleaseRecord[] = [
      makeRelease('v0.1.24', { draft: true }),
      makeRelease('v0.1.24-beta.2', { prerelease: true }),
      makeRelease('v0.1.23-rc.1', { prerelease: false }),
      makeRelease('v0.1.22', { prerelease: false }),
    ];

    const stable = selectReleaseForChannel(releases, 'stable');
    assert.equal(stable?.tag_name, 'v0.1.22');

    const beta = selectReleaseForChannel(releases, 'beta');
    assert.equal(beta?.tag_name, 'v0.1.24-beta.2');
  });

  it('picks platform/arch installers including macOS x64 zip without -x64 suffix', () => {
    const rel = makeRelease('v0.1.23');

    const macArm = selectUpdateAssets(rel.assets, 'darwin', 'arm64');
    assert.equal(macArm.strategy, 'mac-zip-replace');
    assert.equal(macArm.primaryAsset?.name, 'Sessionport-0.1.23-arm64-mac.zip');
    assert.equal(macArm.fallbackAsset?.name, 'Sessionport-0.1.23-arm64.dmg');
    assert.equal(macArm.checksumAsset?.name, 'SHA256SUMS.txt');

    const macX64 = selectUpdateAssets(rel.assets, 'darwin', 'x64');
    assert.equal(macX64.strategy, 'mac-zip-replace');
    assert.equal(macX64.primaryAsset?.name, 'Sessionport-0.1.23-mac.zip');
    assert.equal(macX64.fallbackAsset?.name, 'Sessionport-0.1.23-x64.dmg');

    const winX64 = selectUpdateAssets(rel.assets, 'win32', 'x64');
    assert.equal(winX64.strategy, 'win-nsis');
    assert.equal(winX64.primaryAsset?.name, 'Sessionport-0.1.23-win-x64-setup.exe');

    const linux = selectUpdateAssets(rel.assets, 'linux', 'x64');
    assert.equal(linux.strategy, 'manual');
    assert.equal(linux.primaryAsset, undefined);
  });

  it('drops untrusted download URLs and rejects arbitrary CDN entry URLs while allowing CDN redirects', () => {
    assert.equal(
      isTrustedDownloadUrl(`${GITHUB_REPO_URL}/releases/download/v0.1.22/Sessionport-0.1.22-arm64.dmg`),
      true,
    );
    assert.equal(
      isTrustedDownloadUrl('https://api.github.com/repos/LyaQanYi/Sessionport/releases/assets/123456'),
      true,
    );
    // Arbitrary CDN URLs MUST NOT be trusted as initial download URLs (C-2)
    assert.equal(
      isTrustedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/12345'),
      false,
    );
    assert.equal(
      isTrustedDownloadUrl('https://release-assets.githubusercontent.com/github-production-release-asset/12345'),
      false,
    );
    // CDN hosts are only accepted as 30x redirect hops from official repo URLs
    assert.equal(
      isTrustedRedirectUrl('https://objects.githubusercontent.com/github-production-release-asset/12345'),
      true,
    );
    assert.equal(isTrustedRedirectUrl('https://evil.example.com/payload.dmg'), false);
    assert.equal(isTrustedDownloadUrl('http://github.com/LyaQanYi/Sessionport/releases/download/v0.1.22/x.dmg'), false);
    assert.equal(isTrustedDownloadUrl('https://evil.example.com/Sessionport.dmg'), false);
    assert.equal(isTrustedDownloadUrl('https://github.com/other/repo/releases/download/v1/x.dmg'), false);

    assert.equal(isTrustedReleasePageUrl(GITHUB_REPO_URL), true);
    assert.equal(isTrustedReleasePageUrl(GITHUB_RELEASES_URL), true);
    assert.equal(isTrustedReleasePageUrl(`${GITHUB_REPO_URL}/releases/tag/v0.1.22`), true);
    assert.equal(isTrustedReleasePageUrl('https://evil.example.com/releases'), false);

    const poisoned = selectUpdateAssets(
      [
        { name: 'Sessionport-0.1.23-arm64-mac.zip', browser_download_url: 'https://evil.example.com/bad.zip', size: 10 },
        {
          name: 'Sessionport-0.1.23-arm64.dmg',
          browser_download_url: 'https://objects.githubusercontent.com/third-party-repo/evil.dmg',
          size: 10,
        },
      ],
      'darwin',
      'arm64',
    );
    assert.equal(poisoned.primaryAsset, undefined);
    assert.equal(poisoned.fallbackAsset, undefined);
    assert.equal(poisoned.strategy, 'manual');
  });
});

describe('SHA256SUMS parsing & self-install capability', () => {
  it('parses SHA256SUMS.txt manifests reliably', () => {
    const h1 = 'a'.repeat(64);
    const h2 = 'B'.repeat(64);
    const map = parseSha256Sums([
      '# generated in CI',
      `${h1}  Sessionport-0.1.23-arm64-mac.zip`,
      `${h2} *./Sessionport-0.1.23-arm64.dmg`,
      'not-a-valid-line',
    ].join('\n'));
    assert.equal(map.get('Sessionport-0.1.23-arm64-mac.zip'), h1);
    assert.equal(map.get('Sessionport-0.1.23-arm64.dmg'), h2.toLowerCase());
    assert.equal(map.size, 2);
  });

  it('guards in-place macOS bundle replacement against dev mode, /Volumes, and AppTranslocation', () => {
    assert.deepEqual(
      evaluateSelfInstallCapability({ isPackaged: false, platform: 'darwin', execPath: '/Applications/Sessionport.app/Contents/MacOS/Sessionport' }),
      { supported: false, reason: 'unpackaged' },
    );
    assert.deepEqual(
      evaluateSelfInstallCapability({ isPackaged: true, platform: 'win32', execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe' }),
      { supported: false, reason: 'unsupported-platform' },
    );
    assert.deepEqual(
      evaluateSelfInstallCapability({ isPackaged: true, platform: 'darwin', execPath: '/Volumes/Sessionport 0.1.22/Sessionport.app/Contents/MacOS/Sessionport' }),
      { supported: false, reason: 'readonly-volume' },
    );
    assert.deepEqual(
      evaluateSelfInstallCapability({
        isPackaged: true,
        platform: 'darwin',
        execPath: '/private/var/folders/xx/T/AppTranslocation/ABC/d/Sessionport.app/Contents/MacOS/Sessionport',
      }),
      { supported: false, reason: 'app-translocation' },
    );
    assert.deepEqual(
      evaluateSelfInstallCapability({ isPackaged: true, platform: 'darwin', execPath: '/Applications/Sessionport.app/Contents/MacOS/Sessionport' }),
      { supported: true, appBundlePath: '/Applications/Sessionport.app' },
    );
    assert.deepEqual(
      evaluateSelfInstallCapability({
        isPackaged: true,
        platform: 'darwin',
        execPath: 'C:\\Temp\\sesp-upd-mac\\Applications\\Sessionport.app\\Contents\\MacOS\\Sessionport',
      }),
      { supported: true, appBundlePath: 'C:\\Temp\\sesp-upd-mac\\Applications\\Sessionport.app' },
    );
  });

  it('extracts concise locale-specific release notes without first-launch boilerplate', () => {
    const rel = makeRelease('v0.1.23');
    assert.equal(extractReleaseNotesForLocale(rel.body, 'zh-CN'), '- 修复若干问题 (v0.1.23)');
    assert.equal(extractReleaseNotesForLocale(rel.body, 'en-US'), '- Bug fixes (v0.1.23)');
  });
});

describe('checkForUpdates', () => {
  it('detects newer release, strips notes, and requires SHA256SUMS for canSelfInstall', async () => {
    const withSums = makeRelease('v0.1.23');
    const result = await checkForUpdates('stable', {
      currentVersion: '0.1.22',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/Sessionport.app/Contents/MacOS/Sessionport',
      locale: 'zh-CN',
      fetchImpl: async () => bytesResponse(JSON.stringify([withSums]), 200),
    });
    assert.equal(result.updateAvailable, true);
    assert.equal(result.latestVersion, '0.1.23');
    assert.equal(result.canSelfInstall, true);
    assert.equal(result.releaseNotes, '- 修复若干问题 (v0.1.23)');
    assert.equal(result.releaseNotesEn, '- Bug fixes (v0.1.23)');

    const withoutSums = makeRelease('v0.1.23', {
      assets: withSums.assets.filter((a) => a.name !== 'SHA256SUMS.txt'),
    });
    const fallbackResult = await checkForUpdates('stable', {
      currentVersion: '0.1.22',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/Sessionport.app/Contents/MacOS/Sessionport',
      fetchImpl: async () => bytesResponse(JSON.stringify([withoutSums]), 200),
    });
    assert.equal(fallbackResult.canSelfInstall, false);
    assert.equal(fallbackResult.selfInstallReason, 'missing-checksum');
  });

  it('throws structured AppError on HTTP 403 rate limit', async () => {
    await assert.rejects(
      () =>
        checkForUpdates('stable', {
          currentVersion: '0.1.22',
          fetchImpl: async () => bytesResponse('rate limited', 403),
        }),
      (err: unknown) => (err as { code?: string }).code === 'updater.rateLimited',
    );
  });
});

describe('downloadVerifiedAsset & downloadAndInstallUpdate', () => {
  it('follows trusted CDN redirects, verifies sha256, and aborts on missing checksum, mismatch, or untrusted URLs', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sesp-upd-dl-'));
    try {
      const payload = Buffer.from('sessionport-binary-payload');
      const digest = sha256Hex(payload);
      const asset = {
        name: 'Sessionport-0.1.23-arm64.dmg',
        url: `${GITHUB_REPO_URL}/releases/download/v0.1.23/Sessionport-0.1.23-arm64.dmg`,
        size: payload.byteLength,
      };
      const dest = join(tempRoot, asset.name);

      const phases: string[] = [];
      const res = await downloadVerifiedAsset(asset, dest, {
        expectedSha256: digest,
        onProgress: (ev) => phases.push(ev.phase),
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.startsWith(`${GITHUB_REPO_URL}/releases/download/`)) {
            return redirectResponse('https://objects.githubusercontent.com/signed-dmg');
          }
          return bytesResponse(payload, 200);
        },
      });
      assert.equal(res.verified, true);
      assert.equal(res.sha256, digest);
      assert.equal(existsSync(dest), true);
      assert.ok(phases.includes('downloading'));
      assert.ok(phases.includes('verifying'));

      // Missing/invalid expectedSha256 is rejected before download
      await assert.rejects(
        () =>
          downloadVerifiedAsset(asset, join(tempRoot, 'no-sha.dmg'), {
            expectedSha256: '',
            fetchImpl: async () => bytesResponse(payload, 200),
          }),
        (err: unknown) => (err as { code?: string }).code === 'updater.missingChecksum',
      );

      // Direct arbitrary CDN entry URL is rejected at hop 0
      await assert.rejects(
        () =>
          downloadVerifiedAsset(
            {
              name: 'evil.dmg',
              url: 'https://objects.githubusercontent.com/attacker/repo/evil.dmg',
              size: payload.byteLength,
            },
            join(tempRoot, 'cdn-entry.dmg'),
            {
              expectedSha256: digest,
              fetchImpl: async () => bytesResponse(payload, 200),
            },
          ),
        (err: unknown) => (err as { code?: string }).code === 'updater.untrustedUrl',
      );

      const badDest = join(tempRoot, 'bad.dmg');
      await assert.rejects(
        () =>
          downloadVerifiedAsset(asset, badDest, {
            expectedSha256: '0'.repeat(64),
            fetchImpl: async () => bytesResponse(payload, 200),
          }),
        (err: unknown) => (err as { code?: string }).code === 'updater.checksumMismatch',
      );
      assert.equal(existsSync(badDest), false);
      assert.deepEqual(readdirSync(tempRoot).filter((f) => f.includes('bad.dmg.part-')), []);

      await assert.rejects(
        () =>
          downloadVerifiedAsset(asset, join(tempRoot, 'evil.dmg'), {
            expectedSha256: digest,
            fetchImpl: async () => redirectResponse('https://evil.example.com/payload.dmg'),
          }),
        (err: unknown) => (err as { code?: string }).code === 'updater.untrustedUrl',
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects downloadAndInstallUpdate when release was not checked/cached in main process', async () => {
    clearVerifiedReleaseCache();
    const tempRoot = mkdtempSync(join(tmpdir(), 'sesp-upd-unchecked-'));
    try {
      await assert.rejects(
        () =>
          downloadAndInstallUpdate(
            { tag: 'v9.9.9', version: '9.9.9' },
            {
              currentVersion: '0.1.22',
              platform: 'win32',
              arch: 'x64',
              isPackaged: true,
              execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe',
              downloadsDir: tempRoot,
              openPath: async () => '',
              showItemInFolder: () => {},
              openExternal: async () => {},
              quitApp: () => {},
            },
          ),
        (err: unknown) => (err as { code?: string }).code === 'updater.releaseNotChecked',
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('installs verified macOS zip bundle from main-process cache, checks codesign, and rejects missing checksums', async () => {
    clearVerifiedReleaseCache();
    const tempRoot = mkdtempSync(join(tmpdir(), 'sesp-upd-mac-'));
    try {
      const downloadsDir = join(tempRoot, 'Downloads');
      const appBundle = join(tempRoot, 'Applications', 'Sessionport.app');
      mkdirSync(join(appBundle, 'Contents', 'MacOS'), { recursive: true });
      const execPath = join(appBundle, 'Contents', 'MacOS', 'Sessionport');
      writeFileSync(execPath, 'old');

      const zipBytes = Buffer.from('fake-zip-archive');
      const zipSha = sha256Hex(zipBytes);
      const dmgBytes = Buffer.from('fake-dmg-installer');
      const dmgSha = sha256Hex(dmgBytes);
      const sumsText = `${zipSha}  Sessionport-0.1.23-arm64-mac.zip\n${dmgSha}  Sessionport-0.1.23-arm64.dmg\n`;
      const rel = makeRelease('v0.1.23');

      const fetchMock: typeof fetch = async (url) => {
        const s = String(url);
        if (s.includes('/releases?')) return bytesResponse(JSON.stringify([rel]), 200);
        if (s.endsWith('SHA256SUMS.txt')) return bytesResponse(sumsText);
        if (s.endsWith('.zip')) return bytesResponse(zipBytes);
        if (s.endsWith('.dmg')) return bytesResponse(dmgBytes);
        return bytesResponse('not found', 404);
      };

      await checkForUpdates('stable', {
        currentVersion: '0.1.22',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        execPath,
        fetchImpl: fetchMock,
      });

      const calls: string[] = [];
      const spawned: Array<{ file: string; args: readonly string[] }> = [];
      let quitCount = 0;

      const installOutcome = await downloadAndInstallUpdate(
        { tag: 'v0.1.23', version: '0.1.23' },
        {
          currentVersion: '0.1.22',
          platform: 'darwin',
          arch: 'arm64',
          isPackaged: true,
          execPath,
          downloadsDir,
          pid: 424242,
          fetchImpl: fetchMock,
          openPath: async () => '',
          showItemInFolder: () => {},
          openExternal: async () => {},
          quitApp: () => {
            quitCount += 1;
          },
          execFileImpl: async (file, args) => {
            calls.push(`${file} ${args.join(' ')}`);
            if (file === '/usr/bin/ditto') {
              const extractDir = args[3];
              mkdirSync(join(extractDir, 'Sessionport.app', 'Contents'), { recursive: true });
            }
            return { stdout: '', stderr: '' };
          },
          spawnImpl: ((file: string, args: readonly string[]) => {
            spawned.push({ file, args });
            return { unref() {} } as unknown as ReturnType<typeof import('node:child_process').spawn>;
          }) as unknown as typeof import('node:child_process').spawn,
        },
      );

      assert.equal(installOutcome.mode, 'replaced-and-relaunching');
      assert.equal(installOutcome.verifiedSha256, true);
      assert.equal(installOutcome.verifiedCodesign, true);
      assert.ok(calls.some((c) => c.startsWith('/usr/bin/codesign --verify --deep --strict')));
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]?.file, '/bin/sh');
      assert.equal(spawned[0]?.args[3], '424242');
      assert.equal(spawned[0]?.args[5], appBundle);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(quitCount, 1);

      // codesign 失败时直接报错，不触发 swap / 退出
      let codesignFailQuit = 0;
      await assert.rejects(
        () =>
          downloadAndInstallUpdate(
            { tag: 'v0.1.23', version: '0.1.23' },
            {
              currentVersion: '0.1.22',
              platform: 'darwin',
              arch: 'arm64',
              isPackaged: true,
              execPath,
              downloadsDir,
              fetchImpl: fetchMock,
              openPath: async () => '',
              showItemInFolder: () => {},
              openExternal: async () => {},
              quitApp: () => {
                codesignFailQuit += 1;
              },
              execFileImpl: async (file, args) => {
                if (file === '/usr/bin/ditto') {
                  mkdirSync(join(args[3], 'Sessionport.app'), { recursive: true });
                  return { stdout: '', stderr: '' };
                }
                if (file === '/usr/bin/codesign') {
                  throw new Error('invalid signature');
                }
                return { stdout: '', stderr: '' };
              },
            },
          ),
        (err: unknown) => (err as { code?: string }).code === 'updater.codesignFailed',
      );
      assert.equal(codesignFailQuit, 0);

      // 缺少 SHA256SUMS.txt 时禁止降级为未校验 DMG 执行（C-2）
      const relWithoutSums = makeRelease('v0.1.24', {
        assets: makeRelease('v0.1.24').assets.filter((a) => a.name !== 'SHA256SUMS.txt'),
      });
      await checkForUpdates('stable', {
        currentVersion: '0.1.22',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        execPath,
        fetchImpl: async () => bytesResponse(JSON.stringify([relWithoutSums]), 200),
      });

      const openedPaths: string[] = [];
      await assert.rejects(
        () =>
          downloadAndInstallUpdate(
            { tag: 'v0.1.24' },
            {
              currentVersion: '0.1.22',
              platform: 'darwin',
              arch: 'arm64',
              isPackaged: true,
              execPath,
              downloadsDir,
              fetchImpl: fetchMock,
              openPath: async (p) => {
                openedPaths.push(p);
                return '';
              },
              showItemInFolder: () => {},
              openExternal: async () => {},
              quitApp: () => {},
            },
          ),
        (err: unknown) => (err as { code?: string }).code === 'updater.missingChecksum',
      );
      assert.equal(openedPaths.length, 0);

      // Unpackaged macOS falls back to DMG ONLY when DMG SHA-256 is verified
      const verifiedDmgOpened: string[] = [];
      const dmgOutcome = await downloadAndInstallUpdate(
        { tag: 'v0.1.23' },
        {
          currentVersion: '0.1.22',
          platform: 'darwin',
          arch: 'arm64',
          isPackaged: false,
          execPath,
          downloadsDir,
          fetchImpl: fetchMock,
          openPath: async (p) => {
            verifiedDmgOpened.push(p);
            return '';
          },
          showItemInFolder: () => {},
          openExternal: async () => {},
          quitApp: () => {},
        },
      );
      assert.equal(dmgOutcome.mode, 'opened-installer');
      assert.equal(dmgOutcome.verifiedSha256, true);
      assert.equal(verifiedDmgOpened.length, 1);
      assert.ok(verifiedDmgOpened[0]?.endsWith('Sessionport-0.1.23-arm64.dmg'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('downloads and verifies Windows NSIS installer from cache, and refuses execution when checksum is missing', async () => {
    clearVerifiedReleaseCache();
    const tempRoot = mkdtempSync(join(tmpdir(), 'sesp-upd-win-'));
    try {
      const downloadsDir = join(tempRoot, 'Downloads');
      const exeBytes = Buffer.from('MZ-fake-nsis-setup');
      const exeSha = sha256Hex(exeBytes);
      const sumsText = `${exeSha}  Sessionport-0.1.23-win-x64-setup.exe\n`;
      const rel = makeRelease('v0.1.23');

      const winFetch: typeof fetch = async (url) => {
        const s = String(url);
        if (s.includes('/releases?')) return bytesResponse(JSON.stringify([rel]), 200);
        if (s.endsWith('SHA256SUMS.txt')) return bytesResponse(sumsText);
        if (s.endsWith('.exe')) return bytesResponse(exeBytes);
        return bytesResponse('not found', 404);
      };

      await checkForUpdates('stable', {
        currentVersion: '0.1.22',
        platform: 'win32',
        arch: 'x64',
        isPackaged: true,
        execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe',
        fetchImpl: winFetch,
      });

      const spawned: Array<{ file: string; args: readonly string[] }> = [];
      let quitCount = 0;

      const outcome = await downloadAndInstallUpdate(
        { tag: 'v0.1.23', version: '0.1.23' },
        {
          currentVersion: '0.1.22',
          platform: 'win32',
          arch: 'x64',
          isPackaged: true,
          execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe',
          downloadsDir,
          fetchImpl: winFetch,
          openPath: async () => '',
          showItemInFolder: () => {},
          openExternal: async () => {},
          quitApp: () => {
            quitCount += 1;
          },
          spawnImpl: ((file: string, args: readonly string[]) => {
            spawned.push({ file, args });
            return { unref() {} } as unknown as ReturnType<typeof import('node:child_process').spawn>;
          }) as unknown as typeof import('node:child_process').spawn,
        },
      );

      const expectedPath = join(downloadsDir, 'Sessionport-0.1.23-win-x64-setup.exe');
      assert.equal(outcome.mode, 'opened-installer');
      assert.equal(outcome.verifiedSha256, true);
      assert.equal(outcome.assetName, 'Sessionport-0.1.23-win-x64-setup.exe');
      assert.equal(outcome.path, expectedPath);
      assert.equal(existsSync(expectedPath), true);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]?.file, expectedPath);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(quitCount, 1);

      // Windows release without SHA256SUMS.txt MUST be rejected without spawning installer (C-2)
      const relNoSums = makeRelease('v0.1.25', {
        assets: makeRelease('v0.1.25').assets.filter((a) => a.name !== 'SHA256SUMS.txt'),
      });
      await checkForUpdates('stable', {
        currentVersion: '0.1.22',
        platform: 'win32',
        arch: 'x64',
        isPackaged: true,
        execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe',
        fetchImpl: async () => bytesResponse(JSON.stringify([relNoSums]), 200),
      });

      const unverifiedSpawned: string[] = [];
      await assert.rejects(
        () =>
          downloadAndInstallUpdate(
            { tag: 'v0.1.25' },
            {
              currentVersion: '0.1.22',
              platform: 'win32',
              arch: 'x64',
              isPackaged: true,
              execPath: 'C:\\Program Files\\Sessionport\\Sessionport.exe',
              downloadsDir,
              fetchImpl: winFetch,
              openPath: async () => '',
              showItemInFolder: () => {},
              openExternal: async () => {},
              quitApp: () => {},
              spawnImpl: ((file: string) => {
                unverifiedSpawned.push(file);
                return { unref() {} } as unknown as ReturnType<typeof import('node:child_process').spawn>;
              }) as unknown as typeof import('node:child_process').spawn,
            },
          ),
        (err: unknown) => (err as { code?: string }).code === 'updater.missingChecksum',
      );
      assert.equal(unverifiedSpawned.length, 0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('updatePreferences helpers', () => {
  it('defaults autoCheck to false and honors smoke mode & 12h interval', () => {
    assert.deepEqual(DEFAULT_UPDATE_PREFS, { channel: 'stable', autoCheck: false });
    assert.deepEqual(parseStoredUpdatePrefs(null), DEFAULT_UPDATE_PREFS);
    assert.deepEqual(parseStoredUpdatePrefs('{bad json'), DEFAULT_UPDATE_PREFS);
    assert.deepEqual(
      parseStoredUpdatePrefs(JSON.stringify({ channel: 'beta', autoCheck: true, lastCheckedAt: 1000 })),
      { channel: 'beta', autoCheck: true, lastCheckedAt: 1000 },
    );
    assert.deepEqual(
      parseStoredUpdatePrefs(JSON.stringify({ channel: 'canary', autoCheck: 'yes', lastCheckedAt: -1 })),
      DEFAULT_UPDATE_PREFS,
    );

    assert.equal(shouldAutoCheckUpdate(DEFAULT_UPDATE_PREFS), false);
    assert.equal(shouldAutoCheckUpdate({ channel: 'stable', autoCheck: true }, { isSmoke: true }), false);
    assert.equal(shouldAutoCheckUpdate({ channel: 'stable', autoCheck: true }, { now: 10_000 }), true);
    assert.equal(
      shouldAutoCheckUpdate(
        { channel: 'stable', autoCheck: true, lastCheckedAt: 10_000 },
        { now: 10_000 + AUTO_CHECK_INTERVAL_MS - 1 },
      ),
      false,
    );
    assert.equal(
      shouldAutoCheckUpdate(
        { channel: 'stable', autoCheck: true, lastCheckedAt: 10_000 },
        { now: 10_000 + AUTO_CHECK_INTERVAL_MS },
      ),
      true,
    );
  });
});
