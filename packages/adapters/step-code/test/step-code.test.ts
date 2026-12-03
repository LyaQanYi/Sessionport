import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { IR_VERSION, listAllSessions, validateIrBundle } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  appendStepCodeDelta,
  countStepCodeTarget,
  exportSmokeStepCode,
  inferStepCodeHomeFromPath,
  listStepCodeSessions,
  readStepCodeSession,
  stepCodeAgentDir,
  stepCodeCliPath,
  stepCodeProjectDirName,
  verifyStepCodeSession,
  writeStepCodeSession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((event, index) => ({
    ...event,
    parentId: index === 0 ? null : events[index - 1]!.id,
  })) as IrEvent[];
}

test('step-code 路径与 agentDir 解析兼容 POSIX / Windows / ~/.stepcode / agent 子目录', () => {
  assert.equal(stepCodeProjectDirName('/Users/alice/repo'), '--Users-alice-repo--');
  assert.equal(stepCodeProjectDirName('C:\\Users\\alice\\repo'), '--C--Users-alice-repo--');

  const tmp = mkdtempSync(join(tmpdir(), 'stepcode-dir-'));
  try {
    assert.equal(stepCodeAgentDir(tmp), join(tmp, 'agent'));
    assert.equal(stepCodeAgentDir(join(tmp, 'agent')), join(tmp, 'agent'));

    const flat = join(tmp, 'flat-agent');
    mkdirSync(join(flat, 'sessions'), { recursive: true });
    assert.equal(stepCodeAgentDir(flat), flat);

    const file = join(tmp, 'agent', 'sessions', '--Users-alice-repo--', '2026-12-01T00-00-00-000Z_s1.jsonl');
    assert.equal(inferStepCodeHomeFromPath(file), join(tmp, 'agent'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('step-code 读入 + 分支剪枝 + boundary + 图片 + 思考签名 + 子代理与列表发现', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepcode-read-'));
  try {
    const cwd = '/Users/alice/demo-project';
    const agentDir = join(dir, 'agent');
    const projDir = join(agentDir, 'sessions', stepCodeProjectDirName(cwd));
    mkdirSync(projDir, { recursive: true });

    const rootId = '019ad9c0-0000-7000-8000-000000000100';
    const rootFile = join(projDir, '2026-12-01T06-00-00-000Z_' + rootId + '.jsonl');
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const rootLines = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: rootId,
        timestamp: '2026-12-01T06:00:00.000Z',
        cwd,
      }),
      JSON.stringify({
        type: 'session_info',
        id: 'e0000001',
        parentId: null,
        timestamp: '2026-12-01T06:00:00.100Z',
        name: 'Initial Title',
      }),
      JSON.stringify({
        type: 'model_change',
        id: 'e0000002',
        parentId: 'e0000001',
        timestamp: '2026-12-01T06:00:00.200Z',
        provider: 'stepfun',
        modelId: 'step-3.5-flash',
      }),
      JSON.stringify({
        type: 'message',
        id: 'e0000003',
        parentId: 'e0000002',
        timestamp: '2026-12-01T06:00:01.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Check this screenshot and search files' },
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
          ],
          timestamp: 1796104801000,
        },
      }),
      // 被丢弃的分叉分支（未在 active leaf 主链上）
      JSON.stringify({
        type: 'message',
        id: 'dead0001',
        parentId: 'e0000003',
        timestamp: '2026-12-01T06:00:01.500Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'abandoned retry response' }],
          stopReason: 'stop',
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e0000004',
        parentId: 'e0000003',
        timestamp: '2026-12-01T06:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Need to inspect src', thinkingSignature: 'sig-abc' },
            { type: 'toolCall', id: 'call_find', name: 'find', arguments: { pattern: '*.ts', path: 'src' } },
          ],
          model: 'step-3.5-flash',
          stopReason: 'toolUse',
          timestamp: 1796104802000,
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e0000005',
        parentId: 'e0000004',
        timestamp: '2026-12-01T06:00:03.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_find',
          toolName: 'find',
          content: [{ type: 'text', text: 'ENOENT: src missing' }],
          isError: true,
          timestamp: 1796104803000,
        },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'e0000006',
        parentId: 'e0000005',
        timestamp: '2026-12-01T06:00:04.000Z',
        summary: 'Summary so far',
        firstKeptEntryId: 'e0000004',
        tokensBefore: 1200,
      }),
      JSON.stringify({
        type: 'session_info',
        id: 'e0000007',
        parentId: 'e0000006',
        timestamp: '2026-12-01T06:00:05.000Z',
        name: 'Renamed Final Title',
      }),
      JSON.stringify({
        type: 'message',
        id: 'e0000008',
        parentId: 'e0000007',
        timestamp: '2026-12-01T06:00:06.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'src directory is not present yet.' }],
          stopReason: 'stop',
          timestamp: 1796104806000,
        },
      }),
      '{corrupted-json-line',
    ];
    writeFileSync(rootFile, rootLines.join('\n') + '\n', 'utf8');

    const childId = 'subagent-019ad9c0-child-1';
    const childFile = join(projDir, '2026-12-01T06-00-02-500Z_' + childId + '.jsonl');
    writeFileSync(
      childFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: childId,
          timestamp: '2026-12-01T06:00:02.500Z',
          cwd,
          origin: 'subagent',
          parentSessionId: rootId,
          parentSession: rootFile,
          parentToolCallId: 'call_sub',
        }),
        JSON.stringify({
          type: 'session_info',
          id: 'c0000001',
          parentId: null,
          timestamp: '2026-12-01T06:00:02.600Z',
          name: 'Explore Worker',
        }),
        JSON.stringify({
          type: 'message',
          id: 'c0000002',
          parentId: 'c0000001',
          timestamp: '2026-12-01T06:00:03.000Z',
          message: { role: 'user', content: 'Find package.json', timestamp: 1796104803000 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c0000003',
          parentId: 'c0000002',
          timestamp: '2026-12-01T06:00:03.500Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Found it.' }], stopReason: 'stop' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const listRootOnly = await listStepCodeSessions({ home: dir });
    assert.equal(listRootOnly.length, 1);
    assert.equal(listRootOnly[0]!.sessionId, rootId);
    assert.equal(listRootOnly[0]!.title, 'Renamed Final Title');
    assert.equal(listRootOnly[0]!.resumeHint, 'step --resume ' + rootId);

    const listWithChildren = await listStepCodeSessions({ home: dir, includeChildren: true });
    assert.equal(listWithChildren.length, 2);
    const childSummary = listWithChildren.find((row) => row.sessionId === childId);
    assert.equal(childSummary?.parentSessionId, rootId);

    const agg = await listAllSessions({ agents: ['step-code'], homes: { 'step-code': dir } });
    assert.deepEqual(agg.warnings, []);
    assert.equal(agg.sessions.length, 1);

    const bundle = await readStepCodeSession(rootId.slice(0, 8), { home: dir });
    assert.deepEqual(validateIrBundle(bundle), []);
    assert.equal(bundle.root.source.agent, 'step-code');
    assert.equal(bundle.root.meta.title, 'Renamed Final Title');
    assert.equal(bundle.root.meta.model, 'step-3.5-flash');

    const texts = bundle.root.events
      .filter((e): e is Extract<IrEvent, { kind: 'message' }> => e.kind === 'message')
      .flatMap((e) => e.parts.filter((p) => p.type === 'text').map((p) => p.text));
    assert.ok(!texts.includes('abandoned retry response'));
    assert.ok(texts.includes('src directory is not present yet.'));

    const userMsg = bundle.root.events.find(
      (e): e is Extract<IrEvent, { kind: 'message' }> => e.kind === 'message' && e.role === 'user',
    );
    assert.equal(userMsg?.parts.some((p) => p.type === 'image'), true);

    const reasoning = bundle.root.events.find((e): e is Extract<IrEvent, { kind: 'reasoning' }> => e.kind === 'reasoning');
    assert.deepEqual(reasoning?.reasoning, { kind: 'plain', text: 'Need to inspect src', signature: 'sig-abc' });

    const toolRes = bundle.root.events.find(
      (e): e is Extract<IrEvent, { kind: 'tool_result' }> => e.kind === 'tool_result',
    );
    assert.equal(toolRes?.isError, true);

    assert.ok(bundle.root.events.some((e) => e.kind === 'boundary' && e.boundary === 'compact'));
    assert.ok(bundle.root.notices.some((n) => n.code === 'step-code.branch-pruned'));
    assert.ok(bundle.root.notices.some((n) => n.code === 'step-code.bad-lines'));
    assert.equal(bundle.children.length, 1);
    assert.equal(bundle.children[0]!.viaToolCallId, 'call_sub');
    assert.equal(bundle.children[0]!.label, 'Explore Worker');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('step-code 写出、工具归一、子代理导出、web-workspaces 注册、无损 delta 追加、结构与 CLI 校验', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stepcode-write-'));
  try {
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const home = join(dir, 'step-home');
    const existingWs = join(dir, 'agent', 'web-workspaces.json');
    mkdirSync(join(home, 'agent'), { recursive: true });
    writeFileSync(
      existingWs.replace(join(dir, 'agent'), join(home, 'agent')),
      JSON.stringify({
        workspaces: ['/existing/ws'],
        removedWorkspaces: [repoDir],
        independentWorkspaces: ['/existing/ws'],
        defaultWorkspace: '/existing/ws',
      }),
      'utf8',
    );

    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-01T07:00:00.000Z',
      root: {
        id: 'claude-code:src-1',
        source: { agent: 'claude-code', nativeSessionId: 'src-1' },
        meta: {
          cwd: repoDir,
          title: 'Migrate Auth Fix',
          model: 'claude-sonnet-4-6',
          createdAt: '2026-12-01T07:00:00.000Z',
        },
        events: chain([
          {
            kind: 'message',
            id: 'e1',
            at: '2026-12-01T07:00:00.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '<system-reminder>skip me</system-reminder>' }],
            synthetic: true,
          },
          {
            kind: 'message',
            id: 'e2',
            at: '2026-12-01T07:00:01.000Z',
            role: 'user',
            parts: [{ type: 'text', text: 'Update config.ts and list src' }],
          },
          {
            kind: 'reasoning',
            id: 'e3',
            at: '2026-12-01T07:00:02.000Z',
            reasoning: { kind: 'plain', text: 'Will edit config.ts', signature: 'sig-1' },
          },
          {
            kind: 'tool_call',
            id: 'e4',
            at: '2026-12-01T07:00:02.000Z',
            callId: 'c1',
            name: 'Edit',
            input: { file_path: 'config.ts', old_string: 'port = 3000', new_string: 'port = 4000' },
          },
          {
            kind: 'tool_call',
            id: 'e5',
            at: '2026-12-01T07:00:02.000Z',
            callId: 'c_missing',
            name: 'Glob',
            input: { pattern: '*.ts', path: 'src' },
          },
          {
            kind: 'tool_result',
            id: 'e6',
            at: '2026-12-01T07:00:03.000Z',
            callId: 'c1',
            content: [{ type: 'text', text: 'Edited config.ts' }],
          },
          {
            kind: 'message',
            id: 'e7',
            at: '2026-12-01T07:00:04.000Z',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Port updated to 4000.' }],
          },
        ]),
        head: 'e7',
        notices: [],
      },
      children: [
        {
          parentSessionId: 'claude-code:src-1',
          viaToolCallId: 'c1',
          label: 'reviewer',
          session: {
            id: 'claude-code:child-1',
            source: { agent: 'claude-code', nativeSessionId: 'child-1' },
            meta: { cwd: repoDir, createdAt: '2026-12-01T07:00:02.500Z' },
            events: chain([
              { kind: 'message', id: 'ce1', at: '2026-12-01T07:00:02.500Z', role: 'user', parts: [{ type: 'text', text: 'Check diff' }] },
              { kind: 'message', id: 'ce2', at: '2026-12-01T07:00:02.800Z', role: 'assistant', parts: [{ type: 'text', text: 'Looks good.' }] },
            ]),
            head: 'ce2',
            notices: [],
          },
        },
      ],
    };

    const written = await writeStepCodeSession(bundle, {
      home,
      includeChildren: true,
      register: true,
    });
    assert.equal(written.target, 'step-code');
    assert.equal(written.paths.length, 2);
    assert.ok(existsSync(written.filePath));
    assert.ok(written.losses.some((l) => l.code === 'step-code.injected-message-dropped'));
    assert.ok(written.losses.some((l) => l.code === 'step-code.tool-normalized'));
    assert.ok(written.losses.some((l) => l.code === 'step-code.tool-result-synthesized'));
    assert.equal(written.registration?.installed, true);

    const wsJson = JSON.parse(readFileSync(join(home, 'agent', 'web-workspaces.json'), 'utf8')) as {
      workspaces: string[];
      removedWorkspaces: string[];
      defaultWorkspace: string;
    };
    assert.ok(wsJson.workspaces.includes(repoDir));
    assert.equal(wsJson.removedWorkspaces.includes(repoDir), false);
    assert.equal(wsJson.defaultWorkspace, '/existing/ws');

    // 验证 toolCall 已归一化为 Step Code 原生格式
    const rawLines = readFileSync(written.filePath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const assistantEntry = rawLines.find(
      (r) => r.type === 'message' && (r.message as { role?: string }).role === 'assistant' && Array.isArray((r.message as { content?: unknown[] }).content) && ((r.message as { content: Array<{ type: string }> }).content.some((b) => b.type === 'toolCall')),
    ) as { message: { content: Array<{ type: string; name?: string; arguments?: unknown }> } };
    const editCall = assistantEntry.message.content.find((b) => b.name === 'edit');
    const findCall = assistantEntry.message.content.find((b) => b.name === 'find');
    assert.deepEqual(editCall?.arguments, { path: 'config.ts', edits: [{ oldText: 'port = 3000', newText: 'port = 4000' }] });
    assert.deepEqual(findCall?.arguments, { pattern: '*.ts', path: 'src' });

    const verifyRes = await verifyStepCodeSession({ filePath: written.filePath });
    assert.equal(verifyRes.ok, true, JSON.stringify(verifyRes.checks));

    const countedBefore = await countStepCodeTarget(written.filePath);
    assert.equal(countedBefore.exists, true);

    // appendStepCodeDelta：原文件前 N 字节一字不动，新增轮次从队尾 parentId 续链
    const beforeBuf = readFileSync(written.filePath);
    const deltaBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-01T07:05:00.000Z',
      root: {
        id: 'codex:delta',
        source: { agent: 'codex', nativeSessionId: 'delta-1' },
        meta: { cwd: repoDir, model: 'gpt-5.4' },
        events: chain([
          { kind: 'message', id: 'de1', at: '2026-12-01T07:05:00.000Z', role: 'user', parts: [{ type: 'text', text: 'Run tests too' }] },
          { kind: 'message', id: 'de2', at: '2026-12-01T07:05:01.000Z', role: 'assistant', parts: [{ type: 'text', text: 'All tests passed.' }] },
        ]),
        head: 'de2',
        notices: [],
      },
      children: [],
    };

    const appended = await appendStepCodeDelta(written.filePath, deltaBundle);
    assert.equal(appended.rows.length, 2);
    const afterBuf = readFileSync(written.filePath);
    assert.equal(Buffer.compare(afterBuf.subarray(0, beforeBuf.length), beforeBuf), 0);

    const countedAfter = await countStepCodeTarget(written.filePath);
    assert.equal(countedAfter.units, countedBefore.units + 2);

    const verifyAfter = await verifyStepCodeSession({ filePath: written.filePath });
    assert.equal(verifyAfter.ok, true, JSON.stringify(verifyAfter.checks));

    const readBack = await readStepCodeSession(written.filePath);
    assert.deepEqual(validateIrBundle(readBack), []);
    assert.equal(readBack.children.length, 1);
    assert.ok(readBack.root.events.some((e) => e.kind === 'message' && e.parts.some((p) => p.type === 'text' && p.text === 'All tests passed.')));

    // 若本机装有 StepCode.app，用内置 step.js --export 做一次真实加载验收
    if (!stepCodeCliPath()) {
      t.skip('StepCode CLI 未安装，跳过原生 --export 冒烟');
      return;
    }
    const smoke = await exportSmokeStepCode({ filePath: written.filePath });
    assert.equal(smoke.ok, true, smoke.stderr || smoke.stdout);
    assert.equal(smoke.headerId, written.sessionId);
    assert.ok((smoke.entriesCount ?? 0) >= 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
