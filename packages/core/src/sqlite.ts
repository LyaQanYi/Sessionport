import { DatabaseSync } from 'node:sqlite';

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface OpenSqliteSafeOptions {
  readonly?: boolean;
  busyTimeoutMs?: number;
}

/**
 * 统一安全打开 SQLite 连接：自动设置 PRAGMA busy_timeout（默认 5000ms），
 * 防止目标客户端并发占用时立即 SQLITE_BUSY 失败。
 */
export function openSqliteSafe(dbPath: string, options: OpenSqliteSafeOptions = {}): DatabaseSync {
  const db =
    options.readonly === true
      ? new DatabaseSync(dbPath, { readOnly: true })
      : new DatabaseSync(dbPath);
  const timeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
}

/** 检查指定表名是否存在于当前 SQLite 数据库中 */
export function hasSqliteTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return row !== undefined;
}

/**
 * 在 BEGIN IMMEDIATE / COMMIT / safe ROLLBACK 事务中执行写操作。
 */
export function runSqliteTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure when transaction is no longer active
    }
    throw err;
  }
}
