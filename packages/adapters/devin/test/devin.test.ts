import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { IR_VERSION, validateIrBundle } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  appendDevinDelta,
  devinAdapter,
  devinDataDir,
  devinDbPath,
  ensureDevinDatabase,
  findDevinCliBinary,
  listDevinSessions,
  parseDevinInput,
  readDevinSession,
  verifyDevinAcpSmoke,
  verifyDevinSession,
  writeDevinSession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((ev, i) => ({
    ...ev,
    parentId: i === 0 ? null : events[i - 1]!.id,
  })) as IrEvent[];
}

function makeClaudeBundle(cwd: string): IrBundle {
  const rootEvents = chain([
    {
      kind: 'message',
      id: 'e1',
      at: '2026-12-07T01:00:00.000Z',
      role: 'user',
      parts: [{ type: 'text', text: 'Inspect package.json and run tests' }],
    },
    {
      kind: 'message',
      id: 'e2',
      at: '2026-12-07T01:00:00.500Z',
      role: 'user',
      synthetic: true,
      parts: [{ type: 'text', text: '<system-reminder>injected</system-reminder>' }],
    },
    {
      kind: 'reasoning',
      id: 'e3',
      at: '2026-12-07T01:00:01.000Z',
      reasoning: { kind: 'plain', text: 'Check config and files first' },
    },
    {
      kind: 'message',
      id: 'e4',
      at: '2026-12-07T01:00:02.000Z',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Reading and searching workspace.' }],
    },
    {
      kind: 'tool_call',
      id: 'e5',
      at: '2026-12-07T01:00:03.000Z',
      callId: 'tc_read',
      name: 'Read',
      input: { file_path: 'package.json', offset: 1, limit: 20 },
    },
    {
      kind: 'tool_call',
      id: 'e6',
      at: '2026-12-07T01:00:03.100Z',
      callId: 'tc_bash',
      name: 'Bash',
      input: { command: 'pnpm test', timeout: 30000 },
    },
    {
      kind: 'tool_call',
      id: 'e7',
      at: '2026-12-07T01:00:03.200Z',
      callId: 'tc_unmatched',
      name: 'Glob',
      input: { pattern: '**/*.ts', path: 'src' },
    },
    {
      kind: 'tool_result',
      id: 'e8',
      at: '2026-12-07T01:00:04.000Z',
      callId: 'tc_read',
      content: [{ type: 'text', text: '{"name":"demo"}' }],
    },
    {
      kind: 'tool_result',
      id: 'e9',
      at: '2026-12-07T01:00:05.000Z',
      callId: 'tc_bash',
      isError: true,
      content: [{ type: 'text', text: 'exit code 1' }],
    },
    {
      kind: 'tool_result',
      id: 'e10',
      at: '2026-12-07T01:00:06.000Z',
      callId: 'tc_orphan',
      content: [{ type: 'text', text: 'orphan output' }],
    },
  ]);

  const childEvents = chain([
    {
      kind: 'message',
      id: 'c1',
      at: '2026-12-07T01:00:04.200Z',
      role: 'user',
      parts: [{ type: 'text', text: 'Search helper symbols' }],
    },
    {
      kind: 'tool_call',
      id: 'c2',
      at: '2026-12-07T01:00:04.500Z',
      callId: 'tc_sub_grep',
      name: 'Grep',
      input: { pattern: 'devin', glob: '*.ts', '-i': true },
    },
    {
      kind: 'tool_result',
      id: 'c3',
      at: '2026-12-07T01:00:04.800Z',
      callId: 'tc_sub_grep',
      content: [{ type: 'text', text: 'wire.ts:1' }],
    },
    {
      kind: 'message',
      id: 'c4',
      at: '2026-12-07T01:00:05.000Z',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Found match in wire.ts.' }],
    },
  ]);

  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-07T01:00:00.000Z',
    root: {
      id: 'claude-code:src-devin-test',
      source: { agent: 'claude-code', nativeSessionId: 'src-devin-test' },
      meta: {
        cwd,
        title: 'Devin Adapter Roundtrip',
        createdAt: '2026-12-07T01:00:00.000Z',
        updatedAt: '2026-12-07T01:00:06.000Z',
        model: 'claude-sonnet-4',
      },
      events: rootEvents,
      head: rootEvents[rootEvents.length - 1]!.id,
      notices: [],
    },
    children: [
      {
        session: {
          id: 'claude-code:src-devin-test#sub:explore-1',
          source: { agent: 'claude-code', nativeSessionId: 'explore-1' },
          meta: {
            cwd,
            title: 'Explore worker',
            createdAt: '2026-12-07T01:00:04.200Z',
            updatedAt: '2026-12-07T01:00:05.000Z',
          },
          events: childEvents,
          head: childEvents[childEvents.length - 1]!.id,
          notices: [],
        },
        parentSessionId: 'claude-code:src-devin-test',
        viaToolCallId: 'tc_read',
        label: 'Explore',
      },
    ],
  };
}

test('Devin: dryRun 不落盘；write -> list -> read -> verify 完整往返与工具归一', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-roundtrip-'));
  try {
    const devinHome = join(dir, 'devin-cli');
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const bundle = makeClaudeBundle(repoDir);

    const dry = await writeDevinSession(bundle, { home: devinHome, id: 'sess-dry', dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(join(devinHome, 'sessions.db')), false);
    assert.ok(dry.losses.some((l) => l.code === 'devin.cross-agent-import'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.tool-normalized'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.reasoning-dropped'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.synthetic-user-dropped'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.subagent-dropped'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.tool-result-synthesized'));
    assert.ok(dry.losses.some((l) => l.code === 'devin.orphan-tool-result'));

    const written = await writeDevinSession(bundle, {
      home: devinHome,
      id: 'sess-01',
      keepThinking: true,
      includeChildren: true,
    });
    assert.equal(written.dryRun, false);
    assert.equal(written.subagentsWritten, 1);
    assert.ok(existsSync(written.dbPath));
    assert.ok(written.losses.some((l) => l.code === 'devin.thinking-marked-stale'));

    // 不带 allowOverwrite 禁止覆盖
    await assert.rejects(
      () => writeDevinSession(bundle, { home: devinHome, id: 'sess-01' }),
      /Devin 会话已存在/,
    );

    const listed = await listDevinSessions({ home: devinHome });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.agent, 'devin');
    assert.equal(listed[0]!.sessionId, 'sess-01');
    assert.equal(listed[0]!.title, 'Devin Adapter Roundtrip');
    assert.equal(listed[0]!.cwd, repoDir);
    assert.equal(listed[0]!.nativePath, written.dbPath);
    assert.equal(listed[0]!.resumeHint, 'devin -r sess-01');

    const listedWithSub = await listDevinSessions({ home: devinHome, includeChildren: true });
    assert.equal(listedWithSub.length, 2);
    assert.equal(listedWithSub[1]!.parentSessionId, 'sess-01');

    const readBack = await readDevinSession('devin:' + written.dbPath + '#sess-01');
    assert.deepEqual(validateIrBundle(readBack), []);
    assert.equal(readBack.root.source.agent, 'devin');
    assert.equal(readBack.root.meta.title, 'Devin Adapter Roundtrip');
    assert.equal(readBack.children.length, 1);
    assert.equal(readBack.children[0]!.viaToolCallId, 'tc_read');

    const toolCalls = readBack.root.events.filter((e) => e.kind === 'tool_call');
    assert.deepEqual(
      toolCalls.map((t) => t.name),
      ['read', 'exec', 'find_file_by_name'],
    );
    const readArgs = toolCalls[0]!.input as Record<string, unknown>;
    assert.equal(readArgs.file_path, 'package.json');
    const bashResult = readBack.root.events.find((e) => e.kind === 'tool_result' && e.callId === 'tc_bash');
    assert.equal(bashResult?.kind === 'tool_result' && bashResult.isError, true);
    const reasoningEv = readBack.root.events.find((e) => e.kind === 'reasoning');
    assert.equal(reasoningEv?.kind === 'reasoning' && reasoningEv.reasoning.kind === 'plain' ? reasoningEv.reasoning.text : undefined, 'Check config and files first');

    const subToolCalls = readBack.children[0]!.session.events.filter((e) => e.kind === 'tool_call');
    assert.equal(subToolCalls[0]!.name, 'grep');
    assert.equal((subToolCalls[0]!.input as Record<string, unknown>).glob_pattern, '*.ts');
    assert.equal((subToolCalls[0]!.input as Record<string, unknown>).case_insensitive, true);

    const verified = await verifyDevinSession(written.dbPath + '#sess-01', {
      expectedCwd: repoDir,
      expectedTitle: 'Devin Adapter Roundtrip',
    });
    assert.equal(verified.ok, true, verified.errors.join('; '));
    assert.equal(verified.subagentCount, 1);

    // allowOverwrite 覆盖重写应清空旧节点并重建
    const overwritten = await writeDevinSession(bundle, {
      home: devinHome,
      id: 'sess-01',
      title: 'Overwritten Title',
      allowOverwrite: true,
    });
    assert.equal(overwritten.subagentsWritten, 0);
    const afterOverwrite = await readDevinSession('sess-01', { home: devinHome });
    assert.equal(afterOverwrite.root.meta.title, 'Overwritten Title');
    assert.equal(afterOverwrite.children.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Devin: read 跳过 system/cache_keepalive、映射 compact 摘要，并支持 appendDevinDelta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-devin-delta-'));
  try {
    const dbPath = join(dir, 'sessions.db');
    const db = ensureDevinDatabase(dbPath);
    const now = Math.floor(Date.now() / 1000);
    const iso = new Date(now * 1000).toISOString();
    db.prepare(
      'INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
    ).run('compact-sess', dir, 'windsurf', 'claude-sonnet-4', 'accept-edits', now, now, 'Compact Test', 4);

    const ins = db.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run(
      'compact-sess',
      1,
      null,
      JSON.stringify({ message_id: 's1', role: 'system', content: 'Prefix prompt', metadata: { created_at: iso } }),
      now,
      JSON.stringify({ is_system_prefix: true }),
    );
    ins.run(
      'compact-sess',
      2,
      1,
      JSON.stringify({ message_id: 'u1', role: 'user', content: 'Initial question', metadata: { is_user_input: true, created_at: iso } }),
      now,
      null,
    );
    ins.run(
      'compact-sess',
      3,
      2,
      JSON.stringify({
        message_id: 'u2',
        role: 'user',
        content: 'continue',
        metadata: {
          is_user_input: null,
          telemetry: { source: 'cache_keepalive', operation: 'continue_prompt' },
          extensions: { 'barista/prompt_cache_footer': {} },
        },
      }),
      now,
      null,
    );
    ins.run(
      'compact-sess',
      4,
      3,
      JSON.stringify({
        message_id: 's2',
        role: 'system',
        content: 'Compacted summary text',
        metadata: { created_at: iso, extensions: { 'devin-rs/summary': { version: 1 } } },
      }),
      now,
      JSON.stringify({ summarized_from: 2 }),
    );
    db.close();

    const bundle = await readDevinSession(dbPath + '#compact-sess');
    assert.equal(bundle.root.events.length, 2);
    assert.equal(bundle.root.events[0]!.kind, 'message');
    assert.equal(bundle.root.events[1]!.kind, 'boundary');
    assert.equal(bundle.root.events[1]!.kind === 'boundary' && bundle.root.events[1]!.boundary, 'compact');
    assert.ok(bundle.root.notices.some((n) => n.code === 'devin.system-skipped'));
    assert.ok(bundle.root.notices.some((n) => n.code === 'devin.cache-keepalive-skipped'));

    const deltaEvents = chain([
      {
        kind: 'message',
        id: 'd1',
        at: '2026-12-07T02:00:00.000Z',
        role: 'user',
        parts: [{ type: 'text', text: 'Follow-up turn' }],
      },
      {
        kind: 'message',
        id: 'd2',
        at: '2026-12-07T02:00:01.000Z',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Follow-up answer' }],
      },
    ]);
    const deltaBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-07T02:00:01.000Z',
      root: {
        id: 'claude-code:follow',
        source: { agent: 'claude-code', nativeSessionId: 'follow' },
        meta: { cwd: dir },
        events: deltaEvents,
        head: 'd2',
        notices: [],
      },
      children: [],
    };

    const appended = await appendDevinDelta(dbPath, deltaBundle, { id: 'compact-sess' });
    assert.equal(appended.appendedNodes, 2);
    assert.equal(appended.totalNodes, 6);

    const after = await readDevinSession(dbPath + '#compact-sess');
    assert.equal(after.root.events.length, 4);
    assert.equal(after.root.events[3]!.kind === 'message' && after.root.events[3]!.parts[0]!.type === 'text' ? after.root.events[3]!.parts[0]!.text : '', 'Follow-up answer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Devin: 路径与输入解析 & adapter 接口契约', () => {
  assert.equal(devinDataDir(undefined, { CHISEL_SESSION_DB: '/tmp/custom/sessions.db' }), resolve('/tmp/custom'));
  assert.equal(devinDataDir(undefined, { DEVIN_SESSIONS_DIR: '/tmp/sessions-dir' }), resolve('/tmp/sessions-dir'));
  assert.equal(devinDbPath(undefined, { CHISEL_SESSION_DB: '/tmp/a/custom.db' }), resolve('/tmp/a/custom.db'));

  const p1 = parseDevinInput('devin-desktop:/tmp/a/sessions.db#s1');
  assert.equal(p1.dbPath, resolve('/tmp/a/sessions.db'));
  assert.equal(p1.sessionId, 's1');

  const p2 = parseDevinInput('devin:abc#sub:sidekick', '/tmp/devin-home');
  assert.equal(p2.dbPath, resolve('/tmp/devin-home', 'sessions.db'));
  assert.equal(p2.sessionId, 'abc');
  assert.equal(p2.subagentId, 'sidekick');

  assert.equal(devinAdapter.id, 'devin');
  assert.ok(devinAdapter.sourcePrefixes.includes('devin-desktop'));
  assert.equal(typeof devinAdapter.appendDelta, 'function');
  assert.equal(typeof devinAdapter.countTarget, 'function');
});

test('Devin: 本机 devin acp session/load 真实冒烟（依赖本机已安装 devin）', async (t) => {
  if (process.env.CI) {
    t.skip('CI 环境未安装桌面客户端 devin CLI');
    return;
  }
  const binary = findDevinCliBinary();
  if (binary === undefined) {
    t.skip('未检测到 devin CLI 二进制');
    return;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sp-devin-acp-smoke-')));
  try {
    const devinHome = join(dir, 'devin-cli');
    const proj = join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const bundle = makeClaudeBundle(proj);
    // 剔除未配对的 glob 与 orphan，测试干净工具回放与 keepThinking
    bundle.root.events = bundle.root.events.filter(
      (ev) =>
        !(ev.kind === 'tool_call' && ev.callId === 'tc_unmatched') &&
        !(ev.kind === 'tool_result' && ev.callId === 'tc_orphan'),
    );
    for (let i = 0; i < bundle.root.events.length; i += 1) {
      bundle.root.events[i]!.parentId = i === 0 ? null : bundle.root.events[i - 1]!.id;
    }
    bundle.root.head = bundle.root.events[bundle.root.events.length - 1]!.id;

    const res = await writeDevinSession(bundle, {
      home: devinHome,
      id: 'smoke-acp-01',
      keepThinking: true,
    });
    const smoke = await verifyDevinAcpSmoke(res.sessionId, {
      cwd: proj,
      home: res.dbPath,
      binary,
      timeoutMs: 10000,
    });
    assert.equal(smoke.ok, true, smoke.error);
    assert.equal(smoke.listed, true);
    assert.equal(smoke.loaded, true);
    assert.ok(smoke.updates.some((u) => u.includes('agent_thought_chunk')));
    assert.ok(smoke.updates.some((u) => u.includes('tool_call')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
