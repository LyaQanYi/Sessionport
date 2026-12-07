import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrEvent, IrEventDraft } from '@sessionport/core';
import {
  appendCodexDelta,
  codexAdapter,
  codexRolloutPath,
  detectCodexModelProvider,
  inferCodexHome,
  readCodexSession,
  verifyCodexSession,
  writeCodexSession,
} from '../src/index.ts';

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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

    const allRows = updatedBytes
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type?: string; ordinal?: number; payload?: { type?: string } });
    assert.deepEqual(
      allRows.map((r) => r.ordinal),
      allRows.map((_, index: number) => index),
    );
    assert.equal(outcome.units, allRows.length);
    assert.ok(allRows.some((r) => r.type === 'event_msg' && r.payload?.type === 'user_message'));

    const verify = await verifyCodexSession({ filePath: rollout });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter((c) => !c.ok)));
    const readBack = await readCodexSession(rollout);
    assert.ok(readBack.root.events.some((e) => e.kind === 'reasoning' && e.reasoning.kind === 'opaque'));

    void appendCodexDelta;
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('event_msg UI 镜像默认开启、detectCodexModelProvider 与 state_5.sqlite 新旧表兼容', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessionport-codex-ui-'));
  try {
    // 1. config.toml 未配置时回退 openai；配置了顶层 model_provider 时优先读取且忽略 [section] 内同名键
    assert.equal(detectCodexModelProvider(home), 'openai');
    writeFileSync(
      join(home, 'config.toml'),
      '[model_providers.other]\nmodel_provider = "wrong-section"\n',
      'utf8',
    );
    assert.equal(detectCodexModelProvider(home), 'openai');

    writeFileSync(
      join(home, 'config.toml'),
      '# top-level comment\nmodel_provider = "custom" # inline\n[model_providers.custom]\nmodel_provider = "ignored"\n',
      'utf8',
    );
    assert.equal(detectCodexModelProvider(home), 'custom');

    // 2. 初始化 Codex 0.174+ threads 表并验证 默认 event_msg 写入 + read 回环去重 + register 写入
    const dbPath = join(home, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        sandbox_policy TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        cli_version TEXT NOT NULL DEFAULT '',
        first_user_message TEXT NOT NULL DEFAULT '',
        has_user_event INTEGER NOT NULL DEFAULT 0,
        history_mode TEXT NOT NULL DEFAULT 'legacy',
        thread_source TEXT,
        preview TEXT NOT NULL DEFAULT '',
        recency_at INTEGER NOT NULL DEFAULT 0,
        recency_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        name TEXT,
        originator TEXT
      );
    `);
    db.close();

    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-12-07T01:00:00Z', role: 'user', parts: [{ type: 'text', text: 'Devin 首个问题' }] },
      { kind: 'reasoning', id: 'e2', at: '2026-12-07T01:00:01Z', reasoning: { kind: 'plain', text: '思考过程' } },
      { kind: 'message', id: 'e3', at: '2026-12-07T01:00:02Z', role: 'assistant', parts: [{ type: 'text', text: '完成回答' }] },
    ] as Array<IrEventDraft>);
    const bundle: IrBundle = {
      ...makeBundle(events),
      root: { ...makeBundle(events).root, source: { agent: 'devin', nativeSessionId: 'devin-1' } },
    };

    const idUi = '88888888-8888-4888-8888-888888888888';
    const rep = await writeCodexSession(bundle, {
      home,
      cwd: TEST_CWD,
      id: idUi,
      title: 'Devin 导入会话',
      register: true,
    });
    assert.equal(rep.header.model_provider, 'custom');
    assert.equal(rep.registered.threadsRow, true);

    const rows = readFileSync(rep.filePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; payload?: Record<string, unknown> });
    const uiTypes = rows.filter((r) => r.type === 'event_msg').map((r) => r.payload?.type);
    assert.deepEqual(uiTypes, ['task_started', 'user_message', 'agent_reasoning', 'agent_message', 'task_complete']);

    const verify = await verifyCodexSession({ filePath: rep.filePath });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));
    const back = await readCodexSession(idUi, { home });
    assert.equal(back.root.events.length, 3);

    const dbRead = new DatabaseSync(dbPath, { readOnly: true });
    const row = dbRead.prepare('SELECT * FROM threads WHERE id = ?').get(idUi) as Record<string, unknown>;
    dbRead.close();
    assert.equal(row.model_provider, 'custom');
    assert.equal(row.sandbox_policy, '{"type":"disabled"}');
    assert.equal(row.thread_source, 'user');
    assert.equal(row.preview, 'Devin 首个问题');
    assert.equal(row.name, 'Devin 导入会话');
    assert.equal(row.originator, 'sessionport');
    assert.ok(typeof row.recency_at === 'number' && (row.recency_at as number) > 0);
    assert.ok(typeof row.recency_at_ms === 'number' && (row.recency_at_ms as number) > 0);

    // 3. emitUiEvents: false 关闭 event_msg
    const idNoUi = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const noUiRep = await writeCodexSession(bundle, { home, cwd: TEST_CWD, id: idNoUi, emitUiEvents: false });
    const noUiRows = readFileSync(noUiRep.filePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    assert.equal(noUiRows.some((r) => r.type === 'event_msg'), false);

    // 4. 旧版最小 threads 表（无 0.174 可选列）同样兼容写入
    const legacyHome = join(home, 'legacy-home');
    mkdirSync(legacyHome, { recursive: true });
    const legacyDb = new DatabaseSync(join(legacyHome, 'state_5.sqlite'));
    legacyDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        sandbox_policy TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        cli_version TEXT NOT NULL DEFAULT '',
        first_user_message TEXT NOT NULL DEFAULT '',
        has_user_event INTEGER NOT NULL DEFAULT 0,
        history_mode TEXT NOT NULL DEFAULT 'legacy'
      );
    `);
    legacyDb.close();
    const legacyRep = await writeCodexSession(bundle, {
      home: legacyHome,
      cwd: TEST_CWD,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      register: true,
    });
    assert.equal(legacyRep.registered.threadsRow, true);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function runAppServerRpc(
  home: string,
  requests: Array<{ id: number; method: string; params: Record<string, unknown> }>,
): Promise<Map<number, { result?: Record<string, unknown>; error?: unknown }>> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn('codex', ['app-server'], {
      env: { ...process.env, CODEX_HOME: home, RUST_LOG: 'error' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map<number, { result?: Record<string, unknown>; error?: unknown }>();
    let buffer = '';
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const done = () => {
        if (err) rejectPromise(err);
        else resolvePromise(responses);
      };
      if (proc.exitCode !== null || proc.signalCode !== null) {
        done();
        return;
      }
      proc.once('exit', done);
      try {
        proc.stdin.end();
      } catch {
        // 忽略已关闭的 stdin
      }
      proc.kill();
    };

    const timer = setTimeout(() => finish(new Error('codex app-server timeout')), 12_000);
    proc.on('error', (err) => finish(err));

    let nextIdx = 0;
    const sendNext = () => {
      if (nextIdx >= requests.length) {
        finish();
        return;
      }
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...requests[nextIdx] }) + '\n');
      nextIdx += 1;
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length === 0) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: unknown };
          if (typeof msg.id === 'number') {
            responses.set(msg.id, { result: msg.result, error: msg.error });
            sendNext();
          }
        } catch {
          // 跳过非 JSON 行
        }
      }
    });

    sendNext();
  });
}

test('Devin -> Codex 写入后通过本机 codex app-server list/read/resume 验证', async (t) => {
  if (process.env.CI) {
    t.skip('CI 环境跳过本机 codex app-server 冒烟');
    return;
  }
  const probe = spawnSync('codex', ['--version'], { stdio: 'ignore', timeout: 3000 });
  if (probe.status !== 0) {
    t.skip('本机未安装 codex CLI');
    return;
  }

  const home = await mkdtemp(join(tmpdir(), 'sessionport-devin-codex-appserver-'));
  try {
    const proj = join(home, 'proj');
    mkdirSync(proj, { recursive: true });
    // 先启动一次空 app-server 让 codex 初始化隔离 home 下的 state_5.sqlite schema
    await runAppServerRpc(home, [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'sessionport-test', version: '0.1.0' } } },
    ]);

    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-12-07T01:00:00Z', role: 'user', parts: [{ type: 'text', text: 'Inspect Devin workspace' }] },
      { kind: 'reasoning', id: 'e2', at: '2026-12-07T01:00:01Z', reasoning: { kind: 'plain', text: 'Checking files first' } },
      { kind: 'tool_call', id: 'e3', at: '2026-12-07T01:00:02Z', callId: 'tc_exec_1', name: 'exec', input: { command: 'ls -la' } },
      { kind: 'tool_result', id: 'e4', at: '2026-12-07T01:00:03Z', callId: 'tc_exec_1', content: [{ type: 'text', text: 'package.json' }], isError: false },
      { kind: 'message', id: 'e5', at: '2026-12-07T01:00:04Z', role: 'assistant', parts: [{ type: 'text', text: 'Found package.json.' }] },
    ] as Array<IrEventDraft>);
    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-07T01:00:00Z',
      root: {
        id: 'ir_devin_smoke',
        source: { agent: 'devin', nativeSessionId: 'devin-smoke-01', formatVersion: 'sqlite-v21' },
        meta: { cwd: proj, title: 'Devin to Codex smoke', createdAt: '2026-12-07T01:00:00Z' },
        events,
        head: 'e5',
        notices: [],
      },
      children: [],
    };

    const written = await writeCodexSession(bundle, {
      home,
      cwd: proj,
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      register: true,
    });
    assert.equal(existsSync(written.filePath), true);

    const res = await runAppServerRpc(home, [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'sessionport-test', version: '0.1.0' } } },
      { id: 2, method: 'thread/list', params: { limit: 20 } },
      { id: 3, method: 'thread/read', params: { threadId: written.sessionId, includeTurns: true } },
      { id: 4, method: 'thread/resume', params: { threadId: written.sessionId } },
    ]);

    const listData = ((res.get(2)?.result?.data ?? []) as Array<{ id?: string; preview?: string }>);
    const listed = listData.find((d) => d.id === written.sessionId);
    assert.ok(listed, 'thread/list must include imported Devin session');
    assert.equal(listed.preview, 'Inspect Devin workspace');

    const readThread = res.get(3)?.result?.thread as { turns?: Array<{ items?: Array<{ type?: string }> }> } | undefined;
    assert.equal(readThread?.turns?.length, 1);
    const itemTypes = (readThread?.turns?.[0]?.items ?? []).map((i) => i.type);
    assert.deepEqual(itemTypes, ['userMessage', 'reasoning', 'agentMessage']);

    const resumeThread = res.get(4)?.result?.thread as { status?: { type?: string }; canAcceptDirectInput?: boolean } | undefined;
    assert.equal(resumeThread?.status?.type, 'idle');
    assert.equal(resumeThread?.canAcceptDirectInput, true);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});