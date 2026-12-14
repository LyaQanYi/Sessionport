import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { IR_VERSION, sourceKeyOf, validateIrBundle } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  appendDevinDelta,
  ensureDevinDatabase,
  listDevinSessions,
  readDevinSession,
  writeDevinSession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((ev, i) => ({
    ...ev,
    parentId: i === 0 ? null : events[i - 1]!.id,
  })) as IrEvent[];
}

function makeBundle(events: IrEvent[], opts: { agent?: IrBundle['root']['source']['agent']; cwd?: string; children?: IrBundle['children'] } = {}): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-07T01:00:00.000Z',
    root: {
      id: 'claude-code:devin-h',
      source: { agent: opts.agent ?? 'claude-code', nativeSessionId: 'devin-h' },
      meta: { cwd: opts.cwd ?? '/tmp/devin-hardening', title: 'Devin Hardening' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: opts.children ?? [],
  };
}

test('H-12: readDevinSession 支持 #sub:<agentId> 返回子代理会话而非根会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-h12-sub-'));
  try {
    const rootEvents = chain([
      { kind: 'message', id: 'r1', at: '2026-12-07T01:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'root prompt' }] },
      { kind: 'tool_call', id: 'r2', at: '2026-12-07T01:00:01.000Z', callId: 'tc_sub', name: 'Read', input: { file_path: 'a.ts' } },
      { kind: 'tool_result', id: 'r3', at: '2026-12-07T01:00:02.000Z', callId: 'tc_sub', content: [{ type: 'text', text: 'done' }] },
    ]);
    const subEvents = chain([
      { kind: 'message', id: 's1', at: '2026-12-07T01:00:01.500Z', role: 'user', parts: [{ type: 'text', text: 'subagent task prompt' }] },
      { kind: 'message', id: 's2', at: '2026-12-07T01:00:01.800Z', role: 'assistant', parts: [{ type: 'text', text: 'subagent reply' }] },
    ]);
    const bundle = makeBundle(rootEvents, {
      cwd: dir,
      children: [
        {
          session: {
            id: 'claude-code:devin-h#sub:worker-1',
            source: { agent: 'claude-code', nativeSessionId: 'worker-1' },
            meta: { cwd: dir, title: 'Worker 1' },
            events: subEvents,
            head: 's2',
            notices: [],
          },
          parentSessionId: 'claude-code:devin-h',
          viaToolCallId: 'tc_sub',
          label: 'worker',
        },
      ],
    });

    const written = await writeDevinSession(bundle, { home: dir, id: 'sess-parent', includeChildren: true });
    const listed = await listDevinSessions({ home: dir, includeChildren: true });
    const subSummary = listed.find((s) => s.sessionId.includes('#sub:'));
    assert.ok(subSummary);

    const subBundle = await readDevinSession(written.dbPath + '#' + subSummary.sessionId);
    assert.deepEqual(validateIrBundle(subBundle), []);
    assert.equal(subBundle.root.source.nativeSessionId, 'sess-parent#sub:worker-1');
    assert.equal(subBundle.children.length, 0);
    assert.ok(
      subBundle.root.events.some(
        (e) => e.kind === 'message' && e.parts[0]?.type === 'text' && e.parts[0].text === 'subagent reply',
      ),
    );
    assert.equal(
      subBundle.root.events.some(
        (e) => e.kind === 'message' && e.parts[0]?.type === 'text' && e.parts[0].text === 'root prompt',
      ),
      false,
    );

    await assert.rejects(
      () => readDevinSession(written.dbPath + '#sess-parent#sub:nonexistent'),
      /找不到 Devin 子代理会话/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-12 + H-15: appendDevinDelta 默认开启 normalizeTools 且预加载历史 callId 保持跨批次 tool_result 配对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-h12-delta-'));
  try {
    const dbPath = join(dir, 'sessions.db');
    const db = ensureDevinDatabase(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const iso = new Date(now * 1000).toISOString();
    db.prepare(
      'INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
    ).run('delta-sess', dir, 'windsurf', 'claude-sonnet-4', 'accept-edits', now, now, 'Delta Test', 2);
    const ins = db.prepare(
      'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run(
      'delta-sess',
      1,
      null,
      JSON.stringify({ message_id: 'u1', role: 'user', content: 'run ls', metadata: { is_user_input: true, created_at: iso } }),
      now,
      null,
    );
    ins.run(
      'delta-sess',
      2,
      1,
      JSON.stringify({
        message_id: 'a1',
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc_prev_1', name: 'exec', arguments: { command: 'ls' }, index: 0, kind: 'function' }],
        metadata: { created_at: iso },
      }),
      now,
      null,
    );
    db.close();

    const deltaEvents = chain([
      { kind: 'tool_result', id: 'd1', at: '2026-12-07T02:00:00.000Z', callId: 'tc_prev_1', content: [{ type: 'text', text: 'file.ts' }] },
      { kind: 'tool_call', id: 'd2', at: '2026-12-07T02:00:01.000Z', callId: 'tc_new_bash', name: 'Bash', input: { command: 'pwd' } },
      { kind: 'tool_result', id: 'd3', at: '2026-12-07T02:00:02.000Z', callId: 'tc_new_bash', content: [{ type: 'text', text: '/tmp' }] },
    ]);

    const res = await appendDevinDelta(dbPath + '#delta-sess', makeBundle(deltaEvents, { agent: 'claude-code', cwd: dir }));
    assert.equal(res.losses.some((l) => l.code === 'devin.orphan-tool-result'), false, '跨批次 tool_result 不应降级为孤儿');

    const readBack = await readDevinSession(dbPath + '#delta-sess');
    const prevResult = readBack.root.events.find((e) => e.kind === 'tool_result' && e.callId === 'tc_prev_1');
    assert.ok(prevResult, '跨批次 tool_result 应保留为原生 tool_result');
    const newCall = readBack.root.events.find((e) => e.kind === 'tool_call' && e.callId === 'tc_new_bash');
    assert.equal(newCall?.kind === 'tool_call' ? newCall.name : undefined, 'exec', 'appendDevinDelta 默认应归一 Bash -> exec');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11 + H-12: readDevinSession 记录图片与非活跃分支丢弃 notice；writeDevinSession 兼容精简旧表 schema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-h11-'));
  try {
    const dbPath = join(dir, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        working_directory TEXT NOT NULL,
        backend_type TEXT NOT NULL,
        model TEXT NOT NULL,
        agent_mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        title TEXT,
        main_chain_id INTEGER
      );
      CREATE TABLE message_nodes (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        node_id INTEGER NOT NULL,
        parent_node_id INTEGER,
        chat_message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        metadata TEXT
      );
    `);
    const now = Math.floor(Date.now() / 1000);
    const iso = new Date(now * 1000).toISOString();
    db.prepare(
      'INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('minimal-sess', dir, 'windsurf', 'claude-sonnet-4', 'accept-edits', now, now, 'Minimal', 2);
    const ins = db.prepare(
      'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run(
      'minimal-sess',
      1,
      null,
      JSON.stringify({
        message_id: 'u1',
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
        metadata: { is_user_input: true, created_at: iso },
      }),
      now,
      null,
    );
    ins.run(
      'minimal-sess',
      2,
      1,
      JSON.stringify({ message_id: 'a1', role: 'assistant', content: 'active reply', metadata: { created_at: iso } }),
      now,
      null,
    );
    // 非活跃分支节点（不在 main_chain_id 链上）
    ins.run(
      'minimal-sess',
      3,
      1,
      JSON.stringify({ message_id: 'a_old', role: 'assistant', content: 'abandoned branch', metadata: { created_at: iso } }),
      now,
      null,
    );
    db.close();

    const bundle = await readDevinSession(dbPath + '#minimal-sess');
    assert.ok(bundle.root.notices.some((n) => n.code === 'devin.image-dropped'), '应显式记录图片丢弃 notice');
    const branchNotice = bundle.root.notices.find((n) => n.code === 'devin.inactive-branch-dropped');
    assert.ok(branchNotice, '应显式记录非活跃分支丢弃 notice');
    assert.equal(branchNotice.count, 1);

    // 精简 schema 下 allowOverwrite 不应因缺少 v20/v21 表或列而崩溃
    const overwriteBundle = makeBundle(
      chain([
        { kind: 'message', id: 'm1', at: iso, role: 'user', parts: [{ type: 'text', text: 'rebuilt' }] },
      ]),
      { cwd: dir },
    );
    const rewritten = await writeDevinSession(overwriteBundle, {
      targetPath: dbPath + '#minimal-sess',
      allowOverwrite: true,
    });
    assert.equal(rewritten.nodeCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: 不同父会话下同名 Devin 子代理保留复合标识且拒绝直接向子代理回写/覆写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-p1-1-sub-'));
  try {
    const makeParent = (label: string, replyText: string): IrBundle =>
      makeBundle(
        chain([
          { kind: 'message', id: 'r1', at: '2026-12-09T01:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'root-' + label }] },
        ]),
        {
          cwd: dir,
          children: [
            {
              session: {
                id: 'claude-code:' + label + '#sub:worker-1',
                source: { agent: 'claude-code', nativeSessionId: 'worker-1' },
                meta: { cwd: dir, title: 'Worker ' + label },
                events: chain([
                  { kind: 'message', id: 's1', at: '2026-12-09T01:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'task-' + label }] },
                  { kind: 'message', id: 's2', at: '2026-12-09T01:00:02.000Z', role: 'assistant', parts: [{ type: 'text', text: replyText }] },
                ]),
                head: 's2',
                notices: [],
              },
              parentSessionId: 'claude-code:' + label,
              label: 'worker',
            },
          ],
        },
      );

    const wA = await writeDevinSession(makeParent('A', 'reply-from-A'), { home: dir, id: 'sess-a', includeChildren: true });
    await writeDevinSession(makeParent('B', 'reply-from-B'), { home: dir, id: 'sess-b', includeChildren: true });

    const subA = await readDevinSession(wA.dbPath + '#sess-a#sub:worker-1');
    const subB = await readDevinSession(wA.dbPath + '#sess-b#sub:worker-1');
    assert.equal(subA.root.source.nativeSessionId, 'sess-a#sub:worker-1');
    assert.equal(subB.root.source.nativeSessionId, 'sess-b#sub:worker-1');
    assert.equal(sourceKeyOf(subA.root.source, subA.root.id), 'devin:sess-a#sub:worker-1');
    assert.equal(sourceKeyOf(subB.root.source, subB.root.id), 'devin:sess-b#sub:worker-1');

    // 在支持写回子链前，必须拒绝向子代理执行增量回写或直接覆写
    const delta = makeBundle(
      chain([{ kind: 'message', id: 'd1', at: '2026-12-09T02:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'follow-up' }] }]),
      { cwd: dir },
    );
    await assert.rejects(
      () => appendDevinDelta(wA.dbPath + '#sess-a#sub:worker-1', delta),
      /暂不支持直接向 Devin 子代理会话/,
    );
    await assert.rejects(
      () => appendDevinDelta(wA.dbPath, delta, { id: 'sess-a#sub:worker-1' }),
      /暂不支持直接向 Devin 子代理会话/,
    );
    await assert.rejects(
      () => writeDevinSession(delta, { targetPath: wA.dbPath + '#sess-a#sub:worker-1', allowOverwrite: true }),
      /暂不支持直接向 Devin 子代理会话/,
    );
    await assert.rejects(
      () => writeDevinSession(delta, { home: dir, id: 'sess-a#sub:worker-1', allowOverwrite: true }),
      /暂不支持直接向 Devin 子代理会话/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
