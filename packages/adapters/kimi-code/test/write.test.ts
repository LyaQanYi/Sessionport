import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IR_VERSION, validateIrBundle } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  appendKimiDelta,
  countKimiTarget,
  findKimiBinary,
  kimiCliSmoke,
  kimiCodeAdapter,
  listKimiSessions,
  readKimiBundle,
  verifyKimiSession,
  writeKimiSession,
} from '../src/index.ts';

function sampleBundle(cwd: string): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-03T01:00:00.000Z',
    root: {
      id: 'claude-code:sample-1',
      source: { agent: 'claude-code', nativeSessionId: 'sample-1', nativePath: '/tmp/sample-1.jsonl' },
      meta: {
        cwd,
        title: 'Kimi 跨源迁移验证',
        createdAt: '2026-12-03T01:00:00.000Z',
        updatedAt: '2026-12-03T01:01:00.000Z',
        model: 'claude-sonnet-4-6',
      },
      events: [
        {
          kind: 'message',
          id: 'e1',
          parentId: null,
          at: '2026-12-03T01:00:01.000Z',
          role: 'user',
          parts: [{ type: 'text', text: '读一下 README 并列待办' }],
        },
        {
          kind: 'reasoning',
          id: 'e2',
          parentId: 'e1',
          at: '2026-12-03T01:00:02.000Z',
          reasoning: { kind: 'plain', text: '先检查文件再整理步骤' },
        },
        {
          kind: 'reasoning',
          id: 'e3',
          parentId: 'e2',
          at: '2026-12-03T01:00:02.500Z',
          reasoning: { kind: 'opaque', payload: { sig: 'abc' }, format: 'anthropic' },
        },
        {
          kind: 'tool_call',
          id: 'e4',
          parentId: 'e3',
          at: '2026-12-03T01:00:03.000Z',
          callId: 'tc_read_1',
          name: 'Read',
          input: { file_path: 'README.md', offset: 1, limit: 20 },
        },
        {
          kind: 'tool_result',
          id: 'e5',
          parentId: 'e4',
          at: '2026-12-03T01:00:04.000Z',
          callId: 'tc_read_1',
          content: [{ type: 'text', text: '# Sessionport' }],
          isError: false,
        },
        {
          kind: 'tool_call',
          id: 'e6',
          parentId: 'e5',
          at: '2026-12-03T01:00:05.000Z',
          callId: 'tc_todo_1',
          name: 'TodoWrite',
          input: { todos: [{ content: '完成检查', status: 'completed' }] },
        },
        {
          kind: 'tool_result',
          id: 'e7',
          parentId: 'e6',
          at: '2026-12-03T01:00:06.000Z',
          callId: 'tc_todo_1',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        },
        {
          kind: 'tool_call',
          id: 'e8',
          parentId: 'e7',
          at: '2026-12-03T01:00:07.000Z',
          callId: 'tc_sub_1',
          name: 'Agent',
          input: { description: '探索代码库' },
        },
        {
          kind: 'tool_result',
          id: 'e9',
          parentId: 'e8',
          at: '2026-12-03T01:00:08.000Z',
          callId: 'tc_sub_1',
          content: [{ type: 'text', text: '子代理完成' }],
          isError: false,
        },
        {
          kind: 'message',
          id: 'e10',
          parentId: 'e9',
          at: '2026-12-03T01:00:09.000Z',
          role: 'assistant',
          parts: [{ type: 'text', text: '全部读取完毕。' }],
        },
      ],
      head: 'e10',
      notices: [],
    },
    children: [
      {
        parentSessionId: 'claude-code:sample-1',
        viaToolCallId: 'tc_sub_1',
        label: 'explore',
        session: {
          id: 'claude-code:sample-1:child-0',
          source: { agent: 'claude-code', nativeSessionId: 'child-0', nativePath: '/tmp/child-0.jsonl' },
          meta: { cwd, title: 'explore', createdAt: '2026-12-03T01:00:07.100Z' },
          events: [
            {
              kind: 'message',
              id: 'c1',
              parentId: null,
              at: '2026-12-03T01:00:07.200Z',
              role: 'assistant',
              parts: [{ type: 'text', text: '子代理结果' }],
            },
          ],
          head: 'c1',
          notices: [],
        },
      },
    ],
  };
}

test('kimi write: dryRun 不落盘；写入 -> 校验 -> 读取回环 -> 工具归一化 -> 子代理', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sessionport-kimi-write-')));
  const home = join(root, '.kimi-code');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  try {
    const bundle = sampleBundle(cwd);

    // 1) dryRun 不落盘
    const dry = await writeKimiSession(bundle, {
      home,
      cwd,
      sessionId: 'dry_01',
      includeChildren: true,
      dryRun: true,
    });
    assert.equal(existsSync(dry.statePath), false);
    assert.equal(existsSync(dry.filePath), false);
    assert.ok(dry.losses.some((l) => l.code === 'kimi.encrypted-reasoning-dropped'));

    // 2) 实际写入（含 subagent）
    const res = await writeKimiSession(bundle, {
      home,
      cwd,
      sessionId: 'session_11111111-1111-4111-8111-111111111111',
      includeChildren: true,
    });
    assert.equal(existsSync(res.statePath), true);
    assert.equal(existsSync(res.filePath), true);
    assert.equal(res.children.length, 1);
    assert.equal(existsSync(res.children[0]!.filePath), true);
    assert.equal(existsSync(join(home, 'session_index.jsonl')), false);
    assert.equal(existsSync(join(home, 'projects.json')), false);

    // 3) verifyKimiSession & readKimiBundle（目录、state.json、wire.jsonl、bare ID 全通路）
    const verify = await verifyKimiSession(res.sessionDir, { home });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));

    const roundDir = await readKimiBundle(res.sessionDir);
    assert.deepEqual(validateIrBundle(roundDir), []);
    assert.equal(roundDir.root.meta.title, 'Kimi 跨源迁移验证');
    assert.equal(roundDir.root.meta.cwd, cwd);
    assert.equal(roundDir.children.length, 1);
    assert.equal(roundDir.children[0]!.viaToolCallId, 'tc_sub_1');
    assert.equal(roundDir.children[0]!.label, 'explore');

    // 验证工具按 Kimi 原生 schema 归一化
    const readCall = roundDir.root.events.find((e) => e.kind === 'tool_call' && e.callId === 'tc_read_1');
    assert.ok(readCall && readCall.kind === 'tool_call');
    assert.deepEqual(readCall.input, { path: 'README.md', line_offset: 1, n_lines: 20 });

    const todoCall = roundDir.root.events.find((e) => e.kind === 'tool_call' && e.callId === 'tc_todo_1');
    assert.ok(todoCall && todoCall.kind === 'tool_call');
    assert.equal(todoCall.name, 'TodoList');
    assert.deepEqual(todoCall.input, { todos: [{ title: '完成检查', status: 'done' }] });

    const roundState = await readKimiBundle(res.statePath);
    assert.equal(roundState.root.events.length, roundDir.root.events.length);
    const roundId = await readKimiBundle(res.sessionId, { home });
    assert.equal(roundId.root.events.length, roundDir.root.events.length);

    // 4) listKimiSessions 可枚举
    const listed = await listKimiSessions({ home });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.sessionId, res.sessionId);

    // 5) countTarget 一致
    const outcome = await kimiCodeAdapter.write!(bundle, { home, cwd, id: 'count_01' });
    const counted = await countKimiTarget(outcome, { home });
    assert.deepEqual(counted, { exists: true, units: outcome.units });
    assert.ok(outcome.report.losses!.some((l) => l.code === 'kimi.subagent-dropped'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('kimi write: 配对修复 + --register + appendKimiDelta 增量追加', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sessionport-kimi-append-')));
  const home = join(root, '.kimi-code');
  const cwd = join(root, 'proj');
  mkdirSync(cwd, { recursive: true });
  try {
    const baseBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-03T02:00:00.000Z',
      root: {
        id: 'codex:base',
        source: { agent: 'codex', nativeSessionId: 'base', nativePath: '/tmp/base.jsonl' },
        meta: { cwd, title: 'Append 初始', createdAt: '2026-12-03T02:00:00.000Z' },
        events: [
          {
            kind: 'message',
            id: 'b1',
            parentId: null,
            at: '2026-12-03T02:00:01.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '第一轮问题' }],
          },
          {
            kind: 'tool_call',
            id: 'b2',
            parentId: 'b1',
            at: '2026-12-03T02:00:02.000Z',
            callId: 'missing_res_call',
            name: 'exec_command',
            input: { cmd: 'pwd' },
          },
          {
            kind: 'tool_result',
            id: 'b3',
            parentId: 'b2',
            at: '2026-12-03T02:00:03.000Z',
            callId: 'orphan_res_call',
            content: [{ type: 'text', text: '孤立输出' }],
            isError: false,
          },
        ],
        head: 'b3',
        notices: [],
      },
      children: [],
    };

    const written = await writeKimiSession(baseBundle, {
      home,
      cwd,
      sessionId: 'append_01',
      register: true,
    });
    assert.ok(written.losses.some((l) => l.code === 'kimi.tool-result-synthesized'));
    assert.ok(written.losses.some((l) => l.code === 'kimi.orphan-tool-result'));
    assert.equal(existsSync(join(home, 'session_index.jsonl')), true);
    assert.equal(existsSync(join(home, 'projects.json')), true);

    const projectsJson = JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8')) as {
      schema_version: number;
      projects: Record<string, { root: string }>;
    };
    assert.equal(projectsJson.schema_version, 2);
    assert.ok(Object.values(projectsJson.projects).some((p) => p.root === cwd));

    const deltaBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-03T02:05:00.000Z',
      root: {
        id: 'claude-code:delta',
        source: { agent: 'claude-code', nativeSessionId: 'delta', nativePath: '/tmp/delta.jsonl' },
        meta: { cwd, updatedAt: '2026-12-03T02:05:05.000Z' },
        events: [
          {
            kind: 'message',
            id: 'd1',
            parentId: null,
            at: '2026-12-03T02:05:01.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '第二轮续聊' }],
          },
          {
            kind: 'message',
            id: 'd2',
            parentId: 'd1',
            at: '2026-12-03T02:05:05.000Z',
            role: 'assistant',
            parts: [{ type: 'text', text: '收到续聊。' }],
          },
        ],
        head: 'd2',
        notices: [],
      },
      children: [],
    };

    const appended = await appendKimiDelta(written.statePath, deltaBundle, { home, cwd });
    assert.ok(appended.totalWireLines > written.wireLines);
    const verify = await verifyKimiSession(written.sessionDir, { home });
    assert.equal(verify.ok, true);

    const readBack = await readKimiBundle(written.sessionDir);
    assert.deepEqual(validateIrBundle(readBack), []);
    const texts = readBack.root.events
      .filter((e) => e.kind === 'message')
      .map((e) => e.parts.map((p) => (p.type === 'text' ? p.text : '')).join(''));
    assert.ok(texts.includes('第一轮问题'));
    assert.ok(texts.includes('第二轮续聊'));
    assert.ok(texts.includes('收到续聊。'));

    const counted = await kimiCodeAdapter.countTarget!(
      {
        target: 'kimi-code',
        targetId: appended.sessionId,
        paths: appended.paths,
        unit: 'events',
        units: appended.totalWireLines,
        report: {},
      },
      { home },
    );
    assert.deepEqual(counted, { exists: true, units: appended.totalWireLines });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('kimi smoke: 离线调用真实 kimi CLI (session list / fork / export)', { skip: !findKimiBinary() }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sessionport-kimi-cli-smoke-')));
  const home = join(root, '.kimi-code');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  try {
    const res = await writeKimiSession(sampleBundle(cwd), {
      home,
      cwd,
      includeChildren: true,
    });
    const smoke = await kimiCliSmoke(res.sessionId, cwd, { home });
    assert.equal(smoke.ok, true, JSON.stringify(smoke.checks));
    assert.equal(smoke.listed, true);
    assert.equal(smoke.forked, true);
    assert.equal(smoke.exported, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
