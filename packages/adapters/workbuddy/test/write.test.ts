import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { IR_VERSION, validateIrBundle } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  appendWorkBuddyDelta,
  countWorkBuddyTarget,
  listWorkBuddySessions,
  readWorkBuddySession,
  verifyWorkBuddySession,
  workbuddyAdapter,
  writeWorkBuddySession,
} from '../src/index.ts';

function sampleCrossBundle(cwd: string): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-03T08:00:00.000Z',
    root: {
      id: 'codex:wb-test-1',
      source: { agent: 'codex', nativeSessionId: 'wb-test-1', nativePath: '/tmp/wb-test-1.jsonl' },
      meta: {
        cwd,
        title: 'WorkBuddy 写入验证',
        createdAt: '2026-12-03T08:00:00.000Z',
        updatedAt: '2026-12-03T08:01:00.000Z',
        model: 'gpt-5',
      },
      events: [
        {
          kind: 'message',
          id: 'e1',
          parentId: null,
          at: '2026-12-03T08:00:01.000Z',
          role: 'user',
          parts: [{ type: 'text', text: '检查工程结构' }],
        },
        {
          kind: 'reasoning',
          id: 'e2',
          parentId: 'e1',
          at: '2026-12-03T08:00:02.000Z',
          reasoning: { kind: 'plain', text: '先列出目录再阅读配置' },
        },
        {
          kind: 'reasoning',
          id: 'e3',
          parentId: 'e2',
          at: '2026-12-03T08:00:02.500Z',
          reasoning: { kind: 'opaque', payload: { sig: 'enc' }, format: 'codex' },
        },
        {
          kind: 'tool_call',
          id: 'e4',
          parentId: 'e3',
          at: '2026-12-03T08:00:03.000Z',
          callId: 'call_sh_1',
          name: 'exec_command',
          input: { cmd: 'ls -la' },
        },
        {
          kind: 'tool_result',
          id: 'e5',
          parentId: 'e4',
          at: '2026-12-03T08:00:04.000Z',
          callId: 'call_sh_1',
          content: [{ type: 'text', text: 'package.json' }],
          isError: false,
        },
        {
          kind: 'message',
          id: 'e6',
          parentId: 'e5',
          at: '2026-12-03T08:00:05.000Z',
          role: 'assistant',
          parts: [{ type: 'text', text: '目录检查完毕。' }],
        },
      ],
      head: 'e6',
      notices: [],
    },
    children: [
      {
        parentSessionId: 'codex:wb-test-1',
        label: 'sub-explore',
        session: {
          id: 'codex:wb-test-1:child-0',
          source: { agent: 'codex', nativeSessionId: 'wbchild001', nativePath: '/tmp/child.jsonl' },
          meta: { cwd, title: '子探索', createdAt: '2026-12-03T08:00:03.200Z' },
          events: [
            {
              kind: 'message',
              id: 'c1',
              parentId: null,
              at: '2026-12-03T08:00:03.300Z',
              role: 'user',
              parts: [{ type: 'text', text: '看 package.json' }],
            },
            {
              kind: 'message',
              id: 'c2',
              parentId: 'c1',
              at: '2026-12-03T08:00:03.600Z',
              role: 'assistant',
              parts: [{ type: 'text', text: '已确认依赖。' }],
            },
          ],
          head: 'c2',
          notices: [],
        },
      },
    ],
  };
}

test('workbuddy write: dryRun + 跨端写入 -> verifyWorkBuddySession -> 回读 + 子代理 + 工具归一', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessionport-wb-write-'));
  const home = join(root, '.workbuddy');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  try {
    const bundle = sampleCrossBundle(cwd);

    // 1) dryRun 不落盘
    const dry = await writeWorkBuddySession(bundle, { home, cwd, includeChildren: true, dryRun: true });
    assert.equal(existsSync(dry.filePath), false);
    assert.ok(dry.losses.some((l) => l.code === 'workbuddy.opaque-reasoning-dropped'));

    // 2) 实际写入含子代理
    const res = await writeWorkBuddySession(bundle, {
      home,
      cwd,
      sessionId: 'wb-written-001',
      includeChildren: true,
    });
    assert.equal(res.target, 'workbuddy');
    assert.equal(existsSync(res.filePath), true);
    assert.equal(res.children.length, 1);
    assert.equal(existsSync(res.children[0]!.filePath), true);

    // 3) verifyWorkBuddySession 通过
    const verified = await verifyWorkBuddySession(res.filePath, { home });
    assert.equal(verified.ok, true, JSON.stringify(verified.checks));

    // 4) 回读 + 列表
    const readBack = await readWorkBuddySession('wb-written-001', { home });
    assert.deepEqual(validateIrBundle(readBack), []);
    assert.equal(readBack.root.meta.title, 'WorkBuddy 写入验证');
    assert.equal(readBack.children.length, 1);
    const call = readBack.root.events.find((e) => e.kind === 'tool_call');
    assert.ok(call && call.kind === 'tool_call');
    assert.equal(call.name, 'Bash');
    assert.deepEqual(call.input, { command: 'ls -la' });

    const listed = await listWorkBuddySessions({ home });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.sessionId, 'wb-written-001');
    assert.equal(listed[0]!.title, 'WorkBuddy 写入验证');

    // 5) adapter countTarget
    const counted = await countWorkBuddyTarget(res);
    assert.deepEqual(counted, { exists: true, units: res.totalLines });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workbuddy write: SQLite --register + 配对修复 + appendWorkBuddyDelta 增量追加', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessionport-wb-reg-'));
  const home = join(root, '.workbuddy');
  const cwd = join(root, 'proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  // 准备隔离的 workbuddy.db
  const db = new DatabaseSync(join(home, 'workbuddy.db'));
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER,
      deleted_at INTEGER,
      is_playground INTEGER NOT NULL DEFAULT 0,
      mode TEXT,
      model TEXT,
      transport TEXT NOT NULL DEFAULT 'local',
      unread INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE workspaces (
      path TEXT PRIMARY KEY,
      last_opened_at INTEGER NOT NULL
    );
    INSERT INTO sessions (id, cwd, user_id, title, created_at, updated_at, transport)
    VALUES ('existing-local', '${cwd}', 'user-xyz', 'Old', 1700000000000, 1700000000000, 'local');
  `);
  db.close();

  try {
    const partialBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-03T08:10:00.000Z',
      root: {
        id: 'kimi-code:src-1',
        source: { agent: 'kimi-code', nativeSessionId: 'src-1', nativePath: '/tmp/src-1' },
        meta: { cwd, title: 'DB 注册测试', createdAt: '2026-12-03T08:10:00.000Z' },
        events: [
          {
            kind: 'message',
            id: 'p1',
            parentId: null,
            at: '2026-12-03T08:10:01.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '第一轮问题' }],
          },
          {
            kind: 'tool_call',
            id: 'p2',
            parentId: 'p1',
            at: '2026-12-03T08:10:02.000Z',
            callId: 'unpaired_call',
            name: 'Read',
            input: { path: 'README.md', line_offset: 1 },
          },
          {
            kind: 'tool_result',
            id: 'p3',
            parentId: 'p2',
            at: '2026-12-03T08:10:03.000Z',
            callId: 'orphan_result',
            content: [{ type: 'text', text: '孤立输出' }],
            isError: false,
          },
          {
            kind: 'message',
            id: 'p4',
            parentId: 'p3',
            at: '2026-12-03T08:10:04.000Z',
            role: 'assistant',
            parts: [{ type: 'text', text: '回答完成。' }],
          },
        ],
        head: 'p4',
        notices: [],
      },
      children: [],
    };

    const outcome = await workbuddyAdapter.write!(partialBundle, {
      home,
      cwd,
      id: 'wb-reg-001',
      register: true,
    });
    const report = outcome.report;
    assert.ok(report.losses!.some((l) => l.code === 'workbuddy.tool-result-synthesized'));
    assert.ok(report.losses!.some((l) => l.code === 'workbuddy.orphan-tool-result'));
    // paths 不应包含共享的 workbuddy.db
    assert.equal(outcome.paths.some((p) => p.endsWith('workbuddy.db')), false);

    // 验证 SQLite 插入结果
    const checkDb = new DatabaseSync(join(home, 'workbuddy.db'), { readOnly: true });
    const row = checkDb.prepare('SELECT id, cwd, user_id, title, custom_title, deleted_at, transport FROM sessions WHERE id = ?').get('wb-reg-001') as Record<string, unknown>;
    assert.equal(row['user_id'], 'user-xyz');
    assert.equal(row['title'], 'DB 注册测试');
    assert.equal(row['deleted_at'], null);
    assert.equal(row['transport'], 'local');
    const ws = checkDb.prepare('SELECT path FROM workspaces WHERE path = ?').get(cwd) as Record<string, unknown>;
    assert.equal(ws['path'], cwd);
    checkDb.close();

    // 追加增量
    const delta: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-03T08:15:00.000Z',
      root: {
        id: 'claude-code:delta',
        source: { agent: 'claude-code', nativeSessionId: 'delta', nativePath: '/tmp/d.jsonl' },
        meta: { cwd, updatedAt: '2026-12-03T08:15:05.000Z' },
        events: [
          {
            kind: 'message',
            id: 'd1',
            parentId: null,
            at: '2026-12-03T08:15:01.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '第二轮追问' }],
          },
          {
            kind: 'message',
            id: 'd2',
            parentId: 'd1',
            at: '2026-12-03T08:15:05.000Z',
            role: 'assistant',
            parts: [{ type: 'text', text: '收到并解答。' }],
          },
        ],
        head: 'd2',
        notices: [],
      },
      children: [],
    };
    const appended = await appendWorkBuddyDelta(outcome.paths[0]!, delta, { home, cwd });
    assert.ok(appended.totalLines > outcome.units);
    assert.equal((await countWorkBuddyTarget(appended)).units, appended.totalLines);

    const verified = await verifyWorkBuddySession(outcome.paths[0]!, { home });
    assert.equal(verified.ok, true, JSON.stringify(verified.checks));
    assert.ok(readFileSync(outcome.paths[0]!, 'utf8').includes('收到并解答。'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
