import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import { appendStepCodeDelta, writeStepCodeSession } from '../src/index.ts';

function makeBundle(events: IrBundle['root']['events']): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-10-16T00:00:00.000Z',
    root: {
      id: 'claude-code:sc-reg',
      source: { agent: 'claude-code', nativeSessionId: 'sc-reg' },
      meta: { cwd: '/tmp/sc-reg-proj', title: 'step-code regression' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: [],
  };
}

test('C-3 & M-6: step-code 绝不读取本地 image.ref（即使伪装为 .png），保留合法 data:image/* 且不虚增 written.reasoning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sc-c3-'));
  try {
    const fakePng = join(dir, 'secret.png');
    writeFileSync(fakePng, 'SUPER_SECRET_TOKEN_XYZ', 'utf8');
    const secretB64 = Buffer.from('SUPER_SECRET_TOKEN_XYZ', 'utf8').toString('base64');
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const bundle = makeBundle([
      {
        id: 'e1',
        parentId: null,
        kind: 'message',
        at: '2026-10-16T00:00:01.000Z',
        role: 'user',
        parts: [
          { type: 'image', ref: fakePng },
          { type: 'image', ref: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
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

    const dry = await writeStepCodeSession(bundle, { home: dir, dryRun: true });
    const serialized = JSON.stringify(dry.rows);
    assert.equal(serialized.includes(secretB64), false, 'must NOT base64-inline fake .png local file');
    assert.equal(serialized.includes('SUPER_SECRET_TOKEN_XYZ'), false, 'must NOT read secret file content');
    assert.equal(serialized.includes('image/svg+xml'), false, 'must NOT allow non-allowlisted image MIME');
    assert.ok(serialized.includes(tinyPngB64), 'valid data:image/png base64 should be preserved');
    assert.ok(dry.losses.some((l) => l.code === 'step-code.image-local-path-not-inlined'));
    assert.ok(dry.losses.some((l) => l.code === 'step-code.image-dropped'));
    assert.equal(dry.written.reasoning, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H-15 & Low-5: appendStepCodeDelta 预加载历史 toolCall id/name 并清晰处理损坏 header JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sc-h15-'));
  try {
    // 1. 损坏 header 抛清晰错误
    const badPath = join(dir, 'bad.jsonl');
    writeFileSync(badPath, '{broken-json\n', 'utf8');
    await assert.rejects(
      () => appendStepCodeDelta(badPath, makeBundle([])),
      /不是合法 JSON v3 header/,
    );

    // 2. 跨批次 tool_result 保持配对并还原 toolName
    const initial = await writeStepCodeSession(
      makeBundle([
        { id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'run' }] },
        { id: 'e2', parentId: 'e1', kind: 'tool_call', at: '2026-10-16T00:00:02.000Z', callId: 'call_hist_sc_1', name: 'Bash', input: { command: 'echo ok' } },
      ]),
      { home: dir, id: '11111111-1111-4111-8111-111111111111', cwd: '/tmp/sc-reg-proj' },
    );

    const appended = await appendStepCodeDelta(
      initial.filePath,
      makeBundle([
        { id: 'e3', parentId: null, kind: 'tool_result', at: '2026-10-16T00:01:00.000Z', callId: 'call_hist_sc_1', content: [{ type: 'text', text: 'ok' }] },
      ]),
    );
    assert.equal(appended.losses.some((l) => l.code === 'step-code.orphan-tool-result'), false);
    const toolResRow = appended.rows.find(
      (r) => r.type === 'message' && r.message.role === 'toolResult' && r.message.toolCallId === 'call_hist_sc_1',
    );
    assert.ok(toolResRow && toolResRow.type === 'message' && toolResRow.message.role === 'toolResult');
    assert.equal(toolResRow.message.toolName, 'bash');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
