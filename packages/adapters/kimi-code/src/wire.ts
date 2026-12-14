/**
 * Kimi Code wire.jsonl 的宽松类型 + 解析 + 路径定位。
 *
 * 事实来源：本机 ~/.kimi-code（CLI 2.1.1~2.8.1 / 桌面端 1.1.0）与真实导出 bundle（2026-10-19）。
 * wire 事件共 29 种，这里只描述与对话内容相关的部分，其余按 unknown 跳过并计数。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { assertSafePathSegment, expandHome } from '@sessionport/core';

export interface KimiState {
  id: string;
  version: number;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
  archived?: boolean;
  title?: string;
  titleKind?: string;
  lastPrompt?: string;
  lastTurnReason?: string;
  isCustomTitle?: boolean;
  agents?: Record<string, KimiAgentState>;
}

export interface KimiAgentState {
  homedir?: string;
  type?: 'main' | 'sub' | string;
  parentAgentId?: string;
  labels?: { parentAgentId?: string; profileName?: string };
}

export interface KimiManifest {
  sessionId?: string;
  exportedAt?: string;
  kimiCodeVersion?: string;
  wireProtocolVersion?: string;
  os?: string;
  nodejsVersion?: string;
  sessionFirstActivity?: string;
  sessionLastActivity?: string;
  title?: string;
  workspaceDir?: string;
  desktopVersion?: string;
}

export interface KimiWireLine {
  type?: string;
  time?: number;
  kind?: string;
  agentId?: string;
  [key: string]: unknown;
}

/** 一条 loop event（context.append_loop_event 里的 event） */
export interface KimiLoopEvent {
  type?: string;
  uuid?: string;
  turnId?: string | number;
  step?: number;
  parentUuid?: string;
  toolCallId?: string;
  name?: string;
  args?: unknown;
  result?: unknown;
  part?: { type?: string; text?: string; think?: string; reasoningKey?: string };
  [key: string]: unknown;
}

export interface ParsedWire {
  lines: KimiWireLine[];
  badLines: number;
}

export function parseWireJsonl(text: string): ParsedWire {
  const lines: KimiWireLine[] = [];
  let badLines = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object') lines.push(value as KimiWireLine);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { lines, badLines };
}

/** epoch 毫秒 -> ISO 8601；非法值返回 undefined */
export function msToIso(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export interface KimiIndexEntry {
  sessionId?: string;
  sessionDir?: string;
  workDir?: string;
}

/** Kimi 数据根目录（含 sessions/、session_index.jsonl、projects.json）：显式参数 > ~/.kimi-code */
export function kimiHome(explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) return resolve(expandHome(explicit));
  return join(homedir(), '.kimi-code');
}

/** Kimi 对 cwd 取真实路径（macOS 上 /var -> /private/var）后再算工作区 hash */
export function kimiRealCwd(cwd: string): string {
  const expanded = resolve(expandHome(cwd));
  if (existsSync(expanded)) {
    try {
      return realpathSync(expanded);
    } catch {
      return expanded;
    }
  }
  return expanded;
}

/** 计算 Kimi 工作区目录名：wd_<slug>_<sha256(realCwd).slice(0, 12)> */
export function kimiWorkspaceDirName(cwd: string): string {
  const real = kimiRealCwd(cwd);
  const rawName = basename(real) || 'workspace';
  const slug =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 48) || 'workspace';
  const hash = createHash('sha256').update(real, 'utf8').digest('hex').slice(0, 12);
  return `wd_${slug}_${hash}`;
}

/** 归一化 Kimi session ID 为 session_<id> 形式 */
export function normalizeKimiSessionId(rawId?: string): string {
  const trimmed = rawId?.trim();
  if (!trimmed) return 'session_' + randomUUID();
  const withoutPrefix = trimmed.startsWith('kimi:') ? trimmed.slice('kimi:'.length) : trimmed;
  assertSafePathSegment(withoutPrefix, 'sessionId');
  if (withoutPrefix.startsWith('session_') && withoutPrefix.length > 'session_'.length) {
    const rest = withoutPrefix.slice('session_'.length).replace(/[^a-zA-Z0-9._-]+/gu, '-');
    if (rest.length > 0) return 'session_' + rest;
  }
  const clean = withoutPrefix.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return clean.length > 0 ? 'session_' + clean : 'session_' + randomUUID();
}

export function kimiSessionDirPath(cwd: string, sessionId: string, home?: string): string {
  const id = normalizeKimiSessionId(sessionId);
  assertSafePathSegment(id, 'sessionId');
  return join(kimiHome(home), 'sessions', kimiWorkspaceDirName(cwd), id);
}

/** 从 state.json、wire.jsonl 或会话目录反推 Kimi home（sessions/ 的父目录） */
export function inferKimiHomeFromPath(filePath: string): string | undefined {
  let cursor = resolve(filePath);
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    if (basename(cursor) === 'sessions') return parent;
    cursor = parent;
  }
}

function statIsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function statIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function sessionDirFromWireOrState(resolved: string): string | undefined {
  if (statIsDir(resolved) && existsSync(join(resolved, 'state.json'))) return resolved;
  if (statIsFile(resolved)) {
    const base = basename(resolved);
    if (base === 'state.json') return dirname(resolved);
    if (base === 'wire.jsonl') {
      const candidate = dirname(dirname(dirname(resolved)));
      if (existsSync(join(candidate, 'state.json'))) return candidate;
    }
  }
  return undefined;
}

/**
 * 解析 Kimi 会话输入为规范会话目录：
 * - 支持会话目录、<dir>/state.json、<dir>/agents/<id>/wire.jsonl
 * - 也支持 `kimi:<id>`、完整 `session_<id>` 或唯一前缀 / state.id 匹配
 */
export async function resolveKimiSessionDir(input: string, home?: string): Promise<string> {
  const trimmed = input.trim();
  const expanded = expandHome(trimmed);
  const resolved = resolve(expanded);
  const direct = sessionDirFromWireOrState(resolved);
  if (direct !== undefined) return direct;

  if (existsSync(resolved)) {
    throw new Error('不是 Kimi 会话目录（缺 state.json）: ' + resolved);
  }

  const normalized = trimmed.startsWith('kimi:') ? trimmed.slice('kimi:'.length) : trimmed;
  const searchIds = new Set<string>([normalized]);
  if (!normalized.startsWith('session_')) searchIds.add('session_' + normalized);

  const root = kimiHome(home);
  const sessionsRoot = existsSync(join(root, 'sessions')) ? join(root, 'sessions') : root;
  if (!statIsDir(sessionsRoot)) {
    throw new Error('不是 Kimi 会话目录（缺 state.json）: ' + resolved);
  }

  const exactMatches: string[] = [];
  const prefixMatches: string[] = [];
  for (const workspace of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue;
    const wdDir = join(sessionsRoot, workspace.name);
    for (const entry of readdirSync(wdDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('session_')) continue;
      const sessDir = join(wdDir, entry.name);
      const stateFile = join(sessDir, 'state.json');
      if (!existsSync(stateFile)) continue;
      let stateId = entry.name;
      try {
        const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as { id?: unknown };
        if (typeof parsed.id === 'string' && parsed.id.length > 0) stateId = parsed.id;
      } catch {
        // 损坏的 state.json 按目录名匹配
      }
      if (searchIds.has(entry.name) || searchIds.has(stateId)) {
        exactMatches.push(sessDir);
      } else if (
        normalized.length >= 6 &&
        (entry.name.startsWith(normalized) ||
          entry.name.startsWith('session_' + normalized) ||
          stateId.startsWith(normalized) ||
          stateId.startsWith('session_' + normalized))
      ) {
        prefixMatches.push(sessDir);
      }
    }
  }

  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) return exactMatches[0]!;
  if (prefixMatches.length === 1) return prefixMatches[0]!;
  if (prefixMatches.length > 1) {
    throw new Error('Kimi 会话 ID 前缀不唯一，匹配到多个会话: ' + normalized);
  }
  throw new Error('不是 Kimi 会话目录（缺 state.json）: ' + resolved);
}
