import { app, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { officialAppLaunchTarget } from '@sessionport/core';
import { AppError } from './errors.ts';
import {
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  checkForUpdates,
  downloadAndInstallUpdate,
  isTrustedDownloadUrl,
  isTrustedReleasePageUrl,
  type UpdateProgressEvent,
} from './updater.ts';
import {
  detectHomes,
  exportSessionToFile,
  exportSessionsToArchive,
  getDoctorReport,
  inspectImportArchive,
  inspectIrFile,
  listBackups,
  listSessions,
  officialImports,
  officialVerify,
  pathsInfo,
  previewImportArchive,
  previewImportFile,
  previewMergeBack,
  previewMigration,
  readSession,
  readableAgents,
  runImportArchive,
  runImportFile,
  runMergeBack,
  runMigration,
  undoBackup,
  writableAgents,
} from './services.ts';
import type { BatchImportOptions, MergeBackOptions, MigrationOptions } from './services.ts';

const agentSchema = z.enum([
  'claude-code',
  'claude-desktop',
  'command-code',
  'dsh',
  'codex',
  'opencode',
  'kimi-code',
  'cursor',
  'qoder',
  'qoder-cn',
  'workbuddy',
  'antigravity',
  'step-code',
  'devin',
]);

const cwdRemapSchema = z.object({
  rules: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
  overrideCwd: z.string().optional(),
  mode: z.enum(['fallback', 'override-all']).optional(),
});

const migrateTargetOptionsShape = {
  target: agentSchema,
  home: z.string().optional(),
  cwd: z.string().optional(),
  cwdRemap: cwdRemapSchema.optional(),
  model: z.string().optional(),
  register: z.boolean().optional(),
  includeChildren: z.boolean().optional(),
  normalizeTools: z.boolean().optional(),
  stateHome: z.string().optional(),
  onDiverged: z.enum(['auto', 'force', 'fork']).optional(),
  slim: z.boolean().optional(),
  compact: z.boolean().optional(),
  compactBudgetChars: z.number().int().positive().optional(),
  compactKeepRecentSteps: z.number().int().positive().optional(),
  summaryCommand: z.string().optional(),
  handoffOnly: z.boolean().optional(),
  lsAddress: z.string().optional(),
  csrfToken: z.string().optional(),
  projectId: z.string().optional(),
  maxChars: z.number().int().positive().optional(),
};

const migrateInputSchema = z.object({
  agent: agentSchema,
  nativePath: z.string().optional(),
  sessionId: z.string().optional(),
  ...migrateTargetOptionsShape,
});

const fileMigrateInputSchema = z.object({
  filePath: z.string().min(1),
  ...migrateTargetOptionsShape,
});

const archiveMigrateInputSchema = z.object({
  filePath: z.string().min(1),
  entryIds: z.array(z.string()).optional(),
  ...migrateTargetOptionsShape,
});

const updateAssetSchema = z.object({
  name: z.string().min(1),
  url: z.string().refine(isTrustedDownloadUrl, 'Untrusted download URL'),
  size: z.number().nonnegative(),
});

function extractMigrationOptions(
  input:
    | z.infer<typeof migrateInputSchema>
    | z.infer<typeof fileMigrateInputSchema>
    | z.infer<typeof archiveMigrateInputSchema>,
): MigrationOptions {
  return {
    home: input.home,
    cwd: input.cwd,
    cwdRemap: input.cwdRemap,
    model: input.model,
    register: input.register,
    includeChildren: input.includeChildren,
    normalizeTools: input.normalizeTools,
    stateHome: input.stateHome,
    onDiverged: input.onDiverged,
    slim: input.slim,
    compact: input.compact,
    compactBudgetChars: input.compactBudgetChars,
    compactKeepRecentSteps: input.compactKeepRecentSteps,
    summaryCommand: input.summaryCommand,
    handoffOnly: input.handoffOnly,
    lsAddress: input.lsAddress,
    csrfToken: input.csrfToken,
    projectId: input.projectId,
    maxChars: input.maxChars,
  };
}

const mergeBackInputSchema = z.object({
  agent: agentSchema,
  nativePath: z.string().optional(),
  sessionId: z.string().optional(),
  target: agentSchema,
  home: z.string().optional(),
  targetHome: z.string().optional(),
  stateHome: z.string().optional(),
  normalizeTools: z.boolean().optional(),
  appendDiverged: z.boolean().optional(),
});

function extractMergeBackOptions(input: z.infer<typeof mergeBackInputSchema>): MergeBackOptions {
  return {
    home: input.home,
    targetHome: input.targetHome,
    stateHome: input.stateHome,
    normalizeTools: input.normalizeTools,
    appendDiverged: input.appendDiverged,
  };
}

const channelSchemas = {
  'sessions:list': z.object({}).default({}),
  'sessions:read': z.object({
    agent: agentSchema,
    nativePath: z.string().optional(),
    sessionId: z.string().optional(),
    limit: z.number().int().positive().max(2000).optional(),
    /** 读子代理会话时传 IR child session id（不传则读根会话） */
    childId: z.string().optional(),
  }),
  'sessions:exportFile': z.object({
    agent: agentSchema,
    nativePath: z.string().optional(),
    sessionId: z.string().optional(),
    defaultFileName: z.string().optional(),
    outPath: z.string().optional(),
  }),
  'sessions:exportArchive': z.object({
    items: z
      .array(
        z.object({
          agent: agentSchema,
          nativePath: z.string().optional(),
          sessionId: z.string().optional(),
          title: z.string().optional(),
        }),
      )
      .min(1),
    defaultFileName: z.string().optional(),
    outPath: z.string().optional(),
  }),
  'sessions:inspectFile': z.object({ filePath: z.string().min(1) }),
  'sessions:inspectArchive': z.object({ filePath: z.string().min(1) }),
  'dialog:pickIrFile': z.object({}).default({}),
  'dialog:pickDirectory': z.object({}).default({}),
  'migrate:preview': migrateInputSchema,
  'migrate:run': migrateInputSchema,
  'migrate:previewFile': fileMigrateInputSchema,
  'migrate:runFile': fileMigrateInputSchema,
  'migrate:previewArchive': archiveMigrateInputSchema,
  'migrate:runArchive': archiveMigrateInputSchema,
  'migrate:mergeBackPreview': mergeBackInputSchema,
  'migrate:mergeBackRun': mergeBackInputSchema,
  'history:list': z.object({
    stateHome: z.string().optional(),
    limit: z.number().int().positive().max(200).optional(),
  }).default({}),
  'history:undo': z.object({
    opId: z.string().optional(),
    stateHome: z.string().optional(),
    dryRun: z.boolean().optional(),
  }).default({}),
  'app:capabilities': z.object({}).default({}),
  'app:paths': z.object({}).default({}),
  'app:doctor': z.object({ refresh: z.boolean().optional() }).default({}),
  'app:openPath': z.object({ key: z.enum(['kimi', 'claude', 'claudeDesktop', 'commandCode', 'dsh', 'codex', 'opencode', 'cursor', 'qoder', 'qoderCn', 'workbuddy', 'antigravity', 'stepCode', 'devin', 'registry']) }),
  'official:list': z.object({}).default({}),
  'official:verify': z.object({ target: z.enum(['zcode', 'qoder', 'qoder-cn', 'codex', 'cursor']), cwd: z.string().optional(), title: z.string().optional() }),
  'official:open': z.object({ target: z.enum(['zcode', 'qoder', 'qoder-cn', 'codex', 'cursor', 'antigravity']) }),
  'updater:check': z
    .object({
      channel: z.enum(['stable', 'beta']).default('stable'),
      locale: z.enum(['zh-CN', 'en-US']).optional(),
    })
    .default({ channel: 'stable' }),
  'updater:downloadAndInstall': z.object({
    version: z.string().min(1),
    tag: z.string().min(1),
    releaseUrl: z.string().refine(isTrustedReleasePageUrl, 'Untrusted release URL'),
    primaryAsset: updateAssetSchema.optional(),
    fallbackAsset: updateAssetSchema.optional(),
    checksumAsset: updateAssetSchema.optional(),
  }),
  'updater:openRelease': z.object({ url: z.string().optional() }).default({}),
} as const;

type Channel = keyof typeof channelSchemas;

/** 每个 IPC handler 先 zod 校验，再执行；错误统一转成 { ok:false, error } */
export function registerIpc(): void {
  ipcMain.handle('sessions:list', async () => wrap(() => listSessions()));
  ipcMain.handle('sessions:read', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['sessions:read'].parse(payload);
    return readSession(input.agent, { nativePath: input.nativePath, sessionId: input.sessionId }, input.limit, input.childId);
  }));
  ipcMain.handle('dialog:pickIrFile', async () => wrap(async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Sessionport IR / Archive', extensions: ['json', 'zip'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true as const };
    return { canceled: false as const, filePath: res.filePaths[0]! };
  }));
  ipcMain.handle('dialog:pickDirectory', async () => wrap(async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true as const };
    return { canceled: false as const, dirPath: res.filePaths[0]! };
  }));
  ipcMain.handle('sessions:exportFile', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['sessions:exportFile'].parse(payload);
    let outPath = input.outPath;
    if (!outPath) {
      const baseSlug = (input.defaultFileName ?? `${input.agent}-${input.sessionId ?? 'session'}`)
        .replace(/[^a-zA-Z0-9._-]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .slice(0, 64) || 'session';
      const fileName = baseSlug.endsWith('.ir.json') ? baseSlug : `${baseSlug}.ir.json`;
      const defaultDir = app.getPath('downloads') || join(homedir(), 'Downloads');
      const saved = await dialog.showSaveDialog({
        defaultPath: join(defaultDir, fileName),
        filters: [{ name: 'Sessionport IR', extensions: ['json'] }],
      });
      if (saved.canceled || !saved.filePath) return { canceled: true as const };
      outPath = saved.filePath;
    }
    const exported = await exportSessionToFile(input.agent, { nativePath: input.nativePath, sessionId: input.sessionId }, outPath);
    return { canceled: false as const, ...exported };
  }));
  ipcMain.handle('sessions:exportArchive', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['sessions:exportArchive'].parse(payload);
    let outPath = input.outPath;
    if (!outPath) {
      const stamp = new Date().toISOString().slice(0, 10);
      const baseSlug = (input.defaultFileName ?? `sessionport-backup-${stamp}`)
        .replace(/[^a-zA-Z0-9._-]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .slice(0, 64) || 'sessionport-backup';
      const fileName = baseSlug.endsWith('.zip') ? baseSlug : `${baseSlug}.zip`;
      const defaultDir = app.getPath('downloads') || join(homedir(), 'Downloads');
      const saved = await dialog.showSaveDialog({
        defaultPath: join(defaultDir, fileName),
        filters: [{ name: 'Sessionport Archive', extensions: ['zip'] }],
      });
      if (saved.canceled || !saved.filePath) return { canceled: true as const };
      outPath = saved.filePath;
    }
    const exported = await exportSessionsToArchive(input.items, outPath);
    return { canceled: false as const, ...exported };
  }));
  ipcMain.handle('sessions:inspectFile', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['sessions:inspectFile'].parse(payload);
    return inspectIrFile(input.filePath);
  }));
  ipcMain.handle('sessions:inspectArchive', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['sessions:inspectArchive'].parse(payload);
    return inspectImportArchive(input.filePath);
  }));
  ipcMain.handle('migrate:preview', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:preview'].parse(payload);
    return previewMigration(
      input.agent,
      { nativePath: input.nativePath, sessionId: input.sessionId },
      input.target,
      extractMigrationOptions(input),
    );
  }));
  ipcMain.handle('migrate:run', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:run'].parse(payload);
    return runMigration(
      input.agent,
      { nativePath: input.nativePath, sessionId: input.sessionId },
      input.target,
      extractMigrationOptions(input),
    );
  }));
  ipcMain.handle('migrate:previewFile', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:previewFile'].parse(payload);
    return previewImportFile(input.filePath, input.target, extractMigrationOptions(input));
  }));
  ipcMain.handle('migrate:runFile', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:runFile'].parse(payload);
    return runImportFile(input.filePath, input.target, extractMigrationOptions(input));
  }));
  ipcMain.handle('migrate:previewArchive', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:previewArchive'].parse(payload);
    const opts: BatchImportOptions = {
      ...extractMigrationOptions(input),
      ...(input.entryIds !== undefined ? { entryIds: input.entryIds } : {}),
    };
    return previewImportArchive(input.filePath, input.target, opts);
  }));
  ipcMain.handle('migrate:runArchive', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:runArchive'].parse(payload);
    const opts: BatchImportOptions = {
      ...extractMigrationOptions(input),
      ...(input.entryIds !== undefined ? { entryIds: input.entryIds } : {}),
    };
    return runImportArchive(input.filePath, input.target, opts);
  }));
  ipcMain.handle('migrate:mergeBackPreview', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:mergeBackPreview'].parse(payload);
    return previewMergeBack(
      input.agent,
      { nativePath: input.nativePath, sessionId: input.sessionId },
      input.target,
      extractMergeBackOptions(input),
    );
  }));
  ipcMain.handle('migrate:mergeBackRun', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['migrate:mergeBackRun'].parse(payload);
    return runMergeBack(
      input.agent,
      { nativePath: input.nativePath, sessionId: input.sessionId },
      input.target,
      extractMergeBackOptions(input),
    );
  }));
  ipcMain.handle('history:list', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['history:list'].parse(payload ?? {});
    return listBackups(input.stateHome, input.limit);
  }));
  ipcMain.handle('history:undo', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['history:undo'].parse(payload ?? {});
    return undoBackup(input.opId, { stateHome: input.stateHome, dryRun: input.dryRun });
  }));
  ipcMain.handle('app:capabilities', async () => wrap(() => ({
    readable: readableAgents(),
    writable: writableAgents(),
    homes: detectHomes(),
    antigravityApiAvailable: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
  })));
  ipcMain.handle('official:list', async () => wrap(() => officialImports()));
  ipcMain.handle('official:verify', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['official:verify'].parse(payload);
    return officialVerify(input.target, { cwd: input.cwd, title: input.title });
  }));
  ipcMain.handle('official:open', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['official:open'].parse(payload);
    const launch = officialAppLaunchTarget(input.target);
    if (process.platform === 'darwin') {
      const runOpen = (args: string[]) =>
        new Promise<boolean>((resolve) => {
          const child = spawn('open', args, { stdio: 'ignore' });
          child.on('exit', (code) => resolve(code === 0));
          child.on('error', () => resolve(false));
        });
      if (launch.darwinBundleId !== undefined && (await runOpen(['-b', launch.darwinBundleId]))) {
        return { opened: true };
      }
      return { opened: await runOpen(['-a', launch.darwinAppName]) };
    }
    if (process.platform === 'win32') {
      if (launch.windowsExePath) {
        const error = await shell.openPath(launch.windowsExePath);
        return { opened: error === '' };
      }
      return new Promise<{ opened: boolean }>((resolve) => {
        const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'start', '', launch.windowsCommand], {
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('exit', (code) => resolve({ opened: code === 0 }));
        child.on('error', () => resolve({ opened: false }));
      });
    }
    return new Promise<{ opened: boolean }>((resolve) => {
      const child = spawn(launch.linuxCommand, [], { detached: true, stdio: 'ignore' });
      child.on('spawn', () => {
        child.unref();
        resolve({ opened: true });
      });
      child.on('error', () => resolve({ opened: false }));
    });
  }));
  ipcMain.handle('app:paths', async () => wrap(() => {
    const info = pathsInfo();
    return { ...info, version: app.getVersion(), electron: process.versions.electron ?? '' };
  }));
  ipcMain.handle('app:doctor', async (_event, payload: unknown) => wrap(() => {
    const input = channelSchemas['app:doctor'].parse(payload ?? {});
    return getDoctorReport({ refresh: input.refresh, sessionportVersion: app.getVersion() });
  }));
  ipcMain.handle('app:openPath', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['app:openPath'].parse(payload);
    const info = pathsInfo();
    const target = input.key === 'registry' ? info.registryDir : info.homes[input.key]?.path;
    if (!target) throw new AppError('path.unknown', '未知目录: ' + input.key, { key: input.key });
    if (!existsSync(target)) throw new AppError('path.notFound', '目录不存在: ' + target, { path: target });
    const error = await shell.openPath(target);
    if (error) throw new AppError('path.openFailed', error, { message: error });
    return { opened: target };
  }));
  ipcMain.handle('updater:check', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['updater:check'].parse(payload ?? {});
    return checkForUpdates(input.channel, {
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      locale: input.locale,
    });
  }));
  ipcMain.handle('updater:downloadAndInstall', async (event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['updater:downloadAndInstall'].parse(payload);
    return downloadAndInstallUpdate(input, {
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      downloadsDir: app.getPath('downloads'),
      onProgress: (progress: UpdateProgressEvent) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('updater:progress', progress);
        }
      },
      openPath: (targetPath) => shell.openPath(targetPath),
      showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      openExternal: (url) => shell.openExternal(url),
      quitApp: () => app.quit(),
    });
  }));
  ipcMain.handle('updater:openRelease', async (_event, payload: unknown) => wrap(async () => {
    const input = channelSchemas['updater:openRelease'].parse(payload ?? {});
    const targetUrl =
      input.url === 'repo'
        ? GITHUB_REPO_URL
        : input.url && isTrustedReleasePageUrl(input.url)
          ? input.url
          : GITHUB_RELEASES_URL;
    await shell.openExternal(targetUrl);
    return { opened: targetUrl };
  }));
}

interface IpcFailure {
  ok: false;
  error: string;
  code?: string;
  params?: Record<string, unknown>;
}

async function wrap<T>(run: () => Promise<T> | T): Promise<{ ok: true; data: T } | IpcFailure> {
  try {
    return { ok: true, data: await run() };
  } catch (error) {
    if (error instanceof AppError) {
      return {
        ok: false,
        error: error.message,
        code: error.code,
        ...(error.params === undefined ? {} : { params: error.params }),
      };
    }
    if (error instanceof z.ZodError) {
      const details = error.issues
        .map((issue) => (issue.path.length > 0 ? issue.path.join('.') + ': ' : '') + issue.message)
        .join('; ');
      return {
        ok: false,
        error: '请求参数不合法: ' + details,
        code: 'ipc.invalidPayload',
        params: { issues: details },
      };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type IpcChannel = Channel;