import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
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
import { mkdir, open as openAsync, rename as renameAsync, unlink as unlinkAsync } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';

import { toAbsolute } from './paths.ts';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_BACKOFF_MS = [10, 20, 40, 80, 120];
const DEFAULT_READ_HEAD_BYTES = 64 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_STALE_MS = 30_000;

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

/**
 * 原子写入文件（同步）：在同目录创建随机临时文件 -> 写入并尽量 fsync -> 重命名覆盖目标。
 * Windows 下遇到杀软/索引占用导致的 EPERM/EBUSY/EACCES 时短暂退避重试；失败时自动清理临时文件。
 */
export function writeFileAtomic(filePath: string, data: string | Uint8Array): void {
  const target = toAbsolute(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const tmpPath = makeTempFilePath(target);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx');
    writeFileSync(fd, data);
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

/** 原子写入文件（异步）：与 writeFileAtomic 语义一致 */
export async function writeFileAtomicAsync(filePath: string, data: string | Uint8Array): Promise<void> {
  const target = toAbsolute(filePath);
  await mkdir(dirname(target), { recursive: true });
  const tmpPath = makeTempFilePath(target);
  let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
  try {
    handle = await openAsync(tmpPath, 'wx');
    await handle.writeFile(data);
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
  /** 获取锁的最大等待毫秒数（默认 10_000） */
  timeoutMs?: number;
  /** 锁文件判定为过期陈旧锁的毫秒数（默认 30_000） */
  staleMs?: number;
}

const heldStateLocks = new Map<string, number>();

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

function tryBreakStaleLock(lockPath: string, staleMs: number): boolean {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(lockPath);
  } catch {
    // 锁已被其他进程释放
    return true;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs >= staleMs) {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore race
    }
    return true;
  }
  if (ageMs >= 50) {
    try {
      const raw = readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore race
        }
        return true;
      }
    } catch {
      // 文件刚创建尚未写完或已被移除，等待下一次轮询
    }
  }
  return false;
}

/**
 * 跨进程状态目录互斥锁（基于 O_EXCL 锁文件，支持同进程可重入与陈旧锁清理）。
 */
export function withStateLock<T>(stateHome: string, fn: () => T, options: StateLockOptions = {}): T {
  const homeDir = toAbsolute(stateHome);
  mkdirSync(homeDir, { recursive: true });
  const lockPath = join(homeDir, '.sessionport.lock');

  const depth = heldStateLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    heldStateLocks.set(lockPath, depth + 1);
    try {
      return fn();
    } finally {
      heldStateLocks.set(lockPath, depth);
    }
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const staleMs = Math.max(100, options.staleMs ?? DEFAULT_LOCK_STALE_MS);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, 'wx');
      const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n';
      writeFileSync(fd, payload, 'utf8');
      closeSync(fd);
      fd = undefined;
      break;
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
      if (tryBreakStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error('获取 Sessionport 状态锁超时（' + timeoutMs + 'ms）: ' + lockPath);
      }
      sleepSync(20);
    }
  }

  heldStateLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    heldStateLocks.delete(lockPath);
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore if already removed
    }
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

