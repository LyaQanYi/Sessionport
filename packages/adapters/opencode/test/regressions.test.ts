import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  exportToBundle,
  OPENCODE_CAPS,
  opencodeHomeEnv,
  opencodeSpawnTarget,
  writeOpencodeSession,
} from '../src/index.ts';

function makeBundle(events: IrBundle['root']['events'] = []): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    root: {
      id: 'claude-code:oc-reg',
      source: { agent: 'claude-code', nativeSessionId: 'oc-reg' },
      meta: { cwd: '/tmp/oc-reg-proj', title: 'oc regression' },
      events:
        events.length > 0
          ? events
          : [
              { id: 'e1', parentId: null, kind: 'message', at: '2026-01-01T00:00:01.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
              { id: 'e2', parentId: 'e1', kind: 'reasoning', at: '2026-01-01T00:00:02.000Z', reasoning: { kind: 'opaque', payload: 'enc', format: 'sig' } },
            ],
      head: events.length > 0 ? events[events.length - 1]!.id : 'e2',
      notices: [],
    },
    children: [],
  };
}

test('H-1: opencode 写入拒绝路径穿越 sessionId', async () => {
  await assert.rejects(
    () => writeOpencodeSession(makeBundle(), { id: '../../pwned-oc', dryRun: true, apply: false }),
    /不安全的/,
  );
});

test('H-6: opencodeSpawnTarget 在 win32 下解析 .cmd JS 入口避免 cmd.exe，无法解析时拒绝含 shell 元字符的参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-oc-h6-'));
  try {
    // 1. npm/shim .cmd 指向同目录 JS 入口 -> 直接用 node 启动（无 cmd.exe）
    const jsEntry = join(dir, 'cli.mjs');
    const shimCmd = join(dir, 'opencode.cmd');
    writeFileSync(jsEntry, 'console.log("ok");\n', 'utf8');
    writeFileSync(shimCmd, '@echo off\r\n"node" "%~dp0\\cli.mjs" %*\r\n', 'utf8');
    const resolved = opencodeSpawnTarget(shimCmd, ['session', 'export', 'ses_123&calc.exe'], 'win32');
    assert.equal(resolved.command, process.execPath);
    assert.equal(resolved.args[0], jsEntry);
    assert.equal(resolved.args[3], 'ses_123&calc.exe');

    // 2. 无法解析底层的 .cmd 且参数含 shell 元字符 -> 直接抛错拒绝
    const opaqueCmd = join(dir, 'opaque.cmd');
    writeFileSync(opaqueCmd, '@echo off\r\necho hello\r\n', 'utf8');
    assert.throws(
      () => opencodeSpawnTarget(opaqueCmd, ['session', 'export', 'ses_1&calc'], 'win32'),
      /拒绝通过 Windows \.cmd\/\.bat/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-16 & M-6: import 失败抛错、dryRun 不泄漏临时目录、--home 语义一致、OPENCODE_CAPS 准确且 reasoning 不虚增', async () => {
  assert.equal(OPENCODE_CAPS.branching, false);
  assert.equal(OPENCODE_CAPS.subagents, false);

  const dir = mkdtempSync(join(tmpdir(), 'sessionport-oc-h16-'));
  try {
    // 1. dryRun: true 不落盘也不泄漏临时 jsonPath
    const dry = await writeOpencodeSession(makeBundle(), { cwd: dir, dryRun: true, apply: true, format: 'v2' });
    assert.equal(dry.jsonPath, undefined);
    assert.deepEqual(dry.paths, []);
    assert.equal(dry.written.reasoning, 0);

    // 2. --home 路径语义统一指向 <home>/opencode.db
    const envPlain = opencodeHomeEnv(dir);
    assert.equal(envPlain.OPENCODE_DB, join(dir, 'opencode.db'));
    assert.equal(envPlain.OPENCODE_DATA_DIR, dir);

    const xdgOpencodeDir = join(dir, 'opencode');
    const envXdg = opencodeHomeEnv(xdgOpencodeDir);
    assert.equal(envXdg.OPENCODE_DB, join(xdgOpencodeDir, 'opencode.db'));
    assert.equal(envXdg.XDG_DATA_HOME, dir);

    // 3. opencode import 失败时必须显式抛错，不能静默返回成功
    const failBin = join(dir, 'fail-opencode');
    if (process.platform !== 'win32') {
      writeFileSync(failBin, '#!/bin/sh\necho "import exploded" >&2\nexit 1\n', 'utf8');
      chmodSync(failBin, 0o755);
      await assert.rejects(
        () => writeOpencodeSession(makeBundle(), { cwd: dir, binary: failBin, format: 'v2' }),
        /opencode import 失败/,
      );
    }

    // 4. H-11: v1 user 消息里非 text parts 必须记录显式 notice
    const v1WithFile = exportToBundle({
      info: { id: 'ses_v1user0000000000000001', directory: dir, time: { created: 1700000000000 } },
      messages: [
        {
          info: { id: 'msg_1', sessionID: 'ses_v1user0000000000000001', role: 'user', time: { created: 1700000000000 } },
          parts: [
            { type: 'text', text: 'check attachment', id: 'prt_1' },
            { type: 'file', url: 'file:///tmp/a.png', id: 'prt_2' },
            { type: 'custom-widget', id: 'prt_3' },
          ],
        },
      ],
    });
    assert.ok(v1WithFile.root.notices.some((n) => n.code === 'opencode.file-parts-skipped'));
    assert.ok(v1WithFile.root.notices.some((n) => n.code === 'opencode.unknown-part'));
    void existsSync;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
