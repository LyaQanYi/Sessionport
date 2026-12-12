/**
 * opencode 会话列表（只读 sqlite，不解析消息/part 表）。
 *
 * 数据源：<数据目录>/opencode.db（默认 ~/.local/share/opencode；可用 $OPENCODE_DB 覆盖）
 * - 兼容 2.x（`session_v2` 表）与 1.x（`session` 表）；两张表共存时优先 `session_v2` 并按 id 去重
 * - 只读 id/title/directory/time_created/time_updated/parent_id/time_archived
 * - 用 node:sqlite 的 readOnly 模式打开，绝不写库；DB 文件的 -wal 由 sqlite 自己处理
 *
 * 容错：db 文件不存在或两张表都不存在返回 []；表结构缺列时按实际列降级查询。
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { expandHome, finalizeSessionList, hasSqliteTable, openSqliteSafe } from '@sessionport/core';
import type { ListSessionsOptions, SessionSummary } from '@sessionport/core';

import { opencodeDbPath } from './wire.ts';

export interface OpencodeListOptions extends ListSessionsOptions {
  /** 直接指定 opencode.db；优先于 home。home 也可以直接传 db 文件路径 */
  dbPath?: string;
}

function readTableSessions(
  db: DatabaseSync,
  tableName: 'session_v2' | 'session',
  dbPath: string,
  seenIds: Set<string>,
  includeChildren: boolean,
): SessionSummary[] {
  if (!hasSqliteTable(db, tableName)) return [];

  const columns = new Set<string>();
  for (const row of db.prepare('PRAGMA table_info(' + tableName + ')').all() as Array<Record<string, unknown>>) {
    if (typeof row['name'] === 'string') columns.add(row['name']);
  }
  if (!columns.has('id')) return [];
  const select = ['id'];
  for (const col of ['title', 'directory', 'time_created', 'time_updated', 'parent_id', 'time_archived']) {
    if (columns.has(col)) select.push(col);
  }
  const order = columns.has('time_updated') ? ' ORDER BY time_updated DESC' : '';
  const rows = db.prepare('SELECT ' + select.join(', ') + ' FROM ' + tableName + order).all() as Array<Record<string, unknown>>;

  const summaries: SessionSummary[] = [];
  for (const row of rows) {
    const sessionId = textOf(row['id']);
    if (sessionId === undefined || seenIds.has(sessionId)) continue;
    seenIds.add(sessionId);
    const parentSessionId = textOf(row['parent_id']);
    if (!includeChildren && parentSessionId !== undefined) continue;
    const summary: SessionSummary = {
      agent: 'opencode',
      sessionId,
      nativePath: dbPath,
      resumeHint: 'opencode run --session ' + sessionId,
    };
    const title = textOf(row['title']);
    if (title !== undefined) summary.title = title;
    const cwd = textOf(row['directory']);
    if (cwd !== undefined) summary.cwd = cwd;
    const createdAt = msToIso(row['time_created']);
    if (createdAt !== undefined) summary.createdAt = createdAt;
    const updatedAt = msToIso(row['time_updated']);
    if (updatedAt !== undefined) summary.updatedAt = updatedAt;
    if (parentSessionId !== undefined) summary.parentSessionId = parentSessionId;
    if (row['time_archived'] !== undefined && row['time_archived'] !== null) summary.archived = true;
    summaries.push(summary);
  }
  return summaries;
}

export async function listOpencodeSessions(options: OpencodeListOptions = {}): Promise<SessionSummary[]> {
  const dbPath = await resolveDbPath(options);
  if (dbPath === undefined || !existsSync(dbPath)) return [];

  const includeChildren = options.includeChildren === true;
  const db = openSqliteSafe(dbPath, { readonly: true });
  try {
    const seenIds = new Set<string>();
    const summaries: SessionSummary[] = [
      ...readTableSessions(db, 'session_v2', dbPath, seenIds, includeChildren),
      ...readTableSessions(db, 'session', dbPath, seenIds, includeChildren),
    ];
    return finalizeSessionList(summaries, options.limit);
  } finally {
    db.close();
  }
}

/** 解析 db 路径：dbPath > home（文件则直接用，目录则优先 <home>/opencode.db，其次兼容 <home>/opencode/opencode.db）> 默认规则 */
async function resolveDbPath(options: OpencodeListOptions): Promise<string | undefined> {
  const explicit = textOf(options.dbPath);
  if (explicit !== undefined) return expandHome(explicit);
  const rawHome = textOf(options.home);
  if (rawHome !== undefined) {
    const home = expandHome(rawHome);
    if (home.endsWith('.db')) return home;
    const info = await stat(home).catch(() => undefined);
    if (info !== undefined && info.isFile()) return home;
    const directDb = join(home, 'opencode.db');
    if (existsSync(directDb)) return directDb;
    const nestedDb = join(home, 'opencode', 'opencode.db');
    if (existsSync(nestedDb)) return nestedDb;
    return directDb;
  }
  return opencodeDbPath();
}

function msToIso(value: unknown): string | undefined {
  const ms = typeof value === 'bigint' ? Number(value) : value;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
