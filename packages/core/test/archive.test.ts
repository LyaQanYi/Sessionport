import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';

import {
  IR_VERSION,
  applyCwdRemapToBundle,
  buildSessionArchive,
  crc32,
  createZipBuffer,
  inspectSessionArchiveBuffer,
  isZipBuffer,
  parseCwdRemapArg,
  parseSessionArchive,
  readZipEntries,
  remapCwdPath,
} from '../src/index.ts';
import type { IrBundle } from '../src/index.ts';

function makeBundle(id: string, agent: 'claude-code' | 'codex', cwd: string | undefined, title: string): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: '2026-12-03T00:00:00.000Z',
    root: {
      id: 'ir_' + id,
      source: {
        agent,
        nativeSessionId: id,
        nativePath: '/tmp/' + id + '.jsonl',
      },
      meta: {
        ...(cwd !== undefined ? { cwd } : {}),
        title,
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:05:00.000Z',
      },
      events: [
        {
          id: 'e1',
          parentId: null,
          at: '2026-12-03T00:00:00.000Z',
          kind: 'message',
          role: 'user',
          parts: [{ type: 'text', text: 'hello from ' + id }],
        },
        {
          id: 'e2',
          parentId: 'e1',
          at: '2026-12-03T00:00:02.000Z',
          kind: 'message',
          role: 'assistant',
          parts: [{ type: 'text', text: 'done ' + id }],
        },
      ],
      head: 'e2',
      notices: [],
    },
    children: [
      {
        parentSessionId: 'ir_' + id,
        label: 'explore',
        session: {
          id: 'child_' + id,
          source: { agent, nativeSessionId: id + '-child' },
          meta: { ...(cwd !== undefined ? { cwd } : {}), title: 'Child of ' + title },
          events: [
            {
              id: 'ce1',
              parentId: null,
              at: '2026-12-03T00:00:01.000Z',
              kind: 'message',
              role: 'user',
              parts: [{ type: 'text', text: 'child task' }],
            },
          ],
          head: 'ce1',
          notices: [],
        },
      },
    ],
  };
}

/** 构造可自定义条目名的原始 ZIP（用于安全测试：Zip-Slip / Zip-Bomb） */
function buildRawZipForSecurityTest(rawName: string, payload: Buffer, declaredUncompressedSize?: number): Buffer {
  const nameBytes = Buffer.from(rawName, 'utf8');
  const deflated = deflateRawSync(payload);
  const crc = crc32(payload);
  const uncomp = declaredUncompressedSize ?? payload.length;

  const local = Buffer.allocUnsafe(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(uncomp, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);
  nameBytes.copy(local, 30);

  const cdOffset = local.length + deflated.length;
  const cd = Buffer.allocUnsafe(46 + nameBytes.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt16LE(0, 12);
  cd.writeUInt16LE(0, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(deflated.length, 20);
  cd.writeUInt32LE(uncomp, 24);
  cd.writeUInt16LE(nameBytes.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(0, 42);
  nameBytes.copy(cd, 46);

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([local, deflated, cd, eocd]);
}

test('zip codec: UTF-8 中文路径 + deflate/store 往返与 CRC 校验', () => {
  const repeated = Buffer.from('A'.repeat(400), 'utf8');
  const tiny = Buffer.from('ok', 'utf8');
  const empty = Buffer.alloc(0);

  const zip = createZipBuffer([
    { name: '目录/会话记录.json', data: repeated },
    { name: 'tiny.txt', data: tiny },
    { name: 'empty.txt', data: empty },
  ]);
  assert.equal(isZipBuffer(zip), true);

  const map = readZipEntries(zip);
  assert.equal(map.size, 3);
  assert.equal(map.get('目录/会话记录.json')?.toString('utf8'), repeated.toString('utf8'));
  assert.equal(map.get('tiny.txt')?.toString('utf8'), 'ok');
  assert.equal(map.get('empty.txt')?.length, 0);

  // 篡改内容后 CRC-32 应报错
  const corrupted = Buffer.from(zip);
  const tinyPos = corrupted.indexOf(Buffer.from('ok', 'utf8'));
  assert.ok(tinyPos > 0);
  corrupted[tinyPos] = 0x78;
  assert.throws(() => readZipEntries(corrupted), /CRC-32/);
});

test('zip security: 拒绝 Zip-Slip 路径穿越与超出大小上限的 Zip-Bomb', () => {
  const traversalZip = buildRawZipForSecurityTest('../evil.json', Buffer.from('{}'));
  assert.throws(() => readZipEntries(traversalZip), /Zip-Slip/);

  const absZip = buildRawZipForSecurityTest('/etc/passwd', Buffer.from('nope'));
  assert.throws(() => readZipEntries(absZip), /Zip-Slip/);

  const big = Buffer.alloc(2048, 0x41);
  const bombZip = buildRawZipForSecurityTest('huge.json', big);
  assert.throws(() => readZipEntries(bombZip, { maxEntryBytes: 512 }), /超出限制/);
  assert.throws(() => readZipEntries(bombZip, { maxTotalBytes: 1024 }), /总体积超出/);
});

test('archive: buildSessionArchive -> inspectSessionArchiveBuffer -> parseSessionArchive 与无 manifest 回退', () => {
  const b1 = makeBundle('s1', 'claude-code', '/Users/alice/work/repo-a', '会话 A');
  const b2 = makeBundle('s2', 'codex', '/Users/alice/work/repo-b', '会话 B');
  const { buffer, manifest } = buildSessionArchive([b1, b2], {
    warnings: [{ agent: 'qoder', sessionId: 'bad-1', reason: 'damaged' }],
  });

  assert.equal(manifest.exportedCount, 2);
  assert.equal(manifest.sessions.length, 2);
  assert.equal(manifest.warnings?.length, 1);

  const inspected = inspectSessionArchiveBuffer(buffer);
  assert.equal(inspected.exportedCount, 2);
  assert.equal(inspected.sessions[0]!.sourceAgent, 'claude-code');
  assert.equal(inspected.sessions[1]!.sourceAgent, 'codex');

  const parsed = parseSessionArchive(buffer);
  assert.equal(parsed.bundles.length, 2);
  assert.equal(parsed.bundles[0]!.bundle.root.meta.title, '会话 A');
  assert.equal(parsed.bundles[1]!.bundle.root.meta.title, '会话 B');

  // 手动压缩几个 .ir.json（不含 manifest.json，且含 macOS __MACOSX/ 噪音）
  const rawZip = createZipBuffer([
    { name: '__MACOSX/._s1.ir.json', data: Buffer.from('noise') },
    { name: 'exported/s1.ir.json', data: JSON.stringify(b1) },
    { name: 'exported/s2.ir.json', data: JSON.stringify(b2) },
  ]);
  const fallback = parseSessionArchive(rawZip);
  assert.equal(fallback.manifest.exportedCount, 2);
  assert.equal(fallback.bundles.length, 2);
  assert.equal(fallback.bundles[0]!.bundle.root.source.nativeSessionId, 's1');
});

test('cwd remapping: 最长前缀优先、目录边界隔离、Windows<->POSIX 分隔符与 fallback/override-all', () => {
  assert.deepEqual(parseCwdRemapArg('/old=/new'), { from: '/old', to: '/new' });
  assert.throws(() => parseCwdRemapArg('badarg'), /<旧路径前缀>=<新路径前缀>/);

  // 段边界防护：/Users/al 不能匹配 /Users/alice/repo
  assert.equal(
    remapCwdPath('/Users/alice/repo', {
      rules: [
        { from: '/Users/al', to: '/Users/wrong' },
        { from: '/Users/alice', to: '/home/bob' },
        { from: '/Users/alice/repo', to: '/home/bob/special-repo' },
      ],
    }),
    '/home/bob/special-repo',
  );

  // /Users/al 对 /Users/alice/repo 未命中任何匹配规则时保持原样
  assert.equal(
    remapCwdPath('/Users/alice/repo', {
      rules: [{ from: '/Users/al', to: '/Users/wrong' }],
    }),
    '/Users/alice/repo',
  );

  // Windows <-> POSIX 大小写不敏感匹配 + 目标分隔符保留
  assert.equal(
    remapCwdPath('C:\\Users\\Alice\\Work\\app', {
      rules: [{ from: 'c:\\users\\alice\\work', to: '/Users/bob/dev' }],
    }),
    '/Users/bob/dev/app',
  );
  assert.equal(
    remapCwdPath('/Users/alice/work/app/sub', {
      rules: [{ from: '/Users/alice/work', to: 'D:\\Projects' }],
    }),
    'D:\\Projects\\app\\sub',
  );

  // fallback vs override-all
  assert.equal(
    remapCwdPath('/unmatched/path', {
      rules: [{ from: '/old', to: '/new' }],
      overrideCwd: '/fallback/dir',
      mode: 'fallback',
    }),
    '/fallback/dir',
  );
  assert.equal(
    remapCwdPath(undefined, {
      overrideCwd: '/fallback/dir',
      mode: 'fallback',
    }),
    '/fallback/dir',
  );
  assert.equal(
    remapCwdPath('/old/repo', {
      rules: [{ from: '/old', to: '/new' }],
      overrideCwd: '/forced/dir',
      mode: 'override-all',
    }),
    '/forced/dir',
  );

  // applyCwdRemapToBundle 不原地修改入参，同时重映射子会话 cwd
  const original = makeBundle('s1', 'claude-code', '/Users/old/ws/proj', 'Test');
  const applied = applyCwdRemapToBundle(original, {
    rules: [{ from: '/Users/old/ws', to: '/home/new/ws' }],
  });
  assert.equal(applied.changed, true);
  assert.equal(applied.originalCwd, '/Users/old/ws/proj');
  assert.equal(applied.remappedCwd, '/home/new/ws/proj');
  assert.equal(applied.bundle.root.meta.cwd, '/home/new/ws/proj');
  assert.equal(applied.bundle.children[0]!.session.meta.cwd, '/home/new/ws/proj');
  assert.equal(original.root.meta.cwd, '/Users/old/ws/proj');
});
