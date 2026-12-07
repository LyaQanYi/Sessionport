/**
 * Devin CLI / Devin Desktop 共用本地存储格式常量、路径解析与 SQLite schema。
 *
 * Devin Desktop（3.15.x）内嵌 devin CLI（3000.15.x），本地会话共同写入：
 *   ~/.local/share/devin/cli/sessions.db（Windows 默认 %APPDATA%\devin\cli\sessions.db）
 * 支持 env 覆盖：SESSIONPORT_DEVIN_HOME / CHISEL_SESSION_DB / DEVIN_SESSIONS_DIR / XDG_DATA_HOME。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ExportCaps } from '@sessionport/core';

export const DEVIN_AGENT = 'devin' as const;
export const DEVIN_FORMAT_VERSION = 'sqlite-v21';
export const DEVIN_DEFAULT_BACKEND = 'windsurf';
export const DEVIN_DEFAULT_MODEL = 'claude-sonnet-4';
export const DEVIN_DEFAULT_MODE = 'accept-edits';

export const DEVIN_CAPS: ExportCaps = {
  agent: DEVIN_AGENT,
  reasoning: 'plain',
  toolResults: 'separate',
  branching: true,
  subagents: true,
  modelPinned: false,
};

export interface DevinSessionRow {
  id: string;
  working_directory: string;
  backend_type: string;
  model: string;
  agent_mode: string;
  created_at: number;
  last_activity_at: number;
  title: string | null;
  main_chain_id: number | null;
  shell_last_seen_index: number | null;
  cogs_json: string | null;
  workspace_dirs: string | null;
  hidden: number;
  metadata: string | null;
}

export interface DevinMessageNodeRow {
  row_id?: number;
  session_id: string;
  node_id: number;
  parent_node_id: number | null;
  chat_message: string;
  created_at: number;
  metadata: string | null;
}

export interface DevinSubagentHeadRow {
  session_id: string;
  agent_id: string;
  chain_node_id: number;
  updated_at: number;
}

export interface DevinThinkingBlock {
  thinking: string;
  /** Rust acp/chisel 反序列化要求 signature 必须为 string（非 null） */
  signature: string;
  signature_type?: string;
  is_stale?: boolean;
}

export interface DevinToolCall {
  id: string;
  name: string;
  arguments: unknown;
  index?: number;
  kind?: string;
}

export interface DevinChatMessage {
  message_id?: string;
  role: string;
  content: unknown;
  thinking?: DevinThinkingBlock | null;
  tool_calls?: DevinToolCall[] | null;
  tool_call_id?: string | null;
  phase?: string | null;
  metadata?: {
    is_user_input?: boolean | null;
    created_at?: string;
    telemetry?: { source?: string; operation?: string };
    extensions?: Record<string, unknown>;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export interface DevinNodeMetadata {
  summarized_from?: number | null;
  num_tokens_preceding?: number | null;
  is_system_prefix?: boolean | null;
  extensions?: Record<string, unknown>;
  [k: string]: unknown;
}

export const REFINERY_MIGRATIONS: ReadonlyArray<readonly [number, string, string]> = [
  [1, 'initial_schema', '9244923949255133246'],
  [2, 'add_thinking_column', '14224532003883382682'],
  [3, 'add_prompt_history', '12622061916787456317'],
  [4, 'add_metadata_column', '10743897110053661924'],
  [5, 'message_forest', '9668121967925007678'],
  [6, 'add_node_metadata', '8078921727324108560'],
  [7, 'add_shell_context', '258551201440621856'],
  [8, 'add_session_cogs', '105359765896368723'],
  [9, 'add_rendered_commits', '3762685451217257726'],
  [10, 'add_workspace_dirs', '10474887258761036276'],
  [11, 'add_prompt_history_is_shell', '11375493059147639310'],
  [12, 'add_app_state', '14171664772219278324'],
  [13, 'rename_permission_mode_to_agent_mode', '14037567567567316550'],
  [14, 'tool_call_state', '9276893574920127698'],
  [15, 'add_hidden_column', '3632756168171233470'],
  [16, 'add_session_json_metadata', '4954231843905863386'],
  [17, 'subagent_heads', '14667725467225571654'],
  [18, 'tool_call_state_source_nodes', '14244171890362117183'],
  [19, 'add_message_search', '6147380107132451368'],
  [20, 'live_row_times', '5168998490651718395'],
  [21, 'window_tools', '2844764524263653625'],
];

const DEVIN_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS refinery_schema_history(
  version int4 PRIMARY KEY,
  name VARCHAR(255),
  applied_on VARCHAR(255),
  checksum VARCHAR(255)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  working_directory TEXT NOT NULL,
  backend_type TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  title TEXT,
  main_chain_id INTEGER,
  shell_last_seen_index INTEGER DEFAULT 0,
  cogs_json TEXT,
  workspace_dirs TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  metadata TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_activity ON sessions(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_hidden ON sessions(hidden);
CREATE TABLE IF NOT EXISTS prompt_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  is_shell INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_prompt_history_timestamp ON prompt_history(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_history_session ON prompt_history(session_id);
CREATE TABLE IF NOT EXISTS message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  parent_node_id INTEGER,
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id),
  UNIQUE(session_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_message_nodes_session ON message_nodes(session_id);
CREATE TABLE IF NOT EXISTS rendered_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  sequence_number INTEGER NOT NULL,
  rendered_html TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id),
  UNIQUE(session_id, sequence_number)
);
CREATE INDEX IF NOT EXISTS idx_rendered_commits_session ON rendered_commits(session_id, sequence_number);
CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_call_state (
  session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_call_json TEXT,
  tool_call_update_json TEXT,
  source_node_ids TEXT,
  PRIMARY KEY (session_id, tool_call_id),
  FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE TABLE IF NOT EXISTS subagent_heads (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  chain_node_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id),
  FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
  content,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61'
);
CREATE TRIGGER IF NOT EXISTS message_search_after_insert
AFTER INSERT ON message_nodes
WHEN CASE WHEN json_valid(new.chat_message) THEN
  (json_extract(new.chat_message, '$.role') = 'assistant'
   OR (json_extract(new.chat_message, '$.role') = 'user'
       AND json_extract(new.chat_message, '$.metadata.is_user_input') = 1))
  AND typeof(json_extract(new.chat_message, '$.content')) = 'text'
  AND json_extract(new.chat_message, '$.content') <> ''
ELSE 0 END
BEGIN
  INSERT INTO message_search (rowid, content)
  VALUES (new.row_id, json_extract(new.chat_message, '$.content'));
END;
CREATE TRIGGER IF NOT EXISTS message_search_after_delete
AFTER DELETE ON message_nodes
BEGIN
  DELETE FROM message_search WHERE rowid = old.row_id;
END;
CREATE TRIGGER IF NOT EXISTS message_search_after_update
AFTER UPDATE OF chat_message ON message_nodes
BEGIN
  DELETE FROM message_search WHERE rowid = old.row_id;
  INSERT INTO message_search (rowid, content)
  SELECT new.row_id, json_extract(new.chat_message, '$.content')
   WHERE CASE WHEN json_valid(new.chat_message) THEN
     (json_extract(new.chat_message, '$.role') = 'assistant'
      OR (json_extract(new.chat_message, '$.role') = 'user'
          AND json_extract(new.chat_message, '$.metadata.is_user_input') = 1))
     AND typeof(json_extract(new.chat_message, '$.content')) = 'text'
     AND json_extract(new.chat_message, '$.content') <> ''
   ELSE 0 END;
END;
CREATE TABLE IF NOT EXISTS live_row_times (
  session_id TEXT NOT NULL,
  row_key TEXT NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (session_id, row_key)
);
CREATE TABLE IF NOT EXISTS session_window_tools (
  session_id TEXT PRIMARY KEY,
  window_tools_json TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
`;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDbFilePath(pathLike: string): boolean {
  const lower = pathLike.trim().toLowerCase();
  return lower.endsWith('.db') || lower.endsWith('.sqlite');
}

function firstNonEmpty(values: Array<string | undefined>): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

export function devinDataDir(explicitHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicitHome !== undefined && explicitHome.trim().length > 0) {
    const abs = resolve(explicitHome.trim());
    return isDbFilePath(abs) ? dirname(abs) : abs;
  }
  const explicit = firstNonEmpty([env['SESSIONPORT_DEVIN_HOME']]);
  if (explicit !== undefined) {
    const abs = resolve(explicit);
    return isDbFilePath(abs) ? dirname(abs) : abs;
  }
  const dbEnv = firstNonEmpty([env['CHISEL_SESSION_DB']]);
  if (dbEnv !== undefined) {
    return dirname(resolve(dbEnv));
  }
  const sessionsDir = firstNonEmpty([env['DEVIN_SESSIONS_DIR']]);
  if (sessionsDir !== undefined) {
    return resolve(sessionsDir);
  }
  const home = homedir();
  if (process.platform === 'win32') {
    const appData = firstNonEmpty([env['APPDATA']]) ?? join(home, 'AppData', 'Roaming');
    const localAppData = firstNonEmpty([env['LOCALAPPDATA']]) ?? join(home, 'AppData', 'Local');
    const candidates = [
      join(appData, 'devin', 'cli'),
      join(localAppData, 'devin', 'cli'),
      join(home, '.local', 'share', 'devin', 'cli'),
    ];
    return (
      candidates.find((dir) => existsSync(join(dir, 'sessions.db'))) ??
      candidates.find((dir) => existsSync(dir)) ??
      candidates[0]!
    );
  }
  const xdgData = firstNonEmpty([env['XDG_DATA_HOME']]) ?? join(home, '.local', 'share');
  return join(xdgData, 'devin', 'cli');
}

export function devinDbPath(explicitHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicitHome !== undefined && explicitHome.trim().length > 0) {
    const abs = resolve(explicitHome.trim());
    if (isDbFilePath(abs)) return abs;
    const candidates = [
      join(abs, 'sessions.db'),
      join(abs, 'devin', 'cli', 'sessions.db'),
      join(abs, 'cli', 'sessions.db'),
    ];
    return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
  }
  const explicit = firstNonEmpty([env['SESSIONPORT_DEVIN_HOME']]);
  if (explicit !== undefined) {
    const abs = resolve(explicit);
    if (isDbFilePath(abs)) return abs;
    return [join(abs, 'sessions.db'), join(abs, 'devin', 'cli', 'sessions.db'), join(abs, 'cli', 'sessions.db')].find((p) =>
      existsSync(p),
    ) ?? join(abs, 'sessions.db');
  }
  const dbEnv = firstNonEmpty([env['CHISEL_SESSION_DB']]);
  if (dbEnv !== undefined) return resolve(dbEnv);
  return join(devinDataDir(undefined, env), 'sessions.db');
}

export interface ParsedDevinInput {
  dbPath: string;
  sessionId: string;
  subagentId?: string;
}

export function parseDevinInput(input: string, home?: string): ParsedDevinInput {
  const trimmed = input.trim().replace(/^devin(?:-(?:cli|desktop))?:/i, '');
  if (trimmed.length === 0) {
    throw new Error('Devin 读取需要 <sessionId> 或 <sessions.db>#<sessionId>');
  }

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx > 0) {
    const left = trimmed.slice(0, hashIdx);
    const right = trimmed.slice(hashIdx + 1);
    const leftLooksLikeDb =
      isDbFilePath(left) || left.includes('/') || left.includes('\\') || (isAbsolute(left) && existsSync(left));
    if (leftLooksLikeDb) {
      const dbPath = resolve(left);
      if (right.length === 0) {
        throw new Error('Devin 数据库路径后缺少 #<sessionId>: ' + input);
      }
      const subIdx = right.indexOf('#sub:');
      if (subIdx > 0) {
        return {
          dbPath,
          sessionId: right.slice(0, subIdx),
          subagentId: right.slice(subIdx + 5) || undefined,
        };
      }
      return { dbPath, sessionId: right };
    }
    if (right.startsWith('sub:')) {
      return {
        dbPath: devinDbPath(home),
        sessionId: left,
        subagentId: right.slice(4) || undefined,
      };
    }
  }

  if (isDbFilePath(trimmed)) {
    throw new Error('Devin 读取需要指定会话 id（例如 ' + trimmed + '#<sessionId>）');
  }
  return {
    dbPath: devinDbPath(home),
    sessionId: trimmed,
  };
}

export function findDevinCliBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = firstNonEmpty([env['DEVIN_BIN']]);
  if (explicit !== undefined && existsSync(explicit)) return explicit;

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = firstNonEmpty([env['LOCALAPPDATA']]) ?? join(homedir(), 'AppData', 'Local');
    candidates.push(
      join(localAppData, 'Programs', 'Devin', 'resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin.exe'),
    );
  } else {
    if (process.platform === 'darwin') {
      candidates.push(
        '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin',
        join(homedir(), 'Applications', 'Devin.app', 'Contents', 'Resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin'),
      );
    }
    candidates.push(
      join(homedir(), '.local', 'bin', 'devin'),
      '/opt/homebrew/bin/devin',
      '/usr/local/bin/devin',
    );
  }
  return candidates.find((p) => existsSync(p));
}

export function ensureDevinDatabase(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    .get() as { name?: string } | undefined;
  if (existing === undefined) {
    db.exec(DEVIN_SCHEMA_DDL);
    const nowIso = new Date().toISOString();
    const insMigration = db.prepare(
      'INSERT OR IGNORE INTO refinery_schema_history (version, name, applied_on, checksum) VALUES (?, ?, ?, ?)',
    );
    for (const [ver, name, checksum] of REFINERY_MIGRATIONS) {
      insMigration.run(ver, name, nowIso, checksum);
    }
    db.prepare('INSERT OR IGNORE INTO app_state (key, value) VALUES (?, ?)').run('schema_compat_version', '0');
  }
  return db;
}

export function epochToIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = value < 1e11 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function isoToEpochSec(iso?: string, fallbackSec: number = Math.floor(Date.now() / 1000)): number {
  if (iso === undefined) return fallbackSec;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return fallbackSec;
  return Math.max(0, Math.floor(ms / 1000));
}

export function hasSqliteTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return row !== undefined;
}
