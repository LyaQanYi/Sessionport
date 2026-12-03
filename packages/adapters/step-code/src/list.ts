/**
 * Step Code 会话列表（只读元数据，不解析对话全文）。
 *
 * 数据源：<agentDir>/sessions/--<safeCwd>--/<timestamp>_<id>.jsonl
 * 容错：sessions 目录不存在返回 []；损坏文件或无合法 v3 header 的文件跳过。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { finalizeSessionList } from '@sessionport/core';
import type { ListSessionsOptions, SessionSummary } from '@sessionport/core';

import {
  extractSessionIdFromFileName,
  isChildStepSession,
  isPlainObject,
  isStepHeader,
  normalizeIso,
  stepCodeAgentDir,
  stepCodeSessionsDir,
} from './wire.ts';

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 64 * 1024;

export async function listStepCodeSessions(options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
  const agentDir = stepCodeAgentDir(options.home);
  const sessionsRoot = stepCodeSessionsDir(agentDir);
  const includeChildren = options.includeChildren === true;
  const summaries: SessionSummary[] = [];

  for (const project of await readdirSafe(sessionsRoot)) {
    if (!project.isDirectory()) continue;
    const projectDir = join(sessionsRoot, project.name);
    for (const filePath of await collectJsonlInDir(projectDir, 2)) {
      const summary = await readStepCodeSummary(filePath, includeChildren);
      if (summary !== undefined) summaries.push(summary);
    }
  }
  return finalizeSessionList(summaries, options.limit);
}

async function readStepCodeSummary(filePath: string, includeChildren: boolean): Promise<SessionSummary | undefined> {
  const info = await stat(filePath).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;

  let headText: string;
  let tailText = '';
  if (info.size <= HEAD_BYTES + TAIL_BYTES) {
    headText = await readFile(filePath, 'utf8').catch(() => '');
  } else {
    headText = await readRange(filePath, 0, HEAD_BYTES).catch(() => '');
    tailText = await readRange(filePath, info.size - TAIL_BYTES, TAIL_BYTES).catch(() => '');
  }
  if (headText.length === 0) return undefined;

  const headRecords = parseJsonLines(headText);
  const header = headRecords.find((record) => isStepHeader(record));
  if (header === undefined) return undefined;

  const isChild = isChildStepSession(header);
  if (isChild && !includeChildren) return undefined;

  const tailRecords = tailText.length > 0 ? parseJsonLines(tailText) : [];
  const allSampled = tailRecords.length > 0 ? [...headRecords, ...tailRecords] : headRecords;

  const title = latestSessionName(allSampled) ?? firstUserText(headRecords);
  const createdAt = normalizeIso(header.timestamp);
  const updatedAt = latestTimestamp(allSampled) ?? info.mtime.toISOString();
  const parentSessionId = isChild
    ? (textOf(header.parentSessionId) ?? (typeof header.parentSession === 'string' ? extractSessionIdFromFileName(header.parentSession) : undefined))
    : undefined;

  const summary: SessionSummary = {
    agent: 'step-code',
    sessionId: header.id,
    nativePath: filePath,
    resumeHint: 'step --resume ' + header.id,
    ...(title !== undefined ? { title } : {}),
    ...(textOf(header.cwd) !== undefined ? { cwd: textOf(header.cwd) } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    updatedAt,
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
  };
  return summary;
}

function latestSessionName(records: Array<Record<string, unknown>>): string | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.type === 'session_info') {
      const name = textOf(record.name);
      if (name !== undefined) return name;
    }
  }
  return undefined;
}

function latestTimestamp(records: Array<Record<string, unknown>>): string | undefined {
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    if (typeof record.timestamp !== 'string') continue;
    const ms = Date.parse(record.timestamp);
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return Number.isFinite(maxMs) ? new Date(maxMs).toISOString() : undefined;
}

function firstUserText(records: Array<Record<string, unknown>>): string | undefined {
  for (const record of records) {
    if (record.type !== 'message' || !isPlainObject(record.message)) continue;
    if (record.message.role !== 'user') continue;
    const content = record.message.content;
    const texts: string[] = [];
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
          texts.push(block.text);
        }
      }
    }
    const joined = texts.join('\n').replace(/\s+/gu, ' ').trim();
    if (joined.length === 0 || joined.startsWith('<system-reminder>')) continue;
    return joined.length > 100 ? joined.slice(0, 100) + '…' : joined;
  }
  return undefined;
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

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (isPlainObject(value)) out.push(value);
    } catch {
      // 跳过截断行或损坏行
    }
  }
  return out;
}

async function collectJsonlInDir(dir: string, maxDepth: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    for (const entry of await readdirSafe(current)) {
      const fullPath = join(current, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(fullPath);
      else if (entry.isDirectory() && depth < maxDepth) await walk(fullPath, depth + 1);
    }
  };
  await walk(dir, 0);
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
