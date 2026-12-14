import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import { codexAdapter } from '../src/adapter.ts';
import { readCodexSession } from '../src/read.ts';
import { verifyCodexSession } from '../src/verify.ts';
import { isZstdBuffer, listRolloutFiles } from '../src/wire.ts';
import { appendCodexDelta, writeCodexSession } from '../src/write.ts';

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('C-5: codexAdapter.countTarget 与 appendCodexDelta 原地支持 .jsonl.zst 不损坏压缩帧', async () => {
  const dir = makeTmp('sessionport-codex-c5-');
  try {
    const sid = '11111111-1111-4111-8111-111111111111';
    const zstPath = join(dir, 'rollout-2026-10-16T10-00-00-' + sid + '.jsonl.zst');
    const initialLines = [
      JSON.stringify({ timestamp: '2026-10-16T10:00:00.000Z', type: 'session_meta', payload: { session_id: sid, id: sid, timestamp: '2026-10-16T10:00:00.000Z', cwd: '/tmp/proj', history_mode: 'legacy' } }),
      JSON.stringify({ timestamp: '2026-10-16T10:00:01.000Z', type: 'response_item', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'hello zst' }] } }),
      JSON.stringify({ timestamp: '2026-10-16T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', id: 'fc1', call_id: 'call_prev', name: 'exec_command', arguments: '{"cmd":"ls"}' } }),
      JSON.stringify({ timestamp: '2026-10-16T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call_output', id: 'fco1', call_id: 'call_prev', output: 'ok' } }),
      JSON.stringify({ timestamp: '2026-10-16T10:00:04.000Z', type: 'response_item', payload: { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
    ];
    writeFileSync(zstPath, zstdCompressSync(Buffer.from(initialLines.join('\n') + '\n', 'utf8')));

    // countTarget 必须准确返回 5（解压后行数）
    const counted = await codexAdapter.countTarget!(
      { target: 'codex', targetId: sid, paths: [zstPath], unit: 'rows', units: 5, report: {} },
      {},
    );
    assert.equal(counted.exists, true);
    assert.equal(counted.units, 5);

    // appendCodexDelta 原地重压缩，不把明文拼在二进制 zstd 尾部
    const delta: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-10-16T10:01:00.000Z',
      root: {
        id: 'codex:' + sid,
        source: { agent: 'codex', nativeSessionId: sid },
        meta: { cwd: '/tmp/proj', createdAt: '2026-10-16T10:00:00.000Z' },
        events: [
          { id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T10:01:00.000Z', role: 'user', parts: [{ type: 'text', text: 'follow-up' }] },
          { id: 'e2', parentId: 'e1', kind: 'message', at: '2026-10-16T10:01:01.000Z', role: 'assistant', parts: [{ type: 'text', text: 'roger' }] },
        ],
        head: 'e2',
        notices: [],
      },
      children: [],
    };
    const appended = await appendCodexDelta(zstPath, delta, { emitUiEvents: false });
    assert.equal(appended.totalLines, 7);

    // 文件保持合法 zstd 帧格式，且 countTarget 与 readCodexSession / verifyCodexSession 均通过
    assert.equal(isZstdBuffer(readFileSync(zstPath)), true);
    const countedAfter = await codexAdapter.countTarget!(
      { target: 'codex', targetId: sid, paths: [zstPath], unit: 'rows', units: 7, report: {} },
      {},
    );
    assert.equal(countedAfter.units, 7);

    const readBack = await readCodexSession(zstPath, { includeChildren: false });
    assert.ok(readBack.root.events.some((e) => e.kind === 'message' && e.parts[0]?.type === 'text' && e.parts[0].text === 'follow-up'));
    const verify = await verifyCodexSession({ filePath: zstPath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter((c) => !c.ok)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11 & H-15 & M-6: read/write 显式记录图片与 isError 损失、孤儿 tool_result 降级、跨批次 callId 配对与 reasoning 计数', async () => {
  const dir = makeTmp('sessionport-codex-h11-');
  try {
    const sid = '22222222-2222-4222-8222-222222222222';
    // 1. read 侧包含 input_image 时记录 codex.image-content-dropped notice
    const readPath = join(dir, 'rollout-2026-10-16T10-00-00-' + sid + '.jsonl');
    writeFileSync(
      readPath,
      [
        JSON.stringify({ timestamp: '2026-10-16T10:00:00.000Z', type: 'session_meta', payload: { session_id: sid, cwd: '/tmp/proj' } }),
        JSON.stringify({
          timestamp: '2026-10-16T10:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '看这张图' },
              { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const readBundle = await readCodexSession(readPath, { includeChildren: false });
    assert.ok(readBundle.root.notices.some((n) => n.code === 'codex.image-content-dropped' && n.count === 1));

    // 2. write 侧：图片、isError、孤儿 tool_result 均有显式 loss；opaque reasoning 不计入 written.reasoning
    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-10-16T10:00:00.000Z',
      root: {
        id: 'claude-code:src',
        source: { agent: 'claude-code', nativeSessionId: 'src' },
        meta: { cwd: '/tmp/proj', createdAt: '2026-10-16T10:00:00.000Z' },
        events: [
          {
            id: 'e1',
            parentId: null,
            kind: 'message',
            at: '2026-10-16T10:00:01.000Z',
            role: 'user',
            parts: [
              { type: 'text', text: 'hi' },
              { type: 'image', ref: '/tmp/pic.png' },
            ],
          },
          { id: 'e2', parentId: 'e1', kind: 'reasoning', at: '2026-10-16T10:00:02.000Z', reasoning: { kind: 'opaque', payload: 'enc', format: 'sig' } },
          { id: 'e3', parentId: 'e2', kind: 'tool_call', at: '2026-10-16T10:00:03.000Z', callId: 'call_ok', name: 'Bash', input: { command: 'false' } },
          {
            id: 'e4',
            parentId: 'e3',
            kind: 'tool_result',
            at: '2026-10-16T10:00:04.000Z',
            callId: 'call_ok',
            isError: true,
            content: [{ type: 'text', text: 'failed' }],
          },
          {
            id: 'e5',
            parentId: 'e4',
            kind: 'tool_result',
            at: '2026-10-16T10:00:05.000Z',
            callId: 'call_orphan',
            content: [{ type: 'text', text: 'orphan output' }],
          },
        ],
        head: 'e5',
        notices: [],
      },
      children: [],
    };
    const outPath = join(dir, 'rollout-2026-10-16T10-00-00-33333333-3333-4333-8333-333333333333.jsonl');
    const written = await writeCodexSession(bundle, {
      home: dir,
      id: '33333333-3333-4333-8333-333333333333',
      filePath: outPath,
      emitUiEvents: false,
    });
    assert.equal(written.written.reasoning, 0);
    const codes = new Set(written.losses.map((l) => l.code));
    assert.ok(codes.has('codex.image-part-dropped'));
    assert.ok(codes.has('codex.tool-error-flag-dropped'));
    assert.ok(codes.has('codex.orphan-tool-result'));
    const verify1 = await verifyCodexSession({ filePath: outPath });
    assert.equal(verify1.ok, true, JSON.stringify(verify1.checks.filter((c) => !c.ok)));

    // 3. appendCodexDelta 跨批次预加载历史 call_id，不把已存在调用的结果降级为孤儿
    const crossBatchDelta: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-10-16T10:02:00.000Z',
      root: {
        id: 'claude-code:src',
        source: { agent: 'claude-code', nativeSessionId: 'src' },
        meta: { cwd: '/tmp/proj', createdAt: '2026-10-16T10:00:00.000Z' },
        events: [
          {
            id: 'e6',
            parentId: null,
            kind: 'tool_result',
            at: '2026-10-16T10:02:00.000Z',
            callId: 'call_ok',
            content: [{ type: 'text', text: 'delayed output' }],
          },
        ],
        head: 'e6',
        notices: [],
      },
      children: [],
    };
    const appended = await appendCodexDelta(outPath, crossBatchDelta, { emitUiEvents: false });
    assert.equal(appended.losses.some((l) => l.code === 'codex.orphan-tool-result'), false);
    assert.ok(appended.rows.some((r) => r.type === 'response_item' && r.payload?.type === 'function_call_output' && r.payload?.call_id === 'call_ok'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-7: listRolloutFiles 遇到 symlink 环不会无限递归', () => {
  const home = makeTmp('sessionport-codex-symlink-');
  try {
    const sub = join(home, 'sessions', '2026', '10');
    mkdirSync(sub, { recursive: true });
    symlinkSync(join(home, 'sessions'), join(sub, 'loop'));
    const files = listRolloutFiles(home);
    assert.deepEqual(files, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P1-3: appendCodexDelta 遇到合法帧后附带截断 Zstd 尾帧时明确报错并保留原件不丢失数据', async () => {
  const dir = makeTmp('sessionport-codex-p1-3-');
  try {
    const sid = '55555555-5555-4555-8555-555555555555';
    const zstPath = join(dir, 'rollout-2026-10-16T10-00-00-' + sid + '.jsonl.zst');
    const frame1 = zstdCompressSync(
      Buffer.from(
        [
          JSON.stringify({ timestamp: '2026-10-16T10:00:00.000Z', type: 'session_meta', payload: { session_id: sid, cwd: '/tmp/proj' } }),
          JSON.stringify({ timestamp: '2026-10-16T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] } }),
        ].join('\n') + '\n',
        'utf8',
      ),
    );
    const frame2 = zstdCompressSync(
      Buffer.from(
        JSON.stringify({ timestamp: '2026-10-16T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'important tail turn' }] } }) + '\n',
        'utf8',
      ),
    );
    // 截断第二帧尾部若干字节，模拟不完整的追加压缩流
    const truncatedCombined = Buffer.concat([frame1, frame2.subarray(0, Math.max(6, frame2.length - 5))]);
    writeFileSync(zstPath, truncatedCombined);

    const delta: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-10-16T10:01:00.000Z',
      root: {
        id: 'codex:' + sid,
        source: { agent: 'codex', nativeSessionId: sid },
        meta: { cwd: '/tmp/proj', createdAt: '2026-10-16T10:00:00.000Z' },
        events: [
          { id: 'e1', parentId: null, kind: 'message', at: '2026-10-16T10:01:00.000Z', role: 'user', parts: [{ type: 'text', text: 'new turn' }] },
        ],
        head: 'e1',
        notices: [],
      },
      children: [],
    };

    await assert.rejects(() => appendCodexDelta(zstPath, delta, { emitUiEvents: false }), /截断或损坏/);
    // 原文件字节必须完全保持不变
    assert.deepEqual(readFileSync(zstPath), truncatedCombined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

