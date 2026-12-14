import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle, IrChildSession, IrEvent, IrEventDraft } from '@sessionport/core';

import {
  findWorkBuddySessionFile,
  workBuddyLinesToSession,
  workBuddyProjectKey,
  workBuddySessionFile,
  writeWorkBuddySession,
} from '../src/index.ts';

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((ev, i) => ({
    ...ev,
    parentId: i === 0 ? null : events[i - 1]!.id,
  })) as IrEvent[];
}

function makeBundle(events: IrEvent[], cwd: string, children: IrChildSession[] = []): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-10-20T00:00:00.000Z',
    root: {
      id: 'claude-code:wb-h',
      source: { agent: 'claude-code', nativeSessionId: 'wb-h' },
      meta: { cwd, title: 'WorkBuddy Hardening', model: 'claude-sonnet-4' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children,
  };
}

test('H-1: workBuddySessionFile / writeWorkBuddySession 拒绝路径穿越；findWorkBuddySessionFile 保留合法 projectKey/id 且拒绝穿越', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-wb-h1-'));
  try {
    const cwd = join(dir, 'repo');
    mkdirSync(cwd, { recursive: true });
    assert.throws(() => workBuddySessionFile(dir, cwd, '../pwned'), /不安全的 sessionId/);
    assert.throws(() => workBuddySessionFile(dir, cwd, 'a/b'), /不安全的 sessionId/);

    const events = chain([
      { kind: 'message', id: 'e1', at: '2026-10-20T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ]);
    await assert.rejects(
      () => writeWorkBuddySession(makeBundle(events, cwd), { home: dir, cwd, sessionId: '../../pwned' }),
      /不安全的 sessionId/,
    );

    const written = await writeWorkBuddySession(makeBundle(events, cwd), {
      home: dir,
      cwd,
      sessionId: 'safe-wb-1',
    });
    const projectKey = workBuddyProjectKey(cwd);
    assert.equal(findWorkBuddySessionFile(dir, projectKey + '/safe-wb-1'), written.filePath);

    writeFileSync(join(dir, 'secret.jsonl'), '{"type":"session-meta"}\n', 'utf8');
    assert.equal(findWorkBuddySessionFile(dir, '../../secret'), undefined);
    assert.equal(findWorkBuddySessionFile(dir, '../secret'), undefined);
    assert.equal(findWorkBuddySessionFile(dir, projectKey + '/..'), undefined);
    assert.equal(findWorkBuddySessionFile(dir, '../' + projectKey), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-11 + M-6 + Low-5: 读写显式记录非文本/图片丢弃、丢弃密文 reasoning 不计入 written.reasoning、子代理同名去重且 losses 排序', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-wb-h11-'));
  try {
    // Read side H-11: user & assistant non-text blocks
    const { session } = workBuddyLinesToSession([
      {
        type: 'message',
        role: 'user',
        timestamp: 1000,
        content: [
          { type: 'input_text', text: 'hello' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        timestamp: 2000,
        content: [
          { type: 'output_text', text: 'world' },
          { type: 'output_audio', data: '...' },
        ],
      },
    ]);
    assert.ok(session.notices.some((n) => n.code === 'workbuddy.non-text-block-dropped' && n.message.includes('input_image')));
    assert.ok(session.notices.some((n) => n.code === 'workbuddy.non-text-block-dropped' && n.message.includes('output_audio')));

    // Write side H-11 + M-6 + Low-5 (image loss, opaque reasoning count, subagent collision dedupe, sorted losses)
    const cwd = join(dir, 'repo');
    mkdirSync(cwd, { recursive: true });
    const events = chain([
      {
        kind: 'message',
        id: 'e1',
        at: '2026-10-20T00:00:00.000Z',
        role: 'user',
        parts: [
          { type: 'text', text: 'look' },
          { type: 'image', ref: 'pic.png' },
        ],
      },
      {
        kind: 'reasoning',
        id: 'e2',
        at: '2026-10-20T00:00:01.000Z',
        reasoning: { kind: 'opaque', payload: 'enc', format: 'anthropic' },
      },
      { kind: 'message', id: 'e3', at: '2026-10-20T00:00:02.000Z', role: 'assistant', parts: [{ type: 'text', text: 'done' }] },
    ]);
    const makeChild = (nativeId: string, reply: string): IrChildSession => {
      const ce = chain([
        { kind: 'message', id: 'c1', at: '2026-10-20T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'sub ' + reply }] },
        { kind: 'message', id: 'c2', at: '2026-10-20T00:00:01.500Z', role: 'assistant', parts: [{ type: 'text', text: reply }] },
      ]);
      return {
        session: {
          id: 'child:' + nativeId,
          source: { agent: 'claude-code', nativeSessionId: nativeId },
          meta: { cwd, title: reply },
          events: ce,
          head: 'c2',
          notices: [],
        },
        parentSessionId: 'claude-code:wb-h',
        label: 'worker',
      };
    };

    const res = await writeWorkBuddySession(
      makeBundle(events, cwd, [makeChild('foo/bar', 'first'), makeChild('foo:bar', 'second')]),
      { home: dir, cwd, sessionId: 'wb-dedupe-1', includeChildren: true },
    );

    assert.equal(res.written.reasoning, 0, '丢弃密文 reasoning 不应计入 written.reasoning');
    assert.ok(res.losses.some((l) => l.code === 'workbuddy.image-dropped' && l.severity === 'warning'));
    // losses 应排序（warning 在 info 前）
    const firstInfoIdx = res.losses.findIndex((l) => l.severity === 'info');
    const lastWarnIdx = res.losses.reduce((acc, l, idx) => (l.severity === 'warning' ? idx : acc), -1);
    if (firstInfoIdx !== -1 && lastWarnIdx !== -1) {
      assert.ok(lastWarnIdx < firstInfoIdx, 'losses 应按 severity 降序排序');
    }

    assert.equal(res.children.length, 2);
    assert.notEqual(res.children[0]!.agentId, res.children[1]!.agentId, '清洗冲突的子代理名必须去重');
    assert.notEqual(res.children[0]!.filePath, res.children[1]!.filePath);
    assert.equal(existsSync(res.children[0]!.filePath), true);
    assert.equal(existsSync(res.children[1]!.filePath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
