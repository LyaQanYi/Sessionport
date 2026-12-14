import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { IR_VERSION } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import {
  exportToBundle,
  listOpencodeSessions,
  OPENCODE_CAPS,
  opencodeHomeEnv,
  opencodeSpawnTarget,
  resolveOpencodeHomePaths,
  resumeSmokeOpencode,
  verifyOpencodeSession,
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

test('P2-6: verifyOpencodeSession 与 resumeSmokeOpencode 通过 home 选项传递一致的 OPENCODE_DB/OPENCODE_DATA_DIR', async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-oc-p2-6-'));
  try {
    const customHome = join(dir, 'custom-foo');
    const seenEnvLog = join(dir, 'seen-env.jsonl');
    const mockBin = join(dir, 'mock-opencode');
    const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.2.0"
  exit 0
fi
printf '{"cmd":"%s","db":"%s","data":"%s"}\\n' "$1" "$OPENCODE_DB" "$OPENCODE_DATA_DIR" >> "${seenEnvLog}"
if [ "$1" = "session" ] && [ "$2" = "export" ]; then
  cat <<'JSON'
{"info":{"id":"ses_p26test0000000000000001","title":"P2-6","location":{"directory":"/tmp/proj"},"time":{"created":1700000000000,"updated":1700000001000}},"messages":[{"id":"msg_1","type":"user","text":"hi","time":{"created":1700000000000}},{"id":"msg_2","type":"assistant","content":[{"type":"text","text":"hello"}],"time":{"created":1700000001000}}]}
JSON
  exit 0
fi
if [ "$1" = "run" ]; then
  echo "RESUME_OK"
  exit 0
fi
exit 1
`;
    writeFileSync(mockBin, script, 'utf8');
    chmodSync(mockBin, 0o755);

    const verified = await verifyOpencodeSession({
      sessionId: 'ses_p26test0000000000000001',
      home: customHome,
      binary: mockBin,
    });
    assert.equal(verified.ok, true, JSON.stringify(verified.checks));

    const smoke = await resumeSmokeOpencode({
      sessionId: 'ses_p26test0000000000000001',
      home: customHome,
      binary: mockBin,
    });
    assert.equal(smoke.ok, true, smoke.stderr);

    const entries = readFileSync(seenEnvLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { cmd: string; db: string; data: string });
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.equal(entry.db, join(customHome, 'opencode.db'));
      assert.equal(entry.data, customHome);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-4: 仅存在嵌套 <home>/opencode/opencode.db 时 list、opencodeHomeEnv 与 verify 解析同一库路径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-oc-p2-4-'));
  try {
    const nestedDir = join(dir, 'opencode');
    mkdirSync(nestedDir, { recursive: true });
    const nestedDb = join(nestedDir, 'opencode.db');
    const db = new DatabaseSync(nestedDb);
    try {
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          title TEXT,
          directory TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          parent_id TEXT,
          time_archived INTEGER
        );
      `);
      db.prepare(
        'INSERT INTO session_v2 (id, title, directory, time_created, time_updated, parent_id, time_archived) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
      ).run('ses_nested000000000000000001', 'Nested DB Session', '/tmp/proj', 1700000000000, 1700000001000);
    } finally {
      db.close();
    }

    const listed = await listOpencodeSessions({ home: dir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.sessionId, 'ses_nested000000000000000001');

    const paths = resolveOpencodeHomePaths(dir);
    assert.equal(paths.dbPath, nestedDb);
    assert.equal(paths.dataDir, nestedDir);
    assert.equal(paths.xdgDataHome, dir);

    const env = opencodeHomeEnv(dir);
    assert.equal(env.OPENCODE_DB, nestedDb);
    assert.equal(env.OPENCODE_DATA_DIR, nestedDir);
    assert.equal(env.XDG_DATA_HOME, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-5: Windows .cmd 指向无扩展名 Node 入口可解析并用 shell:false 实际启动，无法解析的包装脚本明确报错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-oc-p2-5-'));
  try {
    // 1. 构造类似 npm 全局安装的 opencode.cmd，指向无扩展名入口 %dp0%\node_modules\opencode-ai\bin\opencode
    const binDir = join(dir, 'node_modules', 'opencode-ai', 'bin');
    mkdirSync(binDir, { recursive: true });
    const extensionlessEntry = join(binDir, 'opencode');
    writeFileSync(
      extensionlessEntry,
      '#!/usr/bin/env node\nprocess.stdout.write("OPENCODE_SHIM_OK:" + process.argv.slice(2).join(","));\n',
      'utf8',
    );
    const npmCmd = join(dir, 'opencode.cmd');
    writeFileSync(
      npmCmd,
      [
        '@ECHO off',
        'SET dp0=%~dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*',
      ].join('\r\n') + '\r\n',
      'utf8',
    );

    const invocation = opencodeSpawnTarget(npmCmd, ['session', 'list', '--format', 'json'], 'win32');
    assert.equal(invocation.args[0], extensionlessEntry);
    assert.deepEqual(invocation.args.slice(1), ['session', 'list', '--format', 'json']);

    // 在当前平台直接以 shell:false 实际启动验证可执行（在 Windows CI 上即验证 Node 24 下不会报 EINVAL）
    const run = spawnSync(invocation.command, invocation.args, {
      shell: false,
      encoding: 'utf8',
      env: { ...process.env, ...invocation.envPatch },
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, 'OPENCODE_SHIM_OK:session,list,--format,json');

    // 2. 无法解析底层入口的 .cmd（即便普通参数不含 shell 元字符）也必须明确抛错，不原样返回 .cmd
    const opaqueCmd = join(dir, 'unknown.cmd');
    writeFileSync(opaqueCmd, '@echo off\r\necho plain batch wrapper\r\n', 'utf8');
    assert.throws(
      () => opencodeSpawnTarget(opaqueCmd, ['--version'], 'win32'),
      /无法解析 Windows \.cmd\/\.bat 包装脚本/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


