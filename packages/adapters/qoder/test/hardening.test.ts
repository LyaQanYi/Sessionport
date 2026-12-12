import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  findQoderSessionFile,
  qoderLinesToSession,
  registerQoderSession,
  writeQoderSession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((ev, i) => ({
    ...ev,
    parentId: i === 0 ? null : events[i - 1]!.id,
  })) as IrEvent[];
}

test('H-1: findQoderSessionFile 拒绝路径穿越 ID 并返回 undefined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-qoder-h1-'));
  try {
    mkdirSync(join(dir, 'projects', '-tmp-p'), { recursive: true });
    writeFileSync(join(dir, 'secret.jsonl'), '{"type":"user"}\n', 'utf8');
    assert.equal(findQoderSessionFile(dir, '../../secret'), undefined);
    assert.equal(findQoderSessionFile(dir, '../secret'), undefined);
    assert.equal(findQoderSessionFile(dir, 'a/b'), undefined);
    assert.equal(findQoderSessionFile(dir, 'CON'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11: qoderLinesToSession 丢弃 base64 图片内容时记录显式 qoder.image-base64-dropped notice', () => {
  const { session } = qoderLinesToSession([
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-10-20T00:00:00.000Z',
      sessionId: '11111111-1111-4111-8111-111111111111',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '看看截图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      },
    },
  ]);
  const b64Notice = session.notices.find((n) => n.code === 'qoder.image-base64-dropped');
  assert.ok(b64Notice, '应显式记录 base64 图片内容丢弃');
  assert.equal(b64Notice.count, 1);
  assert.equal(b64Notice.severity, 'warning');
});

test('M-1: registerQoderSession 覆写会话时清理旧 chat_session_search_segments 行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-qoder-m1-'));
  try {
    const dbPath = join(dir, 'main.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        name TEXT,
        path TEXT,
        product_mode TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );
      CREATE TABLE chat_sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        workspace_id TEXT,
        model TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );
      CREATE TABLE chat_session_messages (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        turn_id TEXT,
        sequence INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (session_id, message_id)
      );
      CREATE TABLE chat_session_search_segments (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        position INTEGER NOT NULL,
        segment_id TEXT NOT NULL,
        text TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        PRIMARY KEY (session_id, segment_id)
      );
    `);
    const sid = '22222222-2222-4222-8222-222222222222';
    db.prepare('INSERT INTO chat_sessions (session_id, title, cwd, created_at, updated_at) VALUES (?, ?, ?, 1, 1)').run(
      sid,
      'old',
      dir,
    );
    db.prepare(
      'INSERT INTO chat_session_search_segments (session_id, message_id, turn_id, sequence, position, segment_id, text, normalized_text) VALUES (?, ?, ?, 1, 0, ?, ?, ?)',
    ).run(sid, 'old-m1', 'old-t1', 'stale-seg-1', 'STALE_SEARCH_TOKEN_XYZ', 'stale_search_token_xyz');
    db.close();

    const res = registerQoderSession(
      {
        sessionId: sid,
        title: 'new title',
        cwd: dir,
        overwrite: true,
        rows: [
          {
            type: 'user',
            uuid: 'u-new',
            parentUuid: null,
            timestamp: '2026-10-20T00:00:00.000Z',
            sessionId: sid,
            message: { role: 'user', content: [{ type: 'text', text: 'FRESH_TOKEN_ABC' }] },
          },
          {
            type: 'assistant',
            uuid: 'a-new',
            parentUuid: 'u-new',
            timestamp: '2026-10-20T00:00:01.000Z',
            sessionId: sid,
            message: { id: 'm-new', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'fresh reply' }] },
          },
        ],
      },
      { userDataDir: dir },
    );
    assert.equal(res.registered, true);

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const segs = checkDb
        .prepare('SELECT segment_id, text FROM chat_session_search_segments WHERE session_id = ?')
        .all(sid) as Array<{ segment_id: string; text: string }>;
      assert.equal(segs.some((s) => s.segment_id === 'stale-seg-1'), false, '旧搜索分段应已被清理');
      assert.equal(segs.some((s) => s.text.includes('FRESH_TOKEN_ABC')), true);
    } finally {
      checkDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-6 + Low-5: 丢弃密文 reasoning 不计入 written.reasoning；孤儿 tool_result 不抵消未完成 tool_call 计数', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-qoder-m6-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-10-20T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      {
        kind: 'reasoning',
        id: 'e2',
        at: '2026-10-20T00:00:01.000Z',
        reasoning: { kind: 'opaque', payload: 'cipher', format: 'codex' },
      },
      { kind: 'tool_call', id: 'e3', at: '2026-10-20T00:00:02.000Z', callId: 'call_real_unmatched', name: 'Bash', input: { command: 'ls' } },
      // 孤儿 tool_result：callId 不匹配 call_real_unmatched，不应把 pendingCalls 减为 0
      { kind: 'tool_result', id: 'e4', at: '2026-10-20T00:00:03.000Z', callId: 'call_orphan_other', content: [{ type: 'text', text: 'orphan' }] },
    ]);
    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-10-20T00:00:00.000Z',
      root: {
        id: 'codex:qoder-h',
        source: { agent: 'codex', nativeSessionId: 'qoder-h' },
        meta: { cwd: dir, title: 'Qoder Hardening' },
        events,
        head: 'e4',
        notices: [],
      },
      children: [],
    };
    const res = await writeQoderSession(bundle, {
      home: dir,
      cwd: dir,
      sessionId: '33333333-3333-4333-8333-333333333333',
    });
    assert.equal(res.written.reasoning, 0, '丢弃密文 reasoning 不应计入 written.reasoning');
    const pendingLoss = res.losses.find((l) => l.code === 'qoder.tool-without-result');
    assert.ok(pendingLoss, '孤儿 tool_result 不应掩盖未闭合的 tool_call');
    assert.equal(pendingLoss.count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
