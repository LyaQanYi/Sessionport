#!/usr/bin/env node
/**
 * Extract bilingual (Simplified Chinese + English) release notes for a tag
 * from CHANGELOG.zh-CN.md and CHANGELOG.md, and append a Full Changelog compare link.
 * Usage: node scripts/extract-changelog.mjs <tag> [--repo owner/name] [--out file.md] [--strict]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function extractChangelogSection(changelogText, version) {
  const lines = changelogText.split(/\r?\n/u);
  const startPattern = new RegExp('^## \\[' + escapeRegExp(version) + '\\](?:\\s|$)');
  const nextHeadingPattern = /^## \[/u;

  let inside = false;
  const body = [];
  for (const line of lines) {
    if (!inside) {
      if (startPattern.test(line)) inside = true;
      continue;
    }
    if (nextHeadingPattern.test(line)) break;
    body.push(line);
  }
  return inside ? body.join('\n').trim() : undefined;
}

function readSection(filePath, version) {
  if (!existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath, 'utf8');
  return extractChangelogSection(raw, version);
}

function resolvePreviousTag(tag) {
  try {
    const out = execFileSync(
      'git',
      ['-c', 'versionsort.suffix=-', 'tag', '--list', 'v*', '--sort=-v:refname'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      },
    );
    const tags = out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (tags.length === 0) return undefined;
    const idx = tags.indexOf(tag);
    if (idx >= 0) return tags[idx + 1];
    return tags[0];
  } catch {
    return undefined;
  }
}

const ZH_DESKTOP_NOTES = [
  '### 桌面端首次打开说明（ad-hoc 签名 / 未公证）',
  '',
  '- **macOS（`.dmg` / `.zip`）**：安装包已做深度 ad-hoc 签名（`codesign --sign -`），但**未经过 Apple 公证（Notarization）**。从 GitHub 下载后会带有 `com.apple.quarantine` 隔离标记，且 **macOS Sequoia（15+）已不再支持「右键 → 打开」直接绕过 Gatekeeper**。将 `Sessionport.app` 拖入 `/Applications` 后，请按以下任一方式放行：',
  '  - 在终端运行 `xattr -cr /Applications/Sessionport.app`（推荐，一键清除隔离标记）；',
  '  - 或弹窗拦截后打开「系统设置 → 隐私与安全性」，滑到底部点击「仍要打开」。',
  '- **Windows（`*-setup.exe`）**：未签名 NSIS 安装包。若弹出 Windows Defender SmartScreen 提示，请点击「更多信息 → 仍要运行」。',
].join('\n');

const EN_DESKTOP_NOTES = [
  '### Desktop First-Launch Notes (Ad-hoc Signed / Non-Notarized)',
  '',
  '- **macOS (`.dmg` / `.zip`)**: Builds are deep ad-hoc signed (`codesign --sign -`) so bundle integrity checks pass, but are **not Apple-notarized**. Downloads carry `com.apple.quarantine`, and **macOS Sequoia (15+) no longer bypasses Gatekeeper via right-click → Open**. After dragging `Sessionport.app` into `/Applications`, allow launch via either method:',
  '  - Run `xattr -cr /Applications/Sessionport.app` in Terminal (recommended);',
  '  - Or after the Gatekeeper prompt, open **System Settings → Privacy & Security** and click **Open Anyway**.',
  '- **Windows (`*-setup.exe`)**: Unsigned NSIS installer. If Windows Defender SmartScreen appears, click **More info → Run anyway**.',
].join('\n');

function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: 'LyaQanYi/Sessionport' },
      out: { type: 'string' },
      strict: { type: 'boolean', default: false },
    },
  });

  const tag = parsed.positionals[0]?.trim();
  if (!tag) {
    process.stderr.write(
      'Usage: node scripts/extract-changelog.mjs <tag> [--repo owner/name] [--out file.md] [--strict]\n',
    );
    process.exit(1);
  }

  const repo = (parsed.values.repo ?? 'LyaQanYi/Sessionport').trim() || 'LyaQanYi/Sessionport';
  const version = tag.startsWith('v') ? tag.slice(1) : tag;
  const strict = parsed.values.strict === true;

  const zhSection = readSection(join(REPO_ROOT, 'CHANGELOG.zh-CN.md'), version);
  const enSection = readSection(join(REPO_ROOT, 'CHANGELOG.md'), version);

  const missing = [];
  if (!zhSection) {
    missing.push('CHANGELOG.zh-CN.md');
    process.stderr.write(`${strict ? 'Error' : 'Warning'}: CHANGELOG.zh-CN.md has no section for version ${version}.\n`);
  }
  if (!enSection) {
    missing.push('CHANGELOG.md');
    process.stderr.write(`${strict ? 'Error' : 'Warning'}: CHANGELOG.md has no section for version ${version}.\n`);
  }
  if (strict && missing.length > 0) {
    process.stderr.write(
      `Error: --strict mode requires non-empty sections for version ${version} in both CHANGELOG.zh-CN.md and CHANGELOG.md (missing: ${missing.join(', ')}).\n`,
    );
    process.exit(1);
  }

  const prevTag = resolvePreviousTag(tag);
  const compareUrl = prevTag
    ? `https://github.com/${repo}/compare/${prevTag}...${tag}`
    : `https://github.com/${repo}/commits/${tag}`;

  const blocks = [];
  if (zhSection && enSection) {
    blocks.push(`## 简体中文\n\n${zhSection}\n\n${ZH_DESKTOP_NOTES}`);
    blocks.push(`## English\n\n${enSection}\n\n${EN_DESKTOP_NOTES}`);
  } else if (zhSection) {
    blocks.push(`## 简体中文\n\n${zhSection}\n\n${ZH_DESKTOP_NOTES}`);
  } else if (enSection) {
    blocks.push(`## English\n\n${enSection}\n\n${EN_DESKTOP_NOTES}`);
  }
  blocks.push(`**Full Changelog**: ${compareUrl}`);

  const output = blocks.join('\n\n---\n\n') + '\n';
  if (parsed.values.out) {
    writeFileSync(parsed.values.out, output, 'utf8');
  } else {
    process.stdout.write(output);
  }
}

main();
