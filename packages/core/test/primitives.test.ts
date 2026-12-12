import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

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

    // 过期陈旧锁应被自动清理并获取
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: 1 }), 'utf8');
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);
    const recovered = withStateLock(dir, () => 'stale-recovered', { staleMs: 1000, timeoutMs: 500 });
    assert.equal(recovered, 'stale-recovered');
    assert.equal(existsSync(lockPath), false);

    // 不存在的死 PID 锁应被识别并清理
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, createdAt: Date.now() - 500 }), 'utf8');
    const slightlyOld = new Date(Date.now() - 500);
    utimesSync(lockPath, slightlyOld, slightlyOld);
    const deadPidRecovered = withStateLock(dir, () => 'dead-pid-recovered', { staleMs: 30_000, timeoutMs: 500 });
    assert.equal(deadPidRecovered, 'dead-pid-recovered');

    // 活跃进程持有的新鲜锁在超时后应报错
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
    assert.throws(
      () => withStateLock(dir, () => 'never', { staleMs: 30_000, timeoutMs: 60 }),
      /状态锁超时/,
    );
  } finally {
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

