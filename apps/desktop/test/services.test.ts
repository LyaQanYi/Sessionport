import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  exportSessionToFile,
  exportSessionsToArchive,
  getDoctorReport,
  inspectImportArchive,
  inspectIrFile,
  listBackups,
  listSessions,
  previewImportArchive,
  previewImportFile,
  previewMergeBack,
  previewMigration,
  readSession,
  readableAgents,
  runImportArchive,
  runImportFile,
  runMergeBack,
  runMigration,
  undoBackup,
  writableAgents,
} from '../src/main/services.ts';

test('capabilities：可读/可写 agent 列表', () => {
  assert.deepEqual(readableAgents().sort(), ['antigravity', 'claude-code', 'claude-desktop', 'codex', 'command-code', 'cursor', 'devin', 'dsh', 'kimi-code', 'opencode', 'qoder', 'qoder-cn', 'step-code', 'workbuddy'].sort());
  assert.deepEqual(
    writableAgents().sort(),
    ['antigravity', 'claude-code', 'claude-desktop', 'command-code', 'codex', 'cursor', 'devin', 'dsh', 'kimi-code', 'opencode', 'qoder', 'qoder-cn', 'step-code', 'workbuddy'].sort(),
  );
});

test('listSessions 返回结构合法的行（无会话时也应是空数组）', async () => {
  const result = await listSessions();
  assert.ok(Array.isArray(result.sessions));
  assert.ok(Array.isArray(result.warnings));
  for (const row of result.sessions) {
    assert.ok(typeof row.agent === 'string' && row.agent.length > 0);
    assert.ok(typeof row.sessionId === 'string');
    assert.ok(typeof row.nativePath === 'string' && row.nativePath.length > 0);
    assert.equal(typeof row.readable, 'boolean');
    if (row.parentSessionId !== undefined) {
      assert.ok(typeof row.parentSessionId === 'string' && row.parentSessionId.length > 0);
    }
  }
});

test('readSession：读一个真实 Codex 会话（没有样本时跳过）', async (t) => {
  const result = await listSessions();
  const codex = result.sessions.find((row) => row.agent === 'codex' && row.readable);
  if (!codex) {
    t.skip('本机没有 Codex 会话样本');
    return;
  }
  const read = await readSession('codex', { nativePath: codex.nativePath, sessionId: codex.sessionId }, 50);
  assert.ok(read.events.length > 0);
  assert.ok(read.events.every((event) => typeof event.id === 'string' && typeof event.at === 'string'));
  assert.equal(read.truncated, read.events.length === 50);
});

test('previewMigration：dryRun 只出损失清单，不落盘', async (t) => {
  const result = await listSessions();
  const source = result.sessions.find((row) => row.readable && row.agent === 'codex');
  if (!source) {
    t.skip('本机没有可读的 Codex 会话样本');
    return;
  }
  const preview = await previewMigration('codex', { nativePath: source.nativePath, sessionId: source.sessionId }, 'claude-code');
  assert.equal(preview.target, 'claude-code');
  assert.ok(preview.source.events > 0);
  assert.ok(Array.isArray(preview.losses));
  assert.ok(preview.losses.every((loss) => typeof loss.code === 'string' && typeof loss.message === 'string'));
});

test('readSession：没有 reader 的 agent 给出明确错误', async () => {
  await assert.rejects(() => readSession('kimi-code', { nativePath: '/nonexistent-kimi-session' }), /不是 Kimi 会话目录|ENOENT|不存在/);
});
test('sync 语义：fresh -> up-to-date -> diverged 拒绝 -> fork 另建（用临时 registry 与目标目录）', async (t) => {
  const all = await listSessions();
  const source = all.sessions.find((row) => row.agent === 'codex' && row.readable);
  if (!source) {
    t.skip('本机没有可读的 Codex 会话样本');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-sync-'));
  const stateHome = join(dir, 'state');
  const claudeHome = join(dir, 'claude');
  const ref = { nativePath: source.nativePath, sessionId: source.sessionId };
  try {
    const first = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(first.sync.decision, 'fresh');

    const run1 = await runMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(run1.refused, undefined);
    assert.ok(run1.paths[0], '应当写出目标文件');

    const second = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(second.sync.decision, 'up-to-date');

    // 模拟用户在目标 app 里续写一条
    appendFileSync(
      run1.paths[0]!,
      JSON.stringify({
        type: 'user',
        uuid: 'sim-append-1',
        parentUuid: null,
        sessionId: run1.sessionId,
        timestamp: new Date().toISOString(),
        cwd: '/tmp',
        version: '2.1.303',
        gitBranch: '',
        isSidechain: false,
        userType: 'external',
        message: { role: 'user', content: [{ type: 'text', text: '续写' }] },
      }) + '\n',
    );

    const diverged = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(diverged.sync.decision, 'diverged');
    assert.ok((diverged.sync.targetExtra ?? 0) >= 1);

    const refused = await runMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.ok(refused.refused, '默认应拒绝覆盖');

    const forked = await runMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome, onDiverged: 'fork' });
    assert.equal(forked.refused, undefined);
    assert.notEqual(forked.sessionId, run1.sessionId);

    const afterFork = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(afterFork.sync.decision, 'up-to-date');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeCodexFixtureFile(dir: string, sessionUuid = '11111111-2222-4333-8444-555555555555'): string {
  const file = join(dir, `rollout-2026-11-20T00-00-00-${sessionUuid}.jsonl`);
  const rows = [
    {
      timestamp: '2026-11-20T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: sessionUuid,
        timestamp: '2026-11-20T00:00:00.000Z',
        cwd: '/tmp/desktop-fixture',
        originator: 'codex_cli_rs',
        cli_version: '0.171.0',
      },
    },
    {
      timestamp: '2026-11-20T00:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '列文件' }] },
    },
    {
      timestamp: '2026-11-20T00:00:02.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', call_id: 'call_desktop_1', arguments: '{"cmd":"ls"}' },
    },
    {
      timestamp: '2026-11-20T00:00:03.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call_desktop_1', output: 'a.ts' },
    },
  ];
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  return file;
}

test('qoder 目标路由与 adapter 写入：不再误走 opencode，且支持 diverged force 覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-qoder-'));
  const stateHome = join(dir, 'state');
  const qoderHome = join(dir, 'qoder');
  try {
    const srcFile = writeCodexFixtureFile(dir);
    const ref = { nativePath: srcFile };
    const preview = await previewMigration('codex', ref, 'qoder', { stateHome, home: qoderHome });
    assert.equal(preview.target, 'qoder');
    assert.equal(preview.sync.decision, 'fresh');
    assert.ok(preview.losses.some((loss) => loss.code === 'qoder.tool-normalized'));

    const run = await runMigration('codex', ref, 'qoder', { stateHome, home: qoderHome });
    assert.equal(run.refused, undefined);
    assert.equal(run.target, 'qoder');
    assert.ok(run.paths[0]?.endsWith('.jsonl'));
    assert.ok(existsSync(run.paths[0]!));

    // 目标文件追加一行后，force 模式应经 allowOverwrite -> overwrite: true 成功备份并覆写
    appendFileSync(run.paths[0]!, JSON.stringify({ type: 'custom-title', customTitle: 'edited' }) + '\n');
    const forced = await runMigration('codex', ref, 'qoder', { stateHome, home: qoderHome, onDiverged: 'force' });
    assert.equal(forced.refused, undefined);
    assert.ok(forced.losses.some((loss) => loss.code === 'qoder.backup'));

    const cnHome = join(dir, 'qoder-cn');
    const cnRun = await runMigration('codex', ref, 'qoder-cn', { stateHome, home: cnHome });
    assert.equal(cnRun.refused, undefined);
    assert.equal(cnRun.target, 'qoder-cn');
    assert.ok(existsSync(cnRun.paths[0]!));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeTools：默认归一化，设为 false 时保留源工具名并跳过工具映射损失', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-raw-tools-'));
  const stateHome = join(dir, 'state');
  const claudeHome = join(dir, 'claude');
  try {
    const srcFile = writeCodexFixtureFile(dir, '22222222-2222-4333-8444-555555555555');
    const ref = { nativePath: srcFile };

    const normalizedPreview = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.ok(normalizedPreview.losses.some((loss) => loss.code === 'claude.tool-normalized'));

    const rawPreview = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome, normalizeTools: false });
    assert.ok(!rawPreview.losses.some((loss) => loss.code === 'claude.tool-normalized'));

    const rawRun = await runMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome, normalizeTools: false });
    assert.equal(rawRun.refused, undefined);
    const written = readFileSync(rawRun.paths[0]!, 'utf8');
    assert.ok(written.includes('"name":"exec_command"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop backup & undo: runMigration 自动生成 backupId，undoBackup 删除新建目标并恢复 registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-undo-'));
  const stateHome = join(dir, 'state');
  const claudeHome = join(dir, 'claude');
  try {
    const srcFile = writeCodexFixtureFile(dir, '33333333-3333-4333-8333-333333333333');
    const ref = { nativePath: srcFile };
    const run = await runMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.ok(run.backupId);
    assert.equal(existsSync(run.paths[0]!), true);
    assert.equal(listBackups(stateHome).length, 1);

    const undone = await undoBackup(run.backupId, { stateHome });
    assert.equal(undone.opId, run.backupId);
    assert.equal(existsSync(run.paths[0]!), false);
    assert.equal(undone.registryDeleted, true);

    const previewAfter = await previewMigration('codex', ref, 'claude-code', { stateHome, home: claudeHome });
    assert.equal(previewAfter.sync.decision, 'fresh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop merge-back: Claude -> Codex 同步后 Codex 续写 -> preview/runMergeBack 无损追加回 Claude 并可 undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-mb-'));
  const stateHome = join(dir, 'state');
  const claudeHome = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const sessionId = '44444444-4444-4444-8444-444444444444';
  const claudeFile = join(claudeHome, 'projects', '-tmp-desktop-mb', sessionId + '.jsonl');
  try {
    mkdirSync(dirname(claudeFile), { recursive: true });
    const claudeSeed = [
      {
        type: 'user',
        uuid: 'u-desk-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/desktop-mb',
        version: '2.1.330',
        gitBranch: 'main',
        isSidechain: false,
        userType: 'external',
        message: { role: 'user', content: [{ type: 'text', text: '分析一下' }] },
      },
      {
        type: 'assistant',
        uuid: 'a-desk-1',
        parentUuid: 'u-desk-1',
        sessionId,
        timestamp: '2026-01-01T00:00:01.000Z',
        cwd: '/tmp/desktop-mb',
        version: '2.1.330',
        gitBranch: 'main',
        isSidechain: false,
        userType: 'external',
        message: {
          id: 'msg_desk_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5',
          content: [
            { type: 'thinking', thinking: '原始签名思考', signature: 'sig_desktop_preserved' },
            { type: 'text', text: '准备好了' },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ];
    const originalBytes = Buffer.from(claudeSeed.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    writeFileSync(claudeFile, originalBytes);

    const srcRef = { nativePath: claudeFile };
    const migrated = await runMigration('claude-code', srcRef, 'codex', { stateHome, home: codexHome });
    assert.equal(migrated.refused, undefined);

    // 模拟在 Codex 里追加新一轮对话与工具调用
    const codexFile = migrated.paths[0]!;
    appendFileSync(
      codexFile,
      [
        { timestamp: '2026-01-01T00:02:00.000Z', type: 'response_item', payload: { type: 'message', id: 'u2', role: 'user', content: [{ type: 'input_text', text: '跑个 ls' }] } },
        { timestamp: '2026-01-01T00:02:01.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_desk', arguments: '{"cmd":"ls"}' } },
        { timestamp: '2026-01-01T00:02:02.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_desk', output: 'ok' } },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );

    const mbPreview = await previewMergeBack('claude-code', srcRef, 'codex', { stateHome, targetHome: codexHome });
    assert.equal(mbPreview.decision, 'fast-forward');
    assert.equal(mbPreview.deltaEvents, 3);
    assert.equal(mbPreview.strategy, 'appendDelta');

    const mbRun = await runMergeBack('claude-code', srcRef, 'codex', { stateHome, targetHome: codexHome });
    assert.equal(mbRun.refused, undefined);
    assert.equal(mbRun.decision, 'fast-forward');
    assert.equal(mbRun.mergedEvents, 3);
    assert.equal(mbRun.strategy, 'appendDelta');
    assert.ok(mbRun.backupId);

    const updatedBytes = readFileSync(claudeFile);
    assert.deepEqual(updatedBytes.subarray(0, originalBytes.length), originalBytes);
    assert.match(updatedBytes.toString('utf8'), /"name":"Bash"/);

    // 合回后应已同步
    const afterSync = await previewMigration('claude-code', srcRef, 'codex', { stateHome, home: codexHome });
    assert.equal(afterSync.sync.decision, 'up-to-date');

    // undo merge-back 后字节级还原回原文件
    await undoBackup(mbRun.backupId, { stateHome });
    assert.deepEqual(readFileSync(claudeFile), originalBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity：桌面端 readSession 与 previewMigration 触发跨源工具归一', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-agy-'));
  try {
    const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const transcriptPath = join(dir, 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-11-26T04:00:00Z',
          content: '<USER_REQUEST>\n检查构建状态\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignored\n</ADDITIONAL_METADATA>',
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-26T04:00:01Z',
          model: 'gemini-4-neon',
          thinking: '先读取 package.json。',
          content: '我来检查构建文件。',
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/package.json', StartLine: 1, EndLine: 20 } }],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-26T04:00:02Z',
          content: 'Created At: 2026-11-26T12:00:02+08:00\n{"name":"demo"}',
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
      'utf8',
    );

    const read = await readSession('antigravity', { nativePath: transcriptPath, sessionId: convId });
    assert.equal(read.agent, 'antigravity');
    assert.equal(read.sessionId, convId);
    assert.ok(read.events.some((event) => event.kind === 'message' && event.role === 'user' && event.text === '检查构建状态'));
    assert.ok(read.events.some((event) => event.kind === 'tool_call' && event.toolName === 'read_file'));

    const preview = await previewMigration('antigravity', { nativePath: transcriptPath, sessionId: convId }, 'claude-code', {
      stateHome: join(dir, 'state'),
      home: join(dir, 'claude-dst'),
    });
    assert.equal(preview.target, 'claude-code');
    assert.ok(preview.losses.some((loss) => loss.code === 'claude.tool-normalized'));

    const pushed = await runMigration('antigravity', { nativePath: transcriptPath, sessionId: convId }, 'claude-code', {
      stateHome: join(dir, 'state'),
      home: join(dir, 'claude-dst'),
    });
    assert.equal(pushed.target, 'claude-code');

    const mergePreview = await previewMergeBack('antigravity', { nativePath: transcriptPath, sessionId: convId }, 'claude-code', {
      stateHome: join(dir, 'state'),
      targetHome: join(dir, 'claude-dst'),
    });
    assert.equal(mergePreview.decision, 'source-read-only');
    await assert.rejects(
      () =>
        runMergeBack('antigravity', { nativePath: transcriptPath, sessionId: convId }, 'claude-code', {
          stateHome: join(dir, 'state'),
          targetHome: join(dir, 'claude-dst'),
        }),
      /source-read-only|不允许原位改写|不支持|只读/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity：桌面端 claude-code -> antigravity handoffOnly 迁移与 undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-agy-write-'));
  try {
    const claudeId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const claudePath = join(dir, 'claude-src', 'projects', '-tmp-repo', claudeId + '.jsonl');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-11-26T05:00:00Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'user', content: '请汇总当前架构要点' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-11-26T05:00:02Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'assistant', content: [{ type: 'text', text: '这是一个模块化适配器仓库。' }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
      'utf8',
    );

    const stateHome = join(dir, 'state');
    const agyHome = join(dir, 'agy-home');
    const preview = await previewMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'antigravity', {
      stateHome,
      home: agyHome,
      handoffOnly: true,
    });
    assert.equal(preview.target, 'antigravity');
    assert.ok(preview.losses.some((loss) => loss.code === 'antigravity.degraded-context-handoff'));
    assert.ok(preview.losses.some((loss) => loss.code === 'antigravity.handoff-file-only'));

    const written = await runMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'antigravity', {
      stateHome,
      home: agyHome,
      handoffOnly: true,
    });
    assert.equal(written.target, 'antigravity');
    assert.equal(written.paths.length, 2);
    assert.ok(existsSync(written.paths[0]!));
    assert.ok(existsSync(written.paths[1]!));
    assert.equal(written.handoff?.delivery, 'handoff-file');
    assert.ok(written.handoff?.promptText.includes(written.paths[0]!));
    assert.ok(readFileSync(written.paths[0]!, 'utf8').includes('请汇总当前架构要点'));

    assert.ok(written.backupId);
    const undone = await undoBackup(written.backupId, { stateHome });
    assert.equal(undone.opId, written.backupId);
    assert.equal(existsSync(written.paths[0]!), false);
    assert.equal(existsSync(written.paths[1]!), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getDoctorReport：返回全部 14 个 harness 的基线状态并支持缓存刷新', () => {
  const report = getDoctorReport({ sessionportVersion: '0.1.16', refresh: true });
  assert.equal(report.sessionportVersion, '0.1.16');
  assert.equal(report.entries.length, 14);
  for (const entry of report.entries) {
    assert.ok(entry.verifiedLabel.length > 0);
    assert.ok(['match', 'newer', 'older', 'unknown', 'not-installed'].includes(entry.status));
  }
  const cached = getDoctorReport({ sessionportVersion: '0.1.16' });
  assert.equal(cached.generatedAt, report.generatedAt);
});

test('step-code：桌面端 claude-code -> step-code 迁移、回读、merge-back 与 undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-stepcode-'));
  try {
    const claudeId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const claudePath = join(dir, 'claude-src', 'projects', '-tmp-repo', claudeId + '.jsonl');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-01T08:00:00Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'user', content: 'Inspect package.json' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-12-01T08:00:02Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'package.json', offset: 1, limit: 10 } }],
          },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'a1',
          timestamp: '2026-12-01T08:00:03Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"demo"}' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          timestamp: '2026-12-01T08:00:04Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done reading.' }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
      'utf8',
    );

    const stateHome = join(dir, 'state');
    const stepHome = join(dir, 'step-home');

    const preview = await previewMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'step-code', {
      stateHome,
      home: stepHome,
      register: true,
    });
    assert.equal(preview.target, 'step-code');
    assert.ok(preview.losses.some((l) => l.code === 'step-code.tool-normalized'));

    const migrated = await runMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'step-code', {
      stateHome,
      home: stepHome,
      register: true,
    });
    assert.equal(migrated.target, 'step-code');
    assert.equal(migrated.paths.length, 1);
    const stepFile = migrated.paths[0]!;
    assert.ok(existsSync(stepFile));
    assert.ok(existsSync(join(stepHome, 'agent', 'web-workspaces.json')));

    const read = await readSession('step-code', { nativePath: stepFile, sessionId: migrated.sessionId });
    assert.equal(read.agent, 'step-code');
    assert.ok(read.events.some((e) => e.kind === 'tool_call' && e.toolName === 'read'));

    // 模拟在 Step Code 里续写一轮，再测试 merge-back 回写到 Claude Code
    const existing = readFileSync(stepFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id?: string });
    const tailId = existing[existing.length - 1]!.id!;
    appendFileSync(
      stepFile,
      [
        JSON.stringify({
          type: 'message',
          id: 'scnew001',
          parentId: tailId,
          timestamp: '2026-12-01T08:05:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Continue in Step Code' }], timestamp: 1796112300000 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'scnew002',
          parentId: 'scnew001',
          timestamp: '2026-12-01T08:05:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Continued response.' }], stopReason: 'stop', timestamp: 1796112301000 },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mbPreview = await previewMergeBack('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'step-code', {
      stateHome,
      home: join(dir, 'claude-src'),
      targetHome: stepHome,
    });
    assert.equal(mbPreview.decision, 'fast-forward');
    assert.equal(mbPreview.deltaEvents, 2);

    const mbResult = await runMergeBack('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'step-code', {
      stateHome,
      home: join(dir, 'claude-src'),
      targetHome: stepHome,
    });
    assert.equal(mbResult.mergedEvents, 2);
    assert.ok(readFileSync(claudePath, 'utf8').includes('Continued response.'));

    assert.ok(migrated.backupId);
    const undoneMb = await undoBackup(mbResult.backupId!, { stateHome });
    assert.equal(undoneMb.opId, mbResult.backupId);
    assert.equal(readFileSync(claudePath, 'utf8').includes('Continued response.'), false);

    const undoneMigrate = await undoBackup(migrated.backupId, { stateHome });
    assert.equal(undoneMigrate.opId, migrated.backupId);
    assert.equal(existsSync(stepFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kimi-code & claude-desktop：桌面端迁移、merge-back 与多文件 undo 全链路', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-kimi-cd-'));
  try {
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const claudeId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const claudePath = join(dir, 'claude-src', 'projects', '-tmp-repo', claudeId + '.jsonl');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-03T01:00:00Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'user', content: '检查构建配置' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-12-03T01:00:02Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'tsconfig.json', offset: 1, limit: 15 } }],
          },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'a1',
          timestamp: '2026-12-03T01:00:03Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{}' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          timestamp: '2026-12-03T01:00:04Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'assistant', content: [{ type: 'text', text: '检查完成。' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );

    const stateHome = join(dir, 'state');

    // A) 迁移到 claude-desktop -> 在目标侧迁移回/向 kimi-code -> merge-back 回写 claude-desktop 并验证双文件 undo
    const cdHome = join(dir, 'Claude-3p');
    const cdMigrated = await runMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'claude-desktop', {
      stateHome,
      home: cdHome,
      cwd: repoDir,
      title: '桌面端代码对话',
    });
    assert.equal(cdMigrated.target, 'claude-desktop');
    assert.equal(cdMigrated.paths.length, 2);
    const cdJsonl = cdMigrated.paths[0]!;
    const cdMeta = cdMigrated.paths[1]!;
    assert.ok(existsSync(cdJsonl));
    assert.ok(existsSync(cdMeta));
    const cdMetaBefore = readFileSync(cdMeta, 'utf8');

    const cdRead = await readSession('claude-desktop', { nativePath: cdJsonl, sessionId: cdMigrated.sessionId });
    assert.equal(cdRead.agent, 'claude-desktop');
    assert.equal(cdRead.title, '桌面端代码对话');

    // B) 从 claude-desktop 迁移到 kimi-code（写实盘）
    const kimiHomeDir = join(dir, '.kimi-code');
    const kimiMigrated = await runMigration('claude-desktop', { nativePath: cdJsonl, sessionId: cdMigrated.sessionId }, 'kimi-code', {
      stateHome,
      home: kimiHomeDir,
      cwd: repoDir,
      register: true,
    });
    assert.equal(kimiMigrated.target, 'kimi-code');
    const kimiStatePath = kimiMigrated.paths[0]!;
    const kimiWirePath = kimiMigrated.paths[1]!;
    assert.ok(existsSync(kimiStatePath));
    assert.ok(existsSync(kimiWirePath));
    assert.ok(existsSync(join(kimiHomeDir, 'session_index.jsonl')));
    assert.ok(existsSync(join(kimiHomeDir, 'projects.json')));

    const kimiRead = await readSession('kimi-code', { nativePath: kimiStatePath, sessionId: kimiMigrated.sessionId });
    assert.equal(kimiRead.agent, 'kimi-code');
    assert.ok(kimiRead.events.some((e) => e.kind === 'tool_call' && e.toolName === 'Read'));

    // C) 模拟在 Kimi Code 里新增一轮，merge-back 回写到 claude-desktop，验证双文件更新与 undo 字节还原
    appendFileSync(
      kimiWirePath,
      [
        JSON.stringify({
          type: 'turn.prompt',
          promptId: 'msg_km_new',
          turnId: 2,
          agentId: 'main',
          userInput: '补充一项检查',
          time: Date.parse('2026-12-03T01:10:00Z'),
        }),
        JSON.stringify({
          type: 'context.append_message',
          message: { id: 'msg_km_new', role: 'user', content: [{ type: 'text', text: '补充一项检查' }] },
          time: Date.parse('2026-12-03T01:10:00Z'),
        }),
        JSON.stringify({
          type: 'context.append_loop_event',
          event: { type: 'content.part', turnId: 2, part: { type: 'text', text: '补充检查已完成。' } },
          time: Date.parse('2026-12-03T01:10:05Z'),
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mbCd = await runMergeBack('claude-desktop', { nativePath: cdJsonl, sessionId: cdMigrated.sessionId }, 'kimi-code', {
      stateHome,
      home: cdHome,
      targetHome: kimiHomeDir,
    });
    assert.equal(mbCd.mergedEvents, 2);
    assert.ok(readFileSync(cdJsonl, 'utf8').includes('补充检查已完成。'));
    assert.notEqual(readFileSync(cdMeta, 'utf8'), cdMetaBefore);

    // undo merge-back 后 .jsonl 与 local_*.json 都回到合并前状态
    const undoneMbCd = await undoBackup(mbCd.backupId!, { stateHome });
    assert.equal(undoneMbCd.opId, mbCd.backupId);
    assert.equal(readFileSync(cdJsonl, 'utf8').includes('补充检查已完成。'), false);
    assert.equal(readFileSync(cdMeta, 'utf8'), cdMetaBefore);

    // D) 再从 claude-code (target) 续写并通过 merge-back 写入 kimi-code (source)，验证 kimi 双文件 undo
    const kimiStateBefore = readFileSync(kimiStatePath, 'utf8');
    const kimiSessionDir = dirname(kimiStatePath);
    const reverseRef = await runMigration('kimi-code', { nativePath: kimiSessionDir, sessionId: kimiMigrated.sessionId }, 'claude-code', {
      stateHome,
      home: join(dir, 'claude-target'),
      cwd: repoDir,
    });
    const reverseClaudeJsonl = reverseRef.paths[0]!;
    const existingRows = readFileSync(reverseClaudeJsonl, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { uuid?: string });
    const tailUuid = existingRows.at(-1)?.uuid ?? null;
    appendFileSync(
      reverseClaudeJsonl,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u_km_back_1',
          parentUuid: tailUuid,
          sessionId: reverseRef.sessionId,
          timestamp: '2026-12-03T01:20:00Z',
          cwd: repoDir,
          version: '2.1.303',
          gitBranch: '',
          isSidechain: false,
          userType: 'external',
          message: { role: 'user', content: [{ type: 'text', text: '回写到 Kimi 的新追问' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a_km_back_1',
          parentUuid: 'u_km_back_1',
          sessionId: reverseRef.sessionId,
          timestamp: '2026-12-03T01:20:05Z',
          cwd: repoDir,
          version: '2.1.303',
          gitBranch: '',
          isSidechain: false,
          userType: 'external',
          message: {
            id: 'msg_back_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5',
            content: [{ type: 'text', text: '已安全合并回 Kimi wire。' }],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mbKimi = await runMergeBack('kimi-code', { nativePath: kimiSessionDir, sessionId: kimiMigrated.sessionId }, 'claude-code', {
      stateHome,
      home: kimiHomeDir,
      targetHome: join(dir, 'claude-target'),
    });
    assert.equal(mbKimi.mergedEvents, 2);
    assert.ok(readFileSync(kimiWirePath, 'utf8').includes('已安全合并回 Kimi wire。'));

    await undoBackup(mbKimi.backupId!, { stateHome });
    assert.equal(readFileSync(kimiWirePath, 'utf8').includes('已安全合并回 Kimi wire。'), false);
    assert.equal(readFileSync(kimiStatePath, 'utf8'), kimiStateBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('portable .ir.json：导出 -> 校验/报错 -> previewImportFile -> 导入 workbuddy & kimi-code 并支持 undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-ir-file-'));
  try {
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const claudeId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const claudePath = join(dir, 'claude-src', 'projects', '-tmp-repo', claudeId + '.jsonl');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-03T02:00:00Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'user', content: '检查构建并整理清单' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-12-03T02:00:02Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_ir_1', name: 'Read', input: { file_path: 'package.json', offset: 1, limit: 10 } }],
          },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'a1',
          timestamp: '2026-12-03T02:00:03Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_ir_1', content: '{"name":"sessionport"}' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          timestamp: '2026-12-03T02:00:04Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'assistant', content: [{ type: 'text', text: '清单已整理。' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );

    const irFile = join(dir, 'exports', 'portable.ir.json');
    const exported = await exportSessionToFile('claude-code', { nativePath: claudePath, sessionId: claudeId }, irFile);
    assert.equal(exported.sourceAgent, 'claude-code');
    assert.equal(exported.sessionId, claudeId);
    assert.ok(exported.events >= 2);
    assert.ok(existsSync(irFile));

    const inspected = await inspectIrFile(irFile);
    assert.equal(inspected.sourceAgent, 'claude-code');
    assert.equal(inspected.sessionId, claudeId);
    assert.ok(inspected.events >= 2);
    assert.ok(inspected.irVersion.length > 0);

    const invalidFile = join(dir, 'exports', 'broken.json');
    writeFileSync(invalidFile, '{"foo":"bar"}\n', 'utf8');
    await assert.rejects(
      () => inspectIrFile(invalidFile),
      (err: unknown) => (err as { code?: string }).code === 'importFile.invalid',
    );

    const stateHome = join(dir, 'state');
    const wbHome = join(dir, 'workbuddy-home');
    const wbPreview = await previewImportFile(irFile, 'workbuddy', { home: wbHome, stateHome, cwd: repoDir, register: true });
    assert.equal(wbPreview.sync.decision, 'fresh');
    assert.equal(wbPreview.source.agent, 'claude-code');
    assert.equal(wbPreview.target, 'workbuddy');

    const wbRun = await runImportFile(irFile, 'workbuddy', { home: wbHome, stateHome, cwd: repoDir, register: true });
    assert.equal(wbRun.target, 'workbuddy');
    assert.equal(wbRun.refused, undefined);
    assert.ok(wbRun.backupId);
    assert.ok(wbRun.paths.length >= 1);
    assert.ok(existsSync(wbRun.paths[0]!));

    const wbRead = await readSession('workbuddy', { nativePath: wbRun.paths[0]!, sessionId: wbRun.sessionId });
    assert.equal(wbRead.agent, 'workbuddy');
    assert.ok(wbRead.events.some((e) => e.kind === 'message' && e.role === 'user' && e.text?.includes('检查构建并整理清单')));
    assert.ok(wbRead.events.some((e) => e.kind === 'tool_call' && e.toolName === 'Read'));

    await undoBackup(wbRun.backupId!, { stateHome });
    assert.equal(existsSync(wbRun.paths[0]!), false);

    const kimiHome = join(dir, 'kimi-home');
    const kimiRun = await runImportFile(irFile, 'kimi-code', { home: kimiHome, stateHome, cwd: repoDir, register: true });
    assert.equal(kimiRun.target, 'kimi-code');
    assert.equal(kimiRun.refused, undefined);
    assert.ok(kimiRun.paths.length >= 1);
    assert.ok(existsSync(kimiRun.paths[0]!));
    const kimiRead = await readSession('kimi-code', { nativePath: kimiRun.paths[0]!, sessionId: kimiRun.sessionId });
    assert.equal(kimiRead.agent, 'kimi-code');
    assert.ok(kimiRead.events.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text?.includes('清单已整理。')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batch .zip + cwdRemap + atomic batch undo：多会话归档导出 -> 预检 -> 批量导入 workbuddy -> 幂等跳过 -> 单次整批回滚', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-batch-zip-'));
  try {
    const oldPrefix = join(dir, 'old-machine');
    const newPrefix = join(dir, 'new-machine');
    const oldProjA = join(oldPrefix, 'proj-a');
    const oldProjB = join(oldPrefix, 'proj-b');
    const newProjA = join(newPrefix, 'proj-a');
    const newProjB = join(newPrefix, 'proj-b');
    mkdirSync(oldProjA, { recursive: true });
    mkdirSync(oldProjB, { recursive: true });
    mkdirSync(newProjA, { recursive: true });
    mkdirSync(newProjB, { recursive: true });

    const seedClaude = (id: string, cwd: string, prompt: string, reply: string): string => {
      const p = join(dir, 'claude-src', 'projects', id, id + '.jsonl');
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(
        p,
        [
          { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-03T03:00:00Z', cwd, sessionId: id, message: { role: 'user', content: prompt } },
          { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-03T03:00:02Z', cwd, sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        'utf8',
      );
      return p;
    };

    const idA = '11111111-1111-4111-8111-111111111111';
    const idB = '22222222-2222-4222-8222-222222222222';
    const pathA = seedClaude(idA, oldProjA, '任务 A', '回复 A');
    const pathB = seedClaude(idB, oldProjB, '任务 B', '回复 B');

    const archiveFile = join(dir, 'exports', 'bundle.zip');
    const exported = await exportSessionsToArchive(
      [
        { agent: 'claude-code', nativePath: pathA, sessionId: idA, title: 'Proj A' },
        { agent: 'claude-code', nativePath: pathB, sessionId: idB, title: 'Proj B' },
      ],
      archiveFile,
    );
    assert.equal(exported.exportedCount, 2);
    assert.equal(exported.failedCount, 0);
    assert.equal(existsSync(archiveFile), true);

    const info = await inspectImportArchive(archiveFile);
    assert.equal(info.manifest.sessions.length, 2);
    assert.deepEqual([...info.uniqueCwds].sort(), [oldProjA, oldProjB].sort());

    const stateHome = join(dir, 'state');
    const wbHome = join(dir, 'wb-home');
    const cwdRemap = { rules: [{ from: oldPrefix, to: newPrefix }] };

    const preview = await previewImportArchive(archiveFile, 'workbuddy', { home: wbHome, stateHome, cwdRemap });
    assert.equal(preview.total, 2);
    assert.equal(preview.willWriteCount, 2);
    assert.equal(preview.divergedCount, 0);
    assert.deepEqual(preview.items.map((i) => i.remappedCwd).sort(), [newProjA, newProjB].sort());

    const runRes = await runImportArchive(archiveFile, 'workbuddy', { home: wbHome, stateHome, cwdRemap, register: true });
    assert.equal(runRes.succeeded, 2);
    assert.equal(runRes.skipped, 0);
    assert.equal(runRes.failed, 0);
    assert.ok(runRes.backupId);

    for (const item of runRes.items) {
      assert.equal(item.status, 'written');
      assert.ok(existsSync(item.paths[0]!));
      const readBack = await readSession('workbuddy', { nativePath: item.paths[0]!, sessionId: item.targetId });
      assert.equal(readBack.cwd, item.remappedCwd);
      assert.ok(readBack.cwd?.startsWith(newPrefix));
    }

    // 校验历史记录包含 batch-import 与两条明细
    const backups = listBackups(stateHome);
    const batchRecord = backups.find((b) => b.id === runRes.backupId);
    assert.equal(batchRecord?.action, 'batch-import');
    assert.equal(batchRecord?.batch?.succeeded, 2);
    assert.equal(batchRecord?.batch?.items.length, 2);

    // 重复导入同一 .zip 应幂等跳过
    const secondRun = await runImportArchive(archiveFile, 'workbuddy', { home: wbHome, stateHome, cwdRemap });
    assert.equal(secondRun.succeeded, 0);
    assert.equal(secondRun.skipped, 2);
    assert.equal(secondRun.backupId, undefined);

    // 单次 undo 应删除整批写入的所有文件并清空/恢复 registry
    const undone = await undoBackup(runRes.backupId!, { stateHome });
    assert.equal(undone.opId, runRes.backupId);
    assert.equal(existsSync(runRes.items[0]!.paths[0]!), false);
    assert.equal(existsSync(runRes.items[1]!.paths[0]!), false);

    // 顺带验证单文件 .ir.json 导入也支持 cwdRemap
    const singleIr = join(dir, 'exports', 'single.ir.json');
    await exportSessionToFile('claude-code', { nativePath: pathA, sessionId: idA }, singleIr);
    const singleRun = await runImportFile(singleIr, 'workbuddy', { home: wbHome, stateHome, cwdRemap });
    assert.equal(singleRun.refused, undefined);
    const singleRead = await readSession('workbuddy', { nativePath: singleRun.paths[0]!, sessionId: singleRun.sessionId });
    assert.equal(singleRead.cwd, newProjA);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runImportFile：导出至 qoder 并启用 register + userDataDir 写入 main.sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-qoder-reg-'));
  try {
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const qoderHome = join(dir, 'qoder-home');
    const userDataDir = join(dir, 'qoder-desktop-data');
    mkdirSync(userDataDir, { recursive: true });
    const dbPath = join(userDataDir, 'main.sqlite');
    const initDb = new DatabaseSync(dbPath);
    initDb.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_source TEXT NOT NULL,
        root_paths_json TEXT NOT NULL,
        product_mode TEXT NOT NULL DEFAULT 'coding',
        extra_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER
      );
      CREATE TABLE chat_sessions (
        session_id TEXT PRIMARY KEY,
        session_kind TEXT NOT NULL DEFAULT 'standard',
        conversation_mode TEXT NOT NULL DEFAULT 'normal',
        product_mode TEXT NOT NULL DEFAULT 'coding',
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        execution_kind TEXT,
        workspace_id TEXT,
        git_branch TEXT,
        model TEXT,
        permission_mode TEXT,
        additional_direcotries TEXT NOT NULL DEFAULT '{}',
        extra_json TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMP NOT NULL,
        updated_at TIMESTAMP NOT NULL,
        execution_target_json TEXT NOT NULL DEFAULT '{}',
        registration_json TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        archived_at TIMESTAMP,
        deleted_at TIMESTAMP,
        message_envelope_version INTEGER
      );
      CREATE TABLE chat_session_messages (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        turn_id TEXT,
        sequence INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        feedback TEXT,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        role TEXT,
        turn_started_at INTEGER,
        is_compaction_boundary INTEGER,
        has_visible_content INTEGER,
        payload_bytes INTEGER,
        payload_hash TEXT,
        payload_schema_version INTEGER,
        feedback_revision INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, message_id),
        FOREIGN KEY (session_id) REFERENCES chat_sessions(session_id) ON DELETE CASCADE
      );
    `);
    initDb.close();

    const stateHome = join(dir, 'state');
    const claudeDir = join(dir, 'claude-src');
    mkdirSync(claudeDir, { recursive: true });
    const srcSessionId = '33333333-4444-4555-8666-777777777777';
    const claudeFile = join(claudeDir, srcSessionId + '.jsonl');
    writeFileSync(
      claudeFile,
      [
        { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-03T04:00:00Z', cwd: repoDir, sessionId: srcSessionId, message: { role: 'user', content: '测试注册同步' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-03T04:00:02Z', cwd: repoDir, sessionId: srcSessionId, message: { role: 'assistant', content: [{ type: 'text', text: '收到。' }] } },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
      'utf8',
    );
    const irFile = join(dir, 'exports', 'session.ir.json');
    await exportSessionToFile('claude-code', { nativePath: claudeFile, sessionId: srcSessionId }, irFile);

    const run = await runImportFile(irFile, 'qoder', {
      home: qoderHome,
      userDataDir,
      stateHome,
      cwd: repoDir,
      register: true,
    });
    assert.equal(run.target, 'qoder');
    assert.equal(run.refused, undefined);
    assert.ok(run.backupId);
    assert.ok(existsSync(run.paths[0]!));

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const wsRow = checkDb.prepare('SELECT * FROM workspaces').get() as Record<string, unknown> | undefined;
    const sessRow = checkDb.prepare('SELECT * FROM chat_sessions WHERE session_id = ?').get(run.sessionId) as Record<string, unknown> | undefined;
    const msgRows = checkDb
      .prepare('SELECT message_id, role, source, payload_json, payload_schema_version, payload_hash, payload_bytes FROM chat_session_messages WHERE session_id = ? ORDER BY sequence')
      .all(run.sessionId) as Array<Record<string, unknown>>;
    checkDb.close();

    assert.ok(wsRow !== undefined);
    assert.equal(wsRow.root_paths_json, JSON.stringify([repoDir]));
    assert.ok(sessRow !== undefined);
    assert.equal(sessRow.workspace_id, wsRow.workspace_id);
    assert.equal(sessRow.cwd, repoDir);
    assert.equal(msgRows.length, 2);
    assert.equal(msgRows[0]!.role, 'user');
    assert.equal(msgRows[1]!.role, 'assistant');
    for (const m of msgRows) {
      assert.equal(m.source, 'cli-import');
      assert.equal(m.payload_schema_version, 2);
      const parsed = JSON.parse(String(m.payload_json)) as { parts?: unknown[] };
      assert.ok(Array.isArray(parsed.parts) && parsed.parts.length > 0);
      assert.ok(typeof m.payload_hash === 'string' && m.payload_hash.length === 64);
      assert.equal(m.payload_bytes, Buffer.byteLength(String(m.payload_json), 'utf8'));
    }

    const backup = listBackups(stateHome).find((entry) => entry.id === run.backupId);
    assert.ok(backup?.caveats.some((c) => c.includes('main.sqlite')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('devin：桌面端迁移、appendDelta merge-back 与 undo 不删 sessions.db 共享库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-desktop-devin-'));
  try {
    const claudeId = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const claudeHome = join(dir, 'claude-src');
    const claudePath = join(claudeHome, 'projects', '-tmp-repo', claudeId + '.jsonl');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-07T02:00:00Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'user', content: 'Inspect package.json' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-12-07T02:00:01Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'package.json', offset: 1, limit: 10 } }],
          },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'a1',
          timestamp: '2026-12-07T02:00:02Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"demo"}' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          timestamp: '2026-12-07T02:00:03Z',
          cwd: repoDir,
          sessionId: claudeId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done reading.' }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
      'utf8',
    );

    const stateHome = join(dir, 'state');
    const devinHome = join(dir, 'devin-home');

    // 1. claude-code -> devin 迁移 + 回读 + merge-back 回 Claude + undo 不删 sessions.db
    const preview = await previewMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'devin', {
      stateHome,
      home: devinHome,
    });
    assert.equal(preview.target, 'devin');
    assert.ok(preview.losses.some((l) => l.code === 'devin.tool-normalized'));

    const migrated = await runMigration('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'devin', {
      stateHome,
      home: devinHome,
    });
    assert.equal(migrated.target, 'devin');
    const dbPath = migrated.paths[0]!;
    assert.ok(existsSync(dbPath));

    const readBack = await readSession('devin', { nativePath: dbPath, sessionId: migrated.sessionId });
    assert.equal(readBack.agent, 'devin');
    assert.ok(readBack.events.some((e) => e.kind === 'tool_call' && e.toolName === 'read'));

    // 模拟在 Devin 续写一轮，再 merge-back 回 Claude Code
    const db = new DatabaseSync(dbPath);
    const sess = db.prepare('SELECT main_chain_id FROM sessions WHERE id = ?').get(migrated.sessionId) as { main_chain_id: number };
    const maxRow = db.prepare('SELECT MAX(node_id) AS m FROM message_nodes WHERE session_id = ?').get(migrated.sessionId) as { m: number };
    const uNode = maxRow.m + 1;
    const aNode = maxRow.m + 2;
    const nowSec = Math.floor(Date.now() / 1000);
    const ins = db.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)');
    ins.run(migrated.sessionId, uNode, sess.main_chain_id, JSON.stringify({ message_id: 'du1', role: 'user', content: 'Continue in Devin', metadata: { is_user_input: true } }), nowSec);
    ins.run(migrated.sessionId, aNode, uNode, JSON.stringify({ message_id: 'da1', role: 'assistant', content: 'Continued in Devin.' }), nowSec);
    db.prepare('UPDATE sessions SET main_chain_id = ? WHERE id = ?').run(aNode, migrated.sessionId);
    db.close();

    const mbToClaude = await runMergeBack('claude-code', { nativePath: claudePath, sessionId: claudeId }, 'devin', {
      stateHome,
      home: claudeHome,
      targetHome: devinHome,
    });
    assert.equal(mbToClaude.mergedEvents, 2);
    assert.ok(readFileSync(claudePath, 'utf8').includes('Continued in Devin.'));

    const undoneMb = await undoBackup(mbToClaude.backupId!, { stateHome });
    assert.equal(undoneMb.opId, mbToClaude.backupId);
    assert.equal(readFileSync(claudePath, 'utf8').includes('Continued in Devin.'), false);

    // undo 迁往 devin 的记录只能回滚 registry，绝对不能删除共用的 sessions.db
    const undoneMigrate = await undoBackup(migrated.backupId, { stateHome });
    assert.equal(undoneMigrate.opId, migrated.backupId);
    assert.equal(existsSync(dbPath), true);

    // 2. 反向：devin -> claude-code -> Claude 续写 -> runMergeBack 走 appendDevinDelta 合回 sessions.db
    const stateHome2 = join(dir, 'state2');
    const migratedFromDevin = await runMigration('devin', { nativePath: dbPath, sessionId: migrated.sessionId }, 'claude-code', {
      stateHome: stateHome2,
      home: claudeHome,
    });
    const targetClaudeFile = migratedFromDevin.paths[0]!;
    const lines = readFileSync(targetClaudeFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { uuid?: string });
    const tailUuid = lines[lines.length - 1]!.uuid!;
    appendFileSync(
      targetClaudeFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'c_new_1',
          parentUuid: tailUuid,
          timestamp: '2026-12-07T03:00:00Z',
          cwd: repoDir,
          sessionId: migratedFromDevin.sessionId,
          message: { role: 'user', content: 'Follow up from Claude' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'c_new_2',
          parentUuid: 'c_new_1',
          timestamp: '2026-12-07T03:00:01Z',
          cwd: repoDir,
          sessionId: migratedFromDevin.sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Answer merged back to Devin.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mbIntoDevinPreview = await previewMergeBack(
      'devin',
      { nativePath: dbPath, sessionId: migrated.sessionId },
      'claude-code',
      { stateHome: stateHome2, home: devinHome, targetHome: claudeHome },
    );
    assert.equal(mbIntoDevinPreview.strategy, 'appendDelta');
    assert.equal(mbIntoDevinPreview.deltaEvents, 2);

    const mbIntoDevin = await runMergeBack(
      'devin',
      { nativePath: dbPath, sessionId: migrated.sessionId },
      'claude-code',
      { stateHome: stateHome2, home: devinHome, targetHome: claudeHome },
    );
    assert.equal(mbIntoDevin.strategy, 'appendDelta');
    assert.equal(mbIntoDevin.mergedEvents, 2);

    const devinAfterMb = await readSession('devin', { nativePath: dbPath, sessionId: migrated.sessionId });
    assert.ok(devinAfterMb.events.some((e) => e.text?.includes('Answer merged back to Devin.')));

    await undoBackup(mbIntoDevin.backupId!, { stateHome: stateHome2 });
    assert.equal(existsSync(dbPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-7: 桌面端迁移与合并回写后刷新 sourceHeadHash，后续目标端继续追加不会误判 both-changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p2-7-'));
  const claudeHome = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  try {
    const srcSid = '11111111-1111-4111-8111-111111111111';
    const srcDir = join(claudeHome, 'projects', '-tmp-p27');
    mkdirSync(srcDir, { recursive: true });
    const srcFile = join(srcDir, srcSid + '.jsonl');
    writeFileSync(
      srcFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: srcSid,
          timestamp: '2026-12-08T00:00:00.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: { role: 'user', content: 'init' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: srcSid,
          timestamp: '2026-12-08T00:00:01.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: {
            id: 'm1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ready' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mig = await runMigration('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'codex', {
      home: codexHome,
      stateHome,
    });
    const regPath = join(stateHome, 'registry.json');
    const regAfterMig = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: Array<{ sourceHeadHash?: string }> };
    const hashAfterMig = regAfterMig.refs[0]?.sourceHeadHash;
    assert.ok(typeof hashAfterMig === 'string' && hashAfterMig.length > 0, 'runMigration 必须写入 sourceHeadHash');

    // 第一次在目标端追加 1 轮并用桌面端合并回源端
    const targetFile = mig.paths[0]!;
    appendFileSync(
      targetFile,
      [
        JSON.stringify({ timestamp: '2026-12-08T00:01:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'round 2' }] } }),
        JSON.stringify({ timestamp: '2026-12-08T00:01:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer 2' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const mb1 = await runMergeBack('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'codex', {
      home: claudeHome,
      targetHome: codexHome,
      stateHome,
    });
    assert.equal(mb1.mergedEvents, 2);

    const regAfterMb1 = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: Array<{ sourceHeadHash?: string }> };
    const hashAfterMb1 = regAfterMb1.refs[0]?.sourceHeadHash;
    assert.ok(typeof hashAfterMb1 === 'string' && hashAfterMb1.length > 0);
    assert.notEqual(hashAfterMb1, hashAfterMig, 'runMergeBack 必须更新为合并后的最新 sourceHeadHash');

    // 第二次仅在目标端追加新消息 -> previewMergeBack 必须仍为 fast-forward 而非误判 both-changed
    appendFileSync(
      targetFile,
      [
        JSON.stringify({ timestamp: '2026-12-08T00:02:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'round 3' }] } }),
        JSON.stringify({ timestamp: '2026-12-08T00:02:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer 3' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const mb2Preview = await previewMergeBack('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'codex', {
      home: claudeHome,
      targetHome: codexHome,
      stateHome,
    });
    assert.equal(mb2Preview.decision, 'fast-forward');
    assert.equal(mb2Preview.deltaEvents, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: 目标覆盖成功后 registry 锁超时时保留备份并可完整撤销恢复原内容', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p1-2-'));
  const claudeHome = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const prevLockTimeout = process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
  try {
    const srcSid = '22222222-2222-4222-8222-222222222222';
    const srcDir = join(claudeHome, 'projects', '-tmp-p12');
    mkdirSync(srcDir, { recursive: true });
    const srcFile = join(srcDir, srcSid + '.jsonl');
    const row1 = JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: srcSid,
      timestamp: '2026-12-08T00:00:00.000Z',
      cwd: repoDir,
      version: '2.1.330',
      isSidechain: false,
      userType: 'external',
      message: { role: 'user', content: 'version-1-prompt' },
    });
    const row2 = JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId: srcSid,
      timestamp: '2026-12-08T00:00:01.000Z',
      cwd: repoDir,
      version: '2.1.330',
      isSidechain: false,
      userType: 'external',
      message: {
        id: 'm1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'version-1-answer' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    writeFileSync(srcFile, row1 + '\n' + row2 + '\n', 'utf8');

    // 首次迁移成功，记录初始目标内容
    const first = await runMigration('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'codex', {
      home: codexHome,
      stateHome,
    });
    const targetFile = first.paths[0]!;
    const originalTargetContent = readFileSync(targetFile, 'utf8');
    assert.ok(originalTargetContent.includes('version-1-answer'));

    // 源端新增一轮，准备覆盖目标；同时预置活跃进程持有的状态锁 + 短锁超时，模拟写入后登记超时
    appendFileSync(
      srcFile,
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId: srcSid,
        timestamp: '2026-12-08T00:02:00.000Z',
        cwd: repoDir,
        version: '2.1.330',
        isSidechain: false,
        userType: 'external',
        message: { role: 'user', content: 'version-2-overwrite' },
      }) + '\n',
      'utf8',
    );
    const lockPath = join(stateHome, '.sessionport.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'external-holder', createdAt: Date.now() }) + '\n', 'utf8');
    process.env.SESSIONPORT_LOCK_TIMEOUT_MS = '80';

    await assert.rejects(
      () =>
        runMigration('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'codex', {
          home: codexHome,
          stateHome,
        }),
      /状态锁超时.*已保留备份/,
    );

    // 确认目标文件已被覆盖，但备份记录未被 abort 删掉
    const overwrittenContent = readFileSync(targetFile, 'utf8');
    assert.ok(overwrittenContent.includes('version-2-overwrite'));
    const backups = listBackups(stateHome, 10);
    assert.equal(backups.length, 2, '写入后的备份必须保留在历史记录中');
    const failedOpBackup = backups[0]!;
    assert.ok(failedOpBackup.caveats.some((c) => c.includes('目标已写入但后续登记失败')));

    // 释放外部锁后执行 undoBackup，原始目标内容必须完整还原
    rmSync(lockPath, { force: true });
    await undoBackup(failedOpBackup.id, { stateHome });
    assert.equal(readFileSync(targetFile, 'utf8'), originalTargetContent, 'undo 必须完整还原被覆盖前的旧内容');
  } finally {
    if (prevLockTimeout === undefined) delete process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
    else process.env.SESSIONPORT_LOCK_TIMEOUT_MS = prevLockTimeout;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: 两个 Devin 父会话下的同名子代理独立同步后拥有各自登记键与目标文件，互不覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p1-1-devin-sub-'));
  const devinHome = join(dir, 'devin');
  const codexHome = join(dir, 'codex');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(devinHome, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  try {
    const dbPath = join(devinHome, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          working_directory TEXT,
          backend_type TEXT,
          model TEXT,
          agent_mode TEXT,
          created_at INTEGER,
          last_activity_at INTEGER,
          title TEXT,
          main_chain_id INTEGER,
          hidden INTEGER DEFAULT 0
        );
        CREATE TABLE message_nodes (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          node_id INTEGER NOT NULL,
          parent_node_id INTEGER,
          chat_message TEXT NOT NULL,
          created_at INTEGER,
          metadata TEXT,
          UNIQUE (session_id, node_id)
        );
        CREATE TABLE subagent_heads (
          session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          chain_node_id INTEGER NOT NULL,
          updated_at INTEGER,
          PRIMARY KEY (session_id, agent_id)
        );
      `);
      const now = Math.floor(Date.now() / 1000);
      const iso = new Date(now * 1000).toISOString();
      const insSession = db.prepare(
        'INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      );
      const insNode = db.prepare(
        'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insSub = db.prepare(
        'INSERT INTO subagent_heads (session_id, agent_id, chain_node_id, updated_at) VALUES (?, ?, ?, ?)',
      );

      for (const [sid, tag] of [
        ['parent-alpha', 'ALPHA-UNIQUE-BODY'],
        ['parent-beta', 'BETA-UNIQUE-BODY'],
      ] as const) {
        insSession.run(sid, repoDir, 'windsurf', 'claude-sonnet-4', 'accept-edits', now, now, 'Parent ' + sid, 1);
        insNode.run(
          sid,
          1,
          null,
          JSON.stringify({ message_id: 'm_root', role: 'user', content: 'root-' + sid, metadata: { is_user_input: true, created_at: iso } }),
          now,
          null,
        );
        insNode.run(
          sid,
          2,
          null,
          JSON.stringify({ message_id: 'm_sub_u', role: 'user', content: 'task for ' + tag, metadata: { is_user_input: true, created_at: iso } }),
          now + 1,
          null,
        );
        insNode.run(
          sid,
          3,
          2,
          JSON.stringify({ message_id: 'm_sub_a', role: 'assistant', content: 'reply ' + tag, metadata: { created_at: iso } }),
          now + 2,
          null,
        );
        // 两个父会话都使用同名 agent_id = 'worker-1'
        insSub.run(sid, 'worker-1', 3, now + 2);
      }
    } finally {
      db.close();
    }

    const resA = await runMigration(
      'devin',
      { nativePath: dbPath, sessionId: 'parent-alpha#sub:worker-1' },
      'codex',
      { home: codexHome, stateHome },
    );
    const resB = await runMigration(
      'devin',
      { nativePath: dbPath, sessionId: 'parent-beta#sub:worker-1' },
      'codex',
      { home: codexHome, stateHome },
    );

    assert.equal(resA.sync.sourceKey, 'devin:parent-alpha#sub:worker-1');
    assert.equal(resB.sync.sourceKey, 'devin:parent-beta#sub:worker-1');
    assert.notEqual(resA.sessionId, resB.sessionId, '两个父会话下的同名子代理必须生成各自独立的目标会话');
    assert.notEqual(resA.paths[0], resB.paths[0]);
    assert.ok(readFileSync(resA.paths[0]!, 'utf8').includes('ALPHA-UNIQUE-BODY'));
    assert.ok(readFileSync(resB.paths[0]!, 'utf8').includes('BETA-UNIQUE-BODY'));

    const reg = JSON.parse(readFileSync(join(stateHome, 'registry.json'), 'utf8')) as {
      refs: Array<{ sourceKey: string; targetId: string }>;
    };
    assert.equal(reg.refs.length, 2, 'registry 必须保存两条独立的子代理登记');
    assert.ok(reg.refs.some((r) => r.sourceKey === 'devin:parent-alpha#sub:worker-1' && r.targetId === resA.sessionId));
    assert.ok(reg.refs.some((r) => r.sourceKey === 'devin:parent-beta#sub:worker-1' && r.targetId === resB.sessionId));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4: DSH 启用 register 写入已有工作区且后续 registry 锁超时时，撤销恢复原 workspace.json 并保留其他会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p1-4-dsh-ws-'));
  const claudeHome = join(dir, 'claude');
  const dshHome = join(dir, 'dsh');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const prevLockTimeout = process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
  try {
    // 预置一个已有其他会话的共享 DSH storages/workspace.json
    const wsPath = join(dshHome, 'storages', 'workspace.json');
    mkdirSync(dirname(wsPath), { recursive: true });
    const initialWorkspace = {
      workspaces: [
        {
          id: 'ws-existing-1',
          title: 'repo',
          cwd: repoDir,
          sessions: [{ id: 'session-existing-other', title: 'Other Existing Session' }],
        },
      ],
    };
    const originalWsJson = JSON.stringify(initialWorkspace, null, 2) + '\n';
    writeFileSync(wsPath, originalWsJson, 'utf8');

    const srcSid = '44444444-4444-4444-8444-444444444444';
    const srcDir = join(claudeHome, 'projects', '-tmp-p14');
    mkdirSync(srcDir, { recursive: true });
    const srcFile = join(srcDir, srcSid + '.jsonl');
    writeFileSync(
      srcFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: srcSid,
          timestamp: '2026-12-09T00:00:00.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: { role: 'user', content: 'dsh workspace index test' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: srcSid,
          timestamp: '2026-12-09T00:00:01.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: {
            id: 'm1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'dsh workspace reply' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 预置外部持锁 + 短超时，模拟 DSH 写入并注册 workspace.json 后 registry 登记超时
    mkdirSync(stateHome, { recursive: true });
    const lockPath = join(stateHome, '.sessionport.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'external-holder', createdAt: Date.now() }) + '\n', 'utf8');
    process.env.SESSIONPORT_LOCK_TIMEOUT_MS = '80';

    await assert.rejects(
      () =>
        runMigration('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'dsh', {
          home: dshHome,
          stateHome,
          register: true,
        }),
      /状态锁超时.*已保留备份/,
    );

    // 确认备份记录保留且把已存在的 workspace.json 快照为 existed: true（绝不误记为新建文件）
    const backups = listBackups(stateHome, 10);
    assert.equal(backups.length, 1);
    const failedBackup = backups[0]!;
    const wsSnap = failedBackup.files.find((f) => f.path === wsPath);
    assert.ok(wsSnap, '备份记录必须包含 storages/workspace.json');
    assert.equal(wsSnap.existed, true, '已存在的共享 workspace.json 必须记作 existed: true');

    // 释放锁并撤销：新写入的 DSH 会话被清理，共享 workspace.json 完整还原且保留原有其他会话
    rmSync(lockPath, { force: true });
    await undoBackup(failedBackup.id, { stateHome });
    assert.equal(existsSync(wsPath), true, '撤销后共享 storages/workspace.json 必须仍然存在');
    const restoredWsText = readFileSync(wsPath, 'utf8');
    assert.equal(restoredWsText, originalWsJson);
    assert.ok(restoredWsText.includes('session-existing-other'));
  } finally {
    if (prevLockTimeout === undefined) delete process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
    else process.env.SESSIONPORT_LOCK_TIMEOUT_MS = prevLockTimeout;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: 桌面端批量导入覆盖已有会话后若 manifest.json 写入失败，保留原始快照目录且快照可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p1-1-batch-manifest-'));
  const claudeHome = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  try {
    const srcSid = '55555555-5555-4555-8555-555555555555';
    const srcDir = join(claudeHome, 'projects', '-tmp-p11-batch');
    mkdirSync(srcDir, { recursive: true });
    const srcFile = join(srcDir, srcSid + '.jsonl');
    const writeSrc = (answerText: string): void => {
      writeFileSync(
        srcFile,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u1',
            parentUuid: null,
            sessionId: srcSid,
            timestamp: '2026-12-10T00:00:00.000Z',
            cwd: repoDir,
            version: '2.1.330',
            isSidechain: false,
            userType: 'external',
            message: { role: 'user', content: 'batch overwrite prompt' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a1',
            parentUuid: 'u1',
            sessionId: srcSid,
            timestamp: '2026-12-10T00:00:01.000Z',
            cwd: repoDir,
            version: '2.1.330',
            isSidechain: false,
            userType: 'external',
            message: {
              id: 'm1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: answerText }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
    };

    // 1. 首次导出并批量导入 v1 到 Codex
    writeSrc('ORIGINAL-V1-CONTENT');
    const archiveV1 = join(dir, 'v1.sp.zip');
    await exportSessionsToArchive([{ agent: 'claude-code', nativePath: srcFile, sessionId: srcSid }], archiveV1);
    const firstImport = await runImportArchive(archiveV1, 'codex', { home: codexHome, stateHome });
    assert.equal(firstImport.succeeded, 1);
    const targetFile = firstImport.items[0]!.paths[0]!;
    const originalTargetContent = readFileSync(targetFile, 'utf8');
    assert.ok(originalTargetContent.includes('ORIGINAL-V1-CONTENT'));

    // 同时验证 P2-3：runImportArchive 已持久化 targetIrWindowHashes
    const regAfterV1 = JSON.parse(readFileSync(join(stateHome, 'registry.json'), 'utf8')) as {
      refs: Array<{ targetIrWindowHashes?: string[] }>;
    };
    assert.ok(
      Array.isArray(regAfterV1.refs[0]?.targetIrWindowHashes) && regAfterV1.refs[0]!.targetIrWindowHashes!.length >= 2,
      'registry 必须持久化 targetIrWindowHashes',
    );

    // 2. 更新源会话为 v2 并重新导出归档；在第二次批量导入期间，通过子进程短暂持锁等待新批次目录出现后
    //    在其内部创建同名 manifest.json 目录阻塞清单写入，再释放锁让登记完成后触发 finalize 失败
    writeSrc('OVERWRITTEN-V2-CONTENT');
    const archiveV2 = join(dir, 'v2.sp.zip');
    await exportSessionsToArchive([{ agent: 'claude-code', nativePath: srcFile, sessionId: srcSid }], archiveV2);

    const historyDir = join(stateHome, 'history');
    const beforeHistoryDirs = new Set(readdirSync(historyDir));
    const lockPath = join(stateHome, '.sessionport.lock');

    const blockerScript = `
      import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const [historyDir, lockPath, knownJson] = process.argv.slice(1);
      const known = new Set(JSON.parse(knownJson));
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'blocker-tok', createdAt: Date.now() }) + '\\n', 'utf8');
      process.stdout.write('LOCK_READY\\n');
      const buf = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 8000;
      let createdDir = '';
      while (Date.now() < deadline) {
        const entries = readdirSync(historyDir);
        const found = entries.find((name) => !known.has(name));
        if (found) {
          createdDir = join(historyDir, found);
          mkdirSync(join(createdDir, 'manifest.json'), { recursive: true });
          break;
        }
        Atomics.wait(buf, 0, 0, 15);
      }
      rmSync(lockPath, { force: true });
      process.stdout.write('BLOCKED:' + createdDir + '\\n');
    `;
    const blocker = spawn(
      process.execPath,
      ['--input-type=module', '-e', blockerScript, historyDir, lockPath, JSON.stringify([...beforeHistoryDirs])],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let blockerOut = '';
    let blockerErr = '';
    blocker.stderr.on('data', (chunk: Buffer) => {
      blockerErr += chunk.toString();
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      blocker.stdout.on('data', (chunk: Buffer) => {
        blockerOut += chunk.toString();
        if (blockerOut.includes('LOCK_READY')) resolveReady();
      });
      blocker.on('error', rejectReady);
      blocker.on('close', (code) => {
        if (!blockerOut.includes('LOCK_READY')) rejectReady(new Error('blocker exited early: ' + String(code) + ' ' + blockerErr));
      });
    });
    const blockerDone = new Promise<number | null>((resolveDone) => {
      blocker.on('close', (code) => resolveDone(code));
    });

    await assert.rejects(
      () => runImportArchive(archiveV2, 'codex', { home: codexHome, stateHome, onDiverged: 'force' }),
      /备份清单 manifest\.json 写入失败.*已保留原始快照目录/,
    );
    const blockerCode = await blockerDone;
    assert.equal(blockerCode, 0, blockerErr);

    // 确认目标已被 v2 覆盖，但批次的原始快照目录与 files/0.bak 未被 batchHandle.abort() 删掉且完整可读
    assert.ok(readFileSync(targetFile, 'utf8').includes('OVERWRITTEN-V2-CONTENT'));
    const afterDirs = readdirSync(historyDir).filter((name) => !beforeHistoryDirs.has(name));
    assert.equal(afterDirs.length, 1, '已写入目标的批次快照目录必须保留，绝不能被 abort 递归删除');
    const preservedSnapFile = join(historyDir, afterDirs[0]!, 'files', '0.bak');
    assert.equal(existsSync(preservedSnapFile), true, '原始快照文件 0.bak 必须存在');
    assert.equal(readFileSync(preservedSnapFile, 'utf8'), originalTargetContent, '原始快照必须完整可读且等于覆盖前内容');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-4: Devin 共用数据库写入后 registry 锁超时时，错误提示明确告知无法通过撤销自动还原', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-desktop-p2-4-devin-msg-'));
  const claudeHome = join(dir, 'claude');
  const devinHome = join(dir, 'devin');
  const stateHome = join(dir, 'state');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const prevLockTimeout = process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
  try {
    const srcSid = '66666666-6666-4666-8666-666666666666';
    const srcDir = join(claudeHome, 'projects', '-tmp-p24');
    mkdirSync(srcDir, { recursive: true });
    const srcFile = join(srcDir, srcSid + '.jsonl');
    writeFileSync(
      srcFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: srcSid,
          timestamp: '2026-12-10T00:00:00.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: { role: 'user', content: 'devin shared db timeout message test' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: srcSid,
          timestamp: '2026-12-10T00:00:01.000Z',
          cwd: repoDir,
          version: '2.1.330',
          isSidechain: false,
          userType: 'external',
          message: {
            id: 'm1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'devin reply' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    mkdirSync(stateHome, { recursive: true });
    const lockPath = join(stateHome, '.sessionport.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'external-holder', createdAt: Date.now() }) + '\n', 'utf8');
    process.env.SESSIONPORT_LOCK_TIMEOUT_MS = '80';

    let caughtErr: Error | undefined;
    try {
      await runMigration('claude-code', { nativePath: srcFile, sessionId: srcSid }, 'devin', {
        home: devinHome,
        stateHome,
      });
    } catch (err) {
      caughtErr = err as Error;
    }
    assert.ok(caughtErr, '必须抛出锁超时错误');
    assert.match(caughtErr.message, /目标数据库写入已生效.*无法通过撤销自动还原/);
    assert.doesNotMatch(caughtErr.message, /已保留备份.*供撤销恢复/);

    const archive = join(dir, 'sessions.zip');
    await exportSessionsToArchive([{ agent: 'claude-code', nativePath: srcFile, sessionId: srcSid }], archive);
    const batch = await runImportArchive(archive, 'devin', { home: join(dir, 'batch-devin'), stateHome });
    assert.equal(batch.failed, 1);
    const item = batch.items[0]!;
    assert.ok(item.targetId);
    assert.match(item.error ?? '', /目标数据库写入已生效.*状态锁超时.*无法通过撤销自动还原.*手动/);
    assert.ok(item.error?.includes(item.targetId));
    const audit = listBackups(stateHome).find((r) => r.id === batch.backupId);
    assert.ok(audit);
    assert.ok(audit.caveats.includes(item.error!));
    assert.equal(audit.batch?.items[0]?.targetId, item.targetId);
    assert.deepEqual(audit.registry?.deltas, []);

    const home = join(dir, 'no-manifest');
    const rename = fs.renameSync;
    const blocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith('manifest.json')) throw new Error('ENOSPC: manifest write failed');
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(runImportArchive(archive, 'devin', { home, stateHome }), (err: Error) => {
        assert.match(err.message, /manifest\.json.*ENOSPC/);
        assert.match(err.message, /状态锁超时.*手动/);
        assert.doesNotMatch(err.message, /快照目录/);
        const db = new DatabaseSync(join(home, 'sessions.db'), { readOnly: true });
        try {
          const id = db.prepare('SELECT id FROM sessions').get()?.id;
          assert.ok(typeof id === 'string' && id.length > 0 && err.message.includes(id));
        } finally {
          db.close();
        }
        return true;
      });
    } finally {
      blocked.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    if (prevLockTimeout === undefined) delete process.env.SESSIONPORT_LOCK_TIMEOUT_MS;
    else process.env.SESSIONPORT_LOCK_TIMEOUT_MS = prevLockTimeout;
    rmSync(dir, { recursive: true, force: true });
  }
});
