import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  applyUndo,
  beginBackup,
  beginBatchBackup,
  collectOutcomePaths,
  emptyRegistry,
  latestUndoableRecord,
  listHistory,
  loadHistoryRecord,
  loadRegistry,
  mutateRegistryRef,
  planUndo,
  pruneHistory,
  saveRegistry,
  upsertRef,
} from '../src/index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('history: 新建写入备份 -> dryRun 无副作用 -> undo 删除新建文件并清理空父目录 -> 拒绝二次 undo', async () => {
  const dir = makeTempDir('sessionport-hist-fresh-');
  const stateHome = join(dir, 'state');
  const targetFile = join(dir, 'target', 'sub', 'session.jsonl');
  try {
    const handle = beginBackup({
      stateHome,
      action: 'push',
      sourceKey: 'codex:s1',
      target: 'claude-code',
      targetId: 't1',
      plannedPaths: [targetFile],
      includeRegistry: false,
    });
    mkdirSync(join(dir, 'target', 'sub'), { recursive: true });
    writeFileSync(targetFile, '{"hello":"world"}\n', 'utf8');
    const record = handle.finalize({ actualPaths: [targetFile] });
    assert.equal(record.files.length, 1);
    assert.equal(record.files[0]!.existed, false);

    const plan = planUndo(record);
    assert.deepEqual(plan.filesToDelete, [targetFile]);
    assert.deepEqual(plan.filesToRestore, []);

    const dry = await applyUndo(record, { stateHome, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(targetFile), true);
    assert.equal(latestUndoableRecord(stateHome)?.id, record.id);

    const real = await applyUndo(record, { stateHome });
    assert.equal(real.dryRun, false);
    assert.deepEqual(real.deletedFiles, [targetFile]);
    assert.equal(existsSync(targetFile), false);
    assert.equal(existsSync(join(dir, 'target', 'sub')), false);
    assert.equal(latestUndoableRecord(stateHome), undefined);

    const reloaded = loadHistoryRecord(record.id, stateHome);
    assert.ok(reloaded?.undoneAt);
    await assert.rejects(() => applyUndo(reloaded!, { stateHome }), /已经撤销过/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history: 覆盖写入字节级还原 + registry 回滚 + missingFiles 与 abort 清理', async () => {
  const dir = makeTempDir('sessionport-hist-overwrite-');
  const stateHome = join(dir, 'state');
  const targetFile = join(dir, 'existing.jsonl');
  const addedChild = join(dir, 'child.jsonl');
  try {
    const originalBytes = Buffer.from('{"line":1,"raw":"原始"}\n', 'utf8');
    writeFileSync(targetFile, originalBytes);

    const reg = emptyRegistry();
    upsertRef(reg, {
      sourceKey: 'codex:s1',
      target: 'claude-code',
      targetId: 't1',
      targetPath: targetFile,
      unit: 'rows',
      targetUnits: 1,
      sourceEvents: 1,
      sourceHead: 'e1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const regFile = saveRegistry(reg, stateHome);

    // 先验证 abort 不会留 manifest
    const aborted = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'codex:s1',
      target: 'claude-code',
      targetId: 't1',
      plannedPaths: [targetFile],
    });
    aborted.abort();
    assert.equal(listHistory(stateHome).length, 0);

    const handle = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'codex:s1',
      target: 'claude-code',
      targetId: 't1',
      plannedPaths: [targetFile],
      includeRegistry: true,
    });
    writeFileSync(targetFile, '{"line":999}\n', 'utf8');
    writeFileSync(addedChild, '{"child":true}\n', 'utf8');
    upsertRef(reg, {
      sourceKey: 'codex:s1',
      target: 'claude-code',
      targetId: 't2',
      targetPath: targetFile,
      unit: 'rows',
      targetUnits: 9,
      sourceEvents: 9,
      sourceHead: 'e9',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    saveRegistry(reg, stateHome);
    const record = handle.finalize({ targetId: 't2', actualPaths: [targetFile, addedChild] });

    // 删除 addedChild 模拟用户已手动移除新增子文件，验证 missingFiles 正常记录
    rmSync(addedChild);

    const undone = await applyUndo(record, { stateHome });
    assert.deepEqual(undone.restoredFiles, [targetFile]);
    assert.deepEqual(undone.missingFiles, [addedChild]);
    assert.equal(undone.registryRestored, true);
    assert.deepEqual(readFileSync(targetFile), originalBytes);
    assert.match(readFileSync(regFile, 'utf8'), /"targetId": "t1"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history: 首次创建 registry 时 undo 删除 registry；pruneHistory 保留最新 N 条；collectOutcomePaths 去重', async () => {
  const dir = makeTempDir('sessionport-hist-prune-');
  const stateHome = join(dir, 'state');
  const regTarget = join(dir, 'target.jsonl');
  try {
    const h = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'dsh:s1',
      target: 'command-code',
      targetId: 'c1',
      plannedPaths: [regTarget],
      includeRegistry: true,
    });
    const reg = emptyRegistry();
    const regPath = saveRegistry(reg, stateHome);
    writeFileSync(regTarget, 'line\n', 'utf8');
    const rec = h.finalize();
    const res = await applyUndo(rec, { stateHome });
    assert.equal(res.registryDeleted, true);
    assert.equal(existsSync(regPath), false);

    // 连续创建 4 条历史并裁切至最新 2 条
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const b = beginBackup({
        stateHome,
        action: 'push',
        sourceKey: 'dsh:s' + i,
        target: 'claude-code',
        targetId: 't' + i,
        plannedPaths: [join(dir, 'f' + i + '.jsonl')],
      });
      b.finalize();
      ids.push(b.id);
    }
    const removed = pruneHistory(stateHome, 2);
    assert.equal(removed, 3); // 之前的 1 条 + 本次最老 2 条 = 3 条，剩余最新 2 条
    const remaining = listHistory(stateHome, 10);
    assert.equal(remaining.length, 2);
    assert.deepEqual(remaining.map((r) => r.id), [ids[3], ids[2]]);

    const collected = collectOutcomePaths({
      target: 'claude-code',
      targetId: 'x',
      paths: [join(dir, 'main.jsonl')],
      unit: 'rows',
      units: 1,
      report: {
        children: [{ filePath: join(dir, 'sub.jsonl'), metaPath: join(dir, 'sub.meta.json') }],
      },
    });
    assert.equal(collected.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history batch: beginBatchBackup 多条写入快照 -> registry 还原 -> 逆序多 Cursor 回调与整批 undo', async () => {
  const dir = makeTempDir('sessionport-hist-batch-');
  const stateHome = join(dir, 'state');
  const sharedExisting = join(dir, 'shared-index.jsonl');
  const file1 = join(dir, 'out', 's1.jsonl');
  const file2 = join(dir, 'out', 's2', 'main.jsonl');
  const file2Child = join(dir, 'out', 's2', 'subagents', 'c1.jsonl');
  try {
    writeFileSync(sharedExisting, '{"initial":true}\n', 'utf8');
    const reg = emptyRegistry();
    upsertRef(reg, {
      sourceKey: 'seed:0',
      target: 'claude-code',
      targetId: 't0',
      targetPath: file1,
      unit: 'rows',
      targetUnits: 1,
      sourceEvents: 1,
      sourceHead: 'h0',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    const regFile = saveRegistry(reg, stateHome);

    // 验证 abort 不留 manifest
    const aborted = beginBatchBackup({ stateHome, target: 'workbuddy', includeRegistry: true });
    aborted.snapshotPaths([sharedExisting]);
    aborted.abort();
    assert.equal(listHistory(stateHome).length, 0);

    const batch = beginBatchBackup({
      stateHome,
      target: 'workbuddy',
      includeRegistry: true,
      archivePath: join(dir, 'export.zip'),
    });

    // Item 1 写入新建 file1 并修改 sharedExisting
    batch.snapshotPaths([file1, sharedExisting]);
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(file1, '{"s":1}\n', 'utf8');
    writeFileSync(sharedExisting, '{"initial":true}\n{"s":1}\n', 'utf8');
    batch.recordItem({
      sourceKey: 'claude-code:s1',
      sourceAgent: 'claude-code',
      title: 'Session 1',
      targetId: 'wb-1',
      actualPaths: [file1, sharedExisting],
      cursor: { dbPath: sharedExisting, composerId: 'wb-1', backupPath: '/tmp/c1.bak' },
      caveats: ['note-a'],
    });

    // Item 2 再次 snapshotPaths([sharedExisting]) 不可覆盖最初快照；并写入嵌套 subagent
    batch.snapshotPaths([file2, sharedExisting]);
    mkdirSync(join(dir, 'out', 's2', 'subagents'), { recursive: true });
    writeFileSync(file2, '{"s":2}\n', 'utf8');
    writeFileSync(file2Child, '{"child":1}\n', 'utf8');
    writeFileSync(sharedExisting, '{"initial":true}\n{"s":1}\n{"s":2}\n', 'utf8');
    batch.recordItem({
      sourceKey: 'codex:s2',
      sourceAgent: 'codex',
      title: 'Session 2',
      targetId: 'wb-2',
      actualPaths: [file2, file2Child, sharedExisting],
      cursor: { dbPath: sharedExisting, composerId: 'wb-2', backupPath: '/tmp/c2.bak' },
      caveats: ['note-a', 'note-b'],
    });

    upsertRef(reg, {
      sourceKey: 'claude-code:s1',
      target: 'workbuddy',
      targetId: 'wb-1',
      targetPath: file1,
      unit: 'rows',
      targetUnits: 1,
      sourceEvents: 2,
      sourceHead: 'e2',
      updatedAt: '2026-12-03T01:00:00.000Z',
    });
    saveRegistry(reg, stateHome);

    const record = batch.finalize({ total: 3, succeeded: 2, skipped: 1, failed: 0 });
    assert.equal(record.action, 'batch-import');
    assert.equal(record.batch?.items.length, 2);
    assert.equal(record.batch?.succeeded, 2);
    assert.deepEqual(record.caveats, ['note-a', 'note-b']);

    const restoredCursorOrder: string[] = [];
    const undone = await applyUndo(record, {
      stateHome,
      restoreCursor: (path) => {
        restoredCursorOrder.push(path);
      },
    });
    assert.equal(undone.registryRestored, true);
    assert.equal(undone.cursorRestored, true);
    // 必须逆序恢复 Cursor（先恢复第 2 条，再第 1 条）
    assert.deepEqual(restoredCursorOrder, ['/tmp/c2.bak', '/tmp/c1.bak']);
    assert.equal(readFileSync(sharedExisting, 'utf8'), '{"initial":true}\n');
    assert.equal(existsSync(file1), false);
    assert.equal(existsSync(file2), false);
    assert.equal(existsSync(file2Child), false);
    assert.equal(readFileSync(regFile, 'utf8').includes('wb-1'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H-9 history: 非 LIFO 撤销 Op A 不抹除较新的 Op B registry 记录，并保护被 Op B 覆写的同键记录', async () => {
  const dir = makeTempDir('sessionport-hist-nonlifo-');
  const stateHome = join(dir, 'state');
  const fileA = join(dir, 'a.jsonl');
  const fileB = join(dir, 'b.jsonl');
  try {
    // 场景 1：空 stateHome -> Op A 写 refA -> Op B 写 refB -> 撤销 Op A -> refB 必须完好保留，refA 被移除
    const hA = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'codex:a',
      target: 'claude-code',
      targetId: 'ta',
      plannedPaths: [fileA],
      includeRegistry: true,
    });
    writeFileSync(fileA, '{"a":1}\n', 'utf8');
    const regAfterA = emptyRegistry();
    upsertRef(regAfterA, {
      sourceKey: 'codex:a',
      target: 'claude-code',
      targetId: 'ta',
      targetPath: fileA,
      unit: 'rows',
      targetUnits: 1,
      sourceEvents: 1,
      sourceHead: 'ea1',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });
    const regPath = saveRegistry(regAfterA, stateHome);
    const recA = hA.finalize({ actualPaths: [fileA] });
    assert.equal(recA.registry?.deltas?.length, 1);

    const hB = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'codex:b',
      target: 'claude-code',
      targetId: 'tb',
      plannedPaths: [fileB],
      includeRegistry: true,
    });
    writeFileSync(fileB, '{"b":1}\n', 'utf8');
    const regAfterB = structuredClone(regAfterA);
    upsertRef(regAfterB, {
      sourceKey: 'codex:b',
      target: 'claude-code',
      targetId: 'tb',
      targetPath: fileB,
      unit: 'rows',
      targetUnits: 1,
      sourceEvents: 1,
      sourceHead: 'eb1',
      updatedAt: '2026-12-04T00:01:00.000Z',
    });
    saveRegistry(regAfterB, stateHome);
    const recB = hB.finalize({ actualPaths: [fileB] });

    // 非 LIFO：先撤销更早的 Op A
    const undoA = await applyUndo(recA, { stateHome });
    assert.equal(undoA.registryDeleted, false);
    assert.equal(undoA.registryRestored, true);
    assert.equal(existsSync(fileA), false);
    assert.equal(existsSync(fileB), true);
    assert.equal(existsSync(regPath), true);

    const afterUndoA = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: Array<{ sourceKey: string; targetId: string }> };
    assert.equal(afterUndoA.refs.length, 1);
    assert.equal(afterUndoA.refs[0]!.sourceKey, 'codex:b');
    assert.equal(afterUndoA.refs[0]!.targetId, 'tb');

    // 场景 2：Op C 再次更新 codex:b (tb -> tb-v2) 并覆写 fileB，随后撤销较旧的 Op B -> 保留 tb-v2 且绝不删除/覆盖 C 写入的 fileB
    const hC = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'codex:b',
      target: 'claude-code',
      targetId: 'tb-v2',
      plannedPaths: [fileB],
      includeRegistry: true,
    });
    writeFileSync(fileB, '{"b":2,"from":"C"}\n', 'utf8');
    const mutC = mutateRegistryRef(
      {
        sourceKey: 'codex:b',
        target: 'claude-code',
        targetId: 'tb-v2',
        targetPath: fileB,
        unit: 'rows',
        targetUnits: 5,
        sourceEvents: 5,
        sourceHead: 'eb5',
        updatedAt: '2026-12-04T00:02:00.000Z',
      },
      stateHome,
    );
    const recC = hC.finalize({ actualPaths: [fileB], registryDeltas: [mutC.delta] });

    // 先撤销较旧的 Op B -> 存在冲突，必须整笔拒绝、保留 C 的文件与登记、且不标记 recB.undoneAt
    await assert.rejects(() => applyUndo(recB, { stateHome }), /存在较新操作冲突/);
    assert.equal(existsSync(fileB), true, '拒绝撤销 Op B 时绝不能删除较新 Op C 写入的 fileB');
    assert.equal(readFileSync(fileB, 'utf8'), '{"b":2,"from":"C"}\n', 'Op C 写入的文件内容必须保持完好');
    assert.equal(loadHistoryRecord(recB.id, stateHome)?.undoneAt, undefined, '被拒绝的 Op B 必须保持未撤销状态');
    const afterRejectB = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: Array<{ sourceKey: string; targetId: string }> };
    assert.equal(afterRejectB.refs.length, 1);
    assert.equal(afterRejectB.refs[0]!.targetId, 'tb-v2');

    // 先撤销较新的 Op C（恢复到 Op B 写入的状态）-> 再撤销 Op B 必须成功并清理 fileB 与 registry
    const undoC = await applyUndo(recC, { stateHome });
    assert.equal(undoC.restoredFiles.includes(fileB), true);
    assert.equal(readFileSync(fileB, 'utf8'), '{"b":1}\n');
    const regAfterUndoC = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: Array<{ sourceKey: string; targetId: string }> };
    assert.equal(regAfterUndoC.refs.length, 1);
    assert.equal(regAfterUndoC.refs[0]!.targetId, 'tb');

    const freshRecB = loadHistoryRecord(recB.id, stateHome)!;
    assert.equal(freshRecB.undoneAt, undefined);
    const undoB = await applyUndo(freshRecB, { stateHome });
    assert.equal(undoB.deletedFiles.includes(fileB), true);
    assert.equal(existsSync(fileB), false);
    assert.equal(undoB.registryRestored, true);
    assert.equal(undoB.registryDeleted, false);
    const regAfterUndoB = JSON.parse(readFileSync(regPath, 'utf8')) as { refs: unknown[] };
    assert.equal(regAfterUndoB.refs.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1 & P1-5 & P2-3: 并发 mutateRegistryRef 不互相覆盖，且较旧 Cursor 冲突撤销先拒绝、撤销新操作后再成功', async () => {
  const dir = makeTempDir('sessionport-p1-1-5-');
  const stateHome = join(dir, 'state');
  const dbPath = join(dir, 'state.vscdb');
  const backup1 = join(dir, 'backup-1.json');
  const backup2 = join(dir, 'backup-2.json');
  writeFileSync(backup1, '{}', 'utf8');
  writeFileSync(backup2, '{}', 'utf8');
  try {
    // P1-5：两个调用方先后更新不同会话的登记，均在锁内重新读取并按键更新，互不覆盖
    const m1 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:s1',
        target: 'codex',
        targetId: 't1',
        targetPath: join(dir, 't1.jsonl'),
        unit: 'rows',
        targetUnits: 3,
        sourceEvents: 2,
        sourceHead: 'e2',
        updatedAt: '2026-12-05T00:00:00.000Z',
      },
      stateHome,
    );
    const m2 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:s2',
        target: 'codex',
        targetId: 't2',
        targetPath: join(dir, 't2.jsonl'),
        unit: 'rows',
        targetUnits: 4,
        sourceEvents: 3,
        sourceHead: 'e3',
        updatedAt: '2026-12-05T00:00:01.000Z',
      },
      stateHome,
    );
    assert.equal(m1.delta.previousEntry, undefined);
    assert.equal(m2.delta.previousEntry, undefined);
    assert.equal(m2.registry.refs.length, 2);

    // P1-1 & P2-3：两次 Cursor 操作修改同一 composer，先撤销较旧操作必须拒绝且不调用 restoreCursor；撤销 C2 后再撤销 C1 应成功
    const c1 = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:cur',
      target: 'cursor',
      targetId: 'comp-1',
      plannedPaths: [],
      includeRegistry: true,
    });
    const mc1 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:cur',
        target: 'cursor',
        targetId: 'comp-1',
        targetPath: dbPath,
        unit: 'rows',
        targetUnits: 2,
        sourceEvents: 2,
        sourceHead: 'e2',
        updatedAt: '2026-12-05T00:01:00.000Z',
      },
      stateHome,
    );
    const recC1 = c1.finalize({
      cursor: { dbPath, composerId: 'comp-1', backupPath: backup1 },
      registryDeltas: [mc1.delta],
    });

    const c2 = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:cur',
      target: 'cursor',
      targetId: 'comp-1',
      plannedPaths: [],
      includeRegistry: true,
    });
    const mc2 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:cur',
        target: 'cursor',
        targetId: 'comp-1',
        targetPath: dbPath,
        unit: 'rows',
        targetUnits: 6,
        sourceEvents: 6,
        sourceHead: 'e6',
        updatedAt: '2026-12-05T00:02:00.000Z',
      },
      stateHome,
    );
    const recC2 = c2.finalize({
      cursor: { dbPath, composerId: 'comp-1', backupPath: backup2 },
      registryDeltas: [mc2.delta],
    });

    const restoredPaths: string[] = [];
    await assert.rejects(
      () =>
        applyUndo(recC1, {
          stateHome,
          restoreCursor: (p) => {
            restoredPaths.push(p);
          },
        }),
      /存在较新操作冲突/,
    );
    assert.equal(restoredPaths.length, 0, '存在较新 Cursor 操作时撤销旧操作不得调用 restoreCursor');
    assert.equal(loadHistoryRecord(recC1.id, stateHome)?.undoneAt, undefined);

    // 撤销 C2 后，再次撤销 C1 应成功调用 restoreCursor(backup1)
    const undoC2 = await applyUndo(recC2, {
      stateHome,
      restoreCursor: (p) => {
        restoredPaths.push(p);
      },
    });
    assert.equal(undoC2.cursorRestored, true);
    assert.deepEqual(restoredPaths, [backup2]);

    const undoC1 = await applyUndo(loadHistoryRecord(recC1.id, stateHome)!, {
      stateHome,
      restoreCursor: (p) => {
        restoredPaths.push(p);
      },
    });
    assert.equal(undoC1.cursorRestored, true);
    assert.deepEqual(restoredPaths, [backup2, backup1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3: beginBatchBackup 显式跟踪差量且全部登记失败时保存空 deltas，撤销不误删他进程新增的无关记录', async () => {
  const dir = makeTempDir('sessionport-hist-p1-3-');
  const stateHome = join(dir, 'state');
  const batchFile = join(dir, 'batch-item-1.jsonl');
  try {
    const batch = beginBatchBackup({
      stateHome,
      target: 'codex',
      includeRegistry: true,
      explicitRegistryDeltas: true,
    });

    // 本批目标文件落盘，但所有 registry 登记均失败（成功登记数为 0）
    batch.snapshotPaths([batchFile]);
    writeFileSync(batchFile, '{"item":1}\n', 'utf8');
    batch.recordItem({
      sourceKey: 'claude-code:batch-failed-1',
      targetId: 't-batch-1',
      actualPaths: [batchFile],
      registryMutationFailed: true,
      caveats: ['登记超时'],
    });

    // 与此同时，另一个进程成功登记了一条与本批完全无关的会话记录
    const otherMut = mutateRegistryRef(
      {
        sourceKey: 'claude-code:unrelated-other-proc',
        target: 'codex',
        targetId: 't-other',
        targetPath: join(dir, 'other.jsonl'),
        unit: 'rows',
        targetUnits: 3,
        sourceEvents: 3,
        sourceHead: 'eo3',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
      stateHome,
    );

    const rec = batch.finalize({ total: 1, succeeded: 0, skipped: 0, failed: 1 });
    assert.deepEqual(rec.registry?.deltas, [], '显式跟踪差量且 0 条登记成功时必须保存空数组 []，绝不整表 diff');

    // 撤销该批次：删除本批文件，绝不能误删他进程新增的无关记录
    const undone = await applyUndo(rec, { stateHome });
    assert.equal(undone.deletedFiles.includes(batchFile), true);
    assert.equal(existsSync(batchFile), false);
    assert.equal(undone.registryDeleted, false);

    const liveReg = JSON.parse(readFileSync(otherMut.path, 'utf8')) as {
      refs: Array<{ sourceKey: string; targetId: string }>;
    };
    assert.equal(liveReg.refs.length, 1);
    assert.equal(liveReg.refs[0]!.sourceKey, 'claude-code:unrelated-other-proc');
    assert.equal(liveReg.refs[0]!.targetId, 't-other');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-5: applyUndo 全程持状态锁串行化并发更新，且遭遇冲突时不写入 undoneAt 保持可重试', async () => {
  const dir = makeTempDir('sessionport-hist-p2-5-');
  const stateHome = join(dir, 'state');
  const fileA = join(dir, 'a.jsonl');
  const fileB = join(dir, 'b.jsonl');
  const dummyCursorBackup = join(dir, 'cursor.bak.json');
  writeFileSync(dummyCursorBackup, '{}', 'utf8');
  const registryModuleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'registry.ts')).href;
  try {
    // 场景 1：applyUndo 持锁执行期间，子进程并发调用 mutateRegistryRef 更新同一 key 必须等待撤销释放锁
    const hA = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:p25-a',
      target: 'cursor',
      targetId: 'comp-a',
      plannedPaths: [fileA],
      includeRegistry: true,
    });
    writeFileSync(fileA, '{"v":1}\n', 'utf8');
    const mutA = mutateRegistryRef(
      {
        sourceKey: 'claude-code:p25-a',
        target: 'cursor',
        targetId: 'comp-a',
        targetPath: fileA,
        unit: 'rows',
        targetUnits: 1,
        sourceEvents: 1,
        sourceHead: 'ea1',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
      stateHome,
    );
    const recA = hA.finalize({
      actualPaths: [fileA],
      cursor: { dbPath: join(dir, 'state.vscdb'), composerId: 'comp-a', backupPath: dummyCursorBackup },
      registryDeltas: [mutA.delta],
    });

    const childScript = `
      import { mutateRegistryRef } from ${JSON.stringify(registryModuleUrl)};
      const [stateHome, targetPath] = process.argv.slice(1);
      mutateRegistryRef({
        sourceKey: 'claude-code:p25-a',
        target: 'cursor',
        targetId: 'comp-a-after-undo',
        targetPath,
        unit: 'rows',
        targetUnits: 9,
        sourceEvents: 9,
        sourceHead: 'ea9',
        updatedAt: '2026-12-09T00:05:00.000Z',
      }, stateHome);
    `;

    let childExitPromise: Promise<{ code: number | null; stderr: string; finishedAt: number }> | undefined;
    let undoCallbackEndedAt = 0;
    const undoA = await applyUndo(recA, {
      stateHome,
      restoreCursor: async () => {
        // 在 applyUndo 受保护的临界区内启动子进程竞争同一状态锁
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', childScript, stateHome, fileA],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        childExitPromise = new Promise((resolveDone) => {
          child.on('close', (code) => resolveDone({ code, stderr, finishedAt: Date.now() }));
        });
        await new Promise((r) => setTimeout(r, 150));
        undoCallbackEndedAt = Date.now();
      },
    });
    assert.equal(undoA.cursorRestored, true);
    assert.equal(existsSync(fileA), false);
    assert.ok(childExitPromise);
    const childRes = await childExitPromise!;
    assert.equal(childRes.code, 0, childRes.stderr);
    assert.ok(
      childRes.finishedAt >= undoCallbackEndedAt - 5,
      '子进程 mutateRegistryRef 必须等待 applyUndo 释放状态锁后才能完成写入',
    );
    // 撤销先完成、子进程后写入：最终 registry 应精确保留子进程的 comp-a-after-undo
    const regAfterConcurrent = JSON.parse(readFileSync(mutA.path, 'utf8')) as {
      refs: Array<{ sourceKey: string; targetId: string }>;
    };
    assert.equal(regAfterConcurrent.refs.find((r) => r.sourceKey === 'claude-code:p25-a')?.targetId, 'comp-a-after-undo');

    // 场景 2：在 applyUndo 取锁前同键已被更新为新值 -> 拒绝撤销、不改文件、不写 undoneAt，恢复后仍可重试成功
    const hB = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:p25-b',
      target: 'codex',
      targetId: 'tb-v1',
      plannedPaths: [fileB],
      includeRegistry: true,
    });
    writeFileSync(fileB, '{"b":1}\n', 'utf8');
    const mutB1 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:p25-b',
        target: 'codex',
        targetId: 'tb-v1',
        targetPath: fileB,
        unit: 'rows',
        targetUnits: 1,
        sourceEvents: 1,
        sourceHead: 'eb1',
        updatedAt: '2026-12-09T01:00:00.000Z',
      },
      stateHome,
    );
    const recB = hB.finalize({ actualPaths: [fileB], registryDeltas: [mutB1.delta] });

    // 外部更新同键到 v2
    mutateRegistryRef(
      {
        sourceKey: 'claude-code:p25-b',
        target: 'codex',
        targetId: 'tb-v2',
        targetPath: fileB,
        unit: 'rows',
        targetUnits: 2,
        sourceEvents: 2,
        sourceHead: 'eb2',
        updatedAt: '2026-12-09T01:01:00.000Z',
      },
      stateHome,
    );

    await assert.rejects(() => applyUndo(recB, { stateHome }), /存在较新操作冲突/);
    assert.equal(existsSync(fileB), true, '冲突拒绝时不得删除文件');
    assert.equal(loadHistoryRecord(recB.id, stateHome)?.undoneAt, undefined, '冲突拒绝时不得写入 undoneAt');

    // 恢复同键回 v1 后再次重试撤销必须成功
    mutateRegistryRef(mutB1.delta.newEntry!, stateHome);
    const retryUndoB = await applyUndo(loadHistoryRecord(recB.id, stateHome)!, { stateHome });
    assert.equal(retryUndoB.deletedFiles.includes(fileB), true);
    assert.equal(existsSync(fileB), false);
    assert.ok(loadHistoryRecord(recB.id, stateHome)?.undoneAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-6: manifest.json 写入失败时 finalize 不标记 closed，重试不会误返回不可读的内存记录', () => {
  const dir = makeTempDir('sessionport-hist-p2-6-');
  const stateHome = join(dir, 'state');
  const targetFile = join(dir, 'target.jsonl');
  try {
    const handle = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:p26',
      target: 'codex',
      targetId: 't-p26',
      plannedPaths: [targetFile],
      includeRegistry: true,
    });
    writeFileSync(targetFile, '{"ok":true}\n', 'utf8');

    // 在 manifest.json 路径放置同名目录，跨平台稳定触发写入失败
    const blockingDir = join(handle.dir, 'manifest.json');
    mkdirSync(blockingDir, { recursive: true });

    assert.throws(() => handle.finalize({ actualPaths: [targetFile], registryDeltas: [] }));
    // 再次调用 finalize 绝不能因 closed 已被提前置 true 而静默返回内存对象
    assert.throws(() => handle.finalize({ actualPaths: [targetFile], registryDeltas: [] }));
    assert.equal(loadHistoryRecord(handle.id, stateHome), undefined);
    assert.equal(listHistory(stateHome, 10).length, 0);

    // 移除阻塞目录后重试 finalize 应成功持久化并可按 ID 读出
    rmSync(blockingDir, { recursive: true, force: true });
    const finalized = handle.finalize({ actualPaths: [targetFile], registryDeltas: [] });
    const loaded = loadHistoryRecord(finalized.id, stateHome);
    assert.ok(loaded, 'manifest.json 持久化成功后必须可按 ID 读回');
    assert.equal(loaded.id, handle.id);
    assert.equal(loaded.files.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history: 登记落盘前或最终清单写入失败后可安全重试，仍拒绝外部改写', async (t) => {
  const stateHome = makeTempDir('sessionport-undo-retry-');
  const original = {
    sourceKey: 'claude-code:undo-retry', target: 'cursor', targetId: 'composer',
    targetPath: join(stateHome, 'state.vscdb'), unit: 'rows', targetUnits: 1, sourceEvents: 1,
    sourceHead: 'v1', updatedAt: '2026-12-10T00:00:00Z',
  } as const;
  try {
    const { path } = mutateRegistryRef(original, stateHome);
    const handle = beginBackup({
      stateHome, action: 'sync', sourceKey: original.sourceKey, target: original.target,
      targetId: original.targetId, plannedPaths: [], includeRegistry: true,
    });
    const { delta } = mutateRegistryRef({ ...original, sourceHead: 'v2' }, stateHome);
    const record = handle.finalize({ registryDeltas: [delta] });
    const manifest = join(handle.dir, 'manifest.json');
    const rename = fs.renameSync;
    let failRegistry = true;
    const blocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === path && failRegistry) throw new Error('registry write failed');
      if (to === manifest && JSON.parse(readFileSync(from, 'utf8')).undoneAt) {
        throw new Error('final manifest failed');
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyUndo(record, { stateHome }), /registry write failed/);
      assert.equal(loadRegistry(stateHome).refs[0]?.sourceHead, 'v2');
      failRegistry = false;
      await assert.rejects(applyUndo(record, { stateHome }), /final manifest failed/);
      assert.equal(loadHistoryRecord(record.id, stateHome)?.undoneAt, undefined);
      assert.deepEqual(loadRegistry(stateHome).refs, [original]);
    } finally {
      blocked.mock.restore();
      syncBuiltinESMExports();
    }

    mutateRegistryRef({ ...original, sourceHead: 'v3' }, stateHome);
    await assert.rejects(applyUndo(record, { stateHome }), /冲突/);
    assert.equal(loadRegistry(stateHome).refs[0]?.sourceHead, 'v3');
    mutateRegistryRef(original, stateHome);
    mutateRegistryRef({ ...original, sourceKey: 'claude-code:unrelated' }, stateHome);
    const result = await applyUndo(record, { stateHome });
    assert.equal(result.registryRestored, true);
    assert.equal(loadRegistry(stateHome).refs.length, 2);
    const done = loadHistoryRecord(record.id, stateHome)!;
    assert.ok(done.undoneAt);
    assert.equal(done.undoProgress, undefined);
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test('P1-2: Cursor 恢复首次失败后重试撤销不把自身回滚判为冲突，最终恢复数据库与登记并仅在成功后写入 undoneAt', async () => {
  const dir = makeTempDir('sessionport-hist-p1-2-retry-');
  const stateHome = join(dir, 'state');
  const dbPath = join(dir, 'state.vscdb');
  const backup1 = join(dir, 'cursor-1.bak.json');
  const backup2 = join(dir, 'cursor-2.bak.json');
  writeFileSync(backup1, '{"v":1}', 'utf8');
  writeFileSync(backup2, '{"v":2}', 'utf8');
  try {
    // 1. 已有登记 v1
    const mutV1 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:cur-retry',
        target: 'cursor',
        targetId: 'comp-retry',
        targetPath: dbPath,
        unit: 'rows',
        targetUnits: 2,
        sourceEvents: 2,
        sourceHead: 'e2',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      stateHome,
    );

    // 2. 第二次覆盖写入并更新登记到 v2
    const h2 = beginBackup({
      stateHome,
      action: 'sync',
      sourceKey: 'claude-code:cur-retry',
      target: 'cursor',
      targetId: 'comp-retry',
      plannedPaths: [],
      includeRegistry: true,
    });
    const mutV2 = mutateRegistryRef(
      {
        sourceKey: 'claude-code:cur-retry',
        target: 'cursor',
        targetId: 'comp-retry',
        targetPath: dbPath,
        unit: 'rows',
        targetUnits: 6,
        sourceEvents: 6,
        sourceHead: 'e6',
        updatedAt: '2026-12-10T00:05:00.000Z',
      },
      stateHome,
    );
    const rec2 = h2.finalize({
      cursor: { dbPath, composerId: 'comp-retry', backupPath: backup2 },
      registryDeltas: [mutV2.delta],
    });

    // 首次撤销：模拟 Cursor SQLite 写锁超时抛错
    let calls = 0;
    await assert.rejects(
      () =>
        applyUndo(rec2, {
          stateHome,
          restoreCursor: async () => {
            calls += 1;
            throw new Error('SQLITE_BUSY: database is locked');
          },
        }),
      /SQLITE_BUSY/,
    );
    assert.equal(calls, 1);
    assert.equal(loadHistoryRecord(rec2.id, stateHome)?.undoneAt, undefined, '失败后不得写入 undoneAt');

    // 第二次重试撤销：Cursor 回调成功 -> 绝不因上次撤销而报冲突，数据库与 registry 均回退到 v1，且写入 undoneAt
    const restoredCursors: string[] = [];
    const retryRes = await applyUndo(loadHistoryRecord(rec2.id, stateHome)!, {
      stateHome,
      restoreCursor: async (p) => {
        restoredCursors.push(p);
      },
    });
    assert.equal(retryRes.cursorRestored, true);
    assert.equal(retryRes.registryRestored, true);
    assert.deepEqual(restoredCursors, [backup2]);
    assert.ok(loadHistoryRecord(rec2.id, stateHome)?.undoneAt, '重试成功后必须写入 undoneAt');

    const regAfter = JSON.parse(readFileSync(mutV1.path, 'utf8')) as {
      refs: Array<{ sourceKey: string; targetUnits: number; sourceHead: string }>;
    };
    assert.equal(regAfter.refs.length, 1);
    assert.equal(regAfter.refs[0]!.targetUnits, 2, 'registry 必须完整回退到覆盖前的 v1');
    assert.equal(regAfter.refs[0]!.sourceHead, 'e2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

