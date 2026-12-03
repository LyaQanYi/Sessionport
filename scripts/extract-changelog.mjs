#!/usr/bin/env node
/**
 * Extract bilingual (Simplified Chinese + English) release notes for a tag
 * from CHANGELOG.zh-CN.md and CHANGELOG.md, and append a Full Changelog compare link.
 * Usage: node scripts/extract-changelog.mjs <tag> [--repo owner/name] [--out file.md]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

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
    const out = execFileSync('git', ['tag', '--list', 'v*', '--sort=-v:refname'], {
      encoding: 'utf8',
    });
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

function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: 'LyaQanYi/Sessionport' },
      out: { type: 'string' },
    },
  });

  const tag = parsed.positionals[0]?.trim();
  if (!tag) {
    process.stderr.write('Usage: node scripts/extract-changelog.mjs <tag> [--repo owner/name] [--out file.md]\n');
    process.exit(1);
  }

  const repo = (parsed.values.repo ?? 'LyaQanYi/Sessionport').trim() || 'LyaQanYi/Sessionport';
  const version = tag.startsWith('v') ? tag.slice(1) : tag;

  const zhSection = readSection(resolve(process.cwd(), 'CHANGELOG.zh-CN.md'), version);
  const enSection = readSection(resolve(process.cwd(), 'CHANGELOG.md'), version);

  if (!zhSection) {
    process.stderr.write(`Warning: CHANGELOG.zh-CN.md has no section for version ${version}.\n`);
  }
  if (!enSection) {
    process.stderr.write(`Warning: CHANGELOG.md has no section for version ${version}.\n`);
  }

  const prevTag = resolvePreviousTag(tag);
  const compareUrl = prevTag
    ? `https://github.com/${repo}/compare/${prevTag}...${tag}`
    : `https://github.com/${repo}/commits/${tag}`;

  const blocks = [];
  if (zhSection && enSection) {
    blocks.push(`## 简体中文\n\n${zhSection}`);
    blocks.push(`## English\n\n${enSection}`);
  } else if (zhSection) {
    blocks.push(`## 简体中文\n\n${zhSection}`);
  } else if (enSection) {
    blocks.push(`## English\n\n${enSection}`);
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
