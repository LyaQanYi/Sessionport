import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  FileReadAllowlist,
  channelSchemas,
  createIpcHandlers,
  isLoopbackHttpUrl,
  type IpcEventLike,
  type IpcRuntimeDeps,
} from '../src/main/ipcValidation.ts';
import { readSession } from '../src/main/services.ts';

function fakeEvent(): IpcEventLike {
  return {
    sender: {
      isDestroyed: () => false,
      send: () => {},
    },
  };
}

function makeDeps(overrides: Partial<IpcRuntimeDeps> = {}): IpcRuntimeDeps {
  return {
    app: {
      getVersion: () => '0.1.23',
      getPath: () => tmpdir(),
      isPackaged: true,
      quit: () => {},
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    shell: {
      openPath: async () => '',
      showItemInFolder: () => {},
      openExternal: async () => {},
    },
    ...overrides,
  };
}

describe('IPC schema security boundaries (C-1, C-2, C-4, H-4)', () => {
  it('rejects arbitrary summaryCommand on all migration channels and accepts strict summaryEngine enum', () => {
    for (const channel of [
      'migrate:preview',
      'migrate:run',
      'migrate:previewFile',
      'migrate:runFile',
      'migrate:previewArchive',
      'migrate:runArchive',
    ] as const) {
      const base =
        channel.includes('File') || channel.includes('Archive')
          ? { filePath: '/tmp/sample.ir.json', target: 'dsh' }
          : { agent: 'codex', sessionId: 's1', target: 'dsh' };

      const bad = channelSchemas[channel].safeParse({
        ...base,
        summaryCommand: 'echo pwned > /tmp/pwned',
      });
      assert.equal(bad.success, false, `${channel} must reject summaryCommand`);

      const badEngine = channelSchemas[channel].safeParse({
        ...base,
        summaryEngine: 'sh -c id',
      });
      assert.equal(badEngine.success, false, `${channel} must reject invalid summaryEngine`);

      for (const engine of ['claude', 'codex'] as const) {
        const ok = channelSchemas[channel].safeParse({
          ...base,
          summaryEngine: engine,
        });
        assert.equal(ok.success, true, `${channel} should accept summaryEngine=${engine}`);
      }
    }
  });

  it('rejects Renderer-supplied outPath on export channels and stateHome on state/history/migrate channels', () => {
    assert.equal(
      channelSchemas['sessions:exportFile'].safeParse({
        agent: 'codex',
        sessionId: 's1',
        outPath: '/tmp/evil.json',
      }).success,
      false,
    );
    assert.equal(
      channelSchemas['sessions:exportArchive'].safeParse({
        items: [{ agent: 'codex', sessionId: 's1' }],
        outPath: '/tmp/evil.zip',
      }).success,
      false,
    );
    assert.equal(channelSchemas['history:list'].safeParse({ stateHome: '/tmp/evil-state' }).success, false);
    assert.equal(channelSchemas['history:undo'].safeParse({ stateHome: '/tmp/evil-state' }).success, false);
    assert.equal(
      channelSchemas['migrate:run'].safeParse({
        agent: 'codex',
        sessionId: 's1',
        target: 'claude-code',
        stateHome: '/tmp/evil-state',
      }).success,
      false,
    );
    assert.equal(
      channelSchemas['migrate:mergeBackRun'].safeParse({
        agent: 'codex',
        sessionId: 's1',
        target: 'claude-code',
        stateHome: '/tmp/evil-state',
      }).success,
      false,
    );
  });

  it('validates lsAddress as strictly loopback http/https without credentials', () => {
    assert.equal(isLoopbackHttpUrl('http://localhost:42000'), true);
    assert.equal(isLoopbackHttpUrl('https://localhost:42000/rpc'), true);
    assert.equal(isLoopbackHttpUrl('http://127.0.0.1:42000'), true);
    assert.equal(isLoopbackHttpUrl('http://[::1]:42000'), true);

    assert.equal(isLoopbackHttpUrl('http://evil.example.com:9999'), false);
    assert.equal(isLoopbackHttpUrl('https://169.254.169.254/latest/meta-data'), false);
    assert.equal(isLoopbackHttpUrl('http://127.0.0.2:42000'), false);
    assert.equal(isLoopbackHttpUrl('file:///etc/passwd'), false);
    assert.equal(isLoopbackHttpUrl('http://user:pass@127.0.0.1:42000'), false);
    assert.equal(isLoopbackHttpUrl('http://127.0.0.1:42000/\x00'), false);

    assert.equal(
      channelSchemas['migrate:run'].safeParse({
        agent: 'codex',
        sessionId: 's1',
        target: 'antigravity',
        lsAddress: 'http://evil.example.invalid:9999',
      }).success,
      false,
    );
    assert.equal(
      channelSchemas['migrate:run'].safeParse({
        agent: 'codex',
        sessionId: 's1',
        target: 'antigravity',
        handoffOnly: false,
        createConversation: true,
        lsAddress: 'http://127.0.0.1:42000',
      }).success,
      true,
    );
  });

  it('rejects renderer-supplied asset URLs on updater:downloadAndInstall', () => {
    const injected = channelSchemas['updater:downloadAndInstall'].safeParse({
      tag: 'v0.1.24',
      version: '0.1.24',
      releaseUrl: 'https://github.com/LyaQanYi/Sessionport/releases/tag/v0.1.24',
      primaryAsset: {
        name: 'evil.exe',
        url: 'https://objects.githubusercontent.com/attacker/evil.exe',
        size: 100,
      },
    });
    assert.equal(injected.success, false);

    const injectedChecksum = channelSchemas['updater:downloadAndInstall'].safeParse({
      tag: 'v0.1.24',
      checksumAsset: {
        name: 'SHA256SUMS.txt',
        url: 'https://objects.githubusercontent.com/attacker/SHA256SUMS.txt',
        size: 64,
      },
    });
    assert.equal(injectedChecksum.success, false);

    assert.equal(channelSchemas['updater:downloadAndInstall'].safeParse({ tag: 'v0.1.24', version: '0.1.24' }).success, true);
    assert.equal(channelSchemas['updater:downloadAndInstall'].safeParse({}).success, true);
  });

  it('authorizes all 6 file-reading IPC channels exclusively via dialog:pickIrFile allowlist', async () => {
    const allowlist = new FileReadAllowlist();
    const pickedPath = '/tmp/authorized-sample.ir.json';
    const unpickedPath = '/etc/passwd';
    const inspected: string[] = [];

    const handlers = createIpcHandlers(
      makeDeps({
        allowlist,
        dialog: {
          showOpenDialog: async () => ({ canceled: false, filePaths: [pickedPath] }),
          showSaveDialog: async () => ({ canceled: true }),
        },
        services: {
          inspectIrFile: async (fp) => {
            inspected.push(fp);
            return {
              filePath: fp,
              irVersion: '0.1',
              sourceAgent: 'codex',
              sessionId: 's1',
              events: 1,
              totalEvents: 1,
              children: 0,
            };
          },
          inspectImportArchive: async (fp) => {
            inspected.push(fp);
            return {
              filePath: fp,
              manifest: {
                format: 'sessionport-archive',
                archiveVersion: '1',
                createdAt: new Date().toISOString(),
                exportedCount: 0,
                sessions: [],
              },
              uniqueCwds: [],
            };
          },
          previewImportFile: async () => {
            throw new Error('should not be called for unauthorized path');
          },
          runImportFile: async () => {
            throw new Error('should not be called for unauthorized path');
          },
          previewImportArchive: async () => {
            throw new Error('should not be called for unauthorized path');
          },
          runImportArchive: async () => {
            throw new Error('should not be called for unauthorized path');
          },
        },
      }),
    );

    const fileReadChannels = [
      { ch: 'sessions:inspectFile' as const, payload: { filePath: unpickedPath } },
      { ch: 'sessions:inspectArchive' as const, payload: { filePath: unpickedPath } },
      { ch: 'migrate:previewFile' as const, payload: { filePath: unpickedPath, target: 'codex' } },
      { ch: 'migrate:runFile' as const, payload: { filePath: unpickedPath, target: 'codex' } },
      { ch: 'migrate:previewArchive' as const, payload: { filePath: unpickedPath, target: 'codex' } },
      { ch: 'migrate:runArchive' as const, payload: { filePath: unpickedPath, target: 'codex' } },
    ];

    for (const { ch, payload } of fileReadChannels) {
      const res = await handlers[ch](fakeEvent(), payload);
      assert.equal(res.ok, false, `${ch} must reject unauthorized path`);
      if (!res.ok) assert.equal(res.code, 'ipc.unauthorizedPath');
    }

    // Picking via dialog authorizes the selected path
    const pickRes = await handlers['dialog:pickIrFile'](fakeEvent(), {});
    assert.equal(pickRes.ok, true);

    const okRes = await handlers['sessions:inspectFile'](fakeEvent(), { filePath: pickedPath });
    assert.equal(okRes.ok, true);
    assert.equal(inspected.length, 1);
  });

  it('supports offset + limit pagination on sessions:read without exceeding limit max(2000)', async () => {
    assert.equal(
      channelSchemas['sessions:read'].safeParse({
        agent: 'claude-code',
        nativePath: '/tmp/s.jsonl',
        limit: 300,
        offset: 2100,
      }).success,
      true,
    );
    assert.equal(
      channelSchemas['sessions:read'].safeParse({
        agent: 'claude-code',
        nativePath: '/tmp/s.jsonl',
        limit: 2100,
      }).success,
      false,
    );
    assert.equal(
      channelSchemas['sessions:read'].safeParse({
        agent: 'claude-code',
        nativePath: '/tmp/s.jsonl',
        limit: 300,
        offset: -1,
      }).success,
      false,
    );

    // End-to-end pagination against a synthetic Claude JSONL session with 5 events
    const dir = mkdtempSync(join(tmpdir(), 'sesp-ipc-page-'));
    try {
      const sessionFile = join(dir, 'paginated.jsonl');
      const lines: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        lines.push(
          JSON.stringify({
            type: i % 2 === 0 ? 'user' : 'assistant',
            uuid: `u-${i}`,
            parentUuid: i === 0 ? null : `u-${i - 1}`,
            sessionId: 'paginated',
            timestamp: new Date(1700000000000 + i * 1000).toISOString(),
            cwd: '/tmp',
            version: '2.1.312',
            isSidechain: false,
            message: {
              role: i % 2 === 0 ? 'user' : 'assistant',
              content: [{ type: 'text', text: `msg-${i}` }],
            },
          }),
        );
      }
      writeFileSync(sessionFile, lines.join('\n') + '\n', 'utf8');

      const page1 = await readSession('claude-code', { nativePath: sessionFile }, 2, undefined, 0);
      assert.equal(page1.totalEvents, 5);
      assert.equal(page1.events.length, 2);
      assert.equal(page1.events[0]?.text, 'msg-0');
      assert.equal(page1.events[1]?.text, 'msg-1');
      assert.equal(page1.truncated, true);
      assert.equal(page1.offset, 0);

      const page2 = await readSession('claude-code', { nativePath: sessionFile }, 2, undefined, 2);
      assert.equal(page2.events.length, 2);
      assert.equal(page2.events[0]?.text, 'msg-2');
      assert.equal(page2.events[1]?.text, 'msg-3');
      assert.equal(page2.truncated, true);
      assert.equal(page2.offset, 2);

      const page3 = await readSession('claude-code', { nativePath: sessionFile }, 2, undefined, 4);
      assert.equal(page3.events.length, 1);
      assert.equal(page3.events[0]?.text, 'msg-4');
      assert.equal(page3.truncated, false);
      assert.equal(page3.offset, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
