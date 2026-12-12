import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  findAntigravityTranscriptFile,
  readAntigravityAnnotation,
  readAntigravitySession,
  writeAntigravitySession,
} from '../src/index.ts';

function makeBundle(): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-11-26T08:00:00.000Z',
    root: {
      id: 'claude-code:ag-reg',
      source: { agent: 'claude-code', nativeSessionId: 'ag-reg' },
      meta: { cwd: '/tmp/ag-reg', title: 'AG Reg' },
      events: [
        { id: 'e1', parentId: null, kind: 'message', at: '2026-11-26T08:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: 'e2', parentId: 'e1', kind: 'reasoning', at: '2026-11-26T08:00:02.000Z', reasoning: { kind: 'opaque', payload: 'enc', format: 'sig' } },
      ],
      head: 'e2',
      notices: [],
    },
    children: [],
  };
}

test('C-4: 环境变量存在但未传 createConversation: true 时绝不发网络请求；非回环 lsAddress 在 fetch 前被拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-agy-c4-'));
  const origAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const origFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled += 1;
    throw new Error('fetch should not be called');
  }) as typeof fetch;

  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = 'http://127.0.0.1:19999';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'ambient-secret';

    // 未开启 createConversation opt-in，仅落盘交接文件，不调用 fetch
    const ambient = await writeAntigravitySession(makeBundle(), { home: dir, id: 'c4-ambient' });
    assert.equal(fetchCalled, 0);
    assert.equal(ambient.report.delivery, 'handoff-file');
    assert.equal(ambient.report.written?.reasoning, 0);
    assert.ok((ambient.report.losses ?? []).some((l) => l.code === 'antigravity.reasoning-opaque-dropped'));

    // 显式开启 createConversation 但指向非回环主机，在 fetch 前直接拒绝
    await assert.rejects(
      () =>
        writeAntigravitySession(makeBundle(), {
          home: dir,
          id: 'c4-ssrf',
          createConversation: true,
          lsAddress: 'http://evil.example.invalid:9999',
          csrfToken: 'secret-token',
        }),
      /拒绝向非本机回环地址发起/,
    );
    assert.equal(fetchCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = origAddr;
    if (origToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = origToken;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-1: antigravity 写入拒绝路径穿越 id，只读查找遇到穿越段返回 undefined', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-agy-h1-'));
  try {
    await assert.rejects(
      () => writeAntigravitySession(makeBundle(), { home: dir, id: '../../sibling/pwned-ag', dryRun: true }),
      /不安全的/,
    );
    assert.equal(findAntigravityTranscriptFile(dir, '../../etc/passwd'), undefined);
    assert.equal(readAntigravityAnnotation(dir, '../secret'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11: readAntigravitySession 显式记录标签外剥离、并发工具歧义配对与缺失子会话', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sessionport-agy-h11-'));
  try {
    const convId = 'conv-h11-root';
    const logsDir = join(home, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-11-26T08:00:00Z',
          content: '<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>run checks</USER_REQUEST>\nextra outside',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-26T08:00:01Z',
          content: 'running two tools',
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: 'worker-a' } },
            { name: 'run_command', args: { CommandLine: 'ls' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-11-26T08:00:02Z',
          content: '{"conversationId":"11111111-1111-4111-8111-111111111111"}',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-11-26T08:00:03Z',
          content: 'file.txt',
        }),
      ].join('\n') + '\n',
    );

    const bundle = await readAntigravitySession(convId, { home });
    const noticeCodes = new Set(bundle.root.notices.map((n) => n.code));
    assert.ok(noticeCodes.has('antigravity.user-metadata-stripped'));
    assert.ok(noticeCodes.has('antigravity.ambiguous-tool-result-pairing'));
    assert.ok(noticeCodes.has('antigravity.missing-child-session'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
