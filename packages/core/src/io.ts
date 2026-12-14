import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, open as openAsync, rename as renameAsync, stat as statAsync, unlink as unlinkAsync } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';

import { toAbsolute } from './paths.ts';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_BACKOFF_MS = [10, 20, 40, 80, 120];
const DEFAULT_READ_HEAD_BYTES = 64 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const PRIVATE_FILE_MODE = 0o600;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isIgnorableFsyncError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'EROFS' || code === 'EBADF';
}

function makeTempFilePath(filePath: string): string {
  const dir = dirname(filePath);
  const name = basename(filePath);
  return join(dir, '.' + name + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex'));
}

function existingPosixModeSync(target: string): number | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    return statSync(target).mode & 0o777;
  } catch {
    return undefined;
  }
}

async function existingPosixModeAsync(target: string): Promise<number | undefined> {
  if (process.platform === 'win32') return undefined;
  try {
    return (await statAsync(target)).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * 原子写入文件（同步）：在同目录以 0600 权限创建随机临时文件 -> 若目标已存在则保留原 POSIX 权限 ->
 * 写入并尽量 fsync -> 重命名覆盖目标。
 * Windows 下遇到杀软/索引占用导致的 EPERM/EBUSY/EACCES 时短暂退避重试；失败时自动清理临时文件。
 */
export function writeFileAtomic(filePath: string, data: string | Uint8Array): void {
  const target = toAbsolute(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const preservedMode = existingPosixModeSync(target);
  const tmpPath = makeTempFilePath(target);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx', PRIVATE_FILE_MODE);
    writeFileSync(fd, data);
    if (process.platform !== 'win32') {
      const desiredMode = preservedMode ?? PRIVATE_FILE_MODE;
      fchmodSync(fd, desiredMode);
    }
    try {
      fsyncSync(fd);
    } catch (err) {
      if (!isIgnorableFsyncError(err)) throw err;
    }
    closeSync(fd);
    fd = undefined;

    let lastErr: unknown;
    for (let attempt = 0; attempt <= RENAME_BACKOFF_MS.length; attempt += 1) {
      try {
        renameSync(tmpPath, target);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        lastErr = err;
        if (code !== undefined && RETRYABLE_RENAME_CODES.has(code) && attempt < RENAME_BACKOFF_MS.length) {
          sleepSync(RENAME_BACKOFF_MS[attempt]!);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** 原子写入文件（异步）：与 writeFileAtomic 语义一致（默认 0600，覆盖时保留既有 POSIX 权限） */
export async function writeFileAtomicAsync(filePath: string, data: string | Uint8Array): Promise<void> {
  const target = toAbsolute(filePath);
  await mkdir(dirname(target), { recursive: true });
  const preservedMode = await existingPosixModeAsync(target);
  const tmpPath = makeTempFilePath(target);
  let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
  try {
    handle = await openAsync(tmpPath, 'wx', PRIVATE_FILE_MODE);
    await handle.writeFile(data);
    if (process.platform !== 'win32') {
      const desiredMode = preservedMode ?? PRIVATE_FILE_MODE;
      await handle.chmod(desiredMode);
    }
    try {
      await handle.sync();
    } catch (err) {
      if (!isIgnorableFsyncError(err)) throw err;
    }
    await handle.close();
    handle = undefined;

    let lastErr: unknown;
    for (let attempt = 0; attempt <= RENAME_BACKOFF_MS.length; attempt += 1) {
      try {
        await renameAsync(tmpPath, target);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        lastErr = err;
        if (code !== undefined && RETRYABLE_RENAME_CODES.has(code) && attempt < RENAME_BACKOFF_MS.length) {
          await sleepAsync(RENAME_BACKOFF_MS[attempt]!);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      await unlinkAsync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface StateLockOptions {
  /** 获取锁的最大等待毫秒数（默认 10_000，可由 SESSIONPORT_LOCK_TIMEOUT_MS 覆盖） */
  timeoutMs?: number;
  /** 锁文件在无法解析持锁 PID 时判定为陈旧锁的毫秒数（默认 30_000） */
  staleMs?: number;
}

const lockOwnershipContext = new AsyncLocalStorage<Map<string, number>>();
const activeInProcessLocks = new Set<string>();

interface LockPayload {
  pid?: unknown;
  token?: unknown;
  createdAt?: unknown;
}

function readLockPayload(lockPath: string): LockPayload | undefined {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as LockPayload;
    }
  } catch {
    // 锁文件可能正在写入、已被移除或损坏
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

function tryRemoveLock(lockPath: string): boolean {
  try {
    unlinkSync(lockPath);
    return true;
  } catch (err) {
    // 只有其他进程先移除了锁时才可立即重试。占用或权限错误也要退避。
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function tryBreakStaleLock(lockPath: string, staleMs: number): boolean {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(lockPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  const ageMs = Date.now() - stat.mtimeMs;
  const parsed = readLockPayload(lockPath);

  if (parsed !== undefined && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
    // 只要持锁进程仍然存活，即使锁龄超过 staleMs 也绝不强行抢锁，防止双进程同时进入临界区
    if (isProcessAlive(parsed.pid)) {
      return false;
    }
    // 持锁进程已退出（且避开刚创建未写完的极短窗口）：再次校验后安全回收
    if (ageMs >= 50) {
      const recheck = readLockPayload(lockPath);
      if (recheck !== undefined && recheck.pid === parsed.pid && recheck.token === parsed.token) {
        return tryRemoveLock(lockPath);
      }
    }
    return false;
  }

  // 仅当锁文件内容损坏/不可解析（如异常掉电留下的空文件）且持续超过 staleMs 时才回收
  if (ageMs >= staleMs) {
    const recheck = readLockPayload(lockPath);
    if (
      recheck !== undefined &&
      typeof recheck.pid === 'number' &&
      Number.isInteger(recheck.pid) &&
      recheck.pid > 0 &&
      isProcessAlive(recheck.pid)
    ) {
      return false;
    }
    return tryRemoveLock(lockPath);
  }
  return false;
}

function defaultLockTimeoutMs(): number {
  const raw = process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return DEFAULT_LOCK_TIMEOUT_MS;
}

function tryCreateLockFile(lockPath: string, ownerToken: string): boolean {
  if (activeInProcessLocks.has(lockPath)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, 'wx', PRIVATE_FILE_MODE);
    const payload = JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now() }) + '\n';
    writeFileSync(fd, payload, 'utf8');
    closeSync(fd);
    fd = undefined;
    return true;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EEXIST') throw err;
    return false;
  }
}

function releaseLockFile(lockPath: string, ownerToken: string): void {
  activeInProcessLocks.delete(lockPath);
  // 释放前核对锁文件所有权（pid + token），绝不误删其他新持有者的锁
  const current = readLockPayload(lockPath);
  if (current !== undefined && current.pid === process.pid && current.token === ownerToken) {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * 跨进程状态目录互斥锁（基于 O_EXCL 锁文件 + 随机所有权 token，支持同执行上下文可重入、
 * 仅回收已确认失效持有者的陈旧锁，并在释放时严格校验所有权）。
 */
export function withStateLock<T>(stateHome: string, fn: () => T, options: StateLockOptions = {}): T {
  const homeDir = toAbsolute(stateHome);
  mkdirSync(homeDir, { recursive: true });
  const lockPath = join(homeDir, '.sessionport.lock');

  const ctxMap = lockOwnershipContext.getStore();
  const depth = ctxMap?.get(lockPath) ?? 0;
  if (ctxMap !== undefined && depth > 0) {
    ctxMap.set(lockPath, depth + 1);
    try {
      return fn();
    } finally {
      ctxMap.set(lockPath, depth);
    }
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? defaultLockTimeoutMs());
  const staleMs = Math.max(100, options.staleMs ?? DEFAULT_LOCK_STALE_MS);
  const deadline = Date.now() + timeoutMs;
  const ownerToken = randomBytes(12).toString('hex');

  while (true) {
    if (tryCreateLockFile(lockPath, ownerToken)) break;
    if (Date.now() >= deadline) {
      throw new Error('获取 Sessionport 状态锁超时（' + timeoutMs + 'ms）: ' + lockPath);
    }
    if (!activeInProcessLocks.has(lockPath) && tryBreakStaleLock(lockPath, staleMs)) continue;
    sleepSync(20);
  }

  activeInProcessLocks.add(lockPath);
  const nextCtx = new Map(ctxMap ?? []);
  nextCtx.set(lockPath, 1);
  try {
    return lockOwnershipContext.run(nextCtx, fn);
  } finally {
    releaseLockFile(lockPath, ownerToken);
  }
}

/**
 * 异步跨进程状态目录互斥锁：持锁期间允许 await 且同异步上下文内的 withStateLock 可安全重入，
 * 同进程并行异步调用与跨进程调用均严格串行。
 */
export async function withStateLockAsync<T>(
  stateHome: string,
  fn: () => Promise<T> | T,
  options: StateLockOptions = {},
): Promise<T> {
  const homeDir = toAbsolute(stateHome);
  mkdirSync(homeDir, { recursive: true });
  const lockPath = join(homeDir, '.sessionport.lock');

  const ctxMap = lockOwnershipContext.getStore();
  const depth = ctxMap?.get(lockPath) ?? 0;
  if (ctxMap !== undefined && depth > 0) {
    ctxMap.set(lockPath, depth + 1);
    try {
      return await fn();
    } finally {
      ctxMap.set(lockPath, depth);
    }
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? defaultLockTimeoutMs());
  const staleMs = Math.max(100, options.staleMs ?? DEFAULT_LOCK_STALE_MS);
  const deadline = Date.now() + timeoutMs;
  const ownerToken = randomBytes(12).toString('hex');

  while (true) {
    if (tryCreateLockFile(lockPath, ownerToken)) break;
    if (Date.now() >= deadline) {
      throw new Error('获取 Sessionport 状态锁超时（' + timeoutMs + 'ms）: ' + lockPath);
    }
    if (!activeInProcessLocks.has(lockPath) && tryBreakStaleLock(lockPath, staleMs)) continue;
    await sleepAsync(20);
  }

  activeInProcessLocks.add(lockPath);
  const nextCtx = new Map(ctxMap ?? []);
  nextCtx.set(lockPath, 1);
  try {
    return await lockOwnershipContext.run(nextCtx, () => fn());
  } finally {
    releaseLockFile(lockPath, ownerToken);
  }
}

/**
 * 只读文件前 N 字节（默认 64 KiB），避免探测大 transcript/JSONL 头部时把整份文件载入内存。
 */
export function readFileHead(filePath: string, maxBytes: number = DEFAULT_READ_HEAD_BYTES): string {
  const limit = Math.max(0, Math.trunc(maxBytes));
  if (limit === 0) return '';
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(limit);
    let totalRead = 0;
    while (totalRead < limit) {
      const bytesRead = readSync(fd, buf, totalRead, limit - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return buf.subarray(0, totalRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export interface NodeScriptLaunch {
  command: string;
  args: string[];
  envPatch?: Record<string, string>;
}

export interface ResolveNodeForScriptDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  isElectron?: boolean;
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean;
}

/**
 * 解析用于执行 JS 脚本的 Node 可执行文件与环境变量补丁。
 * - 普通 Node 进程：直接使用 `process.execPath`。
 * - Electron 主进程（`process.versions.electron` 存在）：`process.execPath` 指向桌面应用二进制而非 Node，
 *   优先在 PATH 中解析真实 `node` / `node.exe`；若未找到独立 Node，则回退到 `process.execPath`
 *   并显式注入 `ELECTRON_RUN_AS_NODE: '1'`，避免重新拉起桌面端实例。
 */
export function resolveNodeForScript(
  scriptPath: string,
  args: readonly string[],
  deps: ResolveNodeForScriptDeps = {},
): NodeScriptLaunch {
  const platform = deps.platform ?? process.platform;
  const execPath = deps.execPath ?? process.execPath;
  const isElectron =
    deps.isElectron ??
    Boolean((process.versions as NodeJS.ProcessVersions & { electron?: string }).electron);
  if (!isElectron) {
    return { command: execPath, args: [scriptPath, ...args] };
  }

  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const pathValue = env.PATH ?? env.Path ?? '';
  const binaryName = platform === 'win32' ? 'node.exe' : 'node';
  const dirs = pathValue.split(pathSep).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = join(dir, binaryName);
    try {
      if (exists(candidate)) {
        return { command: candidate, args: [scriptPath, ...args] };
      }
    } catch {
      // ignore probe errors
    }
  }

  return {
    command: execPath,
    args: [scriptPath, ...args],
    envPatch: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

