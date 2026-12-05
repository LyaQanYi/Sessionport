/**
 * Claude Code 会话列表（只读元数据，不解析对话全文）。
 *
 * 数据源：<CLAUDE_CONFIG_DIR>/projects/<slug>/<uuid>.jsonl（默认 ~/.claude）
 * - 每个会话一个 JSONL，行内自带会话级元数据：
 *   custom-title（用户命名）/ ai-title / summary / agent-name / cwd / timestamp；
 *   没有标题行时取首条真实 user 文本
 * - 为了轻量，只读文件头 256KB（找标题/元数据）+ 文件尾 64KB（补重命名后追加的标题）
 * - updatedAt 用文件 mtime（追加写，mtime 才是最后一次活动时间）
 * - 整段对话不解析；坏行只跳过；只有元数据、没有对话行的文件跳过
 *
 * 容错：projects 目录不存在返回 []；单个文件读失败/没有合法行只跳过该文件。
 */
import { existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { finalizeSessionList, isAbsolutePath } from '@sessionport/core';
import type { ListSessionsOptions, SessionSummary } from '@sessionport/core';

import { claudeConfigDir, projectsDir } from './paths.ts';
import { defaultClaudeDesktopDirs, isClaudeDesktopEntrypoint, scanClaudeDesktopCodeMetadata } from './desktop.ts';

/** 会话文件头的元数据通常出现在前几十行；256KB 足够覆盖 attachment 很多的长会话 */
const HEAD_BYTES = 256 * 1024;
/** 重命名标题可能追加在文件尾部，补扫一段 */
const TAIL_BYTES = 64 * 1024;

export interface ClaudeInspectedSummary {
  summary: SessionSummary;
  entrypoint?: string;
  customTitle?: string;
  aiTitle?: string;
  summaryTitle?: string;
}

export interface ReadClaudeFileSummaryOptions {
  agent?: 'claude-code' | 'claude-desktop';
  resumeHint?: string;
}

export async function listClaudeSessions(options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
  const configDir = claudeConfigDir(options.home);
  const root = projectsDir(configDir);
  // 仅在扫描本机默认目录时联动默认 Claude Desktop 元数据目录做去重；传入显式 home 时保持测试完全隔离
  const desktopClaimedIds =
    options.home === undefined
      ? new Set(scanClaudeDesktopCodeMetadata(defaultClaudeDesktopDirs()).keys())
      : new Set<string>();
  const summaries: SessionSummary[] = [];

  for (const project of await readdirSafe(root)) {
    if (!project.isDirectory()) continue;
    const projectPath = join(root, project.name);
    for (const file of await readdirSafe(projectPath)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const filePath = join(projectPath, file.name);
      const inspected = await readClaudeFileSummary(filePath, project.name);
      if (inspected === undefined) continue;
      if (isClaudeDesktopEntrypoint(inspected.entrypoint) || desktopClaimedIds.has(inspected.summary.sessionId)) {
        continue;
      }
      summaries.push(inspected.summary);
    }
  }
  return finalizeSessionList(summaries, options.limit);
}

interface ClaudeHeadMeta {
  customTitle?: string;
  aiTitle?: string;
  summary?: string;
  agentName?: string;
  entrypoint?: string;
  cwd?: string;
  firstTimestamp?: string;
  firstUserText?: string;
  /** 见过有内容的 user/assistant 行才算有对话；只有元数据行的文件不展示 */
  hasConversation?: boolean;
}

export async function readClaudeFileSummary(
  filePath: string,
  slug: string,
  options: ReadClaudeFileSummaryOptions = {},
): Promise<ClaudeInspectedSummary | undefined> {
  const info = await stat(filePath).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  const sessionId = basename(filePath).replace(/\.jsonl$/u, '');

  const head = await readRange(filePath, 0, Math.min(info.size, HEAD_BYTES)).catch(() => undefined);
  if (head === undefined) return undefined;
  const headLines = parseJsonLines(head);
  if (headLines.length === 0) return undefined; // 不是 transcript（或全坏），跳过

  const headMeta = extractHeadMeta(headLines);
  // 超大文件的对话行可能被 HEAD_BYTES 截掉；尾部也用于判断「空会话」
  let tailMeta: ClaudeHeadMeta | undefined;
  if (info.size > HEAD_BYTES) {
    const tailStart = Math.max(0, info.size - TAIL_BYTES);
    const tail = await readRange(filePath, tailStart, TAIL_BYTES).catch(() => '');
    if (tail.length > 0) tailMeta = extractHeadMeta(parseJsonLines(tail));
  }

  if (headMeta.hasConversation !== true && tailMeta?.hasConversation !== true) return undefined;
  const agent = options.agent ?? 'claude-code';
  const summary: SessionSummary = {
    agent,
    sessionId,
    nativePath: filePath,
  };
  const resumeHint = options.resumeHint ?? (agent === 'claude-code' ? 'claude --resume ' + sessionId : undefined);
  if (resumeHint !== undefined) summary.resumeHint = resumeHint;

  // 重命名后的 custom-title / ai-title / summary 追加在尾部，尾优先
  const customTitle = tailMeta?.customTitle ?? headMeta.customTitle;
  const aiTitle = tailMeta?.aiTitle ?? headMeta.aiTitle;
  const summaryTitle = tailMeta?.summary ?? headMeta.summary;
  const title =
    customTitle ??
    aiTitle ??
    summaryTitle ??
    tailMeta?.agentName ?? headMeta.agentName ??
    headMeta.firstUserText ?? tailMeta?.firstUserText;
  if (title !== undefined) summary.title = title;
  const cwd = headMeta.cwd ?? tailMeta?.cwd ?? cwdFromSlug(slug);
  if (cwd !== undefined) summary.cwd = cwd;
  const createdAt = headMeta.firstTimestamp;
  if (createdAt !== undefined) summary.createdAt = createdAt;
  summary.updatedAt = info.mtime.toISOString();

  const entrypoint = headMeta.entrypoint ?? tailMeta?.entrypoint;
  return {
    summary,
    ...(entrypoint !== undefined ? { entrypoint } : {}),
    ...(customTitle !== undefined ? { customTitle } : {}),
    ...(aiTitle !== undefined ? { aiTitle } : {}),
    ...(summaryTitle !== undefined ? { summaryTitle } : {}),
  };
}

function extractHeadMeta(lines: Array<Record<string, unknown>>): ClaudeHeadMeta {
  const meta: ClaudeHeadMeta = {};
  for (const line of lines) {
    const type = typeof line.type === 'string' ? line.type : '';
    if ((type === 'user' || type === 'assistant') && line.isSidechain !== true && messageHasContent(line)) meta.hasConversation = true;
    if (type === 'custom-title') {
      const title = textOf(line.customTitle);
      if (title !== undefined) meta.customTitle = title;
    } else if (type === 'ai-title') {
      const title = textOf(line.aiTitle);
      if (title !== undefined) meta.aiTitle = title;
    } else if (type === 'summary') {
      const summary = textOf(line.summary);
      if (summary !== undefined) meta.summary = summary;
    } else if (type === 'agent-name') {
      const name = textOf(line.agentName);
      if (name !== undefined) meta.agentName = name;
    }
    const entrypoint = textOf(line.entrypoint);
    if (entrypoint !== undefined && meta.entrypoint === undefined) meta.entrypoint = entrypoint;
    const cwd = textOf(line.cwd);
    if (cwd !== undefined && isAbsolutePath(cwd) && meta.cwd === undefined) meta.cwd = cwd;
    // createdAt 取最早 timestamp；updatedAt 统一用 mtime
    if (meta.firstTimestamp === undefined) meta.firstTimestamp = normalizeIso(line.timestamp);
    if (type === 'user' && meta.firstUserText === undefined) {
      const text = firstUserText(line);
      if (text !== undefined) meta.firstUserText = text;
    }
  }
  return meta;
}

/** user/assistant 行必须有内容才算“有对话” */
function messageHasContent(line: Record<string, unknown>): boolean {
  const message = line.message;
  if (message === null || typeof message !== 'object') return false;
  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (Array.isArray(content)) return content.length > 0;
  return false;
}

/** 首条“真实”用户消息（跳过 sidechain / meta / 工具结果回灌 / 注入指令） */
function firstUserText(line: Record<string, unknown>): string | undefined {
  if (line.isSidechain === true || line.isMeta === true || line.isCompactSummary === true) return undefined;
  if (line.toolUseResult !== undefined) return undefined;
  const message = line.message;
  if (message === null || typeof message !== 'object') return undefined;
  const record = message as Record<string, unknown>;
  if (record.role !== 'user') return undefined;
  const content = record.content;
  const texts: string[] = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue;
      const blockRecord = block as Record<string, unknown>;
      if (blockRecord.type === 'tool_result') return undefined;
      if (blockRecord.type === 'text' && typeof blockRecord.text === 'string') {
        const trimmed = blockRecord.text.trim();
        if (trimmed.length === 0 || trimmed.startsWith('<') || trimmed.startsWith('[Request interrupted')) continue;
        texts.push(trimmed);
      }
    }
  }
  const joined = texts.join('\n').replace(/\s+/gu, ' ').trim();
  if (joined.length === 0) return undefined;
  // <system-reminder> / <local-command-caveat> / [Request interrupted by user] 不是对话主题
  if (joined.startsWith('<') || joined.startsWith('[Request interrupted')) return undefined;
  return clip(joined, 100);
}

/**
 * slug 反解 cwd：-Users-me-Documents-Coding -> /Users/me/Documents/Coding；
 * Windows 下 C--Users-me-Documents-Coding -> C:\Users\me\Documents\Coding。
 * 目录名里的 '-' 会被误拆，所以只在反解结果真实存在时才采用。
 */
function cwdFromSlug(slug: string): string | undefined {
  const driveMatch = /^([a-zA-Z])--(.+)$/u.exec(slug);
  if (driveMatch) {
    const decoded = driveMatch[1]!.toUpperCase() + ':\\' + driveMatch[2]!.split('-').join('\\');
    return existsSync(decoded) ? decoded : undefined;
  }
  if (!slug.startsWith('-')) return undefined;
  const decoded = '/' + slug.slice(1).split('-').join('/');
  return existsSync(decoded) ? decoded : undefined;
}

async function readRange(filePath: string, start: number, length: number): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** 宽松 JSONL 解析：坏行跳过（head/tail 截断导致的半行也会自然失败） */
function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) out.push(value as Record<string, unknown>);
    } catch {
      // 坏行/截断行跳过
    }
  }
  return out;
}

async function readdirSafe(dir: string): Promise<Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}
