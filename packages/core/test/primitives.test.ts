import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  assertSafePathSegment,
  hasSqliteTable,
  isLoopbackUrl,
  isSafePathSegment,
  openSqliteSafe,
  readFileHead,
  resolveNodeForScript,
  runSqliteTransaction,
  withStateLock,
  withStateLockAsync,
  writeFileAtomic,
  writeFileAtomicAsync,
} from '../src/index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('primitives: isSafePathSegment 与 assertSafePathSegment 拦截路径穿越、控制字符与 Windows 保留名', () => {
  for (const good of ['abc-123_XYZ.0', '550e8400-e29b-41d4-a716-446655440000', 'console', 'com10', 'session.v2']) {
    assert.equal(isSafePathSegment(good), true, `expected safe: ${good}`);
    assert.equal(assertSafePathSegment(good, 'sessionId'), good);
  }

  const badValues = [
    '',
    '.',
    '..',
    '../evil',
    'a/b',
    'a\\b',
    'C:evil',
    'foo:bar',
    'bad\x00id',
    'line\nbreak',
    'ctrl\x1fchar',
    'del\x7fchar',
    'CON',
    'con',
    'PRN',
    'AUX.txt',
    'NUL.json',
    'COM1',
    'com9.log',
    'LPT1',
    'lpt9',
  ];
  for (const bad of badValues) {
    assert.equal(isSafePathSegment(bad), false, `expected unsafe: ${JSON.stringify(bad)}`);
    assert.throws(() => assertSafePathSegment(bad, 'sessionId'), /不安全的 sessionId/);
  }
});

test('primitives: isLoopbackUrl 严格校验协议、无凭证与本机回环主机名', () => {
  for (const ok of [
    'http://localhost:8080',
    'https://localhost/api',
    'http://127.0.0.1:42100/rpc',
    'https://127.0.0.1',
    'http://[::1]:9000/test',
    'https://[::1]/',
  ]) {
    assert.equal(isLoopbackUrl(ok), true, `expected loopback: ${ok}`);
  }

  for (const bad of [
    '',
    'not-a-url',
    'http://evil.example.invalid:9999',
    'http://localhost.evil.com:8080',
    'http://127.0.0.1.evil.com',
    'http://127.0.0.2:8080',
    'http://0.0.0.0:8080',
    'ftp://127.0.0.1/file',
    'file:///etc/passwd',
    'http://user:pass@127.0.0.1:8080',
    'http://localhost@evil.example.invalid:8080',
    'ws://127.0.0.1:8080',
  ]) {
    assert.equal(isLoopbackUrl(bad), false, `expected non-loopback: ${bad}`);
  }
});

test('primitives: writeFileAtomic / writeFileAtomicAsync 原子写入、无残留临时文件且失败时清理', async () => {
  const dir = makeTempDir('sessionport-atomic-');
  try {
    const file1 = join(dir, 'nested', 'state.json');
    writeFileAtomic(file1, '{"v":1}\n');
    assert.equal(readFileSync(file1, 'utf8'), '{"v":1}\n');
    writeFileAtomic(file1, Buffer.from('{"v":2}\n', 'utf8'));
    assert.equal(readFileSync(file1, 'utf8'), '{"v":2}\n');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['state.json']);

    const file2 = join(dir, 'async', 'blob.bin');
    await writeFileAtomicAsync(file2, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual([...readFileSync(file2)], [1, 2, 3, 4]);
    assert.deepEqual(readdirSync(join(dir, 'async')), ['blob.bin']);

    // 目标是已存在目录时 rename 失败，应抛错且不遗留临时文件
    const dirTarget = join(dir, 'existing-dir');
    mkdirSync(dirTarget);
    assert.throws(() => writeFileAtomic(dirTarget, 'nope'));
    assert.equal(
      readdirSync(dir).some((name) => name.includes('.tmp-')),
      false,
      'sync 失败后不得遗留临时文件',
    );
    await assert.rejects(() => writeFileAtomicAsync(dirTarget, 'nope'));
    assert.equal(
      readdirSync(dir).some((name) => name.includes('.tmp-')),
      false,
      'async 失败后不得遗留临时文件',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('primitives: withStateLock 支持可重入、异常释放、陈旧锁恢复与活跃锁超时', () => {
  const dir = makeTempDir('sessionport-lock-');
  const lockPath = join(dir, '.sessionport.lock');
  try {
    // 正常加锁与同进程可重入
    const out = withStateLock(dir, () => {
      assert.equal(existsSync(lockPath), true);
      return withStateLock(dir, () => 'nested-ok');
    });
    assert.equal(out, 'nested-ok');
    assert.equal(existsSync(lockPath), false);

    // 回调抛错时必须在 finally 清理锁
    assert.throws(() => {
      withStateLock(dir, () => {
        throw new Error('boom');
      });
    }, /boom/);
    assert.equal(existsSync(lockPath), false);

    // 超过 staleMs 但持锁进程仍然存活：绝不抢锁，等待超时后报错
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'alive-owner', createdAt: 1 }), 'utf8');
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);
    assert.throws(
      () => withStateLock(dir, () => 'should-not-steal', { staleMs: 1000, timeoutMs: 60 }),
      /状态锁超时/,
    );
    assert.equal(existsSync(lockPath), true);

    // 损坏/不可解析且超过 staleMs 的陈旧锁应被自动清理并获取
    writeFileSync(lockPath, '', 'utf8');
    utimesSync(lockPath, past, past);
    const recovered = withStateLock(dir, () => 'stale-recovered', { staleMs: 1000, timeoutMs: 500 });
    assert.equal(recovered, 'stale-recovered');
    assert.equal(existsSync(lockPath), false);

    // 不存在的死 PID 锁应被识别并清理
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'dead-owner', createdAt: Date.now() - 500 }), 'utf8');
    const slightlyOld = new Date(Date.now() - 500);
    utimesSync(lockPath, slightlyOld, slightlyOld);
    const deadPidRecovered = withStateLock(dir, () => 'dead-pid-recovered', { staleMs: 30_000, timeoutMs: 500 });
    assert.equal(deadPidRecovered, 'dead-pid-recovered');

    // 释放锁时若锁文件已被其他所有权 token 替换，不得误删新持有者的锁
    const replacementPayload = JSON.stringify({ pid: process.pid, token: 'new-holder-token', createdAt: Date.now() }) + '\n';
    withStateLock(dir, () => {
      writeFileSync(lockPath, replacementPayload, 'utf8');
    });
    assert.equal(existsSync(lockPath), true, '释放时所有权不匹配不得删除他人的锁');
    assert.equal(readFileSync(lockPath, 'utf8'), replacementPayload);
    rmSync(lockPath, { force: true });

    // 活跃进程持有的新鲜锁在超时后应报错
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'fresh-owner', createdAt: Date.now() }), 'utf8');
    assert.throws(
      () => withStateLock(dir, () => 'never', { staleMs: 30_000, timeoutMs: 60 }),
      /状态锁超时/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('primitives: 陈旧锁删除失败时同步和异步获取均退避并超时', async (t) => {
  const dir = makeTempDir('sessionport-lock-busy-');
  const path = join(dir, '.sessionport.lock');
  const unlink = fs.unlinkSync;
  let attempts = 0;
  const blocked = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    // 设置上限，避免忙等回归导致测试进程永久挂起。
    if (file === path && ++attempts < 100) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(file);
  });
  syncBuiltinESMExports();
  try {
    const options = { staleMs: 100, timeoutMs: 60 };
    for (const contents of ['', JSON.stringify({ pid: 999_999_999, token: 'dead' })]) {
      writeFileSync(path, contents);
      const old = new Date(Date.now() - 60_000);
      utimesSync(path, old, old);
      attempts = 0;
      assert.throws(() => withStateLock(dir, () => 'unexpected', options), /状态锁超时/);
      assert.ok(attempts > 0 && attempts < 10);
      attempts = 0;
      await assert.rejects(withStateLockAsync(dir, () => 'unexpected', options), /状态锁超时/);
      assert.ok(attempts > 0 && attempts < 10);
      assert.equal(readFileSync(path, 'utf8'), contents);
    }
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('primitives: openSqliteSafe / hasSqliteTable / runSqliteTransaction 设置 busy_timeout 并保证事务回滚', () => {
  const dir = makeTempDir('sessionport-sqlite-');
  const dbPath = join(dir, 'test.sqlite');
  try {
    const db = openSqliteSafe(dbPath);
    try {
      const timeoutRow = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined;
      assert.equal(timeoutRow?.timeout, 5000);
      assert.equal(hasSqliteTable(db, 'items'), false);

      runSqliteTransaction(db, () => {
        db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
        db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(1, 'alpha');
      });
      assert.equal(hasSqliteTable(db, 'items'), true);

      // 事务内抛错应完整回滚
      assert.throws(() => {
        runSqliteTransaction(db, () => {
          db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(2, 'beta');
          throw new Error('abort-tx');
        });
      }, /abort-tx/);

      const rows = db.prepare('SELECT id, name FROM items ORDER BY id').all() as Array<{ id: number; name: string }>;
      assert.deepEqual(
        rows.map((r) => ({ id: r.id, name: r.name })),
        [{ id: 1, name: 'alpha' }],
      );
    } finally {
      db.close();
    }

    // readonly 模式同样设置自定义 busy_timeout 并禁止写入
    const ro = openSqliteSafe(dbPath, { readonly: true, busyTimeoutMs: 1234 });
    try {
      const timeoutRow = ro.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined;
      assert.equal(timeoutRow?.timeout, 1234);
      assert.equal(hasSqliteTable(ro, 'items'), true);
      assert.throws(() => ro.exec("INSERT INTO items (id, name) VALUES (3, 'ro')"));
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('primitives: readFileHead 仅读取文件前 N 字节且兼容短文件与 0 字节请求', () => {
  const dir = makeTempDir('sessionport-head-');
  try {
    const bigPath = join(dir, 'big.jsonl');
    const line1 = '{"header":true}\n';
    const padding = 'x'.repeat(200_000);
    writeFileSync(bigPath, line1 + padding, 'utf8');

    const head = readFileHead(bigPath, 32);
    assert.equal(head.length, 32);
    assert.equal(head.startsWith(line1), true);
    assert.equal(readFileHead(bigPath, 0), '');

    const smallPath = join(dir, 'small.txt');
    writeFileSync(smallPath, 'hello', 'utf8');
    assert.equal(readFileHead(smallPath, 1024), 'hello');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-9: resolveNodeForScript 在 Electron 下优先解析真实 node，否则注入 ELECTRON_RUN_AS_NODE=1', () => {
  const script = 'C:\\npm\\node_modules\\pkg\\cli.js';
  // 1. 普通 Node 进程：直接复用 execPath，不注入 envPatch
  const plain = resolveNodeForScript(script, ['--version'], {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    isElectron: false,
  });
  assert.equal(plain.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(plain.args, [script, '--version']);
  assert.equal(plain.envPatch, undefined);

  // 2. Electron 主进程且 PATH 中存在真实 node.exe：优先使用真实 node.exe
  const electronWithNode = resolveNodeForScript(script, ['--version'], {
    platform: 'win32',
    execPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Sessionport\\Sessionport.exe',
    isElectron: true,
    env: { PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs' },
    exists: (p) => p.endsWith('nodejs/node.exe') || p.endsWith('nodejs\\node.exe'),
  });
  assert.match(electronWithNode.command, /nodejs[\\/]node\.exe$/);
  assert.deepEqual(electronWithNode.args, [script, '--version']);
  assert.equal(electronWithNode.envPatch, undefined);

  // 3. Electron 主进程且 PATH 中无独立 node.exe：回退 execPath 并显式注入 ELECTRON_RUN_AS_NODE=1
  const electronFallback = resolveNodeForScript(script, ['--version'], {
    platform: 'win32',
    execPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Sessionport\\Sessionport.exe',
    isElectron: true,
    env: { PATH: 'C:\\Windows\\System32' },
    exists: () => false,
  });
  assert.equal(electronFallback.command, 'C:\\Users\\demo\\AppData\\Local\\Programs\\Sessionport\\Sessionport.exe');
  assert.deepEqual(electronFallback.args, [script, '--version']);
  assert.deepEqual(electronFallback.envPatch, { ELECTRON_RUN_AS_NODE: '1' });
});

test('P2-5: withStateLock 在两个并发子进程间严格互斥且无更新丢失', async () => {
  const dir = makeTempDir('sessionport-lock-2proc-');
  const counterFile = join(dir, 'counter.txt');
  const ioModuleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'io.ts')).href;
  writeFileSync(counterFile, '0', 'utf8');
  try {
    const workerScript = `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { withStateLock } from ${JSON.stringify(ioModuleUrl)};
      const dir = process.argv[1];
      const counterFile = process.argv[2];
      const rounds = Number(process.argv[3]);
      const buf = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < rounds; i += 1) {
        withStateLock(dir, () => {
          const cur = Number(readFileSync(counterFile, 'utf8').trim());
          Atomics.wait(buf, 0, 0, 10);
          writeFileSync(counterFile, String(cur + 1), 'utf8');
        }, { timeoutMs: 10000, staleMs: 5000 });
      }
    `;
    const runChild = (): Promise<{ code: number | null; stderr: string }> =>
      new Promise((resolvePromise) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', workerScript, dir, counterFile, '8'],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => resolvePromise({ code, stderr }));
      });

    const [r1, r2] = await Promise.all([runChild(), runChild()]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(Number(readFileSync(counterFile, 'utf8').trim()), 16, '两进程各 8 次自增必须精确等于 16');
    assert.equal(existsSync(join(dir, '.sessionport.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-6: writeFileAtomic 与 writeFileAtomicAsync 在 POSIX 下默认 0600 并在覆盖时保留原文件权限', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不使用 POSIX mode 位');
    return;
  }
  const dir = makeTempDir('sessionport-atomic-mode-');
  try {
    // 1. 同步路径：新建文件应为 0600，覆盖既有 0600 保持 0600，覆盖既有 0640 保留 0640
    const syncNew = join(dir, 'sync-new.jsonl');
    writeFileAtomic(syncNew, 'secret-1\n');
    assert.equal(statSync(syncNew).mode & 0o777, 0o600, '同步新建文件必须为 0600');

    writeFileAtomic(syncNew, 'secret-2\n');
    assert.equal(statSync(syncNew).mode & 0o777, 0o600, '同步覆盖 0600 文件不得放宽为 0644');

    const syncCustom = join(dir, 'sync-custom.jsonl');
    writeFileSync(syncCustom, 'old\n', 'utf8');
    chmodSync(syncCustom, 0o640);
    writeFileAtomic(syncCustom, 'updated\n');
    assert.equal(statSync(syncCustom).mode & 0o777, 0o640, '同步覆盖应保留原文件 0640 权限');

    // 2. 异步路径：新建文件应为 0600，覆盖既有 0600 保持 0600，覆盖既有 0640 保留 0640
    const asyncNew = join(dir, 'async-new.jsonl');
    await writeFileAtomicAsync(asyncNew, 'async-secret-1\n');
    assert.equal(statSync(asyncNew).mode & 0o777, 0o600, '异步新建文件必须为 0600');

    await writeFileAtomicAsync(asyncNew, 'async-secret-2\n');
    assert.equal(statSync(asyncNew).mode & 0o777, 0o600, '异步覆盖 0600 文件不得放宽为 0644');

    const asyncCustom = join(dir, 'async-custom.jsonl');
    writeFileSync(asyncCustom, 'old\n', 'utf8');
    chmodSync(asyncCustom, 0o640);
    await writeFileAtomicAsync(asyncCustom, 'updated\n');
    assert.equal(statSync(asyncCustom).mode & 0o777, 0o640, '异步覆盖应保留原文件 0640 权限');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


