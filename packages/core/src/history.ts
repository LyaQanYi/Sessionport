import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { AdapterWriteOutcome } from './adapter.ts';
import { withStateLock, writeFileAtomic } from './io.ts';
import type { AgentId } from './ir.ts';
import {
  emptyRegistry,
  findRef,
  loadRegistry,
  refKeyOf,
  registryPath,
  removeRef,
  saveRegistry,
  sessionportHome,
  upsertRef,
} from './registry.ts';
import type { ExternalRef, RegistryFile } from './registry.ts';

export type HistoryAction = 'push' | 'sync' | 'merge-back' | 'desktop-migrate' | 'batch-import';

export interface FileSnapshot {
  path: string;
  existed: boolean;
  /** 相对 <opDir>/files/ 的文件名 */
  backupFile?: string;
  bytes?: number;
}

export interface RegistryDeltaEntry {
  /** 唯一键：<sourceKey>\0<target> */
  refKey: string;
  sourceKey: string;
  target: AgentId;
  /** 操作前的记录（若为新增则为 undefined） */
  previousEntry?: ExternalRef;
  /** 操作后的记录（若为删除则为 undefined） */
  newEntry?: ExternalRef;
}

export interface RegistrySnapshot {
  existed: boolean;
  backupFile?: string;
  /** 按 refKey 记录本次操作引起的差量变化（用于非 LIFO 安全回滚） */
  deltas?: RegistryDeltaEntry[];
}

export interface CursorUndoInfo {
  dbPath: string;
  composerId: string;
  backupPath?: string;
}

export interface BatchHistoryItem {
  sourceKey: string;
  sourceAgent?: AgentId;
  title?: string;
  targetId: string;
  paths: string[];
}

export interface BatchHistorySummary {
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  archivePath?: string;
  items: BatchHistoryItem[];
}

export interface HistoryRecord {
  version: 1;
  id: string;
  createdAt: string;
  action: HistoryAction;
  sourceKey: string;
  target: AgentId;
  targetId: string;
  targetHome?: string;
  files: FileSnapshot[];
  registry?: RegistrySnapshot;
  cursor?: CursorUndoInfo;
  cursorBackups?: CursorUndoInfo[];
  batch?: BatchHistorySummary;
  caveats: string[];
  undoneAt?: string;
}

export interface UndoPlan {
  opId: string;
  filesToRestore: string[];
  filesToDelete: string[];
  restoreRegistry: boolean;
  deleteRegistry: boolean;
  cursorBackupPath?: string;
  caveats: string[];
}

export interface UndoResult {
  opId: string;
  dryRun: boolean;
  restoredFiles: string[];
  deletedFiles: string[];
  missingFiles: string[];
  registryRestored: boolean;
  registryDeleted: boolean;
  cursorRestored: boolean;
  caveats: string[];
}

export interface BeginBackupOptions {
  stateHome?: string;
  action: HistoryAction;
  sourceKey: string;
  target: AgentId;
  targetId: string;
  targetHome?: string;
  plannedPaths: string[];
  includeRegistry?: boolean;
  caveats?: string[];
}

export interface FinalizeBackupExtra {
  targetId?: string;
  actualPaths?: string[];
  cursor?: CursorUndoInfo;
  caveats?: string[];
  /** 可选显式传入本次操作的 registry 差量；省略时在 finalize 自动比对前后 registry.json */
  registryDeltas?: RegistryDeltaEntry[];
}

export interface BackupHandle {
  id: string;
  dir: string;
  cursorBackupDir: string;
  record: HistoryRecord;
  finalize(extra?: FinalizeBackupExtra): HistoryRecord;
  abort(): void;
}

export interface BeginBatchBackupOptions {
  stateHome?: string;
  target: AgentId;
  targetHome?: string;
  includeRegistry?: boolean;
  caveats?: string[];
  archivePath?: string;
}

export interface BatchRecordItemInput {
  sourceKey: string;
  sourceAgent?: AgentId;
  title?: string;
  targetId: string;
  actualPaths?: string[];
  cursor?: CursorUndoInfo;
  caveats?: string[];
  /** 可选显式记录本条目在锁内产生的精确 registry 差量，避免并发写时整表 diff 误捕他进程改动 */
  registryDelta?: RegistryDeltaEntry;
}

export interface BatchBackupHandle {
  id: string;
  dir: string;
  cursorBackupDir: string;
  record: HistoryRecord;
  snapshotPaths(plannedPaths: readonly string[]): void;
  recordItem(item: BatchRecordItemInput): void;
  finalize(summary: Omit<BatchHistorySummary, 'items' | 'archivePath'>): HistoryRecord;
  abort(): void;
}

let lastStampMs = 0;

function nextMonotonicDate(): Date {
  const now = Date.now();
  lastStampMs = now > lastStampMs ? now : lastStampMs + 1;
  return new Date(lastStampMs);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  writeFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n');
}

function copyFileAtomic(sourcePath: string, destPath: string): void {
  writeFileAtomic(destPath, readFileSync(sourcePath));
}

function isSafeOpId(opId: string): boolean {
  return /^[A-Za-z0-9._-]+$/u.test(opId) && !opId.includes('..');
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function historyRootDir(stateHome?: string): string {
  return join(sessionportHome(stateHome), 'history');
}

export function createOperationId(now: Date = new Date()): string {
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    String(now.getUTCFullYear()) +
    pad2(now.getUTCMonth() + 1) +
    pad2(now.getUTCDate()) +
    'T' +
    pad2(now.getUTCHours()) +
    pad2(now.getUTCMinutes()) +
    pad2(now.getUTCSeconds()) +
    'Z';
  return stamp + '-' + randomBytes(4).toString('hex');
}

/** 收集一次写出的全部目标路径（主文件 + 子代理文件与 meta 文件） */
export function collectOutcomePaths(outcome: AdapterWriteOutcome): string[] {
  const raw: string[] = [...outcome.paths];
  const children = outcome.report.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (!child || typeof child !== 'object') continue;
      const entry = child as { filePath?: unknown; metaPath?: unknown };
      if (typeof entry.filePath === 'string' && entry.filePath.length > 0) raw.push(entry.filePath);
      if (typeof entry.metaPath === 'string' && entry.metaPath.length > 0) raw.push(entry.metaPath);
    }
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0) continue;
    const abs = resolve(item);
    if (seen.has(abs)) continue;
    seen.add(abs);
    resolved.push(abs);
  }
  return resolved;
}

function registryMapFrom(registry: RegistryFile): Map<string, ExternalRef> {
  const map = new Map<string, ExternalRef>();
  for (const ref of registry.refs) {
    map.set(refKeyOf(ref.sourceKey, ref.target), structuredClone(ref));
  }
  return map;
}

function computeRegistryDeltas(beforeMap: Map<string, ExternalRef>, stateHome?: string): RegistryDeltaEntry[] {
  const regFile = registryPath(stateHome);
  const afterRegistry = existsSync(regFile) && statSync(regFile).isFile() ? loadRegistry(stateHome) : emptyRegistry();
  const afterMap = registryMapFrom(afterRegistry);
  const keys = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const deltas: RegistryDeltaEntry[] = [];
  for (const refKey of keys) {
    const prev = beforeMap.get(refKey);
    const next = afterMap.get(refKey);
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    const sample = next ?? prev;
    if (!sample) continue;
    deltas.push({
      refKey,
      sourceKey: sample.sourceKey,
      target: sample.target,
      ...(prev !== undefined ? { previousEntry: prev } : {}),
      ...(next !== undefined ? { newEntry: next } : {}),
    });
  }
  return deltas;
}

function createBackupScaffold(opts: { stateHome?: string; includeRegistry?: boolean }): {
  id: string;
  now: Date;
  dir: string;
  filesDir: string;
  cursorBackupDir: string;
  registry?: RegistrySnapshot;
  beforeRegistryMap?: Map<string, ExternalRef>;
} {
  const now = nextMonotonicDate();
  const root = historyRootDir(opts.stateHome);
  let id = createOperationId(now);
  let dir = join(root, id);
  while (existsSync(dir)) {
    id = createOperationId(now);
    dir = join(root, id);
  }
  const filesDir = join(dir, 'files');
  const cursorBackupDir = join(dir, 'cursor-backup');
  mkdirSync(filesDir, { recursive: true });

  let registry: RegistrySnapshot | undefined;
  let beforeRegistryMap: Map<string, ExternalRef> | undefined;
  if (opts.includeRegistry === true) {
    const regFile = registryPath(opts.stateHome);
    if (existsSync(regFile) && statSync(regFile).isFile()) {
      copyFileSync(regFile, join(filesDir, 'registry.json.bak'));
      beforeRegistryMap = registryMapFrom(loadRegistry(opts.stateHome));
      registry = { existed: true, backupFile: 'registry.json.bak' };
    } else {
      beforeRegistryMap = new Map<string, ExternalRef>();
      registry = { existed: false };
    }
  }
  return {
    id,
    now,
    dir,
    filesDir,
    cursorBackupDir,
    ...(registry !== undefined ? { registry } : {}),
    ...(beforeRegistryMap !== undefined ? { beforeRegistryMap } : {}),
  };
}

function appendPlannedSnapshots(
  files: FileSnapshot[],
  seenPaths: Set<string>,
  filesDir: string,
  plannedPaths: readonly string[],
): void {
  for (const p of plannedPaths) {
    if (typeof p !== 'string' || p.length === 0) continue;
    const absPath = resolve(p);
    if (seenPaths.has(absPath)) continue;
    seenPaths.add(absPath);

    if (existsSync(absPath)) {
      const stat = statSync(absPath);
      if (stat.isFile()) {
        const backupFile = String(files.length) + '.bak';
        copyFileSync(absPath, join(filesDir, backupFile));
        files.push({ path: absPath, existed: true, backupFile, bytes: stat.size });
        continue;
      }
    }
    files.push({ path: absPath, existed: false });
  }
}

function appendActualNewPaths(
  files: FileSnapshot[],
  seenPaths: Set<string>,
  actualPaths: readonly string[],
): void {
  for (const p of actualPaths) {
    if (typeof p !== 'string' || p.length === 0) continue;
    const abs = resolve(p);
    if (seenPaths.has(abs)) continue;
    seenPaths.add(abs);
    files.push({ path: abs, existed: false });
  }
}

export function beginBackup(opts: BeginBackupOptions): BackupHandle {
  const scaffold = createBackupScaffold({ stateHome: opts.stateHome, includeRegistry: opts.includeRegistry });
  const files: FileSnapshot[] = [];
  const seenPaths = new Set<string>();
  appendPlannedSnapshots(files, seenPaths, scaffold.filesDir, opts.plannedPaths);

  const record: HistoryRecord = {
    version: 1,
    id: scaffold.id,
    createdAt: scaffold.now.toISOString(),
    action: opts.action,
    sourceKey: opts.sourceKey,
    target: opts.target,
    targetId: opts.targetId,
    ...(opts.targetHome !== undefined ? { targetHome: opts.targetHome } : {}),
    files,
    ...(scaffold.registry !== undefined ? { registry: scaffold.registry } : {}),
    caveats: dedupeStrings(opts.caveats ?? []),
  };

  let closed = false;
  return {
    id: scaffold.id,
    dir: scaffold.dir,
    cursorBackupDir: scaffold.cursorBackupDir,
    record,
    finalize(extra: FinalizeBackupExtra = {}): HistoryRecord {
      if (closed) return record;
      closed = true;
      if (extra.targetId !== undefined) record.targetId = extra.targetId;
      if (Array.isArray(extra.actualPaths)) {
        appendActualNewPaths(record.files, seenPaths, extra.actualPaths);
      }
      if (extra.cursor !== undefined) record.cursor = extra.cursor;
      if (Array.isArray(extra.caveats) && extra.caveats.length > 0) {
        record.caveats = dedupeStrings([...record.caveats, ...extra.caveats]);
      }
      if (record.registry !== undefined) {
        record.registry.deltas =
          extra.registryDeltas ?? computeRegistryDeltas(scaffold.beforeRegistryMap ?? new Map(), opts.stateHome);
      }
      writeJsonAtomic(join(scaffold.dir, 'manifest.json'), record);
      pruneHistory(opts.stateHome, 50);
      return record;
    },
    abort(): void {
      if (closed) return;
      closed = true;
      rmSync(scaffold.dir, { recursive: true, force: true });
    },
  };
}

export function beginBatchBackup(opts: BeginBatchBackupOptions): BatchBackupHandle {
  const scaffold = createBackupScaffold({ stateHome: opts.stateHome, includeRegistry: opts.includeRegistry });
  const files: FileSnapshot[] = [];
  const seenPaths = new Set<string>();
  const batchItems: BatchHistoryItem[] = [];
  const cursorBackups: CursorUndoInfo[] = [];
  const explicitDeltas = new Map<string, RegistryDeltaEntry>();

  const record: HistoryRecord = {
    version: 1,
    id: scaffold.id,
    createdAt: scaffold.now.toISOString(),
    action: 'batch-import',
    sourceKey: 'batch:pending',
    target: opts.target,
    targetId: 'batch(0)',
    ...(opts.targetHome !== undefined ? { targetHome: opts.targetHome } : {}),
    files,
    ...(scaffold.registry !== undefined ? { registry: scaffold.registry } : {}),
    caveats: dedupeStrings(opts.caveats ?? []),
  };

  let closed = false;
  return {
    id: scaffold.id,
    dir: scaffold.dir,
    cursorBackupDir: scaffold.cursorBackupDir,
    record,
    snapshotPaths(plannedPaths: readonly string[]): void {
      if (closed) return;
      appendPlannedSnapshots(files, seenPaths, scaffold.filesDir, plannedPaths);
    },
    recordItem(item: BatchRecordItemInput): void {
      if (closed) return;
      const actualPaths = dedupeStrings((item.actualPaths ?? []).filter((p) => p.length > 0).map((p) => resolve(p)));
      appendActualNewPaths(files, seenPaths, actualPaths);
      if (item.cursor !== undefined) {
        cursorBackups.push(item.cursor);
        if (record.cursor === undefined) record.cursor = item.cursor;
      }
      if (item.caveats && item.caveats.length > 0) {
        record.caveats = dedupeStrings([...record.caveats, ...item.caveats]);
      }
      if (item.registryDelta !== undefined) {
        const key = refKeyOf(item.registryDelta.sourceKey, item.registryDelta.target);
        const existing = explicitDeltas.get(key);
        if (existing !== undefined) {
          explicitDeltas.set(key, {
            ...existing,
            ...(item.registryDelta.newEntry !== undefined ? { newEntry: structuredClone(item.registryDelta.newEntry) } : {}),
          });
        } else {
          explicitDeltas.set(key, structuredClone(item.registryDelta));
        }
      }
      batchItems.push({
        sourceKey: item.sourceKey,
        ...(item.sourceAgent !== undefined ? { sourceAgent: item.sourceAgent } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
        targetId: item.targetId,
        paths: actualPaths,
      });
    },
    finalize(summary: Omit<BatchHistorySummary, 'items' | 'archivePath'>): HistoryRecord {
      if (closed) return record;
      closed = true;
      record.sourceKey = 'batch:' + summary.succeeded + '/' + summary.total;
      record.targetId = 'batch(' + summary.succeeded + ')';
      if (cursorBackups.length > 0) record.cursorBackups = cursorBackups;
      record.batch = {
        ...summary,
        ...(opts.archivePath !== undefined ? { archivePath: opts.archivePath } : {}),
        items: batchItems,
      };
      if (record.registry !== undefined) {
        record.registry.deltas =
          explicitDeltas.size > 0
            ? [...explicitDeltas.values()]
            : computeRegistryDeltas(scaffold.beforeRegistryMap ?? new Map(), opts.stateHome);
      }
      writeJsonAtomic(join(scaffold.dir, 'manifest.json'), record);
      pruneHistory(opts.stateHome, 50);
      return record;
    },
    abort(): void {
      if (closed) return;
      closed = true;
      rmSync(scaffold.dir, { recursive: true, force: true });
    },
  };
}

function readManifestFromDir(dir: string): HistoryRecord | undefined {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<HistoryRecord>;
    if (parsed.version !== 1 || typeof parsed.id !== 'string' || !Array.isArray(parsed.files)) return undefined;
    return parsed as HistoryRecord;
  } catch {
    return undefined;
  }
}

export function listHistory(stateHome?: string, limit = 50): HistoryRecord[] {
  const root = historyRootDir(stateHome);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  const records: HistoryRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const record = readManifestFromDir(join(root, entry.name));
    if (record) records.push(record);
  }
  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return limit > 0 ? records.slice(0, limit) : records;
}

export function pruneHistory(stateHome?: string, keep = 50): number {
  const safeKeep = Math.max(0, keep);
  const all = listHistory(stateHome, 0);
  if (all.length <= safeKeep) return 0;
  const root = historyRootDir(stateHome);
  let removed = 0;
  for (const record of all.slice(safeKeep)) {
    if (!isSafeOpId(record.id)) continue;
    rmSync(join(root, record.id), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

export function loadHistoryRecord(opId: string, stateHome?: string): HistoryRecord | undefined {
  if (!isSafeOpId(opId)) return undefined;
  return readManifestFromDir(join(historyRootDir(stateHome), opId));
}

export function latestUndoableRecord(stateHome?: string): HistoryRecord | undefined {
  return listHistory(stateHome, 0).find((record) => record.undoneAt === undefined);
}

export function planUndo(record: HistoryRecord): UndoPlan {
  const filesToRestore: string[] = [];
  const filesToDelete: string[] = [];
  for (const file of record.files) {
    if (file.existed) filesToRestore.push(file.path);
    else filesToDelete.push(file.path);
  }
  const firstCursorPath = record.cursor?.backupPath ?? record.cursorBackups?.find((c) => c.backupPath !== undefined)?.backupPath;
  return {
    opId: record.id,
    filesToRestore,
    filesToDelete,
    restoreRegistry: record.registry?.existed === true,
    deleteRegistry: record.registry?.existed === false,
    ...(firstCursorPath !== undefined ? { cursorBackupPath: firstCursorPath } : {}),
    caveats: [...record.caveats],
  };
}

export async function applyUndo(
  record: HistoryRecord,
  opts: {
    stateHome?: string;
    dryRun?: boolean;
    restoreCursor?: (backupPath: string) => Promise<void> | void;
  } = {},
): Promise<UndoResult> {
  if (record.undoneAt !== undefined) {
    throw new Error('操作 ' + record.id + ' 已经撤销过（' + record.undoneAt + '）');
  }

  const plan = planUndo(record);
  const caveats = [...plan.caveats];
  if (opts.dryRun === true) {
    return {
      opId: record.id,
      dryRun: true,
      restoredFiles: plan.filesToRestore,
      deletedFiles: plan.filesToDelete,
      missingFiles: [],
      registryRestored: plan.restoreRegistry,
      registryDeleted: plan.deleteRegistry,
      cursorRestored: false,
      caveats,
    };
  }

  const opDir = join(historyRootDir(opts.stateHome), record.id);
  const filesDir = join(opDir, 'files');

  // 恢复前先校验所有备份源都存在，避免半途失败
  for (const file of record.files) {
    if (!file.existed) continue;
    const backupFile = file.backupFile ? join(filesDir, file.backupFile) : undefined;
    if (!backupFile || !existsSync(backupFile)) {
      throw new Error('缺少备份文件，无法恢复 ' + file.path + ': ' + (backupFile ?? '(empty)'));
    }
  }
  if (record.registry?.deltas === undefined && record.registry?.existed === true) {
    const regBackup = record.registry.backupFile ? join(filesDir, record.registry.backupFile) : undefined;
    if (!regBackup || !existsSync(regBackup)) {
      throw new Error('缺少 registry 备份文件: ' + (regBackup ?? '(empty)'));
    }
  }

  // 在触碰任何磁盘文件或 Cursor DB 之前，先检查 registry 与较新未撤销历史记录中的冲突，
  // 防止非 LIFO 撤销覆盖或删除较新操作写入的会话文件/Cursor 记录。
  const conflictedPaths = new Set<string>();
  const conflictedCursors = new Set<string>();
  const cursorConflictKey = (dbPath: string, composerId: string): string => resolve(dbPath) + '\0' + composerId;

  const stateHome = sessionportHome(opts.stateHome);
  const regFile = join(stateHome, 'registry.json');
  if (record.registry !== undefined && Array.isArray(record.registry.deltas)) {
    const liveRegistry = withStateLock(stateHome, () => (existsSync(regFile) ? loadRegistry(stateHome) : emptyRegistry()));
    const singleDeltaRecord = record.registry.deltas.length === 1 && record.batch === undefined;
    for (const delta of record.registry.deltas) {
      const currentEntry = findRef(liveRegistry, delta.sourceKey, delta.target);
      if (
        delta.newEntry !== undefined &&
        currentEntry !== undefined &&
        JSON.stringify(currentEntry) !== JSON.stringify(delta.newEntry)
      ) {
        if (currentEntry.targetPath) conflictedPaths.add(resolve(currentEntry.targetPath));
        if (delta.newEntry.targetPath) conflictedPaths.add(resolve(delta.newEntry.targetPath));
        if (currentEntry.sourcePath) conflictedPaths.add(resolve(currentEntry.sourcePath));
        if (delta.newEntry.sourcePath) conflictedPaths.add(resolve(delta.newEntry.sourcePath));
        if (record.batch !== undefined) {
          for (const item of record.batch.items) {
            if (item.sourceKey === delta.sourceKey) {
              for (const p of item.paths) conflictedPaths.add(resolve(p));
            }
          }
        } else if (singleDeltaRecord) {
          for (const f of record.files) conflictedPaths.add(resolve(f.path));
        }
        if (currentEntry.target === 'cursor' && currentEntry.targetPath) {
          conflictedCursors.add(cursorConflictKey(currentEntry.targetPath, currentEntry.targetId));
        }
        if (delta.newEntry.target === 'cursor' && delta.newEntry.targetPath) {
          conflictedCursors.add(cursorConflictKey(delta.newEntry.targetPath, delta.newEntry.targetId));
        }
      }
    }
  }

  // 同时检查更晚发生且尚未撤销的历史操作，防止无 registry（如裸 push/import）或共用文件时误删较新数据
  const recordFileSet = new Set(record.files.map((f) => resolve(f.path)));
  const recordCursorEntries =
    record.cursorBackups && record.cursorBackups.length > 0
      ? record.cursorBackups
      : record.cursor?.backupPath !== undefined
        ? [record.cursor]
        : [];
  const recordCursorKeySet = new Set(recordCursorEntries.map((c) => cursorConflictKey(c.dbPath, c.composerId)));
  for (const other of listHistory(opts.stateHome, 0)) {
    if (other.id === record.id || other.undoneAt !== undefined) continue;
    const isNewer =
      other.createdAt > record.createdAt || (other.createdAt === record.createdAt && other.id > record.id);
    if (!isNewer) continue;
    for (const f of other.files) {
      const abs = resolve(f.path);
      if (recordFileSet.has(abs)) {
        conflictedPaths.add(abs);
      }
    }
    const otherCursors =
      other.cursorBackups && other.cursorBackups.length > 0
        ? other.cursorBackups
        : other.cursor !== undefined
          ? [other.cursor]
          : [];
    for (const c of otherCursors) {
      const key = cursorConflictKey(c.dbPath, c.composerId);
      if (recordCursorKeySet.has(key)) {
        conflictedCursors.add(key);
      }
    }
  }

  const restoredFiles: string[] = [];
  const deletedFiles: string[] = [];
  const missingFiles: string[] = [];

  for (const file of record.files) {
    if (!file.existed) continue;
    if (conflictedPaths.has(resolve(file.path))) {
      caveats.push(`文件 ${file.path} 已被较新操作修改，撤销时跳过恢复以保留较新会话数据`);
      continue;
    }
    const backupFile = join(filesDir, file.backupFile!);
    copyFileAtomic(backupFile, file.path);
    restoredFiles.push(file.path);
  }
  // 逆序删除新建文件，确保嵌套子文件先删、父空目录可顺利清理
  for (const file of [...record.files].reverse()) {
    if (file.existed) continue;
    if (conflictedPaths.has(resolve(file.path))) {
      caveats.push(`文件 ${file.path} 已被较新操作复用或修改，撤销时跳过删除以保留较新会话数据`);
      continue;
    }
    if (existsSync(file.path)) {
      unlinkSync(file.path);
      deletedFiles.push(file.path);
      try {
        rmdirSync(dirname(file.path));
      } catch {
        // 目录非空或无权限时保留，绝不递归删除
      }
    } else {
      missingFiles.push(file.path);
    }
  }

  let registryRestored = false;
  let registryDeleted = false;
  if (record.registry !== undefined) {
    withStateLock(stateHome, () => {
      if (Array.isArray(record.registry!.deltas)) {
        const current = existsSync(regFile) ? loadRegistry(stateHome) : emptyRegistry();
        let changed = false;
        for (const delta of record.registry!.deltas) {
          const currentEntry = findRef(current, delta.sourceKey, delta.target);
          if (
            delta.newEntry !== undefined &&
            currentEntry !== undefined &&
            JSON.stringify(currentEntry) !== JSON.stringify(delta.newEntry)
          ) {
            caveats.push(
              `registry 记录 ${delta.sourceKey} -> ${delta.target} 已被较新操作修改，撤销时保留较新记录`,
            );
            continue;
          }
          if (delta.previousEntry !== undefined) {
            upsertRef(current, structuredClone(delta.previousEntry));
            changed = true;
          } else {
            if (removeRef(current, delta.sourceKey, delta.target)) {
              changed = true;
            }
          }
        }
        if (record.registry!.existed === false && current.refs.length === 0) {
          if (existsSync(regFile)) {
            unlinkSync(regFile);
            registryDeleted = true;
          }
        } else if (changed) {
          saveRegistry(current, stateHome);
          registryRestored = true;
        }
      } else if (record.registry!.existed) {
        // 兼容旧版无 deltas 元数据的历史快照：回退整文件恢复
        copyFileAtomic(join(filesDir, record.registry!.backupFile!), regFile);
        registryRestored = true;
      } else if (existsSync(regFile)) {
        unlinkSync(regFile);
        registryDeleted = true;
      }
    });
  }

  let cursorRestored = false;
  const cursorBackupEntries = recordCursorEntries.filter(
    (entry): entry is CursorUndoInfo & { backupPath: string } =>
      typeof entry.backupPath === 'string' && entry.backupPath.length > 0,
  );
  if (cursorBackupEntries.length > 0) {
    const safeCursorEntries = cursorBackupEntries.filter((entry) => {
      if (conflictedCursors.has(cursorConflictKey(entry.dbPath, entry.composerId))) {
        caveats.push(`Cursor 会话 ${entry.composerId} 已被较新操作修改，撤销时跳过回滚以保留较新数据`);
        return false;
      }
      return true;
    });
    if (safeCursorEntries.length > 0) {
      if (opts.restoreCursor) {
        for (const entry of [...safeCursorEntries].reverse()) {
          await opts.restoreCursor(entry.backupPath);
        }
        cursorRestored = true;
      } else {
        caveats.push('未提供 Cursor 回滚回调，仅记录 backupPath: ' + safeCursorEntries.map((e) => e.backupPath).join(', '));
      }
    }
  }

  const updated: HistoryRecord = {
    ...record,
    caveats: dedupeStrings(caveats),
    undoneAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(opDir, 'manifest.json'), updated);

  return {
    opId: record.id,
    dryRun: false,
    restoredFiles,
    deletedFiles,
    missingFiles,
    registryRestored,
    registryDeleted,
    cursorRestored,
    caveats: updated.caveats,
  };
}
