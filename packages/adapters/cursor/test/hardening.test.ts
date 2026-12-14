import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import {
  countCursorTarget,
  inspectCursorTranscript,
  openCursorDb,
  closeCursorDb,
  readCursorSession,
  restoreCursorBackup,
  writeCursorSession,
} from '../src/index.ts';
import { assistantMessage, createCursorFixture, makeIrBundle, userMessage } from './helpers.ts';

const BASE_MS = Date.parse('2026-10-20T09:00:00.000Z');

test('H-1: writeCursorSession 拒绝路径穿越 composerId', async () => {
  const fixture = createCursorFixture({ composers: [] });
  try {
    const bundle = makeIrBundle(
      [
        userMessage('hi', new Date(BASE_MS).toISOString()),
        assistantMessage('hello', new Date(BASE_MS + 1000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'test' },
    );
    await assert.rejects(
      () => writeCursorSession(bundle, { home: fixture.home, composerId: '../pwned', backupDir: join(fixture.home, 'b') }),
      /不安全的 composerId/,
    );
    await assert.rejects(
      () => writeCursorSession(bundle, { home: fixture.home, composerId: 'a/b', backupDir: join(fixture.home, 'b') }),
      /不安全的 composerId/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('H-14: writeCursorSession 默认备份目录落在 sessionportHome()/backups/cursor 而非 cwd/.tmp', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const fakeSpHome = mkdtempSync(join(tmpdir(), 'sp-cursor-sphome-'));
  const prevEnv = process.env.SESSIONPORT_HOME;
  process.env.SESSIONPORT_HOME = fakeSpHome;
  try {
    const bundle = makeIrBundle(
      [
        userMessage('hello', new Date(BASE_MS).toISOString()),
        assistantMessage('world', new Date(BASE_MS + 1000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'default backup dir' },
    );
    const res = await writeCursorSession(bundle, {
      home: fixture.home,
      composerId: '11111111-1111-4111-8111-111111111111',
    });
    assert.ok(res.backupPath);
    const expectedDir = resolve(fakeSpHome, 'backups', 'cursor');
    assert.ok(res.backupPath.startsWith(expectedDir), `expected ${res.backupPath} under ${expectedDir}`);
    assert.equal(existsSync(res.backupPath), true);
  } finally {
    if (prevEnv === undefined) delete process.env.SESSIONPORT_HOME;
    else process.env.SESSIONPORT_HOME = prevEnv;
    rmSync(fakeSpHome, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test('M-1: allowOverwrite 覆写时清理旧 bubbleId:<cid>:*，countCursorTarget 不膨胀且 restoreCursorBackup 仍可完整回滚', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const cid = '22222222-2222-4222-8222-222222222222';
  const backupDir = join(fixture.home, 'backups');
  try {
    const v1 = makeIrBundle(
      [
        userMessage('q1', new Date(BASE_MS).toISOString()),
        assistantMessage('a1', new Date(BASE_MS + 1000).toISOString()),
        userMessage('q2', new Date(BASE_MS + 2000).toISOString()),
        assistantMessage('a2', new Date(BASE_MS + 3000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'v1' },
    );
    await writeCursorSession(v1, { home: fixture.home, composerId: cid, backupDir });
    const countV1 = await countCursorTarget({ home: fixture.home, sessionId: cid });
    assert.equal(countV1.units, 4);

    const v2 = makeIrBundle(
      [
        userMessage('only-q', new Date(BASE_MS + 10000).toISOString()),
        assistantMessage('only-a', new Date(BASE_MS + 11000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'v2' },
    );
    const overwriteRes = await writeCursorSession(v2, {
      home: fixture.home,
      composerId: cid,
      backupDir,
      allowOverwrite: true,
    });
    const countV2 = await countCursorTarget({ home: fixture.home, sessionId: cid });
    assert.equal(countV2.units, 2, '覆写 4->2 后旧气泡应被清理，countCursorTarget 应为 2 而非 6');

    restoreCursorBackup(overwriteRes.backupPath!);
    const countRestored = await countCursorTarget({ home: fixture.home, sessionId: cid });
    assert.equal(countRestored.units, 4, '回滚覆写后应精确恢复原本的 4 条气泡');
  } finally {
    fixture.cleanup();
  }
});

test('H-11: loadWithoutHeader 保留工具/图片/interpreterResults 并记录显式 notice 且不重复 header-missing', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const cid = '33333333-3333-4333-8333-333333333333';
  try {
    const db = openCursorDb(fixture.dbPath);
    try {
      const b1 = 'b-user-img';
      const b2 = 'b-ai-tool';
      const b3 = 'b-ai-interp';
      const composerData = {
        _v: 18,
        composerId: cid,
        name: 'No Header Session',
        createdAt: BASE_MS,
        lastUpdatedAt: BASE_MS + 5000,
        fullConversationHeadersOnly: [
          { bubbleId: b1, type: 1 },
          { bubbleId: b2, type: 2 },
          { bubbleId: b3, type: 2 },
        ],
      };
      const ins = db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
      ins.run('composerData:' + cid, JSON.stringify(composerData));
      ins.run(
        'bubbleId:' + cid + ':' + b1,
        JSON.stringify({
          _v: 3,
          type: 1,
          bubbleId: b1,
          createdAt: new Date(BASE_MS).toISOString(),
          text: '看图',
          images: [{ uuid: 'img-uuid-1' }],
        }),
      );
      ins.run(
        'bubbleId:' + cid + ':' + b2,
        JSON.stringify({
          _v: 3,
          type: 2,
          bubbleId: b2,
          createdAt: new Date(BASE_MS + 1000).toISOString(),
          text: '',
          toolFormerData: {
            toolCallId: 'call_nh_1',
            name: 'run_terminal_cmd',
            params: JSON.stringify({ command: 'ls' }),
            result: JSON.stringify({ output: 'ok' }),
            status: 'completed',
          },
        }),
      );
      ins.run(
        'bubbleId:' + cid + ':' + b3,
        JSON.stringify({
          _v: 3,
          type: 2,
          bubbleId: b3,
          createdAt: new Date(BASE_MS + 2000).toISOString(),
          text: '',
          interpreterResults: [{ stdout: 'interp-out' }],
        }),
      );
    } finally {
      closeCursorDb(db);
    }

    const bundle = await readCursorSession(cid, { home: fixture.home });
    const headerMissingNotices = bundle.root.notices.filter((n) => n.code === 'cursor.header-missing');
    assert.equal(headerMissingNotices.length, 1, 'cursor.header-missing 不应重复');
    assert.ok(bundle.root.notices.some((n) => n.code === 'cursor.image-metadata-only'));
    assert.ok(bundle.root.notices.some((n) => n.code === 'cursor.tool-bubbles'));
    assert.ok(bundle.root.notices.some((n) => n.code === 'cursor.interpreter-results'));
    assert.ok(bundle.root.events.some((e) => e.kind === 'tool_call' && e.callId === 'call_nh_1'));
    assert.ok(bundle.root.events.some((e) => e.kind === 'tool_result' && e.callId.startsWith('cursor-interp-')));
  } finally {
    fixture.cleanup();
  }
});

test('M-7: inspectCursorTranscript 使用 readFileHead 快速提取大 transcript 头部', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-cursor-transcript-head-'));
  try {
    const file = join(dir, 'big.jsonl');
    const firstLine = JSON.stringify({
      role: 'user',
      message: { content: [{ type: 'text', text: '<user_query>检查性能</user_query>' }] },
    });
    const padding = JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(2000) }] } });
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, firstLine + '\n' + (padding + '\n').repeat(100), 'utf8');
    const info = inspectCursorTranscript(file);
    assert.equal(info.hasConversation, true);
    assert.equal(info.firstUserText, '检查性能');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: Cursor 覆盖超过 1 MiB 的旧气泡时完整无损备份，且 restoreCursorBackup 可完整还原', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const cid = '44444444-4444-4444-8444-444444444444';
  const backupDir = join(fixture.home, 'backups');
  try {
    const bigText = 'LARGE_BUBBLE_PAYLOAD_' + 'X'.repeat(1_200_000) + '_END';
    const v1 = makeIrBundle(
      [
        userMessage(bigText, new Date(BASE_MS).toISOString()),
        assistantMessage('v1-reply', new Date(BASE_MS + 1000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'big-v1' },
    );
    await writeCursorSession(v1, { home: fixture.home, composerId: cid, backupDir });

    const v2 = makeIrBundle(
      [
        userMessage('small-v2', new Date(BASE_MS + 5000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'small-v2' },
    );
    const overwriteRes = await writeCursorSession(v2, {
      home: fixture.home,
      composerId: cid,
      backupDir,
      allowOverwrite: true,
    });
    assert.ok(overwriteRes.backupPath);

    // 确认备份文件未截断任何旧值
    const backupJson = JSON.parse(readFileSync(overwriteRes.backupPath!, 'utf8')) as {
      existing: Record<string, { truncated?: boolean; bytes: number }>;
    };
    for (const [key, entry] of Object.entries(backupJson.existing)) {
      assert.notEqual(entry.truncated, true, '备份条目不应被截断: ' + key);
    }

    // 回滚必须成功并完整恢复 >1 MiB 的原始气泡内容
    restoreCursorBackup(overwriteRes.backupPath!);
    const restored = await readCursorSession(cid, { home: fixture.home });
    const firstMsg = restored.root.events.find((e) => e.kind === 'message' && e.role === 'user');
    assert.ok(firstMsg && firstMsg.kind === 'message');
    const restoredText = firstMsg.parts.find((p) => p.type === 'text');
    assert.equal(restoredText?.type === 'text' ? restoredText.text : '', bigText);
  } finally {
    fixture.cleanup();
  }
});

test('P1-1: Cursor 覆盖仅存在于旧会话中的 BLOB (Uint8Array) 气泡时完整备份，还原后字节与 typeof(value) 保持 blob', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const cid = '55555555-5555-4555-8555-555555555555';
  const backupDir = join(fixture.home, 'backups');
  const blobKey = 'bubbleId:' + cid + ':old-blob-only';
  const rawBlob = new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef, 0x80, 0xff, 0x01]);
  try {
    const v1 = makeIrBundle(
      [
        userMessage('v1-q', new Date(BASE_MS).toISOString()),
        assistantMessage('v1-a', new Date(BASE_MS + 1000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'blob-v1' },
    );
    await writeCursorSession(v1, { home: fixture.home, composerId: cid, backupDir });

    // 手动写入一个仅存在于旧会话中的非 UTF-8 原始 BLOB 气泡（node:sqlite 读回为普通 Uint8Array）
    const db = openCursorDb(fixture.dbPath);
    try {
      db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(blobKey, rawBlob);
      const before = db
        .prepare('SELECT typeof(value) AS t, value FROM cursorDiskKV WHERE key = ?')
        .get(blobKey) as { t?: string; value?: Uint8Array };
      assert.equal(before.t, 'blob');
      assert.ok(before.value instanceof Uint8Array);
      assert.equal(Buffer.isBuffer(before.value), false, 'node:sqlite 应返回普通 Uint8Array');
    } finally {
      closeCursorDb(db);
    }

    // 覆盖为新会话（新计划中不包含 old-blob-only，前缀删除会移除它）
    const v2 = makeIrBundle(
      [userMessage('v2-only', new Date(BASE_MS + 5000).toISOString())],
      { cwd: fixture.cwd, title: 'blob-v2' },
    );
    const overwriteRes = await writeCursorSession(v2, {
      home: fixture.home,
      composerId: cid,
      backupDir,
      allowOverwrite: true,
    });
    assert.ok(overwriteRes.backupPath);

    // 确认覆写阶段旧 BLOB 已被清理，且备份 JSON 中以 blob + base64 无损保存
    const dbAfterOverwrite = openCursorDb(fixture.dbPath, { readOnly: true });
    try {
      const gone = dbAfterOverwrite.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(blobKey);
      assert.equal(gone, undefined);
    } finally {
      closeCursorDb(dbAfterOverwrite);
    }
    const backupJson = JSON.parse(readFileSync(overwriteRes.backupPath!, 'utf8')) as {
      existing: Record<string, { valueType?: string; valueBase64?: string; bytes?: number }>;
    };
    assert.equal(backupJson.existing[blobKey]?.valueType, 'blob');
    assert.equal(backupJson.existing[blobKey]?.bytes, rawBlob.byteLength);

    // 还原备份，断言字节与 SQLite typeof(value) === 'blob' 均完全一致
    restoreCursorBackup(overwriteRes.backupPath!);
    const dbAfterRestore = openCursorDb(fixture.dbPath, { readOnly: true });
    try {
      const restored = dbAfterRestore
        .prepare('SELECT typeof(value) AS t, value FROM cursorDiskKV WHERE key = ?')
        .get(blobKey) as { t?: string; value?: Uint8Array } | undefined;
      assert.ok(restored, '旧 BLOB 气泡必须被还原');
      assert.equal(restored.t, 'blob', 'SQLite 存储类型必须保持为 blob');
      assert.ok(restored.value instanceof Uint8Array);
      assert.deepEqual(Array.from(restored.value), Array.from(rawBlob));
    } finally {
      closeCursorDb(dbAfterRestore);
    }
  } finally {
    fixture.cleanup();
  }
});

test('P1-2: Cursor 在单一 BEGIN IMMEDIATE 事务内读取、备份并覆盖，第二 SQLite 连接并发插入的新气泡不会静默丢失', async () => {
  const fixture = createCursorFixture({ composers: [] });
  const cid = '66666666-6666-4666-8666-666666666666';
  const backupDir = join(fixture.home, 'backups');
  const lateKey1 = 'bubbleId:' + cid + ':concurrent-after-preview';
  const lateVal1 = JSON.stringify({ _v: 3, type: 2, bubbleId: 'concurrent-after-preview', text: 'late-bubble-1' });
  const lateKey2 = 'bubbleId:' + cid + ':concurrent-in-flight';
  const lateVal2 = JSON.stringify({ _v: 3, type: 2, bubbleId: 'concurrent-in-flight', text: 'late-bubble-2' });
  try {
    const v1 = makeIrBundle(
      [
        userMessage('v1-q', new Date(BASE_MS).toISOString()),
        assistantMessage('v1-a', new Date(BASE_MS + 1000).toISOString()),
      ],
      { cwd: fixture.cwd, title: 'p12-v1' },
    );
    await writeCursorSession(v1, { home: fixture.home, composerId: cid, backupDir });

    const v2 = makeIrBundle(
      [userMessage('v2-overwrite', new Date(BASE_MS + 5000).toISOString())],
      { cwd: fixture.cwd, title: 'p12-v2' },
    );

    // 1. 预览结束后、实际写入前，第二个 SQLite 连接插入一个新气泡
    await writeCursorSession(v2, { home: fixture.home, composerId: cid, backupDir, allowOverwrite: true, dryRun: true });
    const secondConn = openCursorDb(fixture.dbPath);
    try {
      secondConn.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(lateKey1, lateVal1);
    } finally {
      closeCursorDb(secondConn);
    }

    // 2. 启动第二个子进程持 BEGIN IMMEDIATE 事务插入另一条新气泡并短暂持锁后提交；
    //    主进程并发调用 writeCursorSession，必须在取得 BEGIN IMMEDIATE 后再读取并备份，
    //    确保两条新增气泡都收入同一份无损备份，绝不被范围删除静默丢失。
    const writerScript = `
      import { DatabaseSync } from 'node:sqlite';
      const [dbPath, key, val] = process.argv.slice(1);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('BEGIN IMMEDIATE;');
      process.stdout.write('LOCKED\\n');
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, 120);
      db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, val);
      db.exec('COMMIT;');
      db.close();
    `;
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', writerScript, fixture.dbPath, lateKey2, lateVal2],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let childStderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      childStderr += chunk.toString();
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes('LOCKED')) resolveReady();
      });
      child.on('error', rejectReady);
      child.on('close', (code) => {
        if (!stdout.includes('LOCKED')) {
          rejectReady(new Error('child exited before locking: code=' + String(code) + ' stderr=' + childStderr));
        }
      });
    });

    const childDone = new Promise<number | null>((resolveDone) => {
      child.on('close', (code) => resolveDone(code));
    });

    const overwriteRes = await writeCursorSession(v2, {
      home: fixture.home,
      composerId: cid,
      backupDir,
      allowOverwrite: true,
    });
    const childCode = await childDone;
    assert.equal(childCode, 0, childStderr);
    assert.ok(overwriteRes.backupPath);

    // 确认备份文件完整记录了第二连接写入的两条新气泡
    const backupJson = JSON.parse(readFileSync(overwriteRes.backupPath!, 'utf8')) as {
      existing: Record<string, { value?: string }>;
    };
    assert.equal(backupJson.existing[lateKey1]?.value, lateVal1);
    assert.equal(backupJson.existing[lateKey2]?.value, lateVal2);

    // 回滚备份后两条气泡都必须完整恢复
    restoreCursorBackup(overwriteRes.backupPath!);
    const checkDb = openCursorDb(fixture.dbPath, { readOnly: true });
    try {
      const r1 = checkDb.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(lateKey1) as { value?: string } | undefined;
      const r2 = checkDb.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(lateKey2) as { value?: string } | undefined;
      assert.equal(r1?.value, lateVal1);
      assert.equal(r2?.value, lateVal2);
    } finally {
      closeCursorDb(checkDb);
    }
  } finally {
    fixture.cleanup();
  }
});


