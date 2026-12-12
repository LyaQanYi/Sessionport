import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrChildSession, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  appendClaudeDelta,
  readClaudeSession,
  sessionFilePath,
  subagentFilePath,
  verifyClaudeSession,
  writeClaudeDesktopSession,
  writeClaudeSession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((e, i) => ({ ...e, parentId: i === 0 ? null : events[i - 1]!.id })) as IrEvent[];
}

function makeBundle(
  events: IrEvent[],
  opts: { agent?: IrBundle['root']['source']['agent']; model?: string; children?: IrChildSession[] } = {},
): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    root: {
      id: 'ir_hardening',
      source: { agent: opts.agent ?? 'kimi-code', nativeSessionId: 'src-1' },
      meta: { cwd: '/tmp/sessionport-hardening', title: 'hardening', model: opts.model ?? 'kimi-for-coding' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: opts.children ?? [],
  };
}

test('H-1: sessionFilePath / subagentFilePath / writeClaudeSession / writeClaudeDesktopSession 拒绝路径穿越 ID', async () => {
  assert.throws(() => sessionFilePath('/cfg', '/tmp/proj', '../escape'), /不安全的 sessionId/);
  assert.throws(() => sessionFilePath('/cfg', '/tmp/proj', 'a/b'), /不安全的 sessionId/);
  assert.throws(() => sessionFilePath('/cfg', '/tmp/proj', 'CON'), /不安全的 sessionId/);
  assert.throws(() => subagentFilePath('/cfg', '/tmp/proj', 'valid-id', '../evil'), /不安全的 agentId/);

  const dir = await mkdtemp(join(tmpdir(), 'sp-claude-h1-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ]);
    await assert.rejects(
      () => writeClaudeSession(makeBundle(events), { configDir: dir, sessionId: '../../pwned', cwd: '/tmp/p' }),
      /不安全的 sessionId/,
    );
    await assert.rejects(
      () =>
        writeClaudeDesktopSession(makeBundle(events), {
          home: dir,
          sessionId: 'local_../pwned',
          cwd: '/tmp/p',
        }),
      /不安全的 cliSessionId|不安全的 desktopSessionId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-11 + M-6 + Low-5: 图片丢弃显式记 loss、丢弃 reasoning 不计入 written.reasoning、合法 Claude 模型不误报 model-not-mapped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-claude-h11-'));
  try {
    const events = chain([
      {
        kind: 'message',
        id: 'e1',
        at: '2026-01-01T00:00:00Z',
        role: 'user',
        parts: [
          { type: 'text', text: '看这张图' },
          { type: 'image', ref: 'img-1.png' },
        ],
      },
      { kind: 'reasoning', id: 'e2', at: '2026-01-01T00:00:01Z', reasoning: { kind: 'plain', text: 'secret thought' } },
      {
        kind: 'message',
        id: 'e3',
        at: '2026-01-01T00:00:02Z',
        role: 'assistant',
        parts: [
          { type: 'text', text: '看到了' },
          { type: 'image', ref: 'img-2.png' },
        ],
      },
    ]);

    const report = await writeClaudeSession(makeBundle(events, { agent: 'cursor', model: 'claude-sonnet-4-6' }), {
      configDir: dir,
      sessionId: '11111111-1111-4111-8111-111111111111',
      cwd: '/tmp/sessionport-hardening',
    });

    const imageLoss = report.losses.find((l) => l.code === 'claude.image-dropped');
    assert.ok(imageLoss, '应记录 claude.image-dropped');
    assert.equal(imageLoss.count, 2);
    assert.equal(report.written.reasoning, 0, '丢弃的 reasoning 不应计入 written.reasoning');
    assert.equal(
      report.losses.some((l) => l.code === 'claude.model-not-mapped'),
      false,
      '合法 Claude 模型名不应误报 model-not-mapped',
    );

    const nonClaudeReport = await writeClaudeSession(makeBundle(events, { agent: 'codex', model: 'gpt-5' }), {
      configDir: dir,
      sessionId: '22222222-2222-4222-8222-222222222222',
      cwd: '/tmp/sessionport-hardening',
    });
    assert.equal(nonClaudeReport.losses.some((l) => l.code === 'claude.model-not-mapped'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-11: 同轮多个并行 Agent tool_result 拆分为独立 user 行，各自保留 toolUseResult 不互相覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-claude-multi-agent-'));
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const cwd = '/tmp/sessionport-hardening';
  try {
    const rootEvents = chain([
      { kind: 'message', id: 'r1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '并行派两个子代理' }] },
      { kind: 'tool_call', id: 'r2', at: '2026-01-01T00:00:01Z', callId: 'call_sub_1', name: 'Agent', input: { description: '子任务一' } },
      { kind: 'tool_call', id: 'r3', at: '2026-01-01T00:00:01Z', callId: 'call_sub_2', name: 'Agent', input: { description: '子任务二' } },
      { kind: 'tool_result', id: 'r4', at: '2026-01-01T00:00:05Z', callId: 'call_sub_1', content: [{ type: 'text', text: '子任务一结果' }] },
      { kind: 'tool_result', id: 'r5', at: '2026-01-01T00:00:06Z', callId: 'call_sub_2', content: [{ type: 'text', text: '子任务二结果' }] },
      { kind: 'message', id: 'r6', at: '2026-01-01T00:00:07Z', role: 'assistant', parts: [{ type: 'text', text: '都完成了' }] },
    ]);
    const makeChild = (id: string, via: string, text: string): IrChildSession => {
      const evs = chain([
        { kind: 'message', id: id + '-1', at: '2026-01-01T00:00:02Z', role: 'user', parts: [{ type: 'text', text: '做 ' + text }] },
        { kind: 'message', id: id + '-2', at: '2026-01-01T00:00:04Z', role: 'assistant', parts: [{ type: 'text', text: '完成 ' + text }] },
      ]);
      return {
        session: {
          id: 'ir_' + id,
          source: { agent: 'kimi-code', nativeSessionId: id },
          meta: { cwd, title: text, profile: 'explore' },
          events: evs,
          head: evs[evs.length - 1]!.id,
          notices: [],
        },
        parentSessionId: 'ir_hardening',
        viaToolCallId: via,
        label: 'explore',
      };
    };

    const bundle = makeBundle(rootEvents, {
      children: [makeChild('sub1', 'call_sub_1', '一'), makeChild('sub2', 'call_sub_2', '二')],
    });
    const report = await writeClaudeSession(bundle, {
      configDir: dir,
      sessionId,
      cwd,
      includeChildren: true,
    });

    assert.equal(report.children.length, 2);
    assert.equal(report.losses.some((l) => l.code === 'claude.subagent-unlinked'), false);
    const linkedAgentIds = report.rows
      .filter((row) => row.type === 'user')
      .map((row) => (row.toolUseResult as { agentId?: string } | undefined)?.agentId)
      .filter((id): id is string => typeof id === 'string');
    assert.deepEqual(linkedAgentIds.sort(), ['sub1', 'sub2']);

    const verify = await verifyClaudeSession({
      configDir: dir,
      cwd,
      sessionId,
      expectedChildren: report.children.map((c) => ({
        agentId: c.agentId,
        agentType: c.meta.agentType,
        description: c.meta.description,
        toolUseId: c.meta.toolUseId,
      })),
    });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter((c) => !c.ok)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-15: appendClaudeDelta 过滤 isSidechain 且预加载历史 callId 保持跨批次 tool_result 配对', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-claude-h15-'));
  const sessionId = '44444444-4444-4444-8444-444444444444';
  const cwd = '/tmp/sessionport-hardening';
  const file = sessionFilePath(dir, cwd, sessionId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const mainUser = JSON.stringify({
      type: 'user',
      uuid: 'main-u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd,
      version: '2.1.330',
      gitBranch: 'main',
      isSidechain: false,
      userType: 'external',
      message: { role: 'user', content: [{ type: 'text', text: '跑个命令' }] },
    });
    const mainAssistant = JSON.stringify({
      type: 'assistant',
      uuid: 'main-a1',
      parentUuid: 'main-u1',
      sessionId,
      timestamp: '2026-01-01T00:00:01.000Z',
      cwd,
      version: '2.1.330',
      gitBranch: 'main',
      isSidechain: false,
      userType: 'external',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'tool_use', id: 'call_prev_batch', name: 'Bash', input: { command: 'echo ok' } }],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const sidechainRow = JSON.stringify({
      type: 'assistant',
      uuid: 'sidechain-leaf',
      parentUuid: null,
      sessionId,
      timestamp: '2026-01-01T00:00:02.000Z',
      cwd,
      version: '2.1.330',
      gitBranch: 'main',
      isSidechain: true,
      agentId: 'sub1',
      userType: 'external',
      message: {
        id: 'msg_side',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'text', text: 'sidechain msg' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    writeFileSync(file, mainUser + '\n' + mainAssistant + '\n' + sidechainRow + '\n', 'utf8');

    const deltaEvents = chain([
      {
        kind: 'tool_result',
        id: 'd1',
        at: '2026-01-01T00:00:03.000Z',
        callId: 'call_prev_batch',
        content: [{ type: 'text', text: 'ok' }],
      },
      {
        kind: 'message',
        id: 'd2',
        at: '2026-01-01T00:00:04.000Z',
        role: 'assistant',
        parts: [{ type: 'text', text: '命令执行完毕' }],
      },
    ]);
    const appended = await appendClaudeDelta(file, makeBundle(deltaEvents, { agent: 'claude-code' }));
    assert.equal(existsSync(file), true);
    assert.equal(appended.rows[0]!.parentUuid, 'main-a1', 'delta 不应挂接到 isSidechain 行');
    assert.equal(
      appended.losses.some((l) => l.code === 'claude.orphan-tool-result'),
      false,
      '跨批次 tool_result 应命中历史 callId，不应降级为孤儿文本',
    );
    const firstBlocks = appended.rows[0]!.message.content as Array<{ type?: string; tool_use_id?: string }>;
    assert.ok(firstBlocks.some((b) => b.type === 'tool_result' && b.tool_use_id === 'call_prev_batch'));

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 5);
    const readBack = await readClaudeSession(file);
    assert.ok(readBack.root.events.some((e) => e.kind === 'tool_result' && e.callId === 'call_prev_batch'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-8: 普通迁移写入时报告被丢弃的跨源工具参数（如 Kimi Bash 的 cwd 与 run_in_background）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-claude-p2-8-'));
  try {
    const events = chain([
      { kind: 'message', id: 'u1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '跑个后台命令' }] },
      {
        kind: 'tool_call',
        id: 'tc1',
        at: '2026-01-01T00:00:01Z',
        callId: 'call_kimi_bash',
        name: 'Bash',
        input: { command: 'npm test', cwd: '/tmp/workspace', run_in_background: true },
      },
      { kind: 'tool_result', id: 'tr1', at: '2026-01-01T00:00:02Z', callId: 'call_kimi_bash', content: [{ type: 'text', text: 'ok' }] },
      { kind: 'message', id: 'a1', at: '2026-01-01T00:00:03Z', role: 'assistant', parts: [{ type: 'text', text: '完成' }] },
    ]);
    const report = await writeClaudeSession(makeBundle(events, { agent: 'kimi-code' }), {
      configDir: dir,
      sessionId: '55555555-5555-4555-8555-555555555555',
      cwd: '/tmp/sessionport-hardening',
      dryRun: true,
    });
    const droppedLoss = report.losses.find((l) => l.code === 'tool.fields-dropped');
    assert.ok(droppedLoss, '迁移损耗报告必须包含 tool.fields-dropped');
    assert.equal(droppedLoss.severity, 'warning');
    assert.match(droppedLoss.message, /cwd/);
    assert.match(droppedLoss.message, /run_in_background/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

