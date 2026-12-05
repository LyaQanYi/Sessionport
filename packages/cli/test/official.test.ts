import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { officialAppLaunchTarget } from '@sessionport/core';

import { officialSupport, OFFICIAL_IMPORTS, planOfficialImport, verifyOfficialImport } from '../src/official.ts';

function fakeBundle(agent: string, nativePath: string, cwd: string, title: string): never {
  return {
    irVersion: '0.1',
    root: {
      id: 'x',
      source: { agent, nativePath, nativeSessionId: 'x' },
      meta: { cwd, title },
      events: [],
      notices: [],
      head: 'x',
    },
    children: [],
  } as never;
}

test('officialSupport：ZCode/Qoder/Qoder CN/Codex 有官方导入，Cursor 没有', () => {
  assert.equal(officialSupport('zcode').supported, true);
  assert.equal(officialSupport('qoder').supported, true);
  assert.equal(officialSupport('qoder-cn').supported, true);
  assert.equal(officialSupport('codex').supported, true);
  assert.equal(officialSupport('cursor').supported, false);
  assert.deepEqual(officialSupport('zcode').sources, ['claude-code']);
  assert.deepEqual(officialSupport('qoder').sources, ['workbuddy', 'codex', 'cursor']);
  assert.deepEqual(officialSupport('qoder-cn').sources, ['workbuddy', 'codex', 'cursor']);
  assert.deepEqual(officialSupport('codex').sources, ['claude-code', 'claude-desktop', 'cursor']);
  assert.equal(officialAppLaunchTarget('codex').darwinBundleId, 'com.openai.codex');
  assert.ok(OFFICIAL_IMPORTS.length >= 5);
});

test('planOfficialImport：源/目标不匹配时明确报错', async () => {
  const bundle = fakeBundle('workbuddy', '/tmp/x.jsonl', '/tmp', 't');
  await assert.rejects(() => planOfficialImport({ target: 'zcode', bundle }), /只扫描 Claude Code/);
  await assert.rejects(() => planOfficialImport({ target: 'codex', bundle }), /Claude Code \/ Claude Desktop \/ Cursor/);
  const claude = fakeBundle('claude-code', '/tmp/y.jsonl', '/tmp', 't');
  await assert.rejects(() => planOfficialImport({ target: 'qoder', bundle: claude }), /WorkBuddy \/ Codex \/ Cursor/);
  await assert.rejects(() => planOfficialImport({ target: 'qoder-cn', bundle: claude }), /WorkBuddy \/ Codex \/ Cursor/);
  await assert.rejects(() => planOfficialImport({ target: 'cursor', bundle: claude }), /没有官方导入路径/);
});

test('planOfficialImport：ZCode 准备已存在的 Claude transcript', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-official-'));
  try {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '{"type":"user"}\n');
    const bundle = fakeBundle('claude-code', file, '/tmp/proj', '标题');
    const result = await planOfficialImport({ target: 'zcode', bundle });
    assert.equal(result.prepared, file);
    assert.ok(result.steps.some((step) => step.includes('迁移会话数据')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planOfficialImport：Qoder 确认 WorkBuddy / Codex / Cursor 数据目录存在并按来源提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-official-'));
  try {
    mkdirSync(join(dir, 'projects'), { recursive: true });
    const wbBundle = fakeBundle('workbuddy', join(dir, 'projects', 'p', 's.jsonl'), '/tmp/proj', '标题');
    const wbResult = await planOfficialImport({ target: 'qoder', bundle: wbBundle, home: dir });
    assert.equal(wbResult.prepared, join(dir, 'projects'));
    assert.ok(wbResult.steps.some((step) => step.includes('WorkBuddy')));

    const codexDir = mkdtempSync(join(tmpdir(), 'sp-official-codex-'));
    try {
      const missingCodex = fakeBundle('codex', join(codexDir, 'sessions', 's.jsonl'), '/tmp/proj', 'Codex 标题');
      await assert.rejects(() => planOfficialImport({ target: 'qoder', bundle: missingCodex, home: codexDir }), /没有找到 Codex 数据目录/);
      mkdirSync(join(codexDir, 'sessions'), { recursive: true });
      const codexResult = await planOfficialImport({ target: 'qoder', bundle: missingCodex, home: codexDir });
      assert.equal(codexResult.prepared, join(codexDir, 'sessions'));
      assert.ok(codexResult.steps.some((step) => step.includes('Codex')));
    } finally {
      rmSync(codexDir, { recursive: true, force: true });
    }

    const cursorDir = mkdtempSync(join(tmpdir(), 'sp-official-cursor-'));
    try {
      const missingCursor = fakeBundle('cursor', join(cursorDir, 'User', 'globalStorage', 'state.vscdb'), '/tmp/proj', 'Cursor 标题');
      await assert.rejects(() => planOfficialImport({ target: 'qoder-cn', bundle: missingCursor, home: cursorDir }), /没有找到 Cursor 数据文件/);
      mkdirSync(join(cursorDir, 'User', 'globalStorage'), { recursive: true });
      const vscdb = join(cursorDir, 'User', 'globalStorage', 'state.vscdb');
      writeFileSync(vscdb, '');
      const cursorResult = await planOfficialImport({ target: 'qoder-cn', bundle: missingCursor, home: cursorDir });
      assert.equal(cursorResult.prepared, vscdb);
      assert.ok(cursorResult.steps.some((step) => step.includes('Cursor')));
    } finally {
      rmSync(cursorDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyOfficialImport：ZCode 从 tasks-index 里匹配 cwd/标题', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-official-'));
  try {
    mkdirSync(join(dir, '.zcode', 'v2'), { recursive: true });
    const db = new DatabaseSync(join(dir, '.zcode', 'v2', 'tasks-index.sqlite'));
    db.exec('create table tasks (task_id text primary key, title text, workspace_path text, migration_source text, updated_at integer)');
    db.prepare('insert into tasks values (?, ?, ?, ?, ?)').run('t1', '标题', '/tmp/proj', 'claude-code', Date.now());
    db.close();
    const result = await verifyOfficialImport({ target: 'zcode', cwd: '/tmp/proj', home: dir });
    assert.equal(result.ok, true);
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]!.id, 't1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyOfficialImport：Qoder 与 Qoder CN 从各自 projects/*.jsonl 里匹配 cwd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-official-'));
  try {
    const intlDir = join(dir, '.qoder', 'projects', 'p1');
    mkdirSync(intlDir, { recursive: true });
    writeFileSync(
      join(intlDir, 's1.jsonl'),
      JSON.stringify({ type: 'workspace-directories', directories: ['/tmp/proj'] }) + '\n' +
        JSON.stringify({ type: 'custom-title', customTitle: '国际版标题' }) + '\n',
    );
    const intl = await verifyOfficialImport({ target: 'qoder', cwd: '/tmp/proj', home: dir });
    assert.equal(intl.ok, true);
    assert.equal(intl.target, 'qoder');
    assert.equal(intl.matches.length, 1);

    const cnDir = join(dir, '.qoder-cn', 'projects', 'p1');
    mkdirSync(cnDir, { recursive: true });
    writeFileSync(
      join(cnDir, 's2.jsonl'),
      JSON.stringify({ type: 'workspace-directories', directories: ['/tmp/proj-cn'] }) + '\n' +
        JSON.stringify({ type: 'custom-title', customTitle: '国内版标题' }) + '\n',
    );
    const cn = await verifyOfficialImport({ target: 'qoder-cn', cwd: '/tmp/proj-cn', home: dir });
    assert.equal(cn.ok, true);
    assert.equal(cn.target, 'qoder-cn');
    assert.equal(cn.matches.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planOfficialImport：Codex 确认 Claude Code / Claude Desktop / Cursor 数据存在并按来源提示', async () => {
  const claudeDir = mkdtempSync(join(tmpdir(), 'sp-official-codex-cc-'));
  try {
    const missingClaude = fakeBundle('claude-code', join(claudeDir, '.claude', 'projects', 'p', 's.jsonl'), '/tmp/proj', 'CC');
    await assert.rejects(() => planOfficialImport({ target: 'codex', bundle: missingClaude, home: claudeDir }), /没有找到 Claude Code 数据目录/);
    const projects = join(claudeDir, '.claude', 'projects');
    mkdirSync(projects, { recursive: true });
    const ccResult = await planOfficialImport({ target: 'codex', bundle: missingClaude, home: claudeDir });
    assert.equal(ccResult.prepared, projects);
    assert.ok(ccResult.steps.some((step) => step.includes('Claude Code')));
  } finally {
    rmSync(claudeDir, { recursive: true, force: true });
  }

  const desktopDir = mkdtempSync(join(tmpdir(), 'sp-official-codex-cd-'));
  try {
    const missingDesktop = fakeBundle('claude-desktop', join(desktopDir, 'local-agent-mode-sessions', 's.jsonl'), '/tmp/proj', 'Desktop');
    await assert.rejects(() => planOfficialImport({ target: 'codex', bundle: missingDesktop, home: desktopDir }), /没有找到 Claude Desktop 数据目录/);
    const localSessions = join(desktopDir, 'local-agent-mode-sessions');
    mkdirSync(localSessions, { recursive: true });
    const cdResult = await planOfficialImport({ target: 'codex', bundle: missingDesktop, home: desktopDir });
    assert.equal(cdResult.prepared, localSessions);
    assert.ok(cdResult.steps.some((step) => step.includes('选择 Claude')));
  } finally {
    rmSync(desktopDir, { recursive: true, force: true });
  }

  const cursorDir = mkdtempSync(join(tmpdir(), 'sp-official-codex-cur-'));
  try {
    const missingCursor = fakeBundle('cursor', join(cursorDir, 'User', 'globalStorage', 'state.vscdb'), '/tmp/proj', 'Cursor');
    await assert.rejects(() => planOfficialImport({ target: 'codex', bundle: missingCursor, home: cursorDir }), /没有找到 Cursor 数据文件/);
    mkdirSync(join(cursorDir, 'User', 'globalStorage'), { recursive: true });
    const vscdb = join(cursorDir, 'User', 'globalStorage', 'state.vscdb');
    writeFileSync(vscdb, '');
    const cursorResult = await planOfficialImport({ target: 'codex', bundle: missingCursor, home: cursorDir });
    assert.equal(cursorResult.prepared, vscdb);
    assert.ok(cursorResult.steps.some((step) => step.includes('Cursor')));
  } finally {
    rmSync(cursorDir, { recursive: true, force: true });
  }
});

test('verifyOfficialImport：Codex 从 state_5.sqlite 的 threads 表匹配 cwd 与标题/name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-official-codex-v1-'));
  try {
    mkdirSync(join(dir, '.codex'), { recursive: true });
    const db = new DatabaseSync(join(dir, '.codex', 'state_5.sqlite'));
    db.exec('create table threads (id text primary key, name text, title text, cwd text, updated_at_ms integer)');
    db.prepare('insert into threads values (?, ?, ?, ?, ?)').run('thr_1', '自定义线程名', '首条消息', '/tmp/proj-codex', Date.now());
    db.close();

    const byCwd = await verifyOfficialImport({ target: 'codex', cwd: '/tmp/proj-codex', home: dir });
    assert.equal(byCwd.ok, true);
    assert.equal(byCwd.target, 'codex');
    assert.equal(byCwd.matches.length, 1);
    assert.equal(byCwd.matches[0]!.id, 'thr_1');
    assert.equal(byCwd.matches[0]!.title, '自定义线程名');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const legacyDir = mkdtempSync(join(tmpdir(), 'sp-official-codex-v2-'));
  try {
    mkdirSync(join(legacyDir, '.codex'), { recursive: true });
    const db = new DatabaseSync(join(legacyDir, '.codex', 'state_5.sqlite'));
    db.exec('create table threads (id text primary key, title text, cwd text, updated_at integer)');
    db.prepare('insert into threads values (?, ?, ?, ?)').run('thr_2', '旧结构标题', '/tmp/other', Math.floor(Date.now() / 1000));
    db.close();

    const byTitle = await verifyOfficialImport({ target: 'codex', title: '旧结构标题', home: legacyDir });
    assert.equal(byTitle.ok, true);
    assert.equal(byTitle.matches.length, 1);
    assert.equal(byTitle.matches[0]!.id, 'thr_2');
    assert.equal(byTitle.matches[0]!.title, '旧结构标题');
    assert.ok(byTitle.matches[0]!.at !== undefined);
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
});