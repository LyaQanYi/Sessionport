import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readWorkBuddySession } from '../../workbuddy/src/index.ts';
import { writeWorkBuddyFixture } from '../../workbuddy/test/fixtures.ts';
import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';
import {
  QODER_CAPS,
  QODER_CN_CAPS,
  QODER_CN_DEFAULT_MODEL,
  QODER_DEFAULT_MODEL,
  listQoderSessions,
  qoderProjectKey,
  readQoderCnSession,
  readQoderSession,
  verifyQoderRoundTrip,
  verifyQoderSession,
  writeQoderCnSession,
  writeQoderSession,
} from '../src/index.ts';
import { QD_SESSION_ID, writeQoderFixture } from './fixtures.ts';

function makeHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Qoder write: 行序列落盘 -> reader 读回逐事件一致', async () => {
  const fixtureHome = makeHome('sessionport-qd-src-');
  const outHome = makeHome('sessionport-qd-out-');
  try {
    writeQoderFixture(fixtureHome);
    const source = await readQoderSession(QD_SESSION_ID, { home: fixtureHome });
    const sessionId = '66666666-6666-4666-8666-666666666666';
    const result = await writeQoderSession(source, { home: outHome, sessionId });

    assert.equal(result.applied, true);
    assert.equal(result.written.events, source.root.events.length);
    assert.equal(result.path, join(outHome, 'projects', qoderProjectKey(source.root.meta.cwd!), sessionId + '.jsonl'));
    assert.ok(existsSync(result.path));
    assert.equal(result.rows[0]!.type, 'workspace-directories');
    assert.equal(result.rows[1]!.type, 'runtime-config');
    assert.ok(result.rows.some((row) => row.type === 'custom-title'));
    assert.ok(result.rows.some((row) => row.type === 'last-prompt'));
    assert.equal(result.rows.at(-1)!.type, 'active-leaf');
    assert.deepEqual(QODER_CAPS, { agent: 'qoder', reasoning: 'plain', toolResults: 'separate', branching: false, subagents: true, modelPinned: true });

    const readBack = await readQoderSession(sessionId, { home: outHome });
    assert.equal(readBack.root.meta.title, source.root.meta.title);
    assert.equal(readBack.root.meta.cwd, source.root.meta.cwd);
    assert.equal(readBack.root.events.length, source.root.events.length);

    const roundTrip = await verifyQoderRoundTrip(source, result, { home: outHome });
    assert.equal(roundTrip.ok, true, roundTrip.checks.filter((check) => !check.ok).map((check) => check.name + ': ' + check.detail).join('; '));
    assert.deepEqual(roundTrip.expected, roundTrip.actual);

    const verify = await verifyQoderSession(sessionId, { home: outHome });
    assert.equal(verify.ok, true, verify.checks.filter((check) => !check.ok).map((check) => check.name + ': ' + check.detail).join('; '));
  } finally {
    rmSync(fixtureHome, { recursive: true, force: true });
    rmSync(outHome, { recursive: true, force: true });
  }
});

test('Qoder write: dryRun 不落盘；默认拒绝覆盖；overwrite 先备份', async () => {
  const fixtureHome = makeHome('sessionport-qd-src2-');
  const outHome = makeHome('sessionport-qd-out2-');
  try {
    writeQoderFixture(fixtureHome);
    const source = await readQoderSession(QD_SESSION_ID, { home: fixtureHome });
    const sessionId = '77777777-7777-4777-8777-777777777777';
    const dry = await writeQoderSession(source, { home: outHome, sessionId, dryRun: true });
    assert.equal(dry.applied, false);
    assert.equal(dry.dryRun, true);
    assert.ok(dry.rows.length > 0);
    assert.equal(existsSync(dry.path), false);

    const first = await writeQoderSession(source, { home: outHome, sessionId });
    assert.equal(first.applied, true);
    await assert.rejects(() => writeQoderSession(source, { home: outHome, sessionId }), /拒绝覆盖/);

    const second = await writeQoderSession(source, { home: outHome, sessionId, overwrite: true });
    assert.equal(second.applied, true);
    assert.ok(second.backupPath !== undefined);
    assert.ok(existsSync(second.backupPath!));
    assert.ok(second.losses.some((loss) => loss.code === 'qoder.backup'));
  } finally {
    rmSync(fixtureHome, { recursive: true, force: true });
    rmSync(outHome, { recursive: true, force: true });
  }
});

test('端到端: WorkBuddy transcript -> IR -> Qoder transcript -> 读回一致', async () => {
  const wbHome = makeHome('sessionport-w2q-wb-');
  const qdHome = makeHome('sessionport-w2q-qd-');
  try {
    writeWorkBuddyFixture(wbHome, { includeSubagent: true });
    const bundle = await readWorkBuddySession('11111111-1111-4111-8111-111111111111', { home: wbHome });
    const result = await writeQoderSession(bundle, { home: qdHome, sessionId: '88888888-8888-4888-8888-888888888888' });
    assert.equal(result.applied, true);

    const roundTrip = await verifyQoderRoundTrip(bundle, result, { home: qdHome });
    assert.equal(roundTrip.ok, true, roundTrip.checks.filter((check) => !check.ok).map((check) => check.name + ': ' + check.detail).join('; '));
    const user = roundTrip.bundle!.root.events.find((event) => event.kind === 'message' && event.role === 'user');
    assert.ok(user && user.kind === 'message');
    assert.equal((user.parts[0] as { text: string }).text, '你好，帮我看看目录');
    const tool = roundTrip.bundle!.root.events.find((event) => event.kind === 'tool_call');
    assert.ok(tool && tool.kind === 'tool_call');
    assert.equal(tool.name, 'Bash');
    assert.ok(result.losses.some((loss) => loss.code === 'qoder.subagents-dropped'));
    assert.ok(result.losses.some((loss) => loss.code === 'qoder.model-pinned'));
    assert.ok(result.losses.some((loss) => loss.code === 'qoder.cross-agent-import'));
  } finally {
    rmSync(wbHome, { recursive: true, force: true });
    rmSync(qdHome, { recursive: true, force: true });
  }
});

test('Qoder 国际版与 Qoder CN：默认模型分离且支持跨版本往返', async () => {
  const cnHome = makeHome('sessionport-qcn-src-');
  const intlHome = makeHome('sessionport-qintl-out-');
  try {
    writeQoderFixture(cnHome);
    const cnSource = await readQoderCnSession(QD_SESSION_ID, { home: cnHome });
    assert.equal(cnSource.root.source.agent, 'qoder-cn');

    const cnOut = await writeQoderCnSession(cnSource, {
      home: cnHome,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    assert.equal(cnOut.target, 'qoder-cn');
    assert.equal(cnOut.caps.agent, 'qoder-cn');
    assert.deepEqual(QODER_CN_CAPS, { ...QODER_CAPS, agent: 'qoder-cn' });
    assert.equal((cnOut.rows[1] as { model?: string }).model, QODER_CN_DEFAULT_MODEL);

    const intlOut = await writeQoderSession(cnSource, {
      home: intlHome,
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    assert.equal(intlOut.target, 'qoder');
    assert.equal((intlOut.rows[1] as { model?: string }).model, QODER_DEFAULT_MODEL);
    assert.ok(intlOut.losses.some((loss) => loss.code === 'qoder.model-pinned'));
    assert.ok(intlOut.losses.some((loss) => loss.code === 'qoder.cross-agent-import'));

    const roundTrip = await verifyQoderRoundTrip(cnSource, intlOut, { home: intlHome });
    assert.equal(roundTrip.ok, true);
    assert.equal(roundTrip.bundle?.root.source.agent, 'qoder');
  } finally {
    rmSync(cnHome, { recursive: true, force: true });
    rmSync(intlHome, { recursive: true, force: true });
  }
});

const realHome = process.env.SESSIONPORT_QODER_HOME;

test('Qoder list/read: 真实目录（SESSIONPORT_QODER_HOME 门控）', { skip: realHome === undefined }, async () => {
  const sessions = await listQoderSessions({ home: realHome });
  assert.ok(sessions.length > 0);
  const first = sessions[0]!;
  assert.equal(first.agent, 'qoder');
  assert.match(first.sessionId, /^[0-9a-f-]{36}$/);
  const bundle = await readQoderSession(first.sessionId, { home: realHome });
  assert.ok(bundle.root.events.length > 0);
  const report = await verifyQoderSession(first.sessionId, { home: realHome });
  assert.equal(report.ok, true, report.checks.filter((check) => !check.ok).map((check) => check.name + ': ' + check.detail).join('; '));
});

test('Qoder write: 跨源工具归一 Codex exec_command → Bash，normalizeTools:false 保留原名', async () => {
  const outHome = makeHome('sessionport-qd-norm-');
  try {
    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: '2026-01-01T00:00:00.000Z',
      root: {
        id: 'ir_qd_norm',
        source: { agent: 'codex', nativeSessionId: 'codex-src' },
        meta: { cwd: '/tmp/qoder-norm', title: 'qoder norm' },
        events: [
          { kind: 'message', id: 'e1', parentId: null, at: '2026-01-01T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: '列文件' }] },
          { kind: 'tool_call', id: 'e2', parentId: 'e1', at: '2026-01-01T00:00:01.000Z', callId: 'c1', name: 'exec_command', input: { cmd: 'ls' } },
          { kind: 'tool_result', id: 'e3', parentId: 'e2', at: '2026-01-01T00:00:02.000Z', callId: 'c1', content: [{ type: 'text', text: 'a.ts' }] },
        ],
        head: 'e3',
        notices: [],
      },
      children: [],
    };
    const findToolUseName = (rows: typeof norm.rows): string | undefined => {
      for (const row of rows) {
        if (row.type !== 'assistant') continue;
        const msg = row.message as { content?: Array<{ type: string; name?: string }> } | undefined;
        const block = msg?.content?.find((b) => b.type === 'tool_use');
        if (block) return block.name;
      }
      return undefined;
    };

    const norm = await writeQoderSession(bundle, { home: outHome, sessionId: '99999999-9999-4999-8999-999999999999' });
    assert.ok(norm.losses.some((l) => l.code === 'qoder.tool-normalized' && l.count === 1));
    assert.equal(findToolUseName(norm.rows), 'Bash');

    const raw = await writeQoderSession(bundle, {
      home: outHome,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      normalizeTools: false,
    });
    assert.ok(!raw.losses.some((l) => l.code === 'qoder.tool-normalized'));
    assert.equal(findToolUseName(raw.rows), 'exec_command');
  } finally {
    rmSync(outHome, { recursive: true, force: true });
  }
});
