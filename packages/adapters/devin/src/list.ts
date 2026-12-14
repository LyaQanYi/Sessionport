/**
 * Devin 会话列表（只读元数据，不解析全量消息树）。
 *
 * 读取 ~/.local/share/devin/cli/sessions.db 的 sessions 表（与 Devin Desktop 共用）。
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { finalizeSessionList, openSqliteSafe } from '@sessionport/core';
import type { ListSessionsOptions, SessionSummary } from '@sessionport/core';

import { DEVIN_AGENT, devinDbPath, epochToIso, hasSqliteTable } from './wire.ts';
import type { DevinSessionRow, DevinSubagentHeadRow } from './wire.ts';

function clipText(text: string, maxLen: number = 80): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function firstUserTitle(db: DatabaseSync, sessionId: string): string | undefined {
  try {
    const rows = db
      .prepare(
        "SELECT json_extract(chat_message, '$.content') AS content FROM message_nodes WHERE session_id = ? AND json_extract(chat_message, '$.role') = 'user' AND json_extract(chat_message, '$.metadata.is_user_input') = 1 ORDER BY node_id ASC LIMIT 3",
      )
      .all(sessionId) as Array<{ content?: unknown }>;
    for (const row of rows) {
      if (typeof row.content === 'string' && row.content.trim().length > 0) {
        return clipText(row.content);
      }
    }
  } catch {
    // 忽略 JSON 解析或查询异常
  }
  return undefined;
}

export async function listDevinSessions(options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
  const dbPath = devinDbPath(options.home);
  if (!existsSync(dbPath)) return [];

  let db: DatabaseSync;
  try {
    db = openSqliteSafe(dbPath, { readonly: true });
  } catch {
    return [];
  }

  try {
    if (!hasSqliteTable(db, 'sessions')) return [];
    const rows = db
      .prepare(
        'SELECT id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id, hidden FROM sessions WHERE COALESCE(hidden, 0) = 0 ORDER BY last_activity_at DESC',
      )
      .all() as unknown as DevinSessionRow[];

    const summaries: SessionSummary[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || row.id.trim().length === 0) continue;
      const title =
        typeof row.title === 'string' && row.title.trim().length > 0
          ? row.title.trim()
          : firstUserTitle(db, row.id);
      const createdAt = epochToIso(row.created_at);
      const updatedAt = epochToIso(row.last_activity_at) ?? createdAt;

      summaries.push({
        agent: DEVIN_AGENT,
        sessionId: row.id,
        ...(title !== undefined ? { title } : {}),
        ...(typeof row.working_directory === 'string' && row.working_directory.trim().length > 0
          ? { cwd: row.working_directory.trim() }
          : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        nativePath: dbPath,
        resumeHint: 'devin -r ' + row.id,
      });
    }

    if (options.includeChildren === true && hasSqliteTable(db, 'subagent_heads')) {
      const subRows = db
        .prepare('SELECT session_id, agent_id, chain_node_id, updated_at FROM subagent_heads ORDER BY updated_at DESC')
        .all() as unknown as DevinSubagentHeadRow[];
      const parentById = new Map(summaries.map((item) => [item.sessionId, item]));
      for (const sub of subRows) {
        const parent = parentById.get(sub.session_id);
        if (parent === undefined) continue;
        const subUpdated = epochToIso(sub.updated_at) ?? parent.updatedAt;
        summaries.push({
          agent: DEVIN_AGENT,
          sessionId: sub.session_id + '#sub:' + sub.agent_id,
          parentSessionId: sub.session_id,
          title: sub.agent_id,
          ...(parent.cwd !== undefined ? { cwd: parent.cwd } : {}),
          ...(parent.createdAt !== undefined ? { createdAt: parent.createdAt } : {}),
          ...(subUpdated !== undefined ? { updatedAt: subUpdated } : {}),
          nativePath: dbPath,
        });
      }
    }

    return finalizeSessionList(summaries, options.limit);
  } finally {
    db.close();
  }
}
