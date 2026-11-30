import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';
import { appendCodexDelta, codexAdapter, codexRolloutPath, readCodexSession, verifyCodexSession, writeCodexSession, inferCodexHome } from '../src/index.ts';

const TEST_CWD = '/tmp/sessionport-codex-test';

function chain(events: Array<IrEventDraft>): IrEvent[] {
  return events.map((event, index) => ({ ...event, parentId: index === 0 ? null : (events[index - 1] as { id: string }).id })) as IrEvent[];
}

function makeBundle(events: IrEvent[]): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-01-01T00:00:00Z',
    root: {
      id: 'ir_codex',
      source: { agent: 'dsh', nativeSessionId: 'session-test' },
      meta: { cwd: TEST_CWD, title: 'codex 写入测试', createdAt: '2026-01-01T00:00:00Z' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: [],
  };
}

test('写入 rollout：session_meta + response_item，结构自检通过且能读回', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-home-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '你好' }] },
      { kind: 'reasoning', id: 'e2', at: '2026-01-01T00:00:01Z', reasoning: { kind: 'plain', text: '想想' } },
      { kind: 'message', id: 'e3', at: '2026-01-01T00:00:02Z', role: 'assistant', parts: [{ type: 'text', text: '开始' }] },
      { kind: 'tool_call', id: 'e4', at: '2026-01-01T00:00:03Z', callId: 'call_1', name: 'exec_command', input: { cmd: 'ls' } },
      { kind: 'tool_result', id: 'e5', at: '2026-01-01T00:00:04Z', callId: 'call_1', content: [{ type: 'text', text: 'a\nb' }] },
      { kind: 'message', id: 'e6', at: '2026-01-01T00:00:05Z', role: 'assistant', parts: [{ type: 'text', text: '完成' }] },
    ] as Array<IrEventDraft>);
    const report = await writeCodexSession(makeBundle(events), {
      home,
      cwd: TEST_CWD,
      id: '11111111-1111-4111-8111-111111111111',
      title: 'codex 写入测试',
    });
    assert.equal(report.written.toolCalls, 1);
    assert.equal(report.written.toolResults, 1);

    const verify = await verifyCodexSession({ filePath: report.filePath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));

    const back = await readCodexSession('11111111-1111-4111-8111-111111111111', { home });
    assert.equal(back.root.events.length, 6);
    assert.equal(back.root.meta.cwd, TEST_CWD);
    const toolCall = back.root.events.find((event) => event.kind === 'tool_call');
    assert.equal((toolCall as { callId: string }).callId, 'call_1');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('缺失工具结果时合成占位输出，保持 rollout 自洽', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-home-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '跑一下' }] },
      { kind: 'tool_call', id: 'e2', at: '2026-01-01T00:00:01Z', callId: 'call_missing', name: 'exec_command', input: {} },
    ] as Array<IrEventDraft>);
    const report = await writeCodexSession(makeBundle(events), {
      home,
      cwd: TEST_CWD,
      id: '22222222-2222-4222-8222-222222222222',
    });
    assert.ok(report.losses.some((loss) => loss.code === 'codex.tool-result-synthesized'));
    const verify = await verifyCodexSession({ filePath: report.filePath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('dryRun 不落盘', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-home-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ] as Array<IrEventDraft>);
    const report = await writeCodexSession(makeBundle(events), { home, cwd: TEST_CWD, dryRun: true });
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(report.filePath), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
test('非法 session id 直接报错（Codex 会静默新建会话）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-home-'));
  try {
    await assert.rejects(
      () => writeCodexSession(makeBundle(chain([
        { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ] as Array<IrEventDraft>)), { home, cwd: TEST_CWD, id: 'not-a-uuid' }),
      /必须是 UUID/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('paginated 模式：每行带递增 ordinal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-home-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '你好' }] },
      { kind: 'message', id: 'e2', at: '2026-01-01T00:00:01Z', role: 'assistant', parts: [{ type: 'text', text: '收到' }] },
    ] as Array<IrEventDraft>);
    const report = await writeCodexSession(makeBundle(events), {
      home,
      cwd: TEST_CWD,
      id: '33333333-3333-4333-8333-333333333333',
      historyMode: 'paginated',
    });
    const rows = readFileSync(report.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows[0].payload.history_mode, 'paginated');
    assert.deepEqual(rows.map((row: { ordinal?: number }) => row.ordinal), rows.map((_, index: number) => index));
    const verify = await verifyCodexSession({ filePath: report.filePath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('inferCodexHome 从 rollout 路径反推数据目录', () => {
  const home = inferCodexHome('/tmp/x/codex-home/sessions/2026/10/19/rollout-abc.jsonl');
  assert.equal(home, '/tmp/x/codex-home');
  assert.equal(inferCodexHome('C:\\Users\\me\\.codex\\sessions\\2026\\10\\19\\rollout-abc.jsonl'), 'C:\\Users\\me\\.codex');
  assert.equal(inferCodexHome('C:\\sessions\\2026\\10\\19\\rollout-abc.jsonl'), 'C:\\');
  assert.equal(inferCodexHome('/tmp/nowhere/file.jsonl'), undefined);
});

test('跨源工具归一：Claude Edit/Bash → apply_patch(custom)/exec_command，--raw-tools 可关闭', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-norm-'));
  try {
    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: '改一下文件' }] },
      {
        kind: 'tool_call',
        id: 'e2',
        at: '2026-01-01T00:00:01Z',
        callId: 'call_edit',
        name: 'Edit',
        input: { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' },
      },
      { kind: 'tool_result', id: 'e3', at: '2026-01-01T00:00:02Z', callId: 'call_edit', content: [{ type: 'text', text: 'updated' }] },
      { kind: 'tool_call', id: 'e4', at: '2026-01-01T00:00:03Z', callId: 'call_bash', name: 'Bash', input: { command: 'ls' } },
      { kind: 'tool_result', id: 'e5', at: '2026-01-01T00:00:04Z', callId: 'call_bash', content: [{ type: 'text', text: 'a.ts' }] },
    ] as Array<IrEventDraft>);
    const bundle: IrBundle = {
      ...makeBundle(events),
      root: { ...makeBundle(events).root, source: { agent: 'claude-code', nativeSessionId: 'claude-src' } },
    };

    const idNorm = '44444444-4444-4444-8444-444444444444';
    const report = await writeCodexSession(bundle, { home, cwd: TEST_CWD, id: idNorm });
    assert.ok(report.losses.some((loss) => loss.code === 'codex.tool-normalized' && loss.count === 2));

    const rows = readFileSync(report.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const customCall = rows.find((r) => r.payload?.type === 'custom_tool_call');
    const customOut = rows.find((r) => r.payload?.type === 'custom_tool_call_output');
    const fnCall = rows.find((r) => r.payload?.type === 'function_call');
    assert.equal(customCall?.payload?.name, 'apply_patch');
    assert.ok(String(customCall?.payload?.input).startsWith('*** Begin Patch'));
    assert.equal(customOut?.payload?.call_id, 'call_edit');
    assert.equal(fnCall?.payload?.name, 'exec_command');
    assert.equal(fnCall?.payload?.arguments, '{"cmd":"ls"}');

    const verify = await verifyCodexSession({ filePath: report.filePath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));

    const back = await readCodexSession(idNorm, { home });
    const patchBack = back.root.events.find((e) => e.kind === 'tool_call' && e.callId === 'call_edit');
    assert.ok(patchBack && patchBack.kind === 'tool_call');
    assert.equal(typeof patchBack.input, 'string');
    assert.ok(String(patchBack.input).startsWith('*** Begin Patch'));

    const idRaw = '55555555-5555-4555-8555-555555555555';
    const rawReport = await writeCodexSession(bundle, { home, cwd: TEST_CWD, id: idRaw, normalizeTools: false });
    assert.ok(!rawReport.losses.some((loss) => loss.code === 'codex.tool-normalized'));
    const rawRows = readFileSync(rawReport.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const rawNames = rawRows
      .filter((r) => r.payload?.type === 'function_call')
      .map((r) => r.payload?.name);
    assert.deepEqual(rawNames, ['Edit', 'Bash']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('appendCodexDelta: paginated 续写 ordinal 顺延，encrypted_content 原行逐字节不变且自检通过', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-append-'));
  const sessionId = '77777777-7777-4777-8777-777777777777';
  const rollout = codexRolloutPath(home, sessionId, new Date('2026-01-01T00:00:00.000Z'));
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dirname(rollout), { recursive: true });
    const lines = [
      {
        timestamp: '2026-01-01T00:00:00.000Z',
        type: 'session_meta',
        ordinal: 0,
        payload: { id: sessionId, session_id: sessionId, timestamp: '2026-01-01T00:00:00.000Z', cwd: TEST_CWD, history_mode: 'paginated' },
      },
      {
        timestamp: '2026-01-01T00:00:01.000Z',
        type: 'response_item',
        ordinal: 1,
        payload: { type: 'message', id: 'msg_1', role: 'user', content: [{ type: 'input_text', text: '原问题' }] },
      },
      {
        timestamp: '2026-01-01T00:00:02.000Z',
        type: 'response_item',
        ordinal: 2,
        payload: { type: 'reasoning', id: 'rs_1', encrypted_content: 'CIPHER_BLOB_XYZ' },
      },
    ];
    const prefixBytes = Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    writeFileSync(rollout, prefixBytes);

    const deltaEvents = chain([
      { kind: 'message', id: 'd1', at: '2026-01-01T00:02:00.000Z', role: 'user', parts: [{ type: 'text', text: '追问' }] },
      { kind: 'tool_call', id: 'd2', at: '2026-01-01T00:02:01.000Z', callId: 'c1', name: 'Bash', input: { command: 'pwd' } },
      { kind: 'tool_result', id: 'd3', at: '2026-01-01T00:02:02.000Z', callId: 'c1', content: [{ type: 'text', text: TEST_CWD }] },
    ] as IrEventDraft[]);
    const deltaBundle: IrBundle = {
      ...makeBundle(deltaEvents),
      root: { ...makeBundle(deltaEvents).root, source: { agent: 'claude-code', nativeSessionId: 'c-1' } },
    };

    const outcome = await codexAdapter.appendDelta!(rollout, deltaBundle, { normalizeTools: true });
    const updatedBytes = readFileSync(rollout);
    assert.deepEqual(updatedBytes.subarray(0, prefixBytes.length), prefixBytes);

    const allRows = updatedBytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as { ordinal?: number });
    assert.deepEqual(allRows.map((r) => r.ordinal), [0, 1, 2, 3, 4, 5]);
    assert.equal(outcome.units, 6);

    const verify = await verifyCodexSession({ filePath: rollout });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter((c) => !c.ok)));
    const readBack = await readCodexSession(rollout);
    assert.ok(readBack.root.events.some((e) => e.kind === 'reasoning' && e.reasoning.kind === 'opaque'));

    void appendCodexDelta;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});