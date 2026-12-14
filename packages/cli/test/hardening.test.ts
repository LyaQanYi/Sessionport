import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { beginBackup, isZipBuffer, parseSessionArchive } from '@sessionport/core';

import { openTargetApp } from '../src/official.ts';

const CLI_DIR = join(import.meta.dirname, '..');
const CLI = join(CLI_DIR, 'src', 'index.ts');
const CLI_PKG = JSON.parse(readFileSync(join(CLI_DIR, 'package.json'), 'utf8')) as { version: string };

function runCli(
  args: string[],
  cwd: string,
  envExtra?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (envExtra) {
      for (const [k, v] of Object.entries(envExtra)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function writeSampleIr(filePath: string, text = '你好，测试一下'): void {
  const bundle = {
    irVersion: '0.1',
    createdAt: '2026-01-01T00:00:00.000Z',
    root: {
      id: 'ir_hardening_test',
      source: { agent: 'dsh', nativeSessionId: 'session-hardening-1' },
      meta: { cwd: '/tmp/sessionport-hardening', title: 'CLI hardening test' },
      events: [
        {
          kind: 'message',
          id: 'e1',
          parentId: null,
          at: '2026-01-01T00:00:00.000Z',
          role: 'user',
          parts: [{ type: 'text', text }],
        },
        {
          kind: 'message',
          id: 'e2',
          parentId: 'e1',
          at: '2026-01-01T00:00:01.000Z',
          role: 'assistant',
          parts: [{ type: 'text', text: '收到：' + text }],
        },
      ],
      head: 'e2',
      notices: [],
    },
    children: [],
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
}

function writeClaudeTranscript(filePath: string, sessionId: string, cwd: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const row1 = JSON.stringify({
    type: 'user',
    uuid: 'u1-h',
    parentUuid: null,
    sessionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd,
    version: '2.1.330',
    gitBranch: 'main',
    isSidechain: false,
    userType: 'external',
    message: { role: 'user', content: [{ type: 'text', text: '测试导入' }] },
  });
  const row2 = JSON.stringify({
    type: 'assistant',
    uuid: 'a1-h',
    parentUuid: 'u1-h',
    sessionId,
    timestamp: '2026-01-01T00:00:01.000Z',
    cwd,
    version: '2.1.330',
    gitBranch: 'main',
    isSidechain: false,
    userType: 'external',
    message: {
      id: 'msg_h_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5',
      content: [{ type: 'text', text: '已收到' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  writeFileSync(filePath, row1 + '\n' + row2 + '\n', 'utf8');
}

function createIsolatedRealCursorEnv(rootDir: string): {
  env: Record<string, string>;
  dbPath: string;
} {
  const fakeHome = join(rootDir, 'home');
  const xdgConfig = join(fakeHome, '.config');
  const appData = join(fakeHome, 'AppData', 'Roaming');
  let userDataDir: string;
  if (process.platform === 'darwin') {
    userDataDir = join(fakeHome, 'Library', 'Application Support', 'Cursor');
  } else if (process.platform === 'win32') {
    userDataDir = join(appData, 'Cursor');
  } else {
    userDataDir = join(xdgConfig, 'Cursor');
  }
  const dbPath = join(userDataDir, 'User', 'globalStorage', 'state.vscdb');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(
    [
      'CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);',
      'CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);',
      'CREATE TABLE IF NOT EXISTS composerHeaders (' +
        'composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, ' +
        'isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER, value TEXT, subagentTypeName TEXT);',
      'CREATE INDEX IF NOT EXISTS idx_composerHeaders_0 ON composerHeaders (workspaceId, isSubagent, isArchived, recency);',
      'CREATE INDEX IF NOT EXISTS idx_composerHeaders_1 ON composerHeaders (recency, composerId);',
    ].join('\n'),
  );
  db.close();
  return {
    env: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgConfig,
      APPDATA: appData,
    },
    dbPath,
  };
}

test('H-19: --version 与 -v 正常输出版本号并退出 0', async () => {
  for (const flag of ['--version', '-v']) {
    const res = await runCli([flag], CLI_DIR);
    assert.equal(res.code, 0, flag + ' stderr: ' + res.stderr);
    assert.equal(res.stdout.trim(), CLI_PKG.version);
    assert.equal(res.stderr.includes('错误:'), false, res.stderr);
  }
});

test('H-19: 所有子命令的 --help 与 -h 正常打印帮助并退出 0（不抛 ERR_PARSE_ARGS_UNKNOWN_OPTION）', async () => {
  const subcommands = [
    'inspect',
    'export',
    'pull',
    'push',
    'sync',
    'merge-back',
    'undo',
    'status',
    'verify',
    'import',
    'list',
    'doctor',
  ];
  for (const sub of subcommands) {
    for (const flag of ['--help', '-h']) {
      const res = await runCli([sub, flag], CLI_DIR);
      assert.equal(res.code, 0, `${sub} ${flag} failed: ${res.stderr}`);
      assert.match(res.stdout, /Sessionport/);
      assert.equal(res.stderr.includes('ERR_PARSE_ARGS_UNKNOWN_OPTION'), false);
    }
  }
});

test('H-19: verify --agent 未知 agent 明确报错且不静默回落 DSH', async () => {
  const res1 = await runCli(['verify', '--agent', 'nonexistent'], CLI_DIR);
  assert.notEqual(res1.code, 0);
  assert.match(res1.stderr, /未知 agent/);
  assert.match(res1.stderr, /claude-code/);
  assert.equal(res1.stderr.includes('dsh 校验需要'), false);

  const res2 = await runCli(['verify', '--agent', 'nonexistent', '--id', 'fake-id'], CLI_DIR);
  assert.notEqual(res2.code, 0);
  assert.match(res2.stderr, /未知 agent/);
  assert.equal(res2.stderr.includes('dsh 校验需要'), false, '不应回落到 dsh 校验路径');
  assert.equal(res2.stderr.includes('DSH'), false, '不应回落到 DSH');
});

test('H-19: sync --to cursor 对真实 Cursor DB 必须传 --confirm-real，不再静默绕过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-cursor-guard-'));
  try {
    const { env, dbPath } = createIsolatedRealCursorEnv(dir);
    const ir = join(dir, 'session.ir.json');
    writeSampleIr(ir, 'cursor safety test');
    const state = join(dir, 'state');

    // 不带 --confirm-real 必须拒绝且不写任何 KV 行
    const blocked = await runCli(['sync', ir, '--to', 'cursor', '--state', state, '--no-version-check'], dir, env);
    assert.notEqual(blocked.code, 0, 'sync --to cursor 不带 --confirm-real 必须失败');
    assert.match(blocked.stderr, /confirmReal|拒绝直接写真实 Cursor 数据库/);

    const dbAfterBlocked = new DatabaseSync(dbPath, { readOnly: true });
    const countBlocked = (dbAfterBlocked.prepare('SELECT COUNT(*) AS c FROM cursorDiskKV').get() as { c: number }).c;
    dbAfterBlocked.close();
    assert.equal(countBlocked, 0, '被拒绝时不应写入任何 Cursor KV 行');

    // 带 --confirm-real 允许写入
    const allowed = await runCli(
      ['sync', ir, '--to', 'cursor', '--state', state, '--confirm-real', '--no-version-check', '--json'],
      dir,
      env,
    );
    assert.equal(allowed.code, 0, allowed.stderr);
    const parsed = JSON.parse(allowed.stdout) as { written: boolean; target: string; targetId: string };
    assert.equal(parsed.written, true);
    assert.equal(parsed.target, 'cursor');
    assert.ok(parsed.targetId.length > 0);

    const dbAfterAllowed = new DatabaseSync(dbPath, { readOnly: true });
    const countAllowed = (dbAfterAllowed.prepare('SELECT COUNT(*) AS c FROM cursorDiskKV').get() as { c: number }).c;
    dbAfterAllowed.close();
    assert.ok(countAllowed > 0, '带 --confirm-real 时应正常写入 Cursor KV');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: inspect --json 输出合法 JSON 结构', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-inspect-json-'));
  try {
    const ir = join(dir, 'sample.ir.json');
    writeSampleIr(ir, 'inspect me');
    const res = await runCli(['inspect', ir, '--json'], dir);
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as {
      irVersion: string;
      sessions: number;
      totalEvents: number;
      root: { id: string; events: number; kinds: Record<string, number> };
      children: unknown[];
    };
    assert.equal(parsed.irVersion, '0.1');
    assert.equal(parsed.sessions, 1);
    assert.equal(parsed.totalEvents, 2);
    assert.equal(parsed.root.id, 'ir_hardening_test');
    assert.equal(parsed.root.events, 2);
    assert.deepEqual(parsed.children, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: sync --json 在 fresh / up-to-date / diverged / --fork 全部输出纯净 JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-sync-json-'));
  try {
    const ir = join(dir, 'session.ir.json');
    writeSampleIr(ir, 'sync json test');
    const home = join(dir, 'cc-home');
    const state = join(dir, 'state');

    const fresh = await runCli(['sync', ir, '--to', 'command-code', '--home', home, '--state', state, '--json'], dir);
    assert.equal(fresh.code, 0, fresh.stderr);
    const freshJson = JSON.parse(fresh.stdout) as { decision: string; written: boolean; targetId: string; paths: string[] };
    assert.equal(freshJson.decision, 'fresh');
    assert.equal(freshJson.written, true);
    assert.ok(freshJson.paths[0]);

    const upToDate = await runCli(['sync', ir, '--to', 'command-code', '--home', home, '--state', state, '--json'], dir);
    assert.equal(upToDate.code, 0, upToDate.stderr);
    const upJson = JSON.parse(upToDate.stdout) as { decision: string; written: boolean };
    assert.equal(upJson.decision, 'up-to-date');
    assert.equal(upJson.written, false);

    // 模拟目标端续写
    const targetPath = freshJson.paths[0]!;
    const rows = readFileSync(targetPath, 'utf8').trim().split('\n');
    const last = JSON.parse(rows[rows.length - 1]!) as { id: string };
    appendFileSync(
      targetPath,
      JSON.stringify({
        type: 'message',
        id: 'sim-json-1',
        parentId: last.id,
        timestamp: '2026-01-02T00:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '目标端新增回复' }], meta: { source: 'model', messageId: 'sim', createdAt: 0 } },
      }) + '\n',
    );

    const diverged = await runCli(['sync', ir, '--to', 'command-code', '--home', home, '--state', state, '--json'], dir);
    assert.equal(diverged.code, 2);
    const divJson = JSON.parse(diverged.stdout) as { decision: string; refused: boolean; targetExtra: number };
    assert.equal(divJson.decision, 'diverged');
    assert.equal(divJson.refused, true);
    assert.ok(divJson.targetExtra > 0);

    const forked = await runCli(['sync', ir, '--to', 'command-code', '--home', home, '--state', state, '--fork', '--json'], dir);
    assert.equal(forked.code, 0, forked.stderr);
    const forkJson = JSON.parse(forked.stdout) as { forked: boolean; written: boolean; targetId: string };
    assert.equal(forkJson.forked, true);
    assert.equal(forkJson.written, true);
    assert.notEqual(forkJson.targetId, freshJson.targetId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: import --json --verify 真正执行校验，import --open --json 不污染 JSON stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-import-json-'));
  try {
    const cwd = join(dir, 'proj');
    mkdirSync(cwd, { recursive: true });
    const srcFile = join(dir, 'claude', 'projects', 'p', '11111111-1111-4111-8111-111111111111.jsonl');
    writeClaudeTranscript(srcFile, '11111111-1111-4111-8111-111111111111', cwd);
    const zcodeHome = join(dir, 'zcode-home');

    // 1. ZCode 数据库存在但尚无匹配任务记录 -> --json --verify 应返回 exit 2 且 JSON 中带 verify.ok === false
    mkdirSync(join(zcodeHome, '.zcode', 'v2'), { recursive: true });
    const dbPath = join(zcodeHome, '.zcode', 'v2', 'tasks-index.sqlite');
    const emptyDb = new DatabaseSync(dbPath);
    emptyDb.exec('create table tasks (task_id text primary key, title text, workspace_path text, migration_source text, updated_at integer)');
    emptyDb.close();

    const miss = await runCli(['import', '--into', 'zcode', 'claude:' + srcFile, '--home', zcodeHome, '--json', '--verify'], dir);
    assert.equal(miss.code, 2, miss.stderr);
    const missJson = JSON.parse(miss.stdout) as { support: { target: string }; verify?: { ok: boolean; matches: unknown[] } };
    assert.equal(missJson.support.target, 'zcode');
    assert.equal(missJson.verify?.ok, false);

    // 2. 写入 ZCode tasks-index.sqlite -> --json --verify 应返回 exit 0 且 verify.ok === true
    const db = new DatabaseSync(dbPath);
    db.prepare('insert into tasks values (?, ?, ?, ?, ?)').run('task_1', '测试导入', cwd, 'claude-code', Date.now());
    db.close();

    const hit = await runCli(['import', '--into', 'zcode', 'claude:' + srcFile, '--home', zcodeHome, '--json', '--verify'], dir);
    assert.equal(hit.code, 0, hit.stderr);
    const hitJson = JSON.parse(hit.stdout) as { verify?: { ok: boolean; matches: Array<{ id: string }> } };
    assert.equal(hitJson.verify?.ok, true);
    assert.equal(hitJson.verify?.matches[0]?.id, 'task_1');

    // 3. --open --json：stdout 必须依然是纯净可解析 JSON，人类提示走 stderr
    const opened = await runCli(['import', '--into', 'zcode', 'claude:' + srcFile, '--home', zcodeHome, '--open', '--json'], dir);
    assert.equal(opened.code, 0, opened.stderr);
    const openJson = JSON.parse(opened.stdout) as { support: { target: string }; opened?: boolean };
    assert.equal(openJson.support.target, 'zcode');
    assert.equal(typeof openJson.opened, 'boolean');
    assert.match(opened.stderr, /open\s+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-19: verify --resume 对不支持冒烟测试的 agent 明确报错且不回落 DSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-verify-resume-'));
  try {
    const ir = join(dir, 'sample.ir.json');
    writeSampleIr(ir, 'antigravity verify');
    const agHome = join(dir, 'ag-home');
    const pushed = await runCli(['push', ir, '--to', 'antigravity', '--home', agHome, '--json', '--no-version-check'], dir);
    assert.equal(pushed.code, 0, pushed.stderr);
    const pushJson = JSON.parse(pushed.stdout) as { handoff?: { mdPath: string } };
    assert.ok(pushJson.handoff?.mdPath);

    const res = await runCli(
      ['verify', '--agent', 'antigravity', '--file', pushJson.handoff!.mdPath, '--home', agHome, '--resume'],
      dir,
    );
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /不支持 --resume/);
    assert.equal(res.stdout.includes('DSH headless resume'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: 单源 export --out single.zip 产出合法 Sessionport .zip 归档而非明文 JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-single-zip-'));
  try {
    const ir = join(dir, 'sample.ir.json');
    writeSampleIr(ir, 'zip single export');
    const zipOut = join(dir, 'exports', 'single.zip');

    const res = await runCli(['export', ir, '--out', zipOut, '--json'], dir);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(existsSync(zipOut), true);
    const meta = JSON.parse(res.stdout) as { format: string; exportedCount: number; events: number };
    assert.equal(meta.format, 'zip');
    assert.equal(meta.exportedCount, 1);
    assert.equal(meta.events, 2);

    const rawBytes = readFileSync(zipOut);
    assert.equal(isZipBuffer(rawBytes), true, 'single.zip 必须是合法 ZIP 文件');
    const parsed = parseSessionArchive(rawBytes);
    assert.equal(parsed.bundles.length, 1);
    assert.equal(parsed.bundles[0]!.bundle.root.events.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: 非法数值参数（NaN / 负数 / 空串 / 非整数）明确拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-num-val-'));
  try {
    const ir = join(dir, 'sample.ir.json');
    writeSampleIr(ir, 'numeric check');

    const badCases: string[][] = [
      ['push', ir, '--to', 'dsh', '--dry-run', '--compact', '--compact-budget-chars', 'NaN'],
      ['push', ir, '--to', 'dsh', '--dry-run', '--compact', '--compact-budget-chars', '-100'],
      ['push', ir, '--to', 'dsh', '--dry-run', '--compact', '--compact-keep-steps', 'NaN'],
      ['push', ir, '--to', 'dsh', '--dry-run', '--compact', '--compact-keep-steps', '-1'],
      ['push', ir, '--to', 'antigravity', '--dry-run', '--max-chars', 'NaN'],
      ['push', ir, '--to', 'antigravity', '--dry-run', '--max-chars', '0'],
      ['list', '--agent', 'kimi-code', '--limit', 'NaN'],
      ['list', '--agent', 'kimi-code', '--limit', '-5'],
      ['list', '--agent', 'kimi-code', '--limit', ''],
      ['undo', '--list', '--limit', 'NaN'],
      ['undo', '--list', '--limit', '0'],
    ];
    for (const args of badCases) {
      const res = await runCli(args, dir);
      assert.notEqual(res.code, 0, '应拒绝非法数值参数: ' + args.join(' '));
      assert.match(res.stderr, /错误:/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-8: Antigravity 非回环 --ls-address 被拒绝，且仅环境变量存在时默认不触发 API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-ag-cli-'));
  try {
    const ir = join(dir, 'sample.ir.json');
    writeSampleIr(ir, 'antigravity safety');
    const agHome = join(dir, 'ag-home');

    const ssrf = await runCli(
      ['push', ir, '--to', 'antigravity', '--home', agHome, '--ls-address', 'http://evil.example.invalid:9999', '--dry-run'],
      dir,
    );
    assert.notEqual(ssrf.code, 0);
    assert.match(ssrf.stderr, /本机回环地址/);

    // 即使存在环境变量，不传 --create-conversation 时 CLI 不应开启 createConversation
    const ambient = await runCli(
      ['push', ir, '--to', 'antigravity', '--home', agHome, '--json', '--no-version-check'],
      dir,
      {
        ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: 'ambient-token',
      },
    );
    assert.equal(ambient.code, 0, ambient.stderr);
    const parsed = JSON.parse(ambient.stdout) as { handoff?: { delivery: string } };
    assert.equal(parsed.handoff?.delivery, 'handoff-file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-9: import() 加载 CLI 模块不会自动执行 main()', async () => {
  const cliUrl = pathToFileURL(CLI).href;
  const script = `import(${JSON.stringify(cliUrl)}).then((mod) => { process.stdout.write(typeof mod.main + '\\n'); });`;
  const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: CLI_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout, 'function\n');
  assert.equal(res.stderr.includes('错误:'), false, res.stderr);
});

test('Low-6: openTargetApp 非阻塞且缺失可执行文件不抛异常', (t) => {
  if (process.platform === 'darwin') {
    t.skip('macOS 下 open -a 行为依赖本机已安装应用');
    return;
  }
  const start = Date.now();
  const opened = openTargetApp('zcode');
  const elapsed = Date.now() - start;
  assert.equal(typeof opened, 'boolean');
  assert.ok(elapsed < 5000, `openTargetApp 不应阻塞，耗时 ${elapsed}ms`);
});

test('批量写入 Devin 后全部登记超时仍返回目标 ID 并保留审计记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-cli-batch-registry-'));
  try {
    const state = join(dir, 'state');
    const source = join(dir, 'archive');
    writeSampleIr(join(source, 'sample.ir.json'));
    const file = join(dir, 'previous.jsonl');
    const previous = beginBackup({
      stateHome: state, action: 'push', sourceKey: 'dsh:previous', target: 'codex',
      targetId: 'previous', plannedPaths: [file], includeRegistry: false,
    });
    writeFileSync(file, '{}\n');
    previous.finalize({ actualPaths: [file] });
    writeFileSync(join(state, '.sessionport.lock'), JSON.stringify({ pid: process.pid, token: 'held' }));
    const result = await runCli(
      ['push', source, '--to', 'devin', '--home', join(dir, 'devin'), '--state', state, '--json'],
      dir,
      { SESSIONPORT_LOCK_TIMEOUT_MS: '60' },
    );
    assert.equal(result.code, 1, result.stderr);
    const { backupId, items, failed, succeeded } = JSON.parse(result.stdout);
    assert.equal(succeeded, 0);
    assert.equal(failed, 1);
    assert.ok(items[0].targetId);
    assert.match(items[0].error, /目标数据库写入已生效.*状态锁超时.*无法通过撤销自动还原.*手动/);
    assert.ok(items[0].error.includes(items[0].targetId));
    const record = JSON.parse(readFileSync(join(state, 'history', backupId, 'manifest.json'), 'utf8'));
    assert.equal(record.batch.items[0].targetId, items[0].targetId);
    assert.ok(record.caveats.includes(items[0].error));
    assert.deepEqual(record.registry.deltas, []);
    const undo = await runCli(['undo', backupId, '--state', state], dir);
    assert.equal(undo.code, 1);
    assert.match(undo.stderr, /仅有审计记录.*无法自动撤销/);
    rmSync(join(state, '.sessionport.lock'));
    const preview = await runCli(['undo', '--dry-run', '--json', '--state', state], dir);
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).opId, previous.id);
    assert.ok(existsSync(file));
    const applied = await runCli(['undo', '--json', '--state', state], dir);
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).opId, previous.id);
    assert.equal(existsSync(file), false);
    const empty = await runCli(['undo', '--state', state], dir);
    assert.match(empty.stderr, /没有可撤销的操作记录/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批量登记和清单均失败时，文本及 JSON 仍能定位已写入数据库的会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionport-cli-batch-manifest-'));
  try {
    const source = join(dir, 'archive');
    const state = join(dir, 'state');
    writeSampleIr(join(source, 'sample.ir.json'));
    mkdirSync(state);
    writeFileSync(join(state, '.sessionport.lock'), JSON.stringify({ pid: process.pid, token: 'held' }));
    // 只在 CLI 子进程中阻止原子替换清单，保留真实的 SQLite 写入和登记超时。
    const fault = join(dir, 'fail-manifest.mjs');
    writeFileSync(fault, `
      import fs from 'node:fs';
      import { basename } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (basename(to) === 'manifest.json') throw new Error('ENOSPC: manifest write failed');
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `);
    for (const json of [true, false]) {
      const home = join(dir, json ? 'json' : 'text');
      const result = await runCli(
        ['push', source, '--to', 'devin', '--home', home, '--state', state, ...(json ? ['--json'] : [])],
        dir,
        { SESSIONPORT_LOCK_TIMEOUT_MS: '60', NODE_OPTIONS: '--import=' + pathToFileURL(fault).href },
      );
      assert.equal(result.code, 1);
      const db = new DatabaseSync(join(home, 'sessions.db'), { readOnly: true });
      try {
        const id = db.prepare('SELECT id FROM sessions').get()?.id;
        assert.ok(typeof id === 'string' && id.length > 0);
        assert.ok(result.stdout.includes(id), result.stdout + result.stderr);
        assert.match(result.stdout, /状态锁超时.*手动/);
        assert.doesNotMatch(result.stdout + result.stderr, /快照目录|一键撤销/);
        if (json) {
          const report = JSON.parse(result.stdout);
          assert.equal(report.items[0].targetId, id);
          assert.equal(report.backupId, undefined);
          assert.match(report.manifestError, /manifest\.json.*ENOSPC/);
        } else {
          assert.match(result.stderr, /manifest\.json.*ENOSPC/);
        }
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
