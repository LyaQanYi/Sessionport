import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IR_VERSION, validateIrBundle } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  appendClaudeDesktopDelta,
  claudeDesktopAdapter,
  countClaudeDesktopTarget,
  listClaudeDesktopSessions,
  listClaudeSessions,
  readClaudeDesktopSession,
  verifyClaudeDesktopSession,
  writeClaudeDesktopSession,
} from '../src/index.ts';

function sampleCrossAgentBundle(cwd: string): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-03T01:00:00.000Z',
    root: {
      id: 'codex:cd-write-1',
      source: { agent: 'codex', nativeSessionId: 'cd-write-1', nativePath: '/tmp/cd-write-1.jsonl' },
      meta: {
        cwd,
        title: 'Claude Desktop 跨端导入测试',
        createdAt: '2026-12-03T01:00:00.000Z',
        updatedAt: '2026-12-03T01:02:00.000Z',
        model: 'gpt-5',
      },
      events: [
        {
          kind: 'message',
          id: 'e1',
          parentId: null,
          at: '2026-12-03T01:00:01.000Z',
          role: 'user',
          parts: [{ type: 'text', text: '帮我检查 Cargo.toml' }],
        },
        {
          kind: 'tool_call',
          id: 'e2',
          parentId: 'e1',
          at: '2026-12-03T01:00:02.000Z',
          callId: 'tc_exec_1',
          name: 'exec_command',
          input: { cmd: 'cat Cargo.toml' },
        },
        {
          kind: 'tool_result',
          id: 'e3',
          parentId: 'e2',
          at: '2026-12-03T01:00:03.000Z',
          callId: 'tc_exec_1',
          content: [{ type: 'text', text: '[package]\nname = "demo"' }],
          isError: false,
        },
        {
          kind: 'message',
          id: 'e4',
          parentId: 'e3',
          at: '2026-12-03T01:00:04.000Z',
          role: 'assistant',
          parts: [{ type: 'text', text: '已确认是 demo 包。' }],
        },
      ],
      head: 'e4',
      notices: [],
    },
    children: [],
  };
}

test('claude-desktop write: 隔离 home 写入 + 列表不串台 Claude CLI + 校验与读取回环', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessionport-cd-write-'));
  const home = join(root, 'Claude');
  const cwd = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    const bundle = sampleCrossAgentBundle(cwd);

    // 1) dryRun 不落盘
    const dry = await writeClaudeDesktopSession(bundle, { home, cwd, dryRun: true });
    assert.equal(existsSync(dry.filePath), false);
    assert.equal(existsSync(dry.metaPath), false);

    // 2) 实际写入
    const res = await writeClaudeDesktopSession(bundle, { home, cwd });
    assert.equal(res.target, 'claude-desktop');
    assert.equal(existsSync(res.filePath), true);
    assert.equal(existsSync(res.metaPath), true);
    assert.deepEqual(res.paths, [res.filePath, res.metaPath]);

    // 3) Claude Desktop 列表能枚举，Claude Code CLI 列表绝不串台
    const desktopList = await listClaudeDesktopSessions({ home });
    assert.equal(desktopList.length, 1);
    assert.equal(desktopList[0]!.sessionId, res.cliSessionId);
    assert.equal(desktopList[0]!.title, 'Claude Desktop 跨端导入测试');

    const cliList = await listClaudeSessions({ home });
    assert.equal(cliList.length, 0);

    // 4) verifyClaudeDesktopSession 全部通过
    const verified = await verifyClaudeDesktopSession(res.filePath, { home });
    assert.equal(verified.ok, true, JSON.stringify(verified.checks));
    assert.equal(verified.cliSessionId, res.cliSessionId);
    assert.equal(verified.desktopSessionId, res.desktopSessionId);

    // 5) 直接传 .jsonl 读取（不传额外 home）也能还原 Claude Desktop IR 与 title
    const readByPath = await readClaudeDesktopSession(res.filePath);
    assert.deepEqual(validateIrBundle(readByPath), []);
    assert.equal(readByPath.root.source.agent, 'claude-desktop');
    assert.equal(readByPath.root.meta.title, 'Claude Desktop 跨端导入测试');
    const bashCall = readByPath.root.events.find((e) => e.kind === 'tool_call');
    assert.ok(bashCall && bashCall.kind === 'tool_call');
    assert.equal(bashCall.name, 'Bash');

    const readByLocalId = await readClaudeDesktopSession(res.desktopSessionId, { home });
    assert.equal(readByLocalId.root.events.length, readByPath.root.events.length);

    // 6) 以相同 cliSessionId 覆盖刷新时复用原 local_*.json，不重复生成第二份元数据
    const overwritten = await writeClaudeDesktopSession(bundle, {
      home,
      cwd,
      sessionId: res.cliSessionId,
    });
    assert.equal(overwritten.metaPath, res.metaPath);
    assert.equal(overwritten.desktopSessionId, res.desktopSessionId);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('claude-desktop write: 复用已有 org/profile + Claude-3p entrypoint + appendDelta + 拒绝 Cowork', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessionport-cd-append-'));
  const home = join(root, 'Claude-3p');
  const existingProfDir = join(home, 'claude-code-sessions', 'org-alpha', 'prof-beta');
  const coworkMetaDir = join(home, 'local-agent-mode-sessions', 'org-alpha', 'prof-beta');
  const cwd = join(root, 'proj');
  mkdirSync(existingProfDir, { recursive: true });
  mkdirSync(coworkMetaDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(existingProfDir, 'local_00000000-0000-4000-8000-000000000099.json'), JSON.stringify({
    sessionId: 'local_00000000-0000-4000-8000-000000000099',
    cliSessionId: '00000000-0000-4000-8000-000000000088',
    lastActivityAt: 1700000000000,
  }));
  writeFileSync(join(coworkMetaDir, 'local_cowork_1.json'), '{}');

  try {
    const bundle = sampleCrossAgentBundle(cwd);
    const outcome = await claudeDesktopAdapter.write!(bundle, { home, cwd });
    const metaPath = outcome.paths[1]!;
    assert.ok(metaPath.startsWith(existingProfDir));

    const firstRow = JSON.parse(readFileSync(outcome.paths[0]!, 'utf8').split('\n')[0]!) as { entrypoint?: string };
    assert.equal(firstRow.entrypoint, 'claude-desktop-3p');

    const deltaBundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-12-03T02:00:00.000Z',
      root: {
        id: 'kimi-code:delta',
        source: { agent: 'kimi-code', nativeSessionId: 'delta', nativePath: '/tmp/delta' },
        meta: { cwd, updatedAt: '2026-12-03T02:00:10.000Z' },
        events: [
          {
            kind: 'message',
            id: 'd1',
            parentId: null,
            at: '2026-12-03T02:00:05.000Z',
            role: 'user',
            parts: [{ type: 'text', text: '再查一下依赖' }],
          },
          {
            kind: 'message',
            id: 'd2',
            parentId: 'd1',
            at: '2026-12-03T02:00:10.000Z',
            role: 'assistant',
            parts: [{ type: 'text', text: '依赖无冲突。' }],
          },
        ],
        head: 'd2',
        notices: [],
      },
      children: [],
    };

    const appended = await claudeDesktopAdapter.appendDelta!(outcome.paths[0]!, deltaBundle, { home, cwd });
    assert.deepEqual(appended.paths, outcome.paths);
    assert.ok(appended.units > outcome.units);

    const counted = await countClaudeDesktopTarget(appended);
    assert.deepEqual(counted, { exists: true, units: appended.units });

    const verified = await verifyClaudeDesktopSession(outcome.paths[0]!, { home });
    assert.equal(verified.ok, true, JSON.stringify(verified.checks));

    const updatedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as { completedTurns: number; lastActivityAt: number };
    assert.equal(updatedMeta.completedTurns, 2);
    assert.equal(updatedMeta.lastActivityAt, Date.parse('2026-12-03T02:00:10.000Z'));

    // dryRun append 不改盘
    const dryAppend = await appendClaudeDesktopDelta(outcome.paths[0]!, deltaBundle, { home, dryRun: true });
    assert.deepEqual(dryAppend.paths, outcome.paths);
    const countedAfterDry = await countClaudeDesktopTarget(appended);
    assert.equal(countedAfterDry.units, appended.units);

    // Cowork 路径明确拒绝
    await assert.rejects(
      () => claudeDesktopAdapter.appendDelta!(join(coworkMetaDir, 'local_cowork_1.json'), deltaBundle, { home }),
      /Cowork/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
