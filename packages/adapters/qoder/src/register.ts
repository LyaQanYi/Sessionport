import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

import { expandHome, hasSqliteTable, pathBaseName } from '@sessionport/core';

import type { QoderContentBlock, QoderLine, QoderUserLine, QoderVariant } from './wire.ts';
import { isQoderSessionId, qoderDefaultModel, qoderDisplayName, qoderToolResultText, qoderUserText, textOf } from './wire.ts';

export interface QoderDesktopPathDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
}

export interface QoderLocalExecutionTarget {
  mode: 'local';
  host: { id: 'local'; kind: 'local'; label: 'Local' };
  workspace: { id: string; path: string };
}

export interface RegisterQoderSpec {
  sessionId: string;
  title: string;
  cwd: string;
  model?: string;
  gitBranch?: string;
  /** epoch ms */
  createdAt?: number;
  /** epoch ms */
  updatedAt?: number;
  /** 覆盖同 id 会话时清理旧的桌面端消息投影缓存 */
  overwrite?: boolean;
  /** 已生成的 Qoder transcript 行；传入后一并投影写入 chat_session_messages（v2）与搜索索引 */
  rows?: QoderLine[];
}

export interface QoderDesktopSearchSegmentSpec {
  position: number;
  segmentId: string;
  text: string;
}

export interface ProjectedQoderDesktopMessage {
  messageId: string;
  turnId: string;
  role: 'user' | 'assistant';
  turnStartedAt: number | null;
  createdAt: number;
  updatedAt: number;
  payload: Record<string, unknown>;
  segments: QoderDesktopSearchSegmentSpec[];
}

export interface RegisterQoderOptions {
  variant?: QoderVariant;
  /** 覆盖桌面端数据目录（包含 main.sqlite 的目录） */
  userDataDir?: string;
}

export interface RegisterQoderResult {
  registered: boolean;
  dbPath: string;
  workspaceId?: string;
  workspaceOutcome?: 'reused' | 'created';
  sessionOutcome?: 'inserted' | 'updated';
  clearedMessages?: number;
  writtenMessages?: number;
  reason?: string;
}

export interface DesktopRegistrationInspection {
  dbExists: boolean;
  dbPath: string;
  registered: boolean;
  valid: boolean;
  issue?: string;
  sessionId?: string;
  workspaceId?: string;
  title?: string;
  cwd?: string;
  model?: string;
  messageCount?: number;
}

export function qoderDesktopDataDirName(variant: QoderVariant = 'qoder'): string {
  return variant === 'qoder-cn' ? 'com.qodercn.app.stable' : 'com.qoder.app.stable';
}

function resolveUserPath(raw: string, homeDir: string, useCustomHome: boolean): string {
  if (useCustomHome) {
    if (raw === '~') return resolve(homeDir);
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(join(homeDir, raw.slice(2)));
    return resolve(raw);
  }
  return resolve(expandHome(raw));
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function qoderDesktopUserDataEnvValue(
  variant: QoderVariant = 'qoder',
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const keys =
    variant === 'qoder-cn'
      ? ['SESSIONPORT_QODER_CN_USER_DATA_DIR', 'QODERCN_USER_DATA_DIR', 'QODER_CN_USER_DATA_DIR']
      : ['SESSIONPORT_QODER_USER_DATA_DIR', 'QODER_USER_DATA_DIR'];
  for (const key of keys) {
    const val = nonEmptyTrimmed(env[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function desktopAppDataRoot(platform: NodeJS.Platform, homeDir: string, env: NodeJS.ProcessEnv): string {
  if (platform === 'darwin') return join(homeDir, 'Library', 'Application Support');
  if (platform === 'win32') {
    const appData = nonEmptyTrimmed(env.APPDATA);
    return appData !== undefined ? appData : join(homeDir, 'AppData', 'Roaming');
  }
  const xdg = nonEmptyTrimmed(env.XDG_CONFIG_HOME);
  return xdg !== undefined ? xdg : join(homeDir, '.config');
}

function isSafeSingleSegmentDirName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return false;
  if (trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  if (trimmed.includes('..')) return false;
  return true;
}

/**
 * 解析 Qoder / Qoder CN Desktop 数据目录（存放 main.sqlite 的目录）。
 * 优先级：显式参数 > 环境变量 > 平台默认 Application Support/<appDir> > macOS app bundle product.json 探测。
 */
export function qoderDesktopUserDataDir(
  explicit?: string,
  variant: QoderVariant = 'qoder',
  deps: QoderDesktopPathDeps = {},
): string {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const useCustomHome = deps.homeDir !== undefined;
  const exists = deps.exists ?? existsSync;
  const readText = deps.readFile ?? ((path: string) => readFileSync(path, 'utf8'));

  const explicitTrimmed = nonEmptyTrimmed(explicit);
  if (explicitTrimmed !== undefined) return resolveUserPath(explicitTrimmed, homeDir, useCustomHome);

  const envVal = qoderDesktopUserDataEnvValue(variant, env);
  if (envVal !== undefined) return resolveUserPath(envVal, homeDir, useCustomHome);

  const root = desktopAppDataRoot(platform, homeDir, env);
  const defaultDir = join(root, qoderDesktopDataDirName(variant));

  if (platform === 'darwin' && !exists(join(defaultDir, 'main.sqlite'))) {
    const appName = variant === 'qoder-cn' ? 'Qoder CN.app' : 'Qoder.app';
    const productJsonPath = join('/Applications', appName, 'Contents', 'Resources', 'product.json');
    if (exists(productJsonPath)) {
      try {
        const parsed = JSON.parse(readText(productJsonPath)) as Record<string, unknown>;
        if (parsed.productId === variant && isSafeSingleSegmentDirName(parsed.dataDirectoryName)) {
          const candidateDir = join(root, parsed.dataDirectoryName);
          if (exists(join(candidateDir, 'main.sqlite'))) return candidateDir;
        }
      } catch {
        // 忽略无效 product.json，沿用默认目录
      }
    }
  }

  return defaultDir;
}

export function qoderDesktopDbPath(
  explicitUserDataDir?: string,
  variant: QoderVariant = 'qoder',
  deps: QoderDesktopPathDeps = {},
): string {
  return join(qoderDesktopUserDataDir(explicitUserDataDir, variant, deps), 'main.sqlite');
}

export function qoderLocalExecutionTarget(cwd: string): QoderLocalExecutionTarget {
  const workspaceId = 'ws_' + createHash('sha256').update('local\0' + cwd).digest('hex');
  return {
    mode: 'local',
    host: { id: 'local', kind: 'local', label: 'Local' },
    workspace: { id: workspaceId, path: cwd },
  };
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const cols = new Set<string>();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  return cols;
}

function normalizeRootPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  let normalized = raw.trim();
  if (platform === 'win32') {
    normalized = normalized.replace(/\//gu, '\\');
    if (/^[A-Za-z]:\\+$/u.test(normalized)) return normalized.slice(0, 3).toLowerCase();
    return normalized.replace(/\\+$/u, '').toLowerCase();
  }
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/u, '');
  return normalized;
}

function parseRootPathsJson(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function resolveOrCreateWorkspace(
  db: DatabaseSync,
  cwd: string,
  now: number,
): { workspaceId: string; outcome: 'reused' | 'created' } | undefined {
  const cols = tableColumns(db, 'workspaces');
  if (!cols.has('workspace_id') || !cols.has('root_paths_json')) return undefined;

  const selectCols = ['workspace_id', 'root_paths_json'];
  for (const optional of ['workspace_source', 'archived', 'deleted_at']) {
    if (cols.has(optional)) selectCols.push(optional);
  }
  const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM workspaces`).all() as Array<Record<string, unknown>>;
  const targetNorm = normalizeRootPath(cwd);

  let primaryMatch: string | undefined;
  for (const row of rows) {
    if (typeof row.workspace_id !== 'string' || row.workspace_id.length === 0) continue;
    if (cols.has('workspace_source') && row.workspace_source !== 'local') continue;
    if (cols.has('archived') && Number(row.archived ?? 0) !== 0) continue;
    if (cols.has('deleted_at') && row.deleted_at !== null && row.deleted_at !== undefined) continue;

    const rootPaths = parseRootPathsJson(row.root_paths_json);
    if (rootPaths.length === 0) continue;
    if (rootPaths.length === 1 && normalizeRootPath(rootPaths[0]!) === targetNorm) {
      return { workspaceId: row.workspace_id, outcome: 'reused' };
    }
    if (primaryMatch === undefined && normalizeRootPath(rootPaths[0]!) === targetNorm) {
      primaryMatch = row.workspace_id;
    }
  }
  if (primaryMatch !== undefined) {
    return { workspaceId: primaryMatch, outcome: 'reused' };
  }

  const newWorkspaceId = randomUUID();
  const wsName = pathBaseName(cwd) || cwd;
  const candidate: Record<string, SQLInputValue> = {
    workspace_id: newWorkspaceId,
    name: wsName,
    workspace_source: 'local',
    root_paths_json: JSON.stringify([cwd]),
    product_mode: 'coding',
    extra_json: JSON.stringify({ workspaceIcon: 'folder', workspaceColor: 'primary' }),
    created_at: now,
    updated_at: now,
    archived: 0,
    deleted_at: null,
  };
  const keys = Object.keys(candidate).filter((key) => cols.has(key));
  const placeholders = keys.map(() => '?').join(', ');
  db.prepare(`INSERT INTO workspaces (${keys.join(', ')}) VALUES (${placeholders})`).run(
    ...keys.map((key) => candidate[key]!),
  );
  return { workspaceId: newWorkspaceId, outcome: 'created' };
}

function validEpochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 清理 undefined / NaN / Infinity，避免 Qoder 序列化校验抛错 */
function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return String(value);
}

function sanitizeJsonObject(obj: Record<string, unknown>): Record<string, unknown> {
  return sanitizeJsonValue(obj) as Record<string, unknown>;
}

function rowTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw < 1e12 ? raw * 1000 : raw);
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return fallbackMs;
}

function allocateUniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = base + ':' + String(suffix);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

interface ProjectedToolPart {
  id: string;
  name: string;
  input: Record<string, unknown>;
  parentToolUseId: null;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  response?: string;
  shellOutput?: { text: string };
}

type ProjectedAssistantPart =
  | {
      id: string;
      type: 'thinking';
      text: string;
      status: 'completed';
      startedAt: string;
      completedAt: string;
      durationMs: number;
      parentToolUseId: null;
    }
  | {
      id: string;
      type: 'text';
      text: string;
      parentToolUseId: null;
    }
  | {
      id: string;
      type: 'tool';
      tool: ProjectedToolPart;
    };

/**
 * 将 Qoder JSONL 行序列投影为 Desktop `chat_session_messages`（v2 schema）与 `chat_session_search_segments` 行。
 *
 * 对齐 `chunks/BsxyMaxJ.js` 与 `chunks/DkJOokNg.js` 的单轮聚合形状：
 * - 每条真人 user 消息独立成行（`turn_id = message_id`，`turn_started_at = null`）
 * - 同一轮内的 thinking / text / tool_use 及对应 tool_result 聚合成单条 `assistant:<turnId>` 行
 */
export function projectQoderRowsToDesktopMessages(rows: QoderLine[]): ProjectedQoderDesktopMessage[] {
  const out: ProjectedQoderDesktopMessage[] = [];
  const usedIds = new Set<string>();
  let clockMs = Date.now();
  for (const row of rows) {
    if (row.type === 'user' || row.type === 'assistant') {
      const first = rowTimestampMs(row.timestamp, -1);
      if (first >= 0) {
        clockMs = first;
        break;
      }
    }
  }

  let currentTurnId: string | undefined;
  let pendingRequestSetId: string | undefined;
  let currentAssistant:
    | {
        messageId: string;
        turnId: string;
        requestSetId?: string;
        startedMs: number;
        lastMs: number;
        segmentIdx: number;
        lastTextId?: string;
        parts: ProjectedAssistantPart[];
        segments: QoderDesktopSearchSegmentSpec[];
        toolById: Map<string, ProjectedToolPart>;
      }
    | undefined;

  const flushAssistant = (): void => {
    if (currentAssistant === undefined) return;
    if (currentAssistant.parts.length === 0) {
      currentAssistant = undefined;
      return;
    }
    for (const part of currentAssistant.parts) {
      if (part.type === 'tool' && part.tool.status === 'running') {
        const startedMs = Date.parse(part.tool.startedAt);
        part.tool.status = 'completed';
        part.tool.completedAt = new Date(currentAssistant.lastMs).toISOString();
        part.tool.durationMs = Number.isFinite(startedMs) ? Math.max(0, currentAssistant.lastMs - startedMs) : 0;
      }
    }
    const completedAtIso = new Date(currentAssistant.lastMs).toISOString();
    const durationMs = Math.max(0, currentAssistant.lastMs - currentAssistant.startedMs);
    out.push({
      messageId: currentAssistant.messageId,
      turnId: currentAssistant.turnId,
      role: 'assistant',
      turnStartedAt: currentAssistant.startedMs,
      createdAt: currentAssistant.startedMs,
      updatedAt: currentAssistant.lastMs,
      payload: {
        ...(currentAssistant.requestSetId !== undefined ? { requestSetId: currentAssistant.requestSetId } : {}),
        completedAt: completedAtIso,
        durationMs,
        parts: currentAssistant.parts,
        ...(currentAssistant.lastTextId !== undefined ? { finalTextId: currentAssistant.lastTextId } : {}),
      },
      segments: currentAssistant.segments,
    });
    currentAssistant = undefined;
  };

  for (const row of rows) {
    if (row.isSidechain === true) continue;
    if (row.type !== 'user' && row.type !== 'assistant') continue;

    const tsMs = rowTimestampMs(row.timestamp, clockMs);
    clockMs = Math.max(clockMs, tsMs);
    const iso = new Date(tsMs).toISOString();
    const rowUuid = textOf(row.uuid);

    if (row.type === 'user') {
      const userLine = row as QoderUserLine;
      const content = userLine.message?.content;
      const toolResultBlocks = Array.isArray(content)
        ? content.filter((b): b is QoderContentBlock => isPlainObject(b) && b.type === 'tool_result')
        : [];
      if (toolResultBlocks.length > 0) {
        if (currentAssistant !== undefined) {
          for (const block of toolResultBlocks) {
            const callId = textOf(block.tool_use_id);
            if (callId === undefined) continue;
            const tool = currentAssistant.toolById.get(callId);
            if (tool === undefined) continue;
            const resultText = qoderToolResultText(block);
            const startedMs = Date.parse(tool.startedAt);
            const completedMs = Number.isFinite(startedMs) ? Math.max(startedMs, tsMs) : tsMs;
            tool.status = block.is_error === true ? 'failed' : 'completed';
            tool.response = resultText;
            tool.completedAt = new Date(completedMs).toISOString();
            tool.durationMs = Number.isFinite(startedMs) ? Math.max(0, completedMs - startedMs) : 0;
            if (tool.name === 'Bash') tool.shellOutput = { text: resultText };
            currentAssistant.lastMs = Math.max(currentAssistant.lastMs, completedMs);
          }
        }
        continue;
      }

      if (row.isMeta === true) continue;
      const text = qoderUserText(userLine);
      if (text === undefined || text.trim().length === 0) continue;

      flushAssistant();
      const messageId = allocateUniqueId(rowUuid ?? randomUUID(), usedIds);
      currentTurnId = messageId;
      pendingRequestSetId = textOf(userLine.requestSetId) ?? messageId;

      out.push({
        messageId,
        turnId: messageId,
        role: 'user',
        turnStartedAt: null,
        createdAt: tsMs,
        updatedAt: tsMs,
        payload: {
          issueId: null,
          attachments: [],
          inputContexts: [],
          selectedSkillNames: [],
          selectedPluginIds: [],
          selectedConnectorIds: [],
          selectedAgentNames: [],
          selectedCapabilityCommands: [],
          referencedChatSessions: [],
          parts: [{ id: messageId + ':text', type: 'text', text }],
        },
        segments: [
          {
            position: 0,
            segmentId: 'message:' + messageId + ':text',
            text,
          },
        ],
      });
      continue;
    }

    const ensureAssistant = () => {
      if (currentAssistant !== undefined) {
        currentAssistant.lastMs = Math.max(currentAssistant.lastMs, tsMs);
        return currentAssistant;
      }
      const turnId = currentTurnId ?? 'preface:' + (rowUuid ?? randomUUID());
      const messageId = allocateUniqueId('assistant:' + turnId, usedIds);
      currentAssistant = {
        messageId,
        turnId,
        requestSetId: pendingRequestSetId,
        startedMs: tsMs,
        lastMs: tsMs,
        segmentIdx: 0,
        parts: [],
        segments: [],
        toolById: new Map(),
      };
      return currentAssistant;
    };

    const rawContent = (row as { message?: { content?: unknown } }).message?.content;
    const blocks: QoderContentBlock[] =
      typeof rawContent === 'string'
        ? [{ type: 'text', text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent.filter((b): b is QoderContentBlock => isPlainObject(b))
          : [];

    for (const block of blocks) {
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
        const state = ensureAssistant();
        state.parts.push({
          id: (rowUuid ?? randomUUID()) + ':thinking:' + String(state.parts.length),
          type: 'thinking',
          text: block.thinking,
          status: 'completed',
          startedAt: iso,
          completedAt: iso,
          durationMs: 0,
          parentToolUseId: null,
        });
        continue;
      }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        const state = ensureAssistant();
        state.segmentIdx += 1;
        const partId = 'assistant-segment:' + String(state.segmentIdx) + ':text:1';
        state.parts.push({
          id: partId,
          type: 'text',
          text: block.text,
          parentToolUseId: null,
        });
        state.lastTextId = partId;
        state.segments.push({
          position: state.segments.length,
          segmentId: 'message:' + state.messageId + ':part:' + partId + ':text',
          text: block.text,
        });
        continue;
      }
      if (block.type === 'tool_use') {
        const state = ensureAssistant();
        const callId = textOf(block.id) ?? randomUUID();
        const name = textOf(block.name) ?? 'unknown';
        const input = isPlainObject(block.input) ? sanitizeJsonObject(block.input) : {};
        const toolObj: ProjectedToolPart = {
          id: callId,
          name,
          input,
          parentToolUseId: null,
          status: 'running',
          startedAt: iso,
        };
        state.parts.push({
          id: 'tool:' + callId,
          type: 'tool',
          tool: toolObj,
        });
        state.toolById.set(callId, toolObj);
      }
    }
  }

  flushAssistant();
  return out;
}

/**
 * 将已写入 projects/*.jsonl 的会话注册到 Qoder / Qoder CN Desktop 的 main.sqlite：
 * 写入 workspaces + chat_sessions，并在传入 rows 时一并投影写入 chat_session_messages（v2）与
 * chat_session_search_segments，保证侧栏与点击进入消息视图均可直接加载；同 ID 覆盖时清理旧投影后重写。
 */
export function registerQoderSession(
  spec: RegisterQoderSpec,
  options: RegisterQoderOptions = {},
): RegisterQoderResult {
  const variant = options.variant ?? 'qoder';
  const displayName = qoderDisplayName(variant);
  if (!isQoderSessionId(spec.sessionId)) {
    throw new Error(displayName + ' 注册需要 UUID 格式的 sessionId: ' + spec.sessionId);
  }
  const cwd = spec.cwd.trim();
  if (cwd.length === 0) {
    throw new Error(displayName + ' 注册需要非空 cwd');
  }

  const dbPath = qoderDesktopDbPath(options.userDataDir, variant);
  if (!existsSync(dbPath)) {
    return {
      registered: false,
      dbPath,
      reason: '找不到 ' + displayName + ' 桌面端数据库（需先打开过一次应用）: ' + dbPath,
    };
  }

  const db = new DatabaseSync(dbPath);
  let txOpen = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');

    const sessionCols = tableColumns(db, 'chat_sessions');
    if (sessionCols.size === 0 || !sessionCols.has('session_id')) {
      return { registered: false, dbPath, reason: 'main.sqlite 缺少 chat_sessions 表' };
    }

    const now = Date.now();
    const title = nonEmptyTrimmed(spec.title) ?? 'Sessionport import';
    const model = nonEmptyTrimmed(spec.model) ?? qoderDefaultModel(variant);
    const executionTarget = qoderLocalExecutionTarget(cwd);
    const extra = {
      source: 'workspace',
      cliSessionReady: true,
      titleResolved: true,
      titleSource: 'custom',
      titleRevision: 0,
      workingDirectoryKind: 'explicit',
    };

    db.exec('BEGIN IMMEDIATE');
    txOpen = true;

    const existingSelectCols = sessionCols.has('created_at') ? 'session_id, created_at' : 'session_id';
    const existing = db.prepare(`SELECT ${existingSelectCols} FROM chat_sessions WHERE session_id = ?`).get(spec.sessionId) as
      | Record<string, unknown>
      | undefined;

    const existingCreatedAt = validEpochMs(existing?.created_at);
    const explicitCreated = validEpochMs(spec.createdAt);
    const explicitUpdated = validEpochMs(spec.updatedAt);
    const createdAt = explicitCreated ?? existingCreatedAt ?? explicitUpdated ?? now;
    const updatedAt = explicitUpdated !== undefined ? Math.max(createdAt, explicitUpdated) : Math.max(createdAt, now);

    const wsResult = resolveOrCreateWorkspace(db, cwd, updatedAt);

    const sessionCandidate: Record<string, SQLInputValue> = {
      session_id: spec.sessionId,
      session_kind: 'standard',
      conversation_mode: 'normal',
      product_mode: 'coding',
      title,
      cwd,
      execution_kind: 'local',
      workspace_id: wsResult?.workspaceId ?? null,
      git_branch: nonEmptyTrimmed(spec.gitBranch) ?? null,
      model,
      permission_mode: 'auto',
      // 上游 Qoder schema 实际拼写即为 additional_direcotries；同时保留正确拼写以兼容未来版本
      additional_direcotries: '{}',
      additional_directories: '{}',
      extra_json: JSON.stringify(extra),
      created_at: createdAt,
      updated_at: updatedAt,
      execution_target_json: JSON.stringify(executionTarget),
      registration_json: null,
      archived: 0,
      unread: 0,
      archived_at: null,
      deleted_at: null,
      message_envelope_version: 1,
    };

    let sessionOutcome: 'inserted' | 'updated';
    if (existing === undefined) {
      const insertKeys = Object.keys(sessionCandidate).filter((key) => sessionCols.has(key));
      const placeholders = insertKeys.map(() => '?').join(', ');
      db.prepare(`INSERT INTO chat_sessions (${insertKeys.join(', ')}) VALUES (${placeholders})`).run(
        ...insertKeys.map((key) => sessionCandidate[key]!),
      );
      sessionOutcome = 'inserted';
    } else {
      const updateKeys = Object.keys(sessionCandidate).filter(
        (key) => key !== 'session_id' && key !== 'created_at' && sessionCols.has(key),
      );
      if (updateKeys.length > 0) {
        const assignments = updateKeys.map((key) => `${key} = ?`).join(', ');
        db.prepare(`UPDATE chat_sessions SET ${assignments} WHERE session_id = ?`).run(
          ...updateKeys.map((key) => sessionCandidate[key]!),
          spec.sessionId,
        );
      }
      sessionOutcome = 'updated';
    }

    const msgCols = tableColumns(db, 'chat_session_messages');
    const canWriteMessages =
      spec.rows !== undefined &&
      spec.rows.length > 0 &&
      msgCols.has('session_id') &&
      msgCols.has('message_id') &&
      msgCols.has('sequence') &&
      msgCols.has('payload_json');

    let clearedMessages: number | undefined;
    if (existing !== undefined || spec.overwrite === true || canWriteMessages) {
      if (msgCols.has('session_id')) {
        const deleted = db.prepare('DELETE FROM chat_session_messages WHERE session_id = ?').run(spec.sessionId);
        if (existing !== undefined || spec.overwrite === true) {
          clearedMessages = Number(deleted.changes ?? 0);
        }
      }
      if (hasSqliteTable(db, 'chat_session_search_segments')) {
        const segColsForDelete = tableColumns(db, 'chat_session_search_segments');
        if (segColsForDelete.has('session_id')) {
          db.prepare('DELETE FROM chat_session_search_segments WHERE session_id = ?').run(spec.sessionId);
        }
      }
      if (existing !== undefined || spec.overwrite === true) {
        const calCols = tableColumns(db, 'chat_session_history_calibration');
        if (calCols.has('session_id')) {
          db.prepare('DELETE FROM chat_session_history_calibration WHERE session_id = ?').run(spec.sessionId);
        }
      }
    }

    let writtenMessages: number | undefined;
    if (canWriteMessages && spec.rows !== undefined) {
      const projected = projectQoderRowsToDesktopMessages(spec.rows);
      const segCols = tableColumns(db, 'chat_session_search_segments');
      const canWriteSegments = [
        'session_id',
        'message_id',
        'turn_id',
        'sequence',
        'position',
        'segment_id',
        'text',
        'normalized_text',
      ].every((col) => segCols.has(col));

      for (let idx = 0; idx < projected.length; idx += 1) {
        const msg = projected[idx]!;
        const sequence = idx + 1;
        const payloadJson = JSON.stringify(msg.payload);
        const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
        const payloadHash = createHash('sha256').update(payloadJson, 'utf8').digest('hex');

        const msgCandidate: Record<string, SQLInputValue> = {
          session_id: spec.sessionId,
          message_id: msg.messageId,
          turn_id: msg.turnId,
          sequence,
          payload_json: payloadJson,
          status: 'completed',
          feedback: null,
          source: 'cli-import',
          created_at: msg.createdAt,
          updated_at: msg.updatedAt,
          role: msg.role,
          message_stream: null,
          voice_session_id: null,
          subtype: null,
          runtime_input_state: null,
          fork_availability: null,
          turn_started_at: msg.turnStartedAt,
          is_compaction_boundary: 0,
          has_visible_content: 1,
          payload_bytes: payloadBytes,
          payload_hash: payloadHash,
          payload_schema_version: 2,
          feedback_revision: 0,
        };
        const msgKeys = Object.keys(msgCandidate).filter((key) => msgCols.has(key));
        const msgPlaceholders = msgKeys.map(() => '?').join(', ');
        db.prepare(`INSERT INTO chat_session_messages (${msgKeys.join(', ')}) VALUES (${msgPlaceholders})`).run(
          ...msgKeys.map((key) => msgCandidate[key]!),
        );

        if (canWriteSegments) {
          const segTurnId = msg.turnId.startsWith('turn:') ? msg.turnId : 'turn:' + msg.turnId;
          for (const seg of msg.segments) {
            db.prepare(
              'INSERT INTO chat_session_search_segments (session_id, message_id, turn_id, sequence, position, segment_id, text, normalized_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            ).run(
              spec.sessionId,
              msg.messageId,
              segTurnId,
              sequence,
              seg.position,
              seg.segmentId,
              seg.text,
              seg.text.toLocaleLowerCase(),
            );
          }
        }
      }
      writtenMessages = projected.length;
    }

    db.exec('COMMIT');
    txOpen = false;

    return {
      registered: true,
      dbPath,
      ...(wsResult !== undefined ? { workspaceId: wsResult.workspaceId, workspaceOutcome: wsResult.outcome } : {}),
      sessionOutcome,
      ...(clearedMessages !== undefined ? { clearedMessages } : {}),
      ...(writtenMessages !== undefined ? { writtenMessages } : {}),
    };
  } catch (error) {
    if (txOpen) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 忽略回滚异常
      }
    }
    throw error;
  } finally {
    try {
      db.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

export function registerQoderCnSession(
  spec: RegisterQoderSpec,
  options: Omit<RegisterQoderOptions, 'variant'> = {},
): RegisterQoderResult {
  return registerQoderSession(spec, { ...options, variant: 'qoder-cn' });
}

export function readQoderDesktopRegistration(
  sessionId: string,
  options: RegisterQoderOptions = {},
): DesktopRegistrationInspection {
  const variant = options.variant ?? 'qoder';
  const dbPath = qoderDesktopDbPath(options.userDataDir, variant);
  if (!existsSync(dbPath)) {
    return { dbExists: false, dbPath, registered: false, valid: false };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    try {
      db.exec('PRAGMA busy_timeout = 2000');
    } catch {
      // 忽略只读库 PRAGMA 设置失败
    }

    const sessionCols = tableColumns(db, 'chat_sessions');
    if (!sessionCols.has('session_id')) {
      return {
        dbExists: true,
        dbPath,
        registered: false,
        valid: false,
        issue: 'main.sqlite 缺少 chat_sessions 表',
      };
    }

    const wantedCols = [
      'session_id',
      'title',
      'cwd',
      'workspace_id',
      'model',
      'archived',
      'deleted_at',
      'execution_target_json',
      'extra_json',
      'registration_json',
    ].filter((col) => sessionCols.has(col));

    const row = db
      .prepare(`SELECT ${wantedCols.join(', ')} FROM chat_sessions WHERE session_id = ?`)
      .get(sessionId) as Record<string, unknown> | undefined;

    if (row === undefined) {
      return { dbExists: true, dbPath, registered: false, valid: false };
    }

    const issues: string[] = [];
    if (sessionCols.has('deleted_at') && row.deleted_at !== null && row.deleted_at !== undefined) {
      issues.push('deleted_at is set');
    }
    if (sessionCols.has('archived') && Number(row.archived ?? 0) !== 0) {
      issues.push('session is archived');
    }
    if (sessionCols.has('execution_target_json')) {
      try {
        const parsed = JSON.parse(String(row.execution_target_json ?? '{}')) as {
          workspace?: { path?: unknown };
        };
        if (typeof row.cwd === 'string' && parsed.workspace?.path !== row.cwd) {
          issues.push('execution_target_json.workspace.path !== cwd');
        }
      } catch {
        issues.push('invalid execution_target_json');
      }
    }
    if (sessionCols.has('extra_json') && typeof row.extra_json === 'string') {
      try {
        const extra = JSON.parse(row.extra_json) as Record<string, unknown>;
        if (extra.cliSessionReady === false) issues.push('extra_json.cliSessionReady=false');
      } catch {
        issues.push('invalid extra_json');
      }
    }

    if (typeof row.workspace_id === 'string' && row.workspace_id.length > 0) {
      const wsCols = tableColumns(db, 'workspaces');
      if (wsCols.has('workspace_id')) {
        const wsSelect = ['workspace_id', ...(wsCols.has('deleted_at') ? ['deleted_at'] : [])];
        const ws = db
          .prepare(`SELECT ${wsSelect.join(', ')} FROM workspaces WHERE workspace_id = ?`)
          .get(row.workspace_id) as Record<string, unknown> | undefined;
        if (ws === undefined || (wsCols.has('deleted_at') && ws.deleted_at !== null && ws.deleted_at !== undefined)) {
          issues.push('referenced workspace missing or deleted');
        }
      }
    }

    let messageCount: number | undefined;
    const msgCols = tableColumns(db, 'chat_session_messages');
    if (msgCols.has('session_id')) {
      const cntRow = db
        .prepare('SELECT COUNT(*) AS count FROM chat_session_messages WHERE session_id = ?')
        .get(sessionId) as { count?: unknown } | undefined;
      messageCount = Number(cntRow?.count ?? 0);
    }

    return {
      dbExists: true,
      dbPath,
      registered: true,
      valid: issues.length === 0,
      ...(issues.length > 0 ? { issue: issues.join('; ') } : {}),
      sessionId,
      ...(typeof row.workspace_id === 'string' ? { workspaceId: row.workspace_id } : {}),
      ...(typeof row.title === 'string' ? { title: row.title } : {}),
      ...(typeof row.cwd === 'string' ? { cwd: row.cwd } : {}),
      ...(typeof row.model === 'string' ? { model: row.model } : {}),
      ...(messageCount !== undefined ? { messageCount } : {}),
    };
  } finally {
    try {
      db.close();
    } catch {
      // 忽略关闭异常
    }
  }
}
