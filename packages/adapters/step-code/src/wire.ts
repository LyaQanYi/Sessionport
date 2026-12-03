/*
 * Step Code 会话格式（v3，基于 Pi harness）与路径规则。
 *
 * 事实来源（本机 StepCode.app 1.0.0，build fc82f269，2026-12-01）：
 * - 默认目录：~/.stepcode/agent/sessions/--<safeCwd>--/<timestamp>_<id>.jsonl
 * - 行格式：
 *   1. session 头：{type:"session", version:3, id, timestamp, cwd, origin?, parentSession?, parentSessionId?, parentToolCallId?}
 *   2. entry（树形链表，8 位 hex id + parentId + timestamp）
 *      - message: user | assistant | toolResult（toolResult 独立成 entry）
 *      - session_info / model_change / thinking_level_change / compaction / branch_summary / custom / custom_message / label
 */

import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { expandHome, isAbsolutePath, pathBaseName } from '@sessionport/core';

export const STEP_CODE_FORMAT_VERSION = 3;
export const STEP_CODE_CONFIG_DIR = '.stepcode';
export const SUBAGENT_SESSION_ID_PREFIX = 'subagent-';
export const WORKFLOW_SESSION_ID_PREFIX = 'workflow-';
export const CHILD_SESSION_ORIGIN = 'subagent';

export const STEP_CODE_ENTRY_TYPES = new Set([
  'message',
  'model_change',
  'thinking_level_change',
  'compaction',
  'branch_summary',
  'custom',
  'custom_message',
  'label',
  'session_info',
]);

export const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u;

export const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
} as const;

// ---------------------------------------------------------------------------
// Content blocks & messages
// ---------------------------------------------------------------------------

export interface StepTextBlock {
  type: 'text';
  text: string;
}

export interface StepThinkingBlock {
  type: 'thinking';
  thinking: string;
  thinkingSignature?: string;
}

export interface StepToolCallBlock {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface StepImageBlock {
  type: 'image';
  data: string;
  mimeType: string;
}

export type StepBlock = StepTextBlock | StepThinkingBlock | StepToolCallBlock | StepImageBlock;

export interface StepUserMessage {
  role: 'user';
  content: string | StepBlock[];
  timestamp?: number;
}

export interface StepAssistantMessage {
  role: 'assistant';
  content: StepBlock[];
  api?: string;
  provider?: string;
  model?: string;
  usage?: Record<string, unknown>;
  stopReason?: string;
  timestamp?: number;
}

export interface StepToolResultMessage {
  role: 'toolResult';
  toolCallId: string;
  toolName?: string;
  content: string | StepBlock[];
  details?: Record<string, unknown>;
  isError?: boolean;
  timestamp?: number;
}

export type StepMessage = StepUserMessage | StepAssistantMessage | StepToolResultMessage;

// ---------------------------------------------------------------------------
// JSONL Header & Entries
// ---------------------------------------------------------------------------

export interface StepSessionHeader {
  type: 'session';
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  origin?: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  [key: string]: unknown;
}

export interface StepEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface StepMessageEntry extends StepEntryBase {
  type: 'message';
  message: StepMessage;
  imported?: Record<string, unknown>;
}

export interface StepSessionInfoEntry extends StepEntryBase {
  type: 'session_info';
  name?: string;
}

export interface StepModelChangeEntry extends StepEntryBase {
  type: 'model_change';
  provider?: string;
  modelId?: string;
}

export interface StepThinkingLevelChangeEntry extends StepEntryBase {
  type: 'thinking_level_change';
  thinkingLevel?: string;
}

export interface StepCompactionEntry extends StepEntryBase {
  type: 'compaction';
  summary: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  details?: unknown;
  fromHook?: boolean;
  usage?: unknown;
}

export interface StepBranchSummaryEntry extends StepEntryBase {
  type: 'branch_summary';
  summary: string;
  fromId?: string;
}

export interface StepCustomEntry extends StepEntryBase {
  type: 'custom';
  customType: string;
  data?: unknown;
}

export interface StepCustomMessageEntry extends StepEntryBase {
  type: 'custom_message';
  customType: string;
  content: string | StepBlock[];
  display?: boolean;
  details?: unknown;
}

export interface StepLabelEntry extends StepEntryBase {
  type: 'label';
  targetId: string;
  label?: string;
}

export type StepEntry =
  | StepMessageEntry
  | StepSessionInfoEntry
  | StepModelChangeEntry
  | StepThinkingLevelChangeEntry
  | StepCompactionEntry
  | StepBranchSummaryEntry
  | StepCustomEntry
  | StepCustomMessageEntry
  | StepLabelEntry;

// ---------------------------------------------------------------------------
// Type guards & JSONL parser
// ---------------------------------------------------------------------------

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isStepHeader(value: unknown): value is StepSessionHeader {
  if (!isPlainObject(value)) return false;
  return (
    value.type === 'session' &&
    value.version === STEP_CODE_FORMAT_VERSION &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.timestamp === 'string' &&
    typeof value.cwd === 'string'
  );
}

export function isStepEntry(value: unknown): value is StepEntry {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.type !== 'string' ||
    !STEP_CODE_ENTRY_TYPES.has(value.type) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    (value.parentId !== null && typeof value.parentId !== 'string') ||
    typeof value.timestamp !== 'string'
  ) {
    return false;
  }
  if (value.type === 'message') {
    if (!isPlainObject(value.message) || typeof value.message.role !== 'string') return false;
    const content = value.message.content;
    return (
      content == null ||
      typeof content === 'string' ||
      (Array.isArray(content) && content.every((item) => isPlainObject(item)))
    );
  }
  return true;
}

export function isChildStepSessionId(sessionId: string): boolean {
  return sessionId.startsWith(SUBAGENT_SESSION_ID_PREFIX) || sessionId.startsWith(WORKFLOW_SESSION_ID_PREFIX);
}

export function isChildStepSession(header: Pick<StepSessionHeader, 'id' | 'origin'>): boolean {
  return header.origin === CHILD_SESSION_ORIGIN || isChildStepSessionId(header.id);
}

export interface ParsedJsonl {
  lines: string[];
  records: unknown[];
  badLines: number;
}

export function parseJsonl(text: string): ParsedJsonl {
  const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  const records: unknown[] = [];
  let badLines = 0;
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as unknown;
      if (isPlainObject(value)) records.push(value);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { lines, records, badLines };
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

function nonEmptyEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeToAgentDir(inputDir: string): string {
  const abs = resolve(expandHome(inputDir));
  if (pathBaseName(abs) === 'agent' || existsSync(join(abs, 'sessions'))) return abs;
  return join(abs, 'agent');
}

export function stepCodeConfigDir(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    const abs = resolve(expandHome(explicit.trim()));
    return pathBaseName(abs) === 'agent' ? dirname(abs) : abs;
  }
  const sessionportHomeEnv = nonEmptyEnv('SESSIONPORT_STEP_CODE_HOME');
  if (sessionportHomeEnv) {
    const abs = resolve(expandHome(sessionportHomeEnv));
    return pathBaseName(abs) === 'agent' ? dirname(abs) : abs;
  }
  const configEnv = nonEmptyEnv('STEPCODE_CONFIG_DIR');
  if (configEnv) return resolve(expandHome(configEnv));
  return join(process.env.HOME ?? process.env.USERPROFILE ?? homedir(), STEP_CODE_CONFIG_DIR);
}

/**
 * 解析 Step Code agent 数据根目录（包含 sessions/ 与 web-workspaces.json 的目录）。
 * 同时兼容传配置根（~/.stepcode 或测试 tmp）与直接传 ~/.stepcode/agent。
 */
export function stepCodeAgentDir(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return normalizeToAgentDir(explicit.trim());
  }
  const sessionportEnv = nonEmptyEnv('SESSIONPORT_STEP_CODE_HOME');
  if (sessionportEnv) return normalizeToAgentDir(sessionportEnv);
  const agentEnv = nonEmptyEnv('STEP_CODING_AGENT_DIR');
  if (agentEnv) return resolve(expandHome(agentEnv));
  const configEnv = nonEmptyEnv('STEPCODE_CONFIG_DIR');
  if (configEnv) return join(resolve(expandHome(configEnv)), 'agent');
  return join(process.env.HOME ?? process.env.USERPROFILE ?? homedir(), STEP_CODE_CONFIG_DIR, 'agent');
}

export function stepCodeSessionsDir(agentDir: string): string {
  return join(agentDir, 'sessions');
}

/** 源码 getDefaultSessionDirPath 逐字对齐的 cwd 目录编码 */
export function stepCodeProjectDirName(cwd: string): string {
  const trimmed = cwd.trim();
  const normalized = isAbsolutePath(trimmed)
    ? trimmed.replace(/[/\\]+$/u, '') || (trimmed.startsWith('/') ? '/' : trimmed)
    : resolve(trimmed);
  return `--${normalized.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-')}--`;
}

export function stepCodeProjectDir(agentDir: string, cwd: string): string {
  return join(stepCodeSessionsDir(agentDir), stepCodeProjectDirName(cwd));
}

export function isValidStepSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

export function stepCodeSessionFileName(timestampIso: string, sessionId: string): string {
  const iso = normalizeIso(timestampIso) ?? new Date().toISOString();
  const stamp = iso.replace(/[:.]/gu, '-');
  return `${stamp}_${sessionId}.jsonl`;
}

export function extractSessionIdFromFileName(fileNameOrPath: string): string | undefined {
  const base = pathBaseName(fileNameOrPath);
  const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
  const idx = stem.indexOf('_');
  if (idx >= 0 && idx + 1 < stem.length) return stem.slice(idx + 1);
  return stem.length > 0 ? stem : undefined;
}

/** 从 <agentDir>/sessions/<proj>/<file>.jsonl 反推 <agentDir> */
export function inferStepCodeHomeFromPath(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const abs = resolve(filePath);
  const projectDir = dirname(abs);
  const sessionsDir = dirname(projectDir);
  if (pathBaseName(sessionsDir) === 'sessions') return dirname(sessionsDir);
  // 子目录内的子代理文件：<agentDir>/sessions/<proj>/<sub>/<file>.jsonl
  const parentSessions = dirname(sessionsDir);
  if (pathBaseName(parentSessions) === 'sessions') return dirname(parentSessions);
  return undefined;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** 8 位 hex entry id（与 Step Code SessionManager.generateId 一致） */
export function newEntryId(used?: Set<string>): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = randomUUID().slice(0, 8);
    if (!used || !used.has(id)) return id;
  }
  return randomUUID().slice(0, 8);
}

export function isoToMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function normalizeIso(value: unknown): string | undefined {
  const ms = isoToMs(value);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}
