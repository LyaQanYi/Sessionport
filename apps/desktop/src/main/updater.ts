/**
 * GitHub Releases 自更新服务（主进程运行，不直接 import electron 以方便 Node 单测）。
 *
 * 设计要点：
 * - macOS 无 Developer ID 公证证书时（ad-hoc 签名），不能依赖 Squirrel.Mac / electron-updater；
 *   改为直连 GitHub Releases API 检查版本，下载资产并在本地校验 SHA256SUMS.txt 与 codesign 后替换 .app 重启，
 *   或在开发态/只读卷/缺失校验文件时优雅降级到下载并打开 .dmg / NSIS 安装包。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, createWriteStream, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { AppError } from './errors.ts';

const execFileAsync = promisify(execFile);

export const GITHUB_REPO = 'LyaQanYi/Sessionport';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=20`;

const TRUSTED_CDN_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const MAX_REDIRECTS = 6;
const REQUEST_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export type UpdateChannel = 'stable' | 'beta';
export type UpdateInstallStrategy = 'mac-zip-replace' | 'mac-dmg' | 'win-nsis' | 'manual';
export type UpdateProgressPhase = 'fetching' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'launching';

export interface UpdateAssetInfo {
  name: string;
  url: string;
  size: number;
}

export interface UpdateProgressEvent {
  phase: UpdateProgressPhase;
  receivedBytes?: number;
  totalBytes?: number;
  percent?: number;
  assetName?: string;
}

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface GitHubReleaseRecord {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  prerelease: boolean;
  draft: boolean;
  html_url: string;
  published_at?: string | null;
  assets: GitHubReleaseAsset[];
}

export type SelfInstallDisableReason =
  | 'unpackaged'
  | 'unsupported-platform'
  | 'readonly-volume'
  | 'app-translocation'
  | 'bundle-not-found'
  | 'unwritable-destination'
  | 'missing-checksum';

export interface SelfInstallCapability {
  supported: boolean;
  reason?: SelfInstallDisableReason;
  appBundlePath?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  channel: UpdateChannel;
  updateAvailable: boolean;
  latestVersion: string;
  latestTag: string;
  prerelease: boolean;
  publishedAt?: string;
  releaseUrl: string;
  releaseNotes?: string;
  releaseNotesZh?: string;
  releaseNotesEn?: string;
  strategy: UpdateInstallStrategy;
  canSelfInstall: boolean;
  selfInstallReason?: SelfInstallDisableReason;
  primaryAsset?: UpdateAssetInfo;
  fallbackAsset?: UpdateAssetInfo;
  checksumAsset?: UpdateAssetInfo;
  checkedAt: string;
}

export interface UpdateInstallRequest {
  tag?: string;
  version?: string;
}

export interface UpdateInstallResult {
  mode: 'replaced-and-relaunching' | 'opened-installer' | 'opened-release-page';
  assetName?: string;
  verifiedSha256: boolean;
  verifiedCodesign?: boolean;
  fallbackReason?: string;
  path?: string;
}

export interface CheckUpdatesDeps {
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isPackaged?: boolean;
  execPath?: string;
  locale?: 'zh-CN' | 'en-US';
  fetchImpl?: typeof fetch;
}

export interface InstallUpdateDeps {
  currentVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  execPath: string;
  downloadsDir: string;
  pid?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (event: UpdateProgressEvent) => void;
  openPath: (targetPath: string) => Promise<string>;
  showItemInFolder: (targetPath: string) => void;
  openExternal: (url: string) => Promise<void>;
  quitApp: () => void;
  execFileImpl?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
  spawnImpl?: typeof spawn;
  checkWritableDir?: (dirPath: string, bundlePath: string) => Promise<boolean>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('+', 1)[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? '0', 10);
  const minor = Number.parseInt(match[2] ?? '0', 10);
  const patch = Number.parseInt(match[3] ?? '0', 10);
  const pre = match[4] ? match[4].split('.').filter(Boolean) : [];
  return { major, minor, patch, pre };
}

/**
 * 遵循 SemVer 2.0.0：a > b 返回 1，a < b 返回 -1，相等（含非法降级比较兜底）返回 0。
 * 正式版高于同版本号的任何预发布版本（如 0.1.23 > 0.1.23-beta.1）。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const av = Number.parseInt(ai, 10);
      const bv = Number.parseInt(bi, 10);
      if (av !== bv) return av > bv ? 1 : -1;
      continue;
    }
    // SemVer 2.0.0：数字标识低于字母数字标识
    if (aNum !== bNum) return aNum ? -1 : 1;
    if (ai !== bi) return ai > bi ? 1 : -1;
  }
  return 0;
}

/** 验证 GitHub Release 页面 / 仓库链接，防止打开非预期域名或协议 */
export function isTrustedReleasePageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    if (parsed.hostname.toLowerCase() !== 'github.com') return false;
    return /^\/LyaQanYi\/Sessionport(?:\/releases(?:\/.*)?)?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** 验证更新资产初始下载 URL，仅放行本仓库官方 GitHub Release 资产地址（不直接信任任意第三方 CDN URL） */
export function isTrustedDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com') {
      return /^\/LyaQanYi\/Sessionport\/releases\/download\/.+/i.test(parsed.pathname);
    }
    if (host === 'api.github.com') {
      return /^\/repos\/LyaQanYi\/Sessionport\/releases\/assets\/\d+$/i.test(parsed.pathname);
    }
    return false;
  } catch {
    return false;
  }
}

/** 验证官方 Release 下载触发的 30x 重定向目标，允许跳转至 GitHub 官方资产 CDN 域名 */
export function isTrustedRedirectUrl(rawUrl: string): boolean {
  if (isTrustedDownloadUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_CDN_HOSTS.has(host)) {
      return parsed.pathname.length > 1;
    }
    return false;
  } catch {
    return false;
  }
}

/** 解析 GNU sha256sum / shasum -a 256 输出文本为 filename -> lowercase sha256 */
export function parseSha256Sums(text: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const fileName = basename(match[2].replace(/^\.\//, ''));
    if (fileName) result.set(fileName, digest);
  }
  return result;
}

/** 按渠道选择最新版本 Release；stable 过滤 prerelease 与含预发布后缀的 tag，beta 包含两者 */
export function selectReleaseForChannel(
  releases: readonly GitHubReleaseRecord[],
  channel: UpdateChannel,
): GitHubReleaseRecord | null {
  let best: GitHubReleaseRecord | null = null;
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const semver = parseSemver(rel.tag_name);
    if (!semver) continue;
    if (channel === 'stable' && (rel.prerelease || semver.pre.length > 0)) continue;
    if (!best || compareSemver(rel.tag_name, best.tag_name) > 0) {
      best = rel;
    }
  }
  return best;
}

function toAssetInfo(asset: GitHubReleaseAsset | undefined): UpdateAssetInfo | undefined {
  if (!asset || !asset.name || !isTrustedDownloadUrl(asset.browser_download_url)) return undefined;
  return {
    name: asset.name,
    url: asset.browser_download_url,
    size: typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : 0,
  };
}

/** 根据平台和架构选出更新主资产、降级安装包及 SHA256SUMS.txt */
export function selectUpdateAssets(
  assets: readonly GitHubReleaseAsset[],
  platform: NodeJS.Platform,
  arch: string,
): {
  strategy: UpdateInstallStrategy;
  primaryAsset?: UpdateAssetInfo;
  fallbackAsset?: UpdateAssetInfo;
  checksumAsset?: UpdateAssetInfo;
} {
  const valid = assets.filter((a) => Boolean(a?.name) && isTrustedDownloadUrl(a.browser_download_url));
  const checksumAsset = toAssetInfo(valid.find((a) => a.name === 'SHA256SUMS.txt'));

  if (platform === 'darwin') {
    const zips = valid.filter((a) => a.name.toLowerCase().endsWith('.zip'));
    const dmgs = valid.filter((a) => a.name.toLowerCase().endsWith('.dmg'));

    let zip: GitHubReleaseAsset | undefined;
    let dmg: GitHubReleaseAsset | undefined;

    if (arch === 'arm64') {
      zip = zips.find((a) => a.name.includes('-arm64'));
      dmg = dmgs.find((a) => a.name.includes('-arm64'));
    } else if (arch === 'x64') {
      // electron-builder mac x64 zip 默认命名为 Sessionport-<ver>-mac.zip（不带 -x64），dmg 为 -x64.dmg
      zip =
        zips.find((a) => a.name.includes('-x64')) ??
        zips.find((a) => a.name.endsWith('-mac.zip') && !a.name.includes('arm64')) ??
        zips.find((a) => !a.name.includes('arm64'));
      dmg = dmgs.find((a) => a.name.includes('-x64')) ?? dmgs.find((a) => !a.name.includes('arm64'));
    }

    const zipInfo = toAssetInfo(zip);
    const dmgInfo = toAssetInfo(dmg);
    if (zipInfo) {
      return {
        strategy: 'mac-zip-replace',
        primaryAsset: zipInfo,
        fallbackAsset: dmgInfo,
        checksumAsset,
      };
    }
    if (dmgInfo) {
      return {
        strategy: 'mac-dmg',
        primaryAsset: dmgInfo,
        checksumAsset,
      };
    }
    return { strategy: 'manual', checksumAsset };
  }

  if (platform === 'win32') {
    const exes = valid.filter(
      (a) => a.name.toLowerCase().endsWith('.exe') && !a.name.toLowerCase().endsWith('.blockmap'),
    );
    const exe =
      (arch === 'arm64' ? exes.find((a) => a.name.includes('-arm64')) : undefined) ??
      exes.find((a) => a.name.includes(`-win-${arch}`)) ??
      exes.find((a) => a.name.includes('-win-x64')) ??
      exes[0];
    const exeInfo = toAssetInfo(exe);
    if (exeInfo) {
      return {
        strategy: 'win-nsis',
        primaryAsset: exeInfo,
        checksumAsset,
      };
    }
    return { strategy: 'manual', checksumAsset };
  }

  return { strategy: 'manual', checksumAsset };
}

/** 判断当前进程是否满足 macOS 原地 .app 替换重启条件 */
export function evaluateSelfInstallCapability(input: {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  execPath: string;
}): SelfInstallCapability {
  if (!input.isPackaged) {
    return { supported: false, reason: 'unpackaged' };
  }
  if (input.platform !== 'darwin') {
    return { supported: false, reason: 'unsupported-platform' };
  }
  const normalized = input.execPath.replaceAll('\\', '/');
  if (normalized.includes('/AppTranslocation/')) {
    return { supported: false, reason: 'app-translocation' };
  }
  if (normalized.startsWith('/Volumes/')) {
    return { supported: false, reason: 'readonly-volume' };
  }
  const match = /^(.*\.app)(?:\/Contents\/|$)/.exec(normalized);
  if (!match?.[1]) {
    return { supported: false, reason: 'bundle-not-found' };
  }
  return { supported: true, appBundlePath: input.execPath.slice(0, match[1].length) };
}

function cleanLocaleNoteBlock(rawSection: string): string | undefined {
  let cleaned = rawSection.trim();
  // 去掉 extract-changelog.mjs 附带的首次打开说明和对比链接尾注，保留版本变更正文
  cleaned = cleaned.replace(/\n---\s*\n\*\*Full Changelog\*\*:[\s\S]*$/u, '').trim();
  cleaned = cleaned.replace(/\*\*Full Changelog\*\*:[\s\S]*$/u, '').trim();
  cleaned = cleaned.replace(/\n###\s+(?:桌面端首次打开说明|Desktop First-Launch Notes)[\s\S]*$/u, '').trim();
  cleaned = cleaned.replace(/\n---\s*$/u, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function extractBilingualReleaseNotes(body: string | null | undefined): {
  zh?: string;
  en?: string;
  raw?: string;
} {
  if (!body) return {};
  const trimmed = body.trim();
  if (!trimmed) return {};

  const zhMatch = /^##\s+简体中文\s*\n([\s\S]*?)(?=^##\s+English\b|$)/mu.exec(trimmed);
  const enMatch = /^##\s+English\s*\n([\s\S]*?)(?=^##\s+简体中文\b|$)/mu.exec(trimmed);

  const zh = zhMatch?.[1] ? cleanLocaleNoteBlock(zhMatch[1]) : undefined;
  const en = enMatch?.[1] ? cleanLocaleNoteBlock(enMatch[1]) : undefined;
  if (zh || en) {
    return { zh, en, raw: trimmed };
  }
  return { raw: cleanLocaleNoteBlock(trimmed) ?? trimmed };
}

/** 按界面语言提取干净的更新说明正文 */
export function extractReleaseNotesForLocale(
  body: string | null | undefined,
  locale: 'zh-CN' | 'en-US',
): string | undefined {
  const { zh, en, raw } = extractBilingualReleaseNotes(body);
  if (locale === 'zh-CN') return zh ?? en ?? raw;
  return en ?? zh ?? raw;
}

function safeReleaseUrl(rawUrl: string | undefined | null): string {
  if (rawUrl && isTrustedReleasePageUrl(rawUrl)) return rawUrl;
  return GITHUB_RELEASES_URL;
}

function stripLeadingV(tag: string): string {
  return tag.trim().replace(/^[vV]/, '');
}

interface CachedVerifiedRelease {
  tag: string;
  version: string;
  releaseUrl: string;
  assets: GitHubReleaseAsset[];
  checkedAt: string;
}

const verifiedReleaseCache = new Map<string, CachedVerifiedRelease>();
let latestVerifiedTag: string | undefined;

/** 清空主进程已验证 Release 缓存（测试隔离用） */
export function clearVerifiedReleaseCache(): void {
  verifiedReleaseCache.clear();
  latestVerifiedTag = undefined;
}

function resolveCachedRelease(request: UpdateInstallRequest): CachedVerifiedRelease {
  const candidates: string[] = [];
  if (request.tag) {
    candidates.push(request.tag.trim());
    const stripped = stripLeadingV(request.tag);
    candidates.push(`v${stripped}`);
  }
  if (request.version) {
    const stripped = stripLeadingV(request.version);
    candidates.push(`v${stripped}`);
    candidates.push(stripped);
  }
  if (candidates.length === 0 && latestVerifiedTag) {
    candidates.push(latestVerifiedTag);
  }

  for (const key of candidates) {
    const found = verifiedReleaseCache.get(key);
    if (found) return found;
  }
  if (request.version) {
    const wanted = stripLeadingV(request.version);
    for (const entry of verifiedReleaseCache.values()) {
      if (entry.version === wanted) return entry;
    }
  }
  throw new AppError('updater.releaseNotChecked', '未找到已校验的更新版本，请先重新检查更新');
}

async function fetchWithTrustedRedirects(
  url: string,
  options: { fetchImpl?: typeof fetch; headers?: Record<string, string>; timeoutMs?: number; assetName?: string } = {},
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? fetch;
  const assetName = options.assetName ?? 'asset';
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const trusted = hop === 0 ? isTrustedDownloadUrl(currentUrl) : isTrustedRedirectUrl(currentUrl);
    if (!trusted) {
      throw new AppError('updater.untrustedUrl', '拒绝访问非受信下载域名: ' + currentUrl, { url: currentUrl });
    }
    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
        headers: options.headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new AppError('updater.networkError', '网络请求失败: ' + (err instanceof Error ? err.message : String(err)), {
        message: err instanceof Error ? err.message : String(err),
      });
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new AppError('updater.downloadFailed', `重定向缺少目标地址 (${response.status})`, {
          assetName,
          status: response.status,
        });
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return response;
  }

  throw new AppError('updater.downloadFailed', '下载重定向次数过多', { assetName, status: 310 });
}

/** 请求 GitHub Releases API 并解析当前渠道最新版本信息 */
export async function checkForUpdates(
  channel: UpdateChannel,
  deps: CheckUpdatesDeps,
): Promise<UpdateCheckResult> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const locale = deps.locale ?? 'zh-CN';
  const checkedAt = new Date().toISOString();

  let response: Response;
  try {
    response = await fetchFn(GITHUB_RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Sessionport-Desktop/${deps.currentVersion}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new AppError('updater.networkError', '无法连接 GitHub Releases: ' + (err instanceof Error ? err.message : String(err)), {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  if (response.status === 403 || response.status === 429) {
    throw new AppError('updater.rateLimited', 'GitHub API 请求频率受限，请稍后再试或直接打开发布页');
  }
  if (!response.ok) {
    throw new AppError('updater.checkFailed', `检查更新失败（HTTP ${response.status}）`, { status: response.status });
  }

  let rawReleases: unknown;
  try {
    rawReleases = await response.json();
  } catch {
    throw new AppError('updater.checkFailed', 'GitHub Releases 返回了无效 JSON', { status: 'invalid-json' });
  }
  if (!Array.isArray(rawReleases)) {
    throw new AppError('updater.checkFailed', 'GitHub Releases 返回结构异常', { status: 'invalid-schema' });
  }

  const release = selectReleaseForChannel(rawReleases as GitHubReleaseRecord[], channel);
  const cap = evaluateSelfInstallCapability({
    isPackaged: deps.isPackaged ?? false,
    platform,
    execPath: deps.execPath ?? process.execPath,
  });

  if (!release) {
    return {
      currentVersion: deps.currentVersion,
      channel,
      updateAvailable: false,
      latestVersion: deps.currentVersion,
      latestTag: `v${stripLeadingV(deps.currentVersion)}`,
      prerelease: false,
      releaseUrl: GITHUB_RELEASES_URL,
      strategy: 'manual',
      canSelfInstall: false,
      selfInstallReason: cap.reason,
      checkedAt,
    };
  }

  const latestVersion = stripLeadingV(release.tag_name);
  const updateAvailable = compareSemver(latestVersion, deps.currentVersion) > 0;
  const trustedAssets = (release.assets ?? []).filter(
    (asset) => Boolean(asset?.name) && isTrustedDownloadUrl(asset.browser_download_url),
  );
  const assetSelection = selectUpdateAssets(trustedAssets, platform, arch);
  const notes = extractBilingualReleaseNotes(release.body);
  const hasChecksum = Boolean(assetSelection.checksumAsset);
  const canSelfInstall = cap.supported && assetSelection.strategy === 'mac-zip-replace' && hasChecksum;
  const selfInstallReason = !cap.supported
    ? cap.reason
    : assetSelection.strategy !== 'manual' && !hasChecksum
      ? 'missing-checksum'
      : undefined;

  const releaseUrl = safeReleaseUrl(release.html_url);
  verifiedReleaseCache.set(release.tag_name, {
    tag: release.tag_name,
    version: latestVersion,
    releaseUrl,
    assets: trustedAssets,
    checkedAt,
  });
  latestVerifiedTag = release.tag_name;

  return {
    currentVersion: deps.currentVersion,
    channel,
    updateAvailable,
    latestVersion,
    latestTag: release.tag_name,
    prerelease: Boolean(release.prerelease),
    publishedAt: release.published_at ?? undefined,
    releaseUrl,
    releaseNotes: extractReleaseNotesForLocale(release.body, locale),
    releaseNotesZh: notes.zh ?? notes.raw,
    releaseNotesEn: notes.en ?? notes.raw,
    strategy: assetSelection.strategy,
    canSelfInstall,
    selfInstallReason,
    primaryAsset: assetSelection.primaryAsset,
    fallbackAsset: assetSelection.fallbackAsset,
    checksumAsset: assetSelection.checksumAsset,
    checkedAt,
  };
}

const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;

/** 流式下载单个资产到 destPath；强制要求合法 SHA-256 期望值并在落盘前校验，失败即删 */
export async function downloadVerifiedAsset(
  asset: UpdateAssetInfo,
  destPath: string,
  options: {
    expectedSha256: string;
    fetchImpl?: typeof fetch;
    onProgress?: (event: UpdateProgressEvent) => void;
    userAgent?: string;
  },
): Promise<{ path: string; sha256: string; verified: true }> {
  if (!options.expectedSha256 || !SHA256_HEX_RE.test(options.expectedSha256)) {
    throw new AppError('updater.missingChecksum', `缺少 ${asset.name} 的 SHA-256 校验值，已拒绝下载安装`, {
      assetName: asset.name,
    });
  }

  const response = await fetchWithTrustedRedirects(asset.url, {
    fetchImpl: options.fetchImpl,
    assetName: asset.name,
    headers: {
      'User-Agent': options.userAgent ?? 'Sessionport-Desktop',
    },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });

  if (!response.ok || !response.body) {
    throw new AppError('updater.downloadFailed', `下载 ${asset.name} 失败（HTTP ${response.status}）`, {
      assetName: asset.name,
      status: response.status,
    });
  }

  const headerSize = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  const totalBytes = Number.isFinite(headerSize) && headerSize > 0 ? headerSize : asset.size > 0 ? asset.size : undefined;

  await mkdir(dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.part-${randomBytes(6).toString('hex')}`;
  const hash = createHash('sha256');
  const writer = createWriteStream(tempPath);

  let receivedBytes = 0;
  let lastProgressAt = 0;
  options.onProgress?.({
    phase: 'downloading',
    receivedBytes: 0,
    totalBytes,
    percent: totalBytes ? 0 : undefined,
    assetName: asset.name,
  });

  try {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      hash.update(value);
      receivedBytes += value.byteLength;

      await new Promise<void>((resolveWrite, rejectWrite) => {
        const ok = writer.write(value, (err) => {
          if (err) rejectWrite(err);
        });
        if (ok) resolveWrite();
        else writer.once('drain', resolveWrite);
      });

      const now = Date.now();
      if (now - lastProgressAt >= 120 || (totalBytes && receivedBytes >= totalBytes)) {
        lastProgressAt = now;
        options.onProgress?.({
          phase: 'downloading',
          receivedBytes,
          totalBytes,
          percent: totalBytes ? Math.min(100, Math.round((receivedBytes * 100) / totalBytes)) : undefined,
          assetName: asset.name,
        });
      }
    }

    await new Promise<void>((resolveEnd, rejectEnd) => {
      writer.end((err?: Error | null) => {
        if (err) rejectEnd(err);
        else resolveEnd();
      });
    });

    const digest = hash.digest('hex').toLowerCase();
    options.onProgress?.({ phase: 'verifying', assetName: asset.name });
    if (digest !== options.expectedSha256.toLowerCase()) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw new AppError('updater.checksumMismatch', `${asset.name} SHA-256 校验未通过，已终止安装`, {
        assetName: asset.name,
      });
    }

    await rename(tempPath, destPath);
    return {
      path: destPath,
      sha256: digest,
      verified: true,
    };
  } catch (err) {
    writer.destroy();
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function fetchChecksumsMap(
  checksumAsset: UpdateAssetInfo | undefined,
  deps: { fetchImpl?: typeof fetch; currentVersion: string },
): Promise<Map<string, string> | undefined> {
  if (!checksumAsset) return undefined;
  try {
    const response = await fetchWithTrustedRedirects(checksumAsset.url, {
      fetchImpl: deps.fetchImpl,
      headers: {
        'User-Agent': `Sessionport-Desktop/${deps.currentVersion}`,
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    const parsed = parseSha256Sums(text);
    return parsed.size > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function defaultCheckWritableBundle(parentDir: string, bundlePath: string): Promise<boolean> {
  try {
    await access(parentDir, fsConstants.W_OK);
    if (existsSync(bundlePath)) {
      await access(bundlePath, fsConstants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

// 传入参数 $1=pid, $2=extractedApp, $3=targetApp, $4=stageDir，不向 shell 字符串拼接任何路径
const MAC_SWAP_SCRIPT = [
  'pid="$1"',
  'src="$2"',
  'dst="$3"',
  'stage="$4"',
  'backup="$dst.backup-$$"',
  'exec >>"$stage/swap.log" 2>&1',
  'i=0',
  'while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 150 ]; do',
  '  sleep 0.2',
  '  i=$((i + 1))',
  'done',
  'if kill -0 "$pid" 2>/dev/null; then',
  '  exit 1',
  'fi',
  'rm -rf "$backup"',
  'if [ -e "$dst" ]; then',
  '  mv "$dst" "$backup" || exit 1',
  'fi',
  'if mv "$src" "$dst"; then',
  '  rm -rf "$backup" "$stage"',
  '  /usr/bin/open -n "$dst"',
  '  exit 0',
  'fi',
  'rm -rf "$dst"',
  'if [ -e "$backup" ]; then',
  '  mv "$backup" "$dst" || true',
  'fi',
  'exit 1',
].join('\n');

let activeInstallPromise: Promise<UpdateInstallResult> | null = null;

async function openFallbackReleasePage(
  releaseUrl: string,
  deps: Pick<InstallUpdateDeps, 'openExternal'>,
  fallbackReason: string,
): Promise<UpdateInstallResult> {
  const safeUrl = isTrustedReleasePageUrl(releaseUrl) ? releaseUrl : GITHUB_RELEASES_URL;
  await deps.openExternal(safeUrl);
  return {
    mode: 'opened-release-page',
    verifiedSha256: false,
    fallbackReason,
  };
}

async function downloadAndOpenDmg(
  dmgAsset: UpdateAssetInfo,
  checksumMap: Map<string, string> | undefined,
  deps: InstallUpdateDeps,
  fallbackReason?: string,
): Promise<UpdateInstallResult> {
  const expectedSha = checksumMap?.get(dmgAsset.name);
  if (!expectedSha) {
    throw new AppError('updater.missingChecksum', `缺少 ${dmgAsset.name} 的 SHA-256 校验值，已拒绝下载安装`, {
      assetName: dmgAsset.name,
    });
  }
  const destPath = join(deps.downloadsDir, basename(dmgAsset.name));
  const downloaded = await downloadVerifiedAsset(dmgAsset, destPath, {
    expectedSha256: expectedSha,
    fetchImpl: deps.fetchImpl,
    onProgress: deps.onProgress,
    userAgent: `Sessionport-Desktop/${deps.currentVersion}`,
  });

  deps.onProgress?.({ phase: 'launching', assetName: dmgAsset.name });
  const openError = await deps.openPath(downloaded.path);
  if (openError) {
    deps.showItemInFolder(downloaded.path);
  }
  return {
    mode: 'opened-installer',
    assetName: dmgAsset.name,
    verifiedSha256: downloaded.verified,
    fallbackReason,
    path: downloaded.path,
  };
}

async function runInstallUpdate(request: UpdateInstallRequest, deps: InstallUpdateDeps): Promise<UpdateInstallResult> {
  const cached = resolveCachedRelease(request);
  const selected = selectUpdateAssets(cached.assets, deps.platform, deps.arch);

  const execFn =
    deps.execFileImpl ??
    (async (file, args) => execFileAsync(file, [...args], { encoding: 'utf8' }));
  const spawnFn = deps.spawnImpl ?? spawn;
  const checkWritable = deps.checkWritableDir ?? defaultCheckWritableBundle;

  deps.onProgress?.({ phase: 'fetching', assetName: selected.checksumAsset?.name });
  const checksumMap = await fetchChecksumsMap(selected.checksumAsset, {
    fetchImpl: deps.fetchImpl,
    currentVersion: deps.currentVersion,
  });

  if (deps.platform === 'darwin') {
    const cap = evaluateSelfInstallCapability({
      isPackaged: deps.isPackaged,
      platform: deps.platform,
      execPath: deps.execPath,
    });

    const zipAsset = selected.primaryAsset?.name.toLowerCase().endsWith('.zip') ? selected.primaryAsset : undefined;
    const dmgAsset = selected.fallbackAsset?.name.toLowerCase().endsWith('.dmg')
      ? selected.fallbackAsset
      : selected.primaryAsset?.name.toLowerCase().endsWith('.dmg')
        ? selected.primaryAsset
        : undefined;

    if (!cap.supported || !cap.appBundlePath) {
      if (dmgAsset) {
        return downloadAndOpenDmg(dmgAsset, checksumMap, deps, cap.reason);
      }
      return openFallbackReleasePage(cached.releaseUrl, deps, cap.reason ?? 'unsupported-platform');
    }

    const zipExpectedSha = zipAsset ? checksumMap?.get(zipAsset.name) : undefined;
    if (!zipAsset || !zipExpectedSha) {
      const reason = !zipAsset ? 'missing-zip-asset' : 'missing-checksum';
      if (dmgAsset) {
        return downloadAndOpenDmg(dmgAsset, checksumMap, deps, reason);
      }
      if (!zipExpectedSha && zipAsset) {
        throw new AppError('updater.missingChecksum', `缺少 ${zipAsset.name} 的 SHA-256 校验值，已拒绝下载安装`, {
          assetName: zipAsset.name,
        });
      }
      return openFallbackReleasePage(cached.releaseUrl, deps, reason);
    }

    const writable = await checkWritable(dirname(cap.appBundlePath), cap.appBundlePath);
    if (!writable) {
      if (dmgAsset) {
        return downloadAndOpenDmg(dmgAsset, checksumMap, deps, 'unwritable-destination');
      }
      return openFallbackReleasePage(cached.releaseUrl, deps, 'unwritable-destination');
    }

    const stageDir = await mkdtemp(join(tmpdir(), 'sessionport-update-'));
    let handoffStarted = false;
    try {
      const zipPath = join(stageDir, basename(zipAsset.name));
      const extractDir = join(stageDir, 'extracted');

      await downloadVerifiedAsset(zipAsset, zipPath, {
        expectedSha256: zipExpectedSha,
        fetchImpl: deps.fetchImpl,
        onProgress: deps.onProgress,
        userAgent: `Sessionport-Desktop/${deps.currentVersion}`,
      });

      deps.onProgress?.({ phase: 'extracting', assetName: zipAsset.name });
      try {
        await execFn('/usr/bin/ditto', ['-x', '-k', zipPath, extractDir]);
      } catch (err) {
        throw new AppError(
          'updater.extractFailed',
          '解压更新包失败: ' + (err instanceof Error ? err.message : String(err)),
          { assetName: zipAsset.name },
        );
      }

      const entries = await readdir(extractDir);
      const targetName = basename(cap.appBundlePath);
      const appEntry =
        entries.find((e) => e === targetName) ?? entries.find((e) => e.endsWith('.app'));
      if (!appEntry) {
        throw new AppError('updater.extractFailed', '更新包中未找到 .app 应用目录', {
          assetName: zipAsset.name,
        });
      }
      const extractedApp = join(extractDir, appEntry);

      deps.onProgress?.({ phase: 'verifying', assetName: appEntry });
      try {
        await execFn('/usr/bin/codesign', ['--verify', '--deep', '--strict', extractedApp]);
      } catch {
        throw new AppError('updater.codesignFailed', '新版本应用签名完整性校验失败，已中止安装', {
          assetName: zipAsset.name,
        });
      }

      // 尽量移除隔离属性（若有），忽略原本无该属性导致的非零退出码
      try {
        await execFn('/usr/bin/xattr', ['-r', '-d', 'com.apple.quarantine', extractedApp]);
      } catch {
        // ignore
      }

      deps.onProgress?.({ phase: 'installing', assetName: appEntry });
      const child = spawnFn(
        '/bin/sh',
        ['-c', MAC_SWAP_SCRIPT, 'sessionport-updater', String(deps.pid ?? process.pid), extractedApp, cap.appBundlePath, stageDir],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      handoffStarted = true;

      deps.onProgress?.({ phase: 'launching', assetName: appEntry });
      // 等当前 IPC 响应刷回 renderer 后再退出，以便后台脚本顺利完成替换并启动新版本
      setTimeout(() => {
        deps.quitApp();
      }, 250);

      return {
        mode: 'replaced-and-relaunching',
        assetName: zipAsset.name,
        verifiedSha256: true,
        verifiedCodesign: true,
        path: cap.appBundlePath,
      };
    } finally {
      if (!handoffStarted) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  if (deps.platform === 'win32') {
    const exeAsset = selected.primaryAsset?.name.toLowerCase().endsWith('.exe') ? selected.primaryAsset : undefined;
    if (!exeAsset) {
      return openFallbackReleasePage(cached.releaseUrl, deps, 'missing-installer');
    }

    const expectedSha = checksumMap?.get(exeAsset.name);
    if (!expectedSha) {
      throw new AppError('updater.missingChecksum', `缺少 ${exeAsset.name} 的 SHA-256 校验值，已拒绝下载安装`, {
        assetName: exeAsset.name,
      });
    }
    const destPath = join(deps.downloadsDir, basename(exeAsset.name));
    const downloaded = await downloadVerifiedAsset(exeAsset, destPath, {
      expectedSha256: expectedSha,
      fetchImpl: deps.fetchImpl,
      onProgress: deps.onProgress,
      userAgent: `Sessionport-Desktop/${deps.currentVersion}`,
    });

    deps.onProgress?.({ phase: 'launching', assetName: exeAsset.name });
    const child = spawnFn(downloaded.path, [], { detached: true, stdio: 'ignore' });
    child.unref();

    setTimeout(() => {
      deps.quitApp();
    }, 250);

    return {
      mode: 'opened-installer',
      assetName: exeAsset.name,
      verifiedSha256: downloaded.verified,
      path: downloaded.path,
    };
  }

  return openFallbackReleasePage(cached.releaseUrl, deps, 'unsupported-platform');
}

/**
 * 执行更新下载与安装（防并发重入）。
 */
export async function downloadAndInstallUpdate(
  request: UpdateInstallRequest,
  deps: InstallUpdateDeps,
): Promise<UpdateInstallResult> {
  if (activeInstallPromise) {
    throw new AppError('updater.alreadyInstalling', '已有更新正在下载或安装中');
  }
  const run = runInstallUpdate(request, deps);
  activeInstallPromise = run;
  try {
    return await run;
  } finally {
    if (activeInstallPromise === run) activeInstallPromise = null;
  }
}
