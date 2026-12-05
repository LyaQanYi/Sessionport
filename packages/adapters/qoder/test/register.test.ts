import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  QODER_CN_DEFAULT_MODEL,
  QODER_DEFAULT_MODEL,
  projectQoderRowsToDesktopMessages,
  qoderDesktopDataDirName,
  qoderDesktopDbPath,
  qoderDesktopUserDataDir,
  qoderLocalExecutionTarget,
  readQoderDesktopRegistration,
  readQoderSession,
  registerQoderCnSession,
  registerQoderSession,
  verifyQoderSession,
  writeQoderCnSession,
  writeQoderSession,
} from '../src/index.ts';
import { QD_SESSION_ID, writeQoderFixture } from './fixtures.ts';

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createRealisticQoderDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_source TEXT NOT NULL,
        root_paths_json TEXT NOT NULL,
        product_mode TEXT NOT NULL DEFAULT 'coding' CHECK (product_mode IN ('coding', 'general')),
        extra_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER
      );

      CREATE TABLE chat_sessions (
        session_id TEXT PRIMARY KEY,
        sidebar_custom_order INTEGER,
        origin_session_id TEXT,
        session_kind TEXT NOT NULL DEFAULT 'standard' CHECK (session_kind IN (
          'standard', 'sideChat', 'automationExecution'
        )),
        owner_session_id TEXT,
        side_chat_label_ordinal INTEGER,
        side_chat_lifecycle_state TEXT,
        side_chat_cleanup_state TEXT,
        side_chat_last_activity_at TIMESTAMP,
        side_chat_expires_at TIMESTAMP,
        side_chat_expired_at TIMESTAMP,
        side_chat_closed_at TIMESTAMP,
        side_chat_close_reason TEXT,
        side_chat_cleanup_failure_code TEXT,
        conversation_mode TEXT NOT NULL DEFAULT 'normal' CHECK (conversation_mode IN ('normal', 'voice')),
        product_mode TEXT NOT NULL DEFAULT 'coding' CHECK (product_mode IN ('coding', 'general')),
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
        message_envelope_version INTEGER,
        initiator_peer_device_id TEXT,
        system_prompt TEXT,
        remote_execution_host_kind TEXT CHECK (remote_execution_host_kind IN ('ssh', 'wsl', 'peer'))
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
        message_stream TEXT,
        voice_session_id TEXT,
        subtype TEXT,
        runtime_input_state TEXT,
        fork_availability TEXT,
        turn_started_at INTEGER,
        is_compaction_boundary INTEGER,
        has_visible_content INTEGER,
        payload_bytes INTEGER,
        payload_hash TEXT,
        payload_schema_version INTEGER,
        feedback_revision INTEGER NOT NULL DEFAULT 0,
        turn_credits REAL,
        turn_credits_request_set_id TEXT,
        turn_total_tokens INTEGER,
        PRIMARY KEY (session_id, message_id),
        FOREIGN KEY (session_id) REFERENCES chat_sessions(session_id) ON DELETE CASCADE
      );

      CREATE TABLE chat_session_history_revisions (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL DEFAULT 0,
        feedback_revision INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE chat_session_history_calibration (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        checkpoint_json TEXT NOT NULL
      );

      CREATE TABLE chat_session_search_index_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        usable INTEGER NOT NULL DEFAULT 1 CHECK (usable IN (0, 1)),
        pending_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
        backfill_cursor INTEGER NOT NULL DEFAULT 0,
        backfill_through INTEGER NOT NULL DEFAULT 0,
        catalog_revision INTEGER NOT NULL DEFAULT 0
      );

      INSERT INTO chat_session_search_index_state(singleton) VALUES (1);

      CREATE TABLE chat_session_search_pending (
        row_id INTEGER PRIMARY KEY
      );

      CREATE TABLE chat_session_search_segments (
        row_id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        position INTEGER NOT NULL,
        segment_id TEXT NOT NULL,
        text TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        UNIQUE (session_id, segment_id),
        FOREIGN KEY (session_id, message_id)
          REFERENCES chat_session_messages(session_id, message_id)
          ON DELETE CASCADE
      );

      CREATE TRIGGER chat_session_search_catalog_insert AFTER INSERT ON chat_sessions BEGIN
        UPDATE chat_session_search_index_state SET catalog_revision = catalog_revision + 1 WHERE singleton = 1;
      END;

      CREATE TRIGGER chat_session_search_catalog_update AFTER UPDATE ON chat_sessions BEGIN
        UPDATE chat_session_search_index_state SET catalog_revision = catalog_revision + 1 WHERE singleton = 1;
      END;

      CREATE TRIGGER chat_session_history_insert
      AFTER INSERT ON chat_session_messages BEGIN
        INSERT INTO chat_session_history_revisions(session_id, revision)
          SELECT NEW.session_id, 1 WHERE EXISTS (SELECT 1 FROM chat_sessions WHERE session_id = NEW.session_id)
          ON CONFLICT(session_id) DO UPDATE SET revision = revision + 1;
      END;

      CREATE TRIGGER chat_session_history_delete
      AFTER DELETE ON chat_session_messages BEGIN
        INSERT INTO chat_session_history_revisions(session_id, revision)
          SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM chat_sessions WHERE session_id = OLD.session_id)
          ON CONFLICT(session_id) DO UPDATE SET revision = revision + 1;
      END;

      CREATE TRIGGER chat_session_search_pending_insert AFTER INSERT ON chat_session_search_pending BEGIN
        UPDATE chat_session_search_index_state SET pending_count = pending_count + 1 WHERE singleton = 1;
      END;

      CREATE TRIGGER chat_session_search_segments_insert AFTER INSERT ON chat_session_search_segments BEGIN
        INSERT OR IGNORE INTO chat_session_search_pending(row_id)
          SELECT new.row_id WHERE (SELECT usable FROM chat_session_search_index_state WHERE singleton = 1) = 1;
      END;

      CREATE TRIGGER chat_sessions_remote_execution_host_insert
      AFTER INSERT ON chat_sessions
      WHEN NEW.remote_execution_host_kind IS NULL AND CASE WHEN json_valid(NEW.execution_target_json)
        THEN json_extract(NEW.execution_target_json, '$.host.kind') IN ('ssh', 'wsl', 'peer')
      END
      BEGIN
        UPDATE chat_sessions SET remote_execution_host_kind = json_extract(NEW.execution_target_json, '$.host.kind')
        WHERE session_id = NEW.session_id;
      END;
    `);
  } finally {
    db.close();
  }
}

test('qoderDesktopUserDataDir：跨平台默认路径、环境变量、显式覆盖与 macOS product.json 回退', () => {
  assert.equal(qoderDesktopDataDirName('qoder'), 'com.qoder.app.stable');
  assert.equal(qoderDesktopDataDirName('qoder-cn'), 'com.qodercn.app.stable');

  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder', {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: () => false,
    }),
    join('/Users/alice', 'Library', 'Application Support', 'com.qoder.app.stable'),
  );
  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder-cn', {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: () => false,
    }),
    join('/Users/alice', 'Library', 'Application Support', 'com.qodercn.app.stable'),
  );

  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder', {
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      exists: () => false,
    }),
    join('C:\\Users\\alice\\AppData\\Roaming', 'com.qoder.app.stable'),
  );
  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder-cn', {
      env: { XDG_CONFIG_HOME: '/home/alice/.xdg' },
      platform: 'linux',
      homeDir: '/home/alice',
      exists: () => false,
    }),
    join('/home/alice/.xdg', 'com.qodercn.app.stable'),
  );

  // 显式参数优先于环境变量
  assert.equal(
    qoderDesktopUserDataDir('/tmp/explicit-qoder', 'qoder', {
      env: { SESSIONPORT_QODER_USER_DATA_DIR: '/tmp/env-qoder' },
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: () => false,
    }),
    resolve('/tmp/explicit-qoder'),
  );

  // 环境变量生效
  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder-cn', {
      env: { QODERCN_USER_DATA_DIR: '~/custom-qodercn-data' },
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: () => false,
    }),
    resolve(join('/Users/alice', 'custom-qodercn-data')),
  );

  // macOS default dir 没有 main.sqlite 时回退 product.json 声明的 dataDirectoryName
  const appSupport = join('/Users/alice', 'Library', 'Application Support');
  const productJson = join('/Applications', 'Qoder CN.app', 'Contents', 'Resources', 'product.json');
  const customDb = join(appSupport, 'com.qodercn.custom', 'main.sqlite');
  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder-cn', {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: (p) => p === productJson || p === customDb,
      readFile: () => JSON.stringify({ productId: 'qoder-cn', dataDirectoryName: 'com.qodercn.custom' }),
    }),
    join(appSupport, 'com.qodercn.custom'),
  );

  // product.json 路径穿越或 productId 不匹配时不采纳
  assert.equal(
    qoderDesktopUserDataDir(undefined, 'qoder-cn', {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: () => true,
      readFile: () => JSON.stringify({ productId: 'qoder-cn', dataDirectoryName: '../escape' }),
    }),
    join(appSupport, 'com.qodercn.app.stable'),
  );
});

test('qoderLocalExecutionTarget：精确匹配 local workspace sha256 格式', () => {
  const cwd = '/tmp/workspace-example';
  const target = qoderLocalExecutionTarget(cwd);
  const expectedId = 'ws_' + createHash('sha256').update('local\0' + cwd).digest('hex');
  assert.deepEqual(target, {
    mode: 'local',
    host: { id: 'local', kind: 'local', label: 'Local' },
    workspace: { id: expectedId, path: cwd },
  });
});

test('registerQoderSession：新建/复用 workspace、触发搜索索引、重注册更新并清理旧消息缓存', () => {
  const dir = makeDir('sessionport-qd-reg-');
  const userDataDir = join(dir, 'qoder-user-data');
  mkdirSync(userDataDir, { recursive: true });
  const dbPath = join(userDataDir, 'main.sqlite');
  createRealisticQoderDb(dbPath);

  const sessionA = '11111111-1111-4111-8111-111111111111';
  const sessionB = '22222222-2222-4222-8222-222222222222';
  const sessionC = '33333333-3333-4333-8333-333333333333';
  const cwdA = '/tmp/project-alpha';
  const cwdB = '/tmp/project-beta';

  try {
    // 1. 新建 workspace 与 session
    const r1 = registerQoderSession(
      {
        sessionId: sessionA,
        title: 'First Desktop Import',
        cwd: cwdA,
        model: QODER_DEFAULT_MODEL,
        createdAt: 1700000000000,
        updatedAt: 1700000005000,
      },
      { userDataDir },
    );
    assert.equal(r1.registered, true);
    assert.equal(r1.workspaceOutcome, 'created');
    assert.equal(r1.sessionOutcome, 'inserted');
    assert.ok(r1.workspaceId);

    const db = new DatabaseSync(dbPath);
    const wsRow = db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(r1.workspaceId!) as Record<string, unknown>;
    assert.equal(wsRow.name, 'project-alpha');
    assert.equal(wsRow.workspace_source, 'local');
    assert.equal(wsRow.root_paths_json, JSON.stringify([cwdA]));
    assert.equal(wsRow.product_mode, 'coding');
    assert.equal(wsRow.archived, 0);

    const sRow = db.prepare('SELECT * FROM chat_sessions WHERE session_id = ?').get(sessionA) as Record<string, unknown>;
    assert.equal(sRow.title, 'First Desktop Import');
    assert.equal(sRow.cwd, cwdA);
    assert.equal(sRow.workspace_id, r1.workspaceId);
    assert.equal(sRow.model, QODER_DEFAULT_MODEL);
    assert.equal(sRow.permission_mode, 'auto');
    assert.equal(sRow.execution_kind, 'local');
    assert.equal(sRow.additional_direcotries, '{}');
    assert.equal(sRow.archived, 0);
    assert.equal(sRow.deleted_at, null);
    assert.deepEqual(JSON.parse(String(sRow.execution_target_json)), qoderLocalExecutionTarget(cwdA));
    const extra = JSON.parse(String(sRow.extra_json)) as Record<string, unknown>;
    assert.equal(extra.source, 'workspace');
    assert.equal(extra.cliSessionReady, true);
    assert.equal(extra.titleSource, 'custom');
    assert.equal('importedFrom' in extra, false);

    const idxState = db.prepare('SELECT catalog_revision FROM chat_session_search_index_state WHERE singleton = 1').get() as { catalog_revision: number };
    assert.equal(idxState.catalog_revision, 1);

    // 2. 插入旧消息与 calibration，重注册同 sessionId（overwrite）应更新 session 并清理旧消息缓存
    db.prepare(
      "INSERT INTO chat_session_messages (session_id, message_id, turn_id, sequence, payload_json, source, created_at, updated_at) VALUES (?, 'm1', 't1', 1, '{}', 'cli-import', 1, 1)",
    ).run(sessionA);
    db.prepare(
      "INSERT INTO chat_session_history_calibration (session_id, checkpoint_json) VALUES (?, '{}')",
    ).run(sessionA);
    db.prepare('UPDATE chat_sessions SET archived = 1 WHERE session_id = ?').run(sessionA);
    db.close();

    const r2 = registerQoderSession(
      {
        sessionId: sessionA,
        title: 'Updated Import Title',
        cwd: cwdA,
        updatedAt: 1700000010000,
        overwrite: true,
      },
      { userDataDir },
    );
    assert.equal(r2.registered, true);
    assert.equal(r2.workspaceId, r1.workspaceId);
    assert.equal(r2.workspaceOutcome, 'reused');
    assert.equal(r2.sessionOutcome, 'updated');
    assert.equal(r2.clearedMessages, 1);

    const db2 = new DatabaseSync(dbPath);
    const updatedRow = db2.prepare('SELECT * FROM chat_sessions WHERE session_id = ?').get(sessionA) as Record<string, unknown>;
    assert.equal(updatedRow.title, 'Updated Import Title');
    assert.equal(updatedRow.created_at, 1700000000000);
    assert.equal(updatedRow.updated_at, 1700000010000);
    assert.equal(updatedRow.archived, 0);
    const msgCount = (db2.prepare('SELECT COUNT(*) as c FROM chat_session_messages WHERE session_id = ?').get(sessionA) as { c: number }).c;
    const calCount = (db2.prepare('SELECT COUNT(*) as c FROM chat_session_history_calibration WHERE session_id = ?').get(sessionA) as { c: number }).c;
    const revRow = db2.prepare('SELECT revision FROM chat_session_history_revisions WHERE session_id = ?').get(sessionA) as { revision: number };
    assert.equal(msgCount, 0);
    assert.equal(calCount, 0);
    assert.ok(revRow.revision >= 1);

    // 3. 复用 primary-root workspace、忽略 archived / deleted / non-local workspace、不改写被复用 workspace
    const wsMultiId = 'aaaaaaaa-0000-4000-8000-000000000001';
    const wsArchivedId = 'aaaaaaaa-0000-4000-8000-000000000002';
    const wsRemoteId = 'aaaaaaaa-0000-4000-8000-000000000003';
    db2.prepare(
      "INSERT INTO workspaces (workspace_id, name, workspace_source, root_paths_json, extra_json, created_at, updated_at, archived, deleted_at) VALUES (?, 'archived-ws', 'local', ?, '{}', 100, 100, 1, NULL)",
    ).run(wsArchivedId, JSON.stringify([cwdB]));
    db2.prepare(
      "INSERT INTO workspaces (workspace_id, name, workspace_source, root_paths_json, extra_json, created_at, updated_at, archived, deleted_at) VALUES (?, 'remote-ws', 'ssh:dev', ?, '{}', 100, 100, 0, NULL)",
    ).run(wsRemoteId, JSON.stringify([cwdB]));
    db2.prepare(
      "INSERT INTO workspaces (workspace_id, name, workspace_source, root_paths_json, extra_json, created_at, updated_at, archived, deleted_at) VALUES (?, 'custom-beta', 'local', ?, '{\"custom\":true}', 100, 200, 0, NULL)",
    ).run(wsMultiId, JSON.stringify([cwdB, '/tmp/extra-dir']));
    db2.close();

    const r3 = registerQoderSession(
      {
        sessionId: sessionB,
        title: 'Beta Primary Match',
        cwd: cwdB + '/',
      },
      { userDataDir },
    );
    assert.equal(r3.workspaceId, wsMultiId);
    assert.equal(r3.workspaceOutcome, 'reused');

    const db3 = new DatabaseSync(dbPath, { readOnly: true });
    const wsBeta = db3.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(wsMultiId) as Record<string, unknown>;
    assert.equal(wsBeta.name, 'custom-beta');
    assert.equal(wsBeta.updated_at, 200);
    assert.equal(wsBeta.extra_json, '{"custom":true}');
    db3.close();

    // 4. readQoderDesktopRegistration 校验逻辑
    const inspectOk = readQoderDesktopRegistration(sessionA, { userDataDir });
    assert.equal(inspectOk.dbExists, true);
    assert.equal(inspectOk.registered, true);
    assert.equal(inspectOk.valid, true);
    assert.equal(inspectOk.workspaceId, r1.workspaceId);

    const inspectMissing = readQoderDesktopRegistration(sessionC, { userDataDir });
    assert.equal(inspectMissing.dbExists, true);
    assert.equal(inspectMissing.registered, false);

    // 破坏 execution_target_json，校验应检出
    const dbCorrupt = new DatabaseSync(dbPath);
    dbCorrupt.prepare("UPDATE chat_sessions SET execution_target_json = '{}' WHERE session_id = ?").run(sessionB);
    dbCorrupt.close();
    const inspectInvalid = readQoderDesktopRegistration(sessionB, { userDataDir });
    assert.equal(inspectInvalid.registered, true);
    assert.equal(inspectInvalid.valid, false);
    assert.match(inspectInvalid.issue ?? '', /workspace\.path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registerQoderSession：缺库、缺表或极简旧 schema 下的降级与兼容', () => {
  const dir = makeDir('sessionport-qd-compat-');
  try {
    const missingUserData = join(dir, 'missing');
    const missingRes = registerQoderSession(
      { sessionId: QD_SESSION_ID, title: 'Missing', cwd: '/tmp/p' },
      { userDataDir: missingUserData },
    );
    assert.equal(missingRes.registered, false);
    assert.equal(missingRes.dbPath, qoderDesktopDbPath(missingUserData, 'qoder'));

    const noTableUserData = join(dir, 'notable');
    mkdirSync(noTableUserData, { recursive: true });
    const emptyDb = new DatabaseSync(join(noTableUserData, 'main.sqlite'));
    emptyDb.exec('CREATE TABLE other (id TEXT PRIMARY KEY);');
    emptyDb.close();
    const noTableRes = registerQoderSession(
      { sessionId: QD_SESSION_ID, title: 'No table', cwd: '/tmp/p' },
      { userDataDir: noTableUserData },
    );
    assert.equal(noTableRes.registered, false);
    assert.match(noTableRes.reason ?? '', /chat_sessions/);

    // 极简旧 schema（无 workspaces 表，chat_sessions 仅核心列）
    const minimalUserData = join(dir, 'minimal');
    mkdirSync(minimalUserData, { recursive: true });
    const minDb = new DatabaseSync(join(minimalUserData, 'main.sqlite'));
    minDb.exec(`
      CREATE TABLE chat_sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        execution_target_json TEXT NOT NULL
      );
    `);
    minDb.close();
    const minRes = registerQoderCnSession(
      { sessionId: QD_SESSION_ID, title: 'Minimal CN', cwd: '/tmp/p-cn' },
      { userDataDir: minimalUserData },
    );
    assert.equal(minRes.registered, true);
    assert.equal(minRes.sessionOutcome, 'inserted');
    const checkDb = new DatabaseSync(join(minimalUserData, 'main.sqlite'), { readOnly: true });
    const row = checkDb.prepare('SELECT * FROM chat_sessions WHERE session_id = ?').get(QD_SESSION_ID) as Record<string, unknown>;
    assert.equal(row.model, QODER_CN_DEFAULT_MODEL);
    assert.equal(row.title, 'Minimal CN');
    checkDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeQoderSession / writeQoderCnSession：register 集成、隔离 home 安全保护、dryRun 与异常容错', async () => {
  const dir = makeDir('sessionport-qd-write-reg-');
  const srcHome = join(dir, 'src');
  const intlHome = join(dir, 'intl-home');
  const cnHome = join(dir, 'cn-home');
  const userDataDir = join(dir, 'desktop-data');
  const cnUserDataDir = join(dir, 'cn-desktop-data');
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(cnUserDataDir, { recursive: true });
  createRealisticQoderDb(join(userDataDir, 'main.sqlite'));
  createRealisticQoderDb(join(cnUserDataDir, 'main.sqlite'));

  try {
    writeQoderFixture(srcHome);
    const bundle = await readQoderSession(QD_SESSION_ID, { home: srcHome });

    // 1. dryRun + register=true 不触碰 main.sqlite
    const dry = await writeQoderSession(bundle, {
      home: intlHome,
      userDataDir,
      register: true,
      dryRun: true,
      sessionId: '55555555-5555-4555-8555-555555555555',
    });
    assert.equal(dry.applied, false);
    assert.equal(dry.registration, undefined);
    assert.equal(existsSync(dry.path), false);
    const afterDry = readQoderDesktopRegistration('55555555-5555-4555-8555-555555555555', { userDataDir });
    assert.equal(afterDry.registered, false);

    // 2. 隔离 home + 未传 userDataDir：跳过默认桌面库，记 warning
    const isolatedSkipped = await writeQoderSession(bundle, {
      home: intlHome,
      register: true,
      sessionId: '66666666-6666-4666-8666-666666666666',
    });
    assert.equal(isolatedSkipped.applied, true);
    assert.equal(isolatedSkipped.registration?.registered, false);
    assert.ok(isolatedSkipped.losses.some((loss) => loss.code === 'qoder.desktop-register-skipped'));

    // 3. 隔离 home + 显式 userDataDir：写入 JSONL 并注册 main.sqlite（含 chat_session_messages v2 + 搜索段），verify PASS
    const idIntl = '77777777-7777-4777-8777-777777777777';
    const writtenIntl = await writeQoderSession(bundle, {
      home: intlHome,
      userDataDir,
      register: true,
      sessionId: idIntl,
    });
    assert.equal(writtenIntl.applied, true);
    assert.equal(writtenIntl.registration?.registered, true);
    assert.equal(writtenIntl.registration?.sessionOutcome, 'inserted');
    assert.ok((writtenIntl.registration?.writtenMessages ?? 0) >= 2);

    const dbCheck = new DatabaseSync(join(userDataDir, 'main.sqlite'), { readOnly: true });
    const msgRows = dbCheck
      .prepare('SELECT message_id, turn_id, sequence, role, source, payload_json, payload_bytes, payload_hash, payload_schema_version, turn_started_at, has_visible_content FROM chat_session_messages WHERE session_id = ? ORDER BY sequence')
      .all(idIntl) as Array<Record<string, unknown>>;
    assert.equal(msgRows.length, writtenIntl.registration?.writtenMessages);
    for (let i = 0; i < msgRows.length; i += 1) {
      const m = msgRows[i]!;
      assert.equal(m.sequence, i + 1);
      assert.equal(m.source, 'cli-import');
      assert.equal(m.payload_schema_version, 2);
      assert.equal(m.has_visible_content, 1);
      const pj = String(m.payload_json);
      assert.equal(m.payload_bytes, Buffer.byteLength(pj, 'utf8'));
      assert.equal(m.payload_hash, createHash('sha256').update(pj, 'utf8').digest('hex'));
    }
    const revRow = dbCheck
      .prepare('SELECT revision FROM chat_session_history_revisions WHERE session_id = ?')
      .get(idIntl) as { revision: number } | undefined;
    assert.ok((revRow?.revision ?? 0) >= msgRows.length);
    const segRows = dbCheck
      .prepare('SELECT turn_id, segment_id, normalized_text FROM chat_session_search_segments WHERE session_id = ? ORDER BY sequence, position')
      .all(idIntl) as Array<{ turn_id: string; segment_id: string; normalized_text: string }>;
    assert.ok(segRows.length >= 2);
    assert.ok(segRows.every((s) => s.turn_id.startsWith('turn:') && s.segment_id.startsWith('message:')));
    dbCheck.close();

    const verifiedIntl = await verifyQoderSession(idIntl, { home: intlHome, userDataDir });
    assert.equal(verifiedIntl.ok, true, verifiedIntl.checks.filter((c) => !c.ok).map((c) => c.name + ': ' + c.detail).join('; '));
    const desktopCheck = verifiedIntl.checks.find((c) => c.name === 'desktop-registered');
    assert.ok(desktopCheck?.ok);
    assert.match(desktopCheck?.detail ?? '', /present in main\.sqlite/);
    assert.match(desktopCheck?.detail ?? '', new RegExp('messages=' + String(msgRows.length)));

    // 3b. overwrite 重注册应清理旧消息缓存并重写入新消息；若消息表被清空 verify 应报错
    const overwrittenIntl = await writeQoderSession(bundle, {
      home: intlHome,
      userDataDir,
      register: true,
      overwrite: true,
      sessionId: idIntl,
      title: 'Updated after UI test',
    });
    assert.equal(overwrittenIntl.registration?.sessionOutcome, 'updated');
    assert.equal(overwrittenIntl.registration?.clearedMessages, msgRows.length);
    assert.equal(overwrittenIntl.registration?.writtenMessages, msgRows.length);

    const dbEmptyMsg = new DatabaseSync(join(userDataDir, 'main.sqlite'));
    dbEmptyMsg.prepare('DELETE FROM chat_session_messages WHERE session_id = ?').run(idIntl);
    dbEmptyMsg.close();
    const verifiedEmpty = await verifyQoderSession(idIntl, { home: intlHome, userDataDir });
    assert.equal(verifiedEmpty.ok, false);
    const emptyDesktopCheck = verifiedEmpty.checks.find((c) => c.name === 'desktop-registered');
    assert.equal(emptyDesktopCheck?.ok, false);
    assert.match(emptyDesktopCheck?.detail ?? '', /chat_session_messages is empty/);

    // 4. Qoder CN 写入 + 注册应写 qfmodel
    const idCn = '88888888-8888-4888-8888-888888888888';
    const writtenCn = await writeQoderCnSession(bundle, {
      home: cnHome,
      userDataDir: cnUserDataDir,
      register: true,
      sessionId: idCn,
    });
    assert.equal(writtenCn.target, 'qoder-cn');
    assert.equal(writtenCn.registration?.registered, true);
    const inspectedCn = readQoderDesktopRegistration(idCn, { variant: 'qoder-cn', userDataDir: cnUserDataDir });
    assert.equal(inspectedCn.registered, true);
    assert.equal(inspectedCn.valid, true);
    assert.equal(inspectedCn.model, QODER_CN_DEFAULT_MODEL);

    // 5. DB 写入失败时不影响 .jsonl 落盘，记录 warning loss qoder.desktop-register-failed
    const brokenUserData = join(dir, 'broken-desktop-data');
    mkdirSync(brokenUserData, { recursive: true });
    createRealisticQoderDb(join(brokenUserData, 'main.sqlite'));
    const brokenDb = new DatabaseSync(join(brokenUserData, 'main.sqlite'));
    brokenDb.exec("CREATE TRIGGER abort_insert BEFORE INSERT ON chat_sessions BEGIN SELECT RAISE(ABORT, 'simulated write lock'); END;");
    brokenDb.close();

    const idErr = '99999999-9999-4999-8999-999999999999';
    const errRes = await writeQoderSession(bundle, {
      home: intlHome,
      userDataDir: brokenUserData,
      register: true,
      sessionId: idErr,
    });
    assert.equal(errRes.applied, true);
    assert.equal(existsSync(errRes.path), true);
    assert.equal(errRes.registration?.registered, false);
    assert.ok(errRes.losses.some((loss) => loss.code === 'qoder.desktop-register-failed'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projectQoderRowsToDesktopMessages：覆盖前导助手消息、连续用户轮、thinking、Bash/异常工具与未完成工具收口', () => {
  const projected = projectQoderRowsToDesktopMessages([
    // 前导无 user 轮的 assistant 消息 -> preface:<uuid>
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000001',
      timestamp: '2026-12-03T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Preface greeting' }] },
    },
    // 用户轮 1：无 assistant 回复（连续两个 user）
    {
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000002',
      timestamp: '2026-12-03T10:01:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'First prompt without reply' }] },
    },
    // 用户轮 2：含 thinking + Bash + 非 Bash error 工具 + 未完成工具 + text
    {
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000003',
      timestamp: '2026-12-03T10:02:00.000Z',
      requestSetId: 'reqset-u2',
      message: { role: 'user', content: [{ type: 'text', text: 'Run checks' }] },
    },
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000004',
      timestamp: '2026-12-03T10:02:01.000Z',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Inspect workspace first' }] },
    },
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000005',
      timestamp: '2026-12-03T10:02:02.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_bash', name: 'Bash', input: { command: 'pwd', bad: Number.NaN } }] },
    },
    {
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000006',
      timestamp: '2026-12-03T10:02:04.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_bash', content: '/tmp/ws' }] },
    },
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000007',
      timestamp: '2026-12-03T10:02:05.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_read', name: 'Read', input: { file_path: '/missing' } }] },
    },
    {
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000008',
      timestamp: '2026-12-03T10:02:06.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_read', is_error: true, content: 'ENOENT' }] },
    },
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000009',
      timestamp: '2026-12-03T10:02:07.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_pending', name: 'Grep', input: { pattern: 'foo' } }] },
    },
    {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000010',
      timestamp: '2026-12-03T10:02:08.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All checks inspected.' }] },
    },
  ]);

  assert.equal(projected.length, 4);
  assert.equal(projected[0]!.role, 'assistant');
  assert.ok(projected[0]!.turnId.startsWith('preface:'));
  assert.equal(projected[1]!.role, 'user');
  assert.equal(projected[2]!.role, 'user');
  assert.equal(projected[3]!.role, 'assistant');
  assert.equal(projected[3]!.turnId, '00000000-0000-4000-8000-000000000003');
  assert.equal(projected[3]!.messageId, 'assistant:00000000-0000-4000-8000-000000000003');

  const p3 = projected[3]!.payload as {
    requestSetId?: string;
    finalTextId?: string;
    parts: Array<{ type: string; id: string; tool?: Record<string, unknown> }>;
  };
  assert.equal(p3.requestSetId, 'reqset-u2');
  assert.equal(p3.finalTextId, 'assistant-segment:1:text:1');
  assert.deepEqual(p3.parts.map((p) => p.type), ['thinking', 'tool', 'tool', 'tool', 'text']);
  const bashTool = p3.parts[1]!.tool!;
  assert.equal(bashTool.status, 'completed');
  assert.deepEqual(bashTool.shellOutput, { text: '/tmp/ws' });
  assert.deepEqual(bashTool.input, { command: 'pwd', bad: null });
  const readTool = p3.parts[2]!.tool!;
  assert.equal(readTool.status, 'failed');
  assert.equal(readTool.response, 'ENOENT');
  assert.equal(readTool.shellOutput, undefined);
  const pendingTool = p3.parts[3]!.tool!;
  assert.equal(pendingTool.status, 'completed');
  assert.equal(projected[3]!.segments.length, 1);
  assert.equal(projected[3]!.segments[0]!.segmentId, 'message:assistant:00000000-0000-4000-8000-000000000003:part:assistant-segment:1:text:1:text');
});
