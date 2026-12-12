import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { IR_VERSION, sessionportHome } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  appendCommandCodeDelta,
  listCommandCodeSessions,
  registerCommandCodeThread,
  writeCommandCodeSession,
} from '../src/index.ts';

function makeBundle(events: IrBundle['root']['events'], children: IrBundle['children'] = []): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-10-16T00:00:00.000Z',
    root: {
      id: 'claude-code:cc-reg',
      source: { agent: 'claude-code', nativeSessionId: 'cc-reg' },
      meta: { cwd: '/tmp/cc-reg-proj', title: 'cc regression' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children,
  };
}

test('C-3: command-code 绝不读取本地 image.ref 路径（含 dryRun），严格白名单校验 data URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-c3-'));
  try {
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'TOP_SECRET_API_KEY_12345', 'utf8');
    const secretB64 = Buffer.from('TOP_SECRET_API_KEY_12345', 'utf8').toString('base64');
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const bundle = makeBundle([
      {
        id: 'e1',
        parentId: null,
        kind: 'message',
        at: '2026-10-16T00:00:01.000Z',
        role: 'user',
        parts: [
          { type: 'image', ref: secretFile },
          { type: 'image', ref: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' },
          { type: 'image', ref: 'data:image/png;base64,' + tinyPngB64 },
        ],
      },
      {
        id: 'e2',
        parentId: 'e1',
        kind: 'reasoning',
        at: '2026-10-16T00:00:02.000Z',
        reasoning: { kind: 'opaque', payload: 'enc', format: 'sig' },
      },
    ]);

    const dry = await writeCommandCodeSession(bundle, { home: dir, dryRun: true });
    const serialized = JSON.stringify(dry.rows);
    assert.equal(serialized.includes(secretB64), false, 'must NOT base64-inline local file');
    assert.equal(serialized.includes('TOP_SECRET_API_KEY_12345'), false, 'must NOT read secret file content');
    assert.equal(serialized.includes('text/html'), false, 'must NOT allow non-image data MIME');
    assert.ok(serialized.includes(tinyPngB64), 'valid data:image/png base64 should be preserved');
    assert.ok(dry.losses.some((l) => l.code === 'command-code.image-local-path-not-inlined'));
    assert.ok(dry.losses.some((l) => l.code === 'command-code.image-dropped'));
    // opaque reasoning 被丢弃时 written.reasoning 不得虚增
    assert.equal(dry.written.reasoning, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-1: command-code 拒绝路径穿越 sessionId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-h1-'));
  try {
    const bundle = makeBundle([
      { id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ]);
    await assert.rejects(
      () => writeCommandCodeSession(bundle, { home: dir, id: '../../pwned-cc', dryRun: true }),
      /不安全的/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-7 & H-14: dryRun=true + includeChildren=true + register=true 绝不修改桌面端 DB/app-state；真实注册备份目录落在 sessionportHome 下', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-h7-'));
  const userData = join(dir, 'userdata');
  mkdirSync(userData, { recursive: true });
  const appStatePath = join(userData, 'app-state.json');
  const dbPath = join(userData, 'thread-index.db');
  const initialAppState = JSON.stringify({ appState: { threads: [], projects: [] } }, null, 2);
  writeFileSync(appStatePath, initialAppState, 'utf8');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT \'\', project_path TEXT NOT NULL DEFAULT \'\', model TEXT NOT NULL DEFAULT \'\', git_branch TEXT NOT NULL DEFAULT \'\', unread INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL DEFAULT 0, has_transcript INTEGER NOT NULL DEFAULT 0)',
  );
  db.close();

  const origSpHome = process.env.SESSIONPORT_HOME;
  process.env.SESSIONPORT_HOME = join(dir, 'sp-home');
  try {
    const bundle = makeBundle(
      [{ id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'root' }] }],
      [
        {
          parentSessionId: 'claude-code:cc-reg',
          label: 'sub-1',
          session: {
            id: 'claude-code:sub-1',
            source: { agent: 'claude-code', nativeSessionId: 'sub-1' },
            meta: { cwd: '/tmp/cc-reg-proj' },
            events: [{ id: 'c1', parentId: null, kind: 'message', at: '2026-10-16T00:00:02.000Z', role: 'user', parts: [{ type: 'text', text: 'child' }] }],
            head: 'c1',
            notices: [],
          },
        },
      ],
    );

    // dryRun=true 不得修改 app-state.json、thread-index.db 或生成备份
    await writeCommandCodeSession(bundle, {
      home: join(dir, 'cc-home'),
      cwd: '/tmp/cc-reg-proj',
      dryRun: true,
      includeChildren: true,
      register: true,
      userDataDir: userData,
    });
    assert.equal(await readFile(appStatePath, 'utf8'), initialAppState);
    const checkDb = new DatabaseSync(dbPath);
    const countDry = (checkDb.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n;
    checkDb.close();
    assert.equal(countDry, 0);
    assert.equal(existsSync(join(sessionportHome(), 'backups', 'command-code')), false);

    // 真实注册时默认备份写入 sessionportHome()/backups/command-code
    const reg = registerCommandCodeThread(
      { id: '11111111-1111-4111-8111-111111111111', title: 'real', projectPath: '/tmp/cc-reg-proj' },
      { userDataDir: userData },
    );
    assert.equal(reg.installed, true);
    assert.ok((reg.backupPaths ?? []).length > 0);
    assert.ok(reg.backupPaths![0]!.startsWith(join(sessionportHome(), 'backups', 'command-code')));
  } finally {
    if (origSpHome === undefined) delete process.env.SESSIONPORT_HOME;
    else process.env.SESSIONPORT_HOME = origSpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-15 & Low-5 & M-6: appendCommandCodeDelta 预加载历史 callId、清晰报错损坏 header、listCommandCodeSessions 遵守 includeChildren', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-h15-'));
  try {
    // 1. 损坏 header 抛出清晰错误而非裸 SyntaxError
    const badPath = join(dir, 'bad.jsonl');
    writeFileSync(badPath, '{not-json\n', 'utf8');
    await assert.rejects(
      () => appendCommandCodeDelta(badPath, makeBundle([])),
      /不是合法 JSON v3 header/,
    );

    // 2. 跨批次 tool_result 预加载历史 tool_use id
    const initial = await writeCommandCodeSession(
      makeBundle([
        { id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'run' }] },
        { id: 'e2', parentId: 'e1', kind: 'tool_call', at: '2026-10-16T00:00:02.000Z', callId: 'call_hist_1', name: 'Bash', input: { command: 'echo 1' } },
      ]),
      { home: dir, id: '22222222-2222-4222-8222-222222222222', cwd: '/tmp/cc-reg-proj' },
    );
    const appended = await appendCommandCodeDelta(
      initial.filePath,
      makeBundle([
        { id: 'e3', parentId: null, kind: 'tool_result', at: '2026-10-16T00:01:00.000Z', callId: 'call_hist_1', content: [{ type: 'text', text: '1' }] },
      ]),
    );
    assert.equal(appended.losses.some((l) => l.code === 'command-code.orphan-tool-result'), false);
    const hasPairedResult = appended.rows.some(
      (r) => r.type === 'message' && r.message.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'call_hist_1'),
    );
    assert.equal(hasPairedResult, true);

    // 3. listCommandCodeSessions 默认过滤子会话，includeChildren: true 返回子会话
    const childId = '33333333-3333-4333-8333-333333333333';
    writeFileSync(
      join(initial.projectDir, childId + '.jsonl'),
      JSON.stringify({ type: 'session', version: 3, id: childId, timestamp: '2026-10-16T00:02:00.000Z', cwd: '/tmp/cc-reg-proj' }) + '\n',
    );
    writeFileSync(
      join(initial.projectDir, childId + '.meta.json'),
      JSON.stringify({ title: 'child session', parentSessionId: initial.sessionId }),
    );
    const listedDefault = await listCommandCodeSessions({ home: dir });
    assert.equal(listedDefault.some((s) => s.sessionId === childId), false);
    const listedAll = await listCommandCodeSessions({ home: dir, includeChildren: true });
    assert.equal(listedAll.some((s) => s.sessionId === childId && s.parentSessionId === initial.sessionId), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
