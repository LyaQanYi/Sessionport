import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { withStateLock, writeFileAtomic } from './io.ts';
import type { AgentId } from './ir.ts';

/**
 * 同步登记表：记录「某个源会话已经同步到某个目标端」的状态。
 *
 * 目的不是缓存内容，而是回答一个问题：*这次重推会不会覆盖目标端新增的对话？*
 * 因此只存最小的对齐信息：源端同步到哪个 head、目标端当时有多少行/事件。
 */
export interface ExternalRef {
  /** 源会话身份：<sourceAgent>:<nativeSessionId>（没有 native id 时用 IR session id） */
  sourceKey: string;
  target: AgentId;
  /** 目标端会话 id */
  targetId: string;
  /** 目标端主文件路径 */
  targetPath: string;
  /** 目标端计量单位：文件行数（transcript）或事件数（事件流） */
  unit: 'rows' | 'events';
  /** 上次同步后目标端的行数 / 事件数 */
  targetUnits: number;
  /** 上次同步时的源端事件数 */
  sourceEvents: number;
  /** 上次同步时的 IR 链尾事件 id */
  sourceHead: string | null;
  /** 上次同步时的源端链尾事件内容指纹（防位置 ID 同号改写） */
  sourceHeadHash?: string | null;
  updatedAt: string;
  /** 双向合并回写所需的源/目标上下文与目标端 IR 锚点（旧 registry 记录缺省时可回落指纹匹配） */
  sourceAgent?: AgentId;
  sourcePath?: string;
  sourceHome?: string;
  targetHome?: string;
  targetIrEvents?: number;
  targetIrHead?: string | null;
  targetIrHeadHash?: string | null;
  /** 目标端同步链尾最多 3 条事件的内容指纹窗口（供自适应窗口锚定复用） */
  targetIrWindowHashes?: string[];
}

export interface RegistryFile {
  version: 1;
  refs: ExternalRef[];
}

export function sessionportHome(explicit?: string): string {
  const raw = explicit ?? process.env.SESSIONPORT_HOME ?? join(homedir(), '.sessionport');
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') || raw.startsWith('~\\') ? join(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

export function registryPath(home?: string): string {
  return join(sessionportHome(home), 'registry.json');
}

export function emptyRegistry(): RegistryFile {
  return { version: 1, refs: [] };
}

function backupCorruptRegistry(path: string, reason: string): never {
  const backupPath = `${path}.corrupt.${Date.now()}`;
  try {
    copyFileSync(path, backupPath);
  } catch {
    // 尽力备份，即使备份失败也绝不静默吞错
  }
  throw new Error(`registry.json 已损坏，已备份至 ${backupPath}: ${reason}`);
}

export function loadRegistry(home?: string): RegistryFile {
  const path = registryPath(home);
  if (!existsSync(path)) return emptyRegistry();
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    backupCorruptRegistry(path, (err as Error).message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    backupCorruptRegistry(path, '根节点不是 JSON 对象');
  }
  const obj = parsed as Partial<RegistryFile>;
  if (obj.version !== 1 || !Array.isArray(obj.refs)) {
    backupCorruptRegistry(path, `非法的 version=${String(obj.version)} 或缺少 refs 数组`);
  }
  return { version: 1, refs: obj.refs.filter((ref): ref is ExternalRef => Boolean(ref) && typeof ref === 'object') };
}

export function saveRegistry(registry: RegistryFile, home?: string): string {
  const stateHome = sessionportHome(home);
  const path = join(stateHome, 'registry.json');
  withStateLock(stateHome, () => {
    writeFileAtomic(path, JSON.stringify(registry, null, 2) + '\n');
  });
  return path;
}

export interface RegistryRefMutationResult {
  path: string;
  registry: RegistryFile;
  delta: {
    refKey: string;
    sourceKey: string;
    target: AgentId;
    previousEntry?: ExternalRef;
    newEntry?: ExternalRef;
  };
}

/**
 * 在同一把状态锁内完成「重新读取 -> 自定义更新 -> 原子写回」，避免并发进程用旧快照互相覆盖。
 */
export function updateRegistry<T>(
  home: string | undefined,
  updater: (registry: RegistryFile) => T,
): { path: string; registry: RegistryFile; result: T } {
  const stateHome = sessionportHome(home);
  const path = join(stateHome, 'registry.json');
  return withStateLock(stateHome, () => {
    const current = existsSync(path) ? loadRegistry(stateHome) : emptyRegistry();
    const result = updater(current);
    writeFileAtomic(path, JSON.stringify(current, null, 2) + '\n');
    return { path, registry: current, result };
  });
}

/**
 * 在同一把状态锁内完成「重新读取 -> 按 (sourceKey, target) 更新单条登记 -> 原子写回」，
 * 并返回本次实际变更前后的精确差量供 history.ts 记录。
 */
export function mutateRegistryRef(nextRef: ExternalRef, home?: string): RegistryRefMutationResult {
  const stateHome = sessionportHome(home);
  const path = join(stateHome, 'registry.json');
  return withStateLock(stateHome, () => {
    const current = existsSync(path) ? loadRegistry(stateHome) : emptyRegistry();
    const prev = findRef(current, nextRef.sourceKey, nextRef.target);
    const previousEntry = prev !== undefined ? structuredClone(prev) : undefined;
    const stored = structuredClone(nextRef);
    upsertRef(current, stored);
    writeFileAtomic(path, JSON.stringify(current, null, 2) + '\n');
    return {
      path,
      registry: current,
      delta: {
        refKey: refKeyOf(nextRef.sourceKey, nextRef.target),
        sourceKey: nextRef.sourceKey,
        target: nextRef.target,
        ...(previousEntry !== undefined ? { previousEntry } : {}),
        newEntry: structuredClone(stored),
      },
    };
  });
}

export function refKeyOf(sourceKey: string, target: AgentId): string {
  return sourceKey + '\0' + target;
}

export function sourceKeyOf(source: { agent: AgentId; nativeSessionId?: string }, fallbackId: string): string {
  return source.agent + ':' + (source.nativeSessionId ?? fallbackId);
}

export function findRef(registry: RegistryFile, sourceKey: string, target: AgentId): ExternalRef | undefined {
  return registry.refs.find((ref) => ref.sourceKey === sourceKey && ref.target === target);
}

export function findRefByTarget(registry: RegistryFile, target: AgentId, targetId: string): ExternalRef | undefined {
  return registry.refs.find((ref) => ref.target === target && ref.targetId === targetId);
}

export function upsertRef(registry: RegistryFile, ref: ExternalRef): void {
  const index = registry.refs.findIndex((item) => item.sourceKey === ref.sourceKey && item.target === ref.target);
  if (index >= 0) registry.refs[index] = ref;
  else registry.refs.push(ref);
}

export function removeRef(registry: RegistryFile, sourceKey: string, target: AgentId): boolean {
  const before = registry.refs.length;
  registry.refs = registry.refs.filter((ref) => !(ref.sourceKey === sourceKey && ref.target === target));
  return registry.refs.length !== before;
}
