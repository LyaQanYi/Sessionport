import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';

import { appendKimiDelta, readKimiBundle, writeKimiSession } from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((ev, i) => ({
    ...ev,
    parentId: i === 0 ? null : events[i - 1]!.id,
  })) as IrEvent[];
}

function makeBundle(events: IrEvent[], cwd: string): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-10-20T00:00:00.000Z',
    root: {
      id: 'claude-code:kimi-h',
      source: { agent: 'claude-code', nativeSessionId: 'kimi-h' },
      meta: { cwd, title: 'Kimi Hardening', model: 'claude-sonnet-4' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: [],
  };
}

test('H-1: writeKimiSession / readKimiBundle / appendKimiDelta 拒绝路径穿越 sessionId 与 state.agents 键', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-kimi-h1-'));
  try {
    const cwd = join(dir, 'repo');
    mkdirSync(cwd, { recursive: true });
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-10-20T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ]);
    await assert.rejects(
      () => writeKimiSession(makeBundle(events, cwd), { home: dir, sessionId: '../../pwned', cwd }),
      /不安全的 sessionId/,
    );

    // 构造含恶意 state.agents 键的目录
    const badRootDir = join(dir, 'bad-root');
    mkdirSync(badRootDir, { recursive: true });
    writeFileSync(
      join(badRootDir, 'state.json'),
      JSON.stringify({
        id: 'session_bad',
        version: 2,
        agents: { '../../evil': { type: 'main' } },
      }),
      'utf8',
    );
    await assert.rejects(() => readKimiBundle(badRootDir), /不安全的 agentId/);
    await assert.rejects(() => appendKimiDelta(badRootDir, makeBundle(events, cwd)), /不安全的 agentId/);

    // 合法 main + 恶意 subagent 键：跳过恶意子代理并记 warning notice，不越界读文件
    const badSubDir = join(dir, 'bad-sub');
    mkdirSync(join(badSubDir, 'agents', 'main'), { recursive: true });
    writeFileSync(
      join(badSubDir, 'state.json'),
      JSON.stringify({
        id: 'session_sub',
        version: 2,
        cwd,
        agents: {
          main: { type: 'main' },
          '../../escape': { type: 'sub' },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(badSubDir, 'agents', 'main', 'wire.jsonl'),
      JSON.stringify({ type: 'metadata', protocol_version: '1.5', created_at: 1000, time: 1000 }) +
        '\n' +
        JSON.stringify({
          type: 'context.append_message',
          time: 1001,
          message: {
            id: 'm1',
            role: 'user',
            content: [
              { type: 'text', text: 'hello' },
              { type: 'image', url: 'file:///tmp/x.png' },
            ],
          },
        }) +
        '\n',
      'utf8',
    );
    const readRes = await readKimiBundle(badSubDir);
    assert.equal(readRes.children.length, 0);
    assert.ok(readRes.root.notices.some((n) => n.code === 'kimi.unsafe-subagent-id'));
    assert.ok(readRes.root.notices.some((n) => n.code === 'kimi.non-text-part-dropped'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11 + H-15 + M-6 + Low-5: 图片显式 loss、丢弃密文 reasoning 不计入 written.reasoning、losses 排序、跨批次 callId 配对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-kimi-h15-'));
  try {
    const cwd = join(dir, 'repo');
    mkdirSync(cwd, { recursive: true });
    const initialEvents = chain([
      {
        kind: 'message',
        id: 'e1',
        at: '2026-10-20T00:00:00.000Z',
        role: 'user',
        parts: [
          { type: 'text', text: 'check image' },
          { type: 'image', ref: 'shot.png' },
        ],
      },
      {
        kind: 'reasoning',
        id: 'e2',
        at: '2026-10-20T00:00:01.000Z',
        reasoning: { kind: 'opaque', payload: 'enc_blob', format: 'anthropic' },
      },
      {
        kind: 'tool_call',
        id: 'e3',
        at: '2026-10-20T00:00:02.000Z',
        callId: 'call_cross_batch',
        name: 'Bash',
        input: { command: 'ls' },
      },
      {
        kind: 'tool_result',
        id: 'e4',
        at: '2026-10-20T00:00:03.000Z',
        callId: 'call_cross_batch',
        content: [{ type: 'text', text: 'ok' }],
      },
    ]);
    const written = await writeKimiSession(makeBundle(initialEvents, cwd), {
      home: dir,
      sessionId: 'kimi_hardening_1',
      cwd,
    });
    assert.equal(written.written.reasoning, 0, '丢弃的密文 reasoning 不应计入 written.reasoning');
    assert.ok(written.losses.some((l) => l.code === 'kimi.image-dropped' && l.severity === 'warning'));
    // losses 应按 severity 降序（warning 在 info 前）
    const firstInfoIdx = written.losses.findIndex((l) => l.severity === 'info');
    const lastWarnIdx = written.losses.reduce((acc, l, idx) => (l.severity === 'warning' ? idx : acc), -1);
    if (firstInfoIdx !== -1 && lastWarnIdx !== -1) {
      assert.ok(lastWarnIdx < firstInfoIdx, 'losses 应按 severity 降序排序');
    }

    // 跨批次追加：仅包含针对历史 call_cross_batch 的 tool_result
    const deltaEvents = chain([
      {
        kind: 'tool_result',
        id: 'd1',
        at: '2026-10-20T00:01:00.000Z',
        callId: 'call_cross_batch',
        content: [{ type: 'text', text: 'late output' }],
      },
    ]);
    const appended = await appendKimiDelta(written.sessionDir, makeBundle(deltaEvents, cwd), { home: dir });
    assert.equal(
      appended.losses.some((l) => l.code === 'kimi.orphan-tool-result'),
      false,
      '跨批次 tool_result 应命中历史 callId，不应降级为孤儿文本',
    );
    const wireRaw = readFileSync(written.filePath, 'utf8');
    const lines = wireRaw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type?: string; event?: { type?: string; toolCallId?: string; parentUuid?: string; result?: { output?: string } } });
    const appendedResult = lines.find(
      (l) => l.type === 'context.append_loop_event' && l.event?.type === 'tool.result' && l.event.result?.output === 'late output',
    );
    assert.ok(appendedResult, '应写入原生 tool.result 事件');
    assert.equal(appendedResult.event?.toolCallId, 'call_cross_batch');
    assert.equal(typeof appendedResult.event?.parentUuid, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
