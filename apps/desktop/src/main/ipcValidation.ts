import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import { officialAppLaunchTarget } from '@sessionport/core';
import { AppError } from './errors.ts';
import {
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  checkForUpdates,
  downloadAndInstallUpdate,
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

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** 验证 Antigravity 本地语言服务器地址：只允许回环地址的 http/https URL，拒绝凭据和控制字符 */
export function isLoopbackHttpUrl(raw: string): boolean {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    const afterScheme = raw.slice(parsed.protocol.length + 2);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    if (authority.includes('@')) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 主进程维护的文件读取白名单：仅允许通过系统 dialog.showOpenDialog 选择过的文件路径 */
export class FileReadAllowlist {
  private readonly allowed = new Set<string>();

  authorize(filePath: string): string {
    const resolved = resolve(filePath);
    this.allowed.add(resolved);
    return resolved;
  }

  has(filePath: string): boolean {
    return this.allowed.has(resolve(filePath));
  }

  assertAuthorized(filePath: string): string {
    const resolved = resolve(filePath);
    if (!this.allowed.has(resolved)) {
      throw new AppError('ipc.unauthorizedPath', '未通过系统文件选择器授权该路径: ' + filePath, {
        path: filePath,
      });
    }
    return resolved;
  }

  clear(): void {
    this.allowed.clear();
  }
}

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

const cwdRemapSchema = z
  .object({
    rules: z.array(z.object({ from: z.string(), to: z.string() }).strict()).optional(),
    overrideCwd: z.string().optional(),
    mode: z.enum(['fallback', 'override-all']).optional(),
  })
  .strict();

const migrateTargetOptionsShape = {
  target: agentSchema,
  home: z.string().optional(),
  cwd: z.string().optional(),
  cwdRemap: cwdRemapSchema.optional(),
  model: z.string().optional(),
  register: z.boolean().optional(),
  includeChildren: z.boolean().optional(),
  normalizeTools: z.boolean().optional(),
  onDiverged: z.enum(['auto', 'force', 'fork']).optional(),
  slim: z.boolean().optional(),
  compact: z.boolean().optional(),
  compactBudgetChars: z.number().int().positive().optional(),
  compactKeepRecentSteps: z.number().int().positive().optional(),
  summaryEngine: z.enum(['claude', 'codex']).optional(),
  handoffOnly: z.boolean().optional(),
  createConversation: z.boolean().optional(),
  lsAddress: z.string().min(1).refine(isLoopbackHttpUrl, 'lsAddress must be a loopback http/https URL').optional(),
  csrfToken: z.string().optional(),
  projectId: z.string().optional(),
  maxChars: z.number().int().positive().optional(),
};

const migrateInputSchema = z
  .object({
    agent: agentSchema,
    nativePath: z.string().optional(),
    sessionId: z.string().optional(),
    ...migrateTargetOptionsShape,
  })
  .strict();

const fileMigrateInputSchema = z
  .object({
    filePath: z.string().min(1),
    ...migrateTargetOptionsShape,
  })
  .strict();

const archiveMigrateInputSchema = z
  .object({
    filePath: z.string().min(1),
    entryIds: z.array(z.string()).optional(),
    ...migrateTargetOptionsShape,
  })
  .strict();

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
    onDiverged: input.onDiverged,
    slim: input.slim,
    compact: input.compact,
    compactBudgetChars: input.compactBudgetChars,
    compactKeepRecentSteps: input.compactKeepRecentSteps,
    summaryEngine: input.summaryEngine,
    handoffOnly: input.handoffOnly,
    createConversation: input.createConversation,
    lsAddress: input.lsAddress,
    csrfToken: input.csrfToken,
    projectId: input.projectId,
    maxChars: input.maxChars,
  };
}

const mergeBackInputSchema = z
  .object({
    agent: agentSchema,
    nativePath: z.string().optional(),
    sessionId: z.string().optional(),
    target: agentSchema,
    home: z.string().optional(),
    targetHome: z.string().optional(),
    normalizeTools: z.boolean().optional(),
    appendDiverged: z.boolean().optional(),
  })
  .strict();

function extractMergeBackOptions(input: z.infer<typeof mergeBackInputSchema>): MergeBackOptions {
  return {
    home: input.home,
    targetHome: input.targetHome,
    normalizeTools: input.normalizeTools,
    appendDiverged: input.appendDiverged,
  };
}

export const channelSchemas = {
  'sessions:list': z.object({}).strict().default({}),
  'sessions:read': z
    .object({
      agent: agentSchema,
      nativePath: z.string().optional(),
      sessionId: z.string().optional(),
      limit: z.number().int().positive().max(2000).optional(),
      offset: z.number().int().min(0).max(1_000_000).optional(),
      /** 读子代理会话时传 IR child session id（不传则读根会话） */
      childId: z.string().optional(),
    })
    .strict(),
  'sessions:exportFile': z
    .object({
      agent: agentSchema,
      nativePath: z.string().optional(),
      sessionId: z.string().optional(),
      defaultFileName: z.string().optional(),
    })
    .strict(),
  'sessions:exportArchive': z
    .object({
      items: z
        .array(
          z
            .object({
              agent: agentSchema,
              nativePath: z.string().optional(),
              sessionId: z.string().optional(),
              title: z.string().optional(),
            })
            .strict(),
        )
        .min(1),
      defaultFileName: z.string().optional(),
    })
    .strict(),
  'sessions:inspectFile': z.object({ filePath: z.string().min(1) }).strict(),
  'sessions:inspectArchive': z.object({ filePath: z.string().min(1) }).strict(),
  'dialog:pickIrFile': z.object({}).strict().default({}),
  'dialog:pickDirectory': z.object({}).strict().default({}),
  'migrate:preview': migrateInputSchema,
  'migrate:run': migrateInputSchema,
  'migrate:previewFile': fileMigrateInputSchema,
  'migrate:runFile': fileMigrateInputSchema,
  'migrate:previewArchive': archiveMigrateInputSchema,
  'migrate:runArchive': archiveMigrateInputSchema,
  'migrate:mergeBackPreview': mergeBackInputSchema,
  'migrate:mergeBackRun': mergeBackInputSchema,
  'history:list': z
    .object({
      limit: z.number().int().positive().max(200).optional(),
    })
    .strict()
    .default({}),
  'history:undo': z
    .object({
      opId: z.string().optional(),
      dryRun: z.boolean().optional(),
    })
    .strict()
    .default({}),
  'app:capabilities': z.object({}).strict().default({}),
  'app:paths': z.object({}).strict().default({}),
  'app:doctor': z.object({ refresh: z.boolean().optional() }).strict().default({}),
  'app:openPath': z
    .object({
      key: z.enum([
        'kimi',
        'claude',
        'claudeDesktop',
        'commandCode',
        'dsh',
        'codex',
        'opencode',
        'cursor',
        'qoder',
        'qoderCn',
        'workbuddy',
        'antigravity',
        'stepCode',
        'devin',
        'registry',
      ]),
    })
    .strict(),
  'official:list': z.object({}).strict().default({}),
  'official:verify': z
    .object({
      target: z.enum(['zcode', 'qoder', 'qoder-cn', 'codex', 'cursor']),
      cwd: z.string().optional(),
      title: z.string().optional(),
    })
    .strict(),
  'official:open': z
    .object({ target: z.enum(['zcode', 'qoder', 'qoder-cn', 'codex', 'cursor', 'antigravity']) })
    .strict(),
  'updater:check': z
    .object({
      channel: z.enum(['stable', 'beta']).default('stable'),
      locale: z.enum(['zh-CN', 'en-US']).optional(),
    })
    .strict()
    .default({ channel: 'stable' }),
  'updater:downloadAndInstall': z
    .object({
      tag: z.string().min(1).optional(),
      version: z.string().min(1).optional(),
    })
    .strict()
    .default({}),
  'updater:openRelease': z.object({ url: z.string().optional() }).strict().default({}),
} as const;

export type IpcChannel = keyof typeof channelSchemas;

export interface IpcFailure {
  ok: false;
  error: string;
  code?: string;
  params?: Record<string, unknown>;
}

export type IpcEnvelope<T = unknown> = { ok: true; data: T } | IpcFailure;

export async function wrapIpc<T>(run: () => Promise<T> | T): Promise<IpcEnvelope<T>> {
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

export interface IpcEventLike {
  sender: {
    isDestroyed: () => boolean;
    send: (channel: string, ...args: unknown[]) => void;
  };
}

export interface IpcRuntimeDeps {
  app: {
    getVersion: () => string;
    getPath: (name: 'downloads') => string;
    isPackaged: boolean;
    quit: () => void;
  };
  dialog: {
    showOpenDialog: (options: Record<string, unknown>) => Promise<{ canceled: boolean; filePaths: string[] }>;
    showSaveDialog: (options: Record<string, unknown>) => Promise<{ canceled: boolean; filePath?: string }>;
  };
  shell: {
    openPath: (path: string) => Promise<string>;
    showItemInFolder: (path: string) => void;
    openExternal: (url: string) => Promise<void>;
  };
  allowlist?: FileReadAllowlist;
  services?: Partial<{
    listSessions: typeof listSessions;
    readSession: typeof readSession;
    exportSessionToFile: typeof exportSessionToFile;
    exportSessionsToArchive: typeof exportSessionsToArchive;
    inspectIrFile: typeof inspectIrFile;
    inspectImportArchive: typeof inspectImportArchive;
    previewMigration: typeof previewMigration;
    runMigration: typeof runMigration;
    previewImportFile: typeof previewImportFile;
    runImportFile: typeof runImportFile;
    previewImportArchive: typeof previewImportArchive;
    runImportArchive: typeof runImportArchive;
    previewMergeBack: typeof previewMergeBack;
    runMergeBack: typeof runMergeBack;
    listBackups: typeof listBackups;
    undoBackup: typeof undoBackup;
    checkForUpdates: typeof checkForUpdates;
    downloadAndInstallUpdate: typeof downloadAndInstallUpdate;
  }>;
}

export type IpcHandlerFn = (event: IpcEventLike, payload: unknown) => Promise<IpcEnvelope<unknown>>;

/** 构建所有 IPC channel 处理函数表（与 Electron 解耦，主进程注册与 Node 单测共用同一实现） */
export function createIpcHandlers(deps: IpcRuntimeDeps): Record<IpcChannel, IpcHandlerFn> {
  const allowlist = deps.allowlist ?? new FileReadAllowlist();
  const svc = {
    listSessions: deps.services?.listSessions ?? listSessions,
    readSession: deps.services?.readSession ?? readSession,
    exportSessionToFile: deps.services?.exportSessionToFile ?? exportSessionToFile,
    exportSessionsToArchive: deps.services?.exportSessionsToArchive ?? exportSessionsToArchive,
    inspectIrFile: deps.services?.inspectIrFile ?? inspectIrFile,
    inspectImportArchive: deps.services?.inspectImportArchive ?? inspectImportArchive,
    previewMigration: deps.services?.previewMigration ?? previewMigration,
    runMigration: deps.services?.runMigration ?? runMigration,
    previewImportFile: deps.services?.previewImportFile ?? previewImportFile,
    runImportFile: deps.services?.runImportFile ?? runImportFile,
    previewImportArchive: deps.services?.previewImportArchive ?? previewImportArchive,
    runImportArchive: deps.services?.runImportArchive ?? runImportArchive,
    previewMergeBack: deps.services?.previewMergeBack ?? previewMergeBack,
    runMergeBack: deps.services?.runMergeBack ?? runMergeBack,
    listBackups: deps.services?.listBackups ?? listBackups,
    undoBackup: deps.services?.undoBackup ?? undoBackup,
    checkForUpdates: deps.services?.checkForUpdates ?? checkForUpdates,
    downloadAndInstallUpdate: deps.services?.downloadAndInstallUpdate ?? downloadAndInstallUpdate,
  };

  return {
    'sessions:list': async (_event, payload) =>
      wrapIpc(() => {
        channelSchemas['sessions:list'].parse(payload ?? {});
        return svc.listSessions();
      }),
    'sessions:read': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['sessions:read'].parse(payload);
        return svc.readSession(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          input.limit,
          input.childId,
          input.offset,
        );
      }),
    'dialog:pickIrFile': async (_event, payload) =>
      wrapIpc(async () => {
        channelSchemas['dialog:pickIrFile'].parse(payload ?? {});
        const res = await deps.dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [{ name: 'Sessionport IR / Archive', extensions: ['json', 'zip'] }],
        });
        if (res.canceled || res.filePaths.length === 0) return { canceled: true as const };
        const authorized = allowlist.authorize(res.filePaths[0]!);
        return { canceled: false as const, filePath: authorized };
      }),
    'dialog:pickDirectory': async (_event, payload) =>
      wrapIpc(async () => {
        channelSchemas['dialog:pickDirectory'].parse(payload ?? {});
        const res = await deps.dialog.showOpenDialog({
          properties: ['openDirectory', 'createDirectory'],
        });
        if (res.canceled || res.filePaths.length === 0) return { canceled: true as const };
        return { canceled: false as const, dirPath: res.filePaths[0]! };
      }),
    'sessions:exportFile': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['sessions:exportFile'].parse(payload);
        const baseSlug =
          (input.defaultFileName ?? `${input.agent}-${input.sessionId ?? 'session'}`)
            .replace(/[^a-zA-Z0-9._-]+/gu, '-')
            .replace(/^-+|-+$/gu, '')
            .slice(0, 64) || 'session';
        const fileName = baseSlug.endsWith('.ir.json') ? baseSlug : `${baseSlug}.ir.json`;
        const defaultDir = deps.app.getPath('downloads') || join(homedir(), 'Downloads');
        const saved = await deps.dialog.showSaveDialog({
          defaultPath: join(defaultDir, fileName),
          filters: [{ name: 'Sessionport IR', extensions: ['json'] }],
        });
        if (saved.canceled || !saved.filePath) return { canceled: true as const };
        const exported = await svc.exportSessionToFile(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          saved.filePath,
        );
        return { canceled: false as const, ...exported };
      }),
    'sessions:exportArchive': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['sessions:exportArchive'].parse(payload);
        const stamp = new Date().toISOString().slice(0, 10);
        const baseSlug =
          (input.defaultFileName ?? `sessionport-backup-${stamp}`)
            .replace(/[^a-zA-Z0-9._-]+/gu, '-')
            .replace(/^-+|-+$/gu, '')
            .slice(0, 64) || 'sessionport-backup';
        const fileName = baseSlug.endsWith('.zip') ? baseSlug : `${baseSlug}.zip`;
        const defaultDir = deps.app.getPath('downloads') || join(homedir(), 'Downloads');
        const saved = await deps.dialog.showSaveDialog({
          defaultPath: join(defaultDir, fileName),
          filters: [{ name: 'Sessionport Archive', extensions: ['zip'] }],
        });
        if (saved.canceled || !saved.filePath) return { canceled: true as const };
        const exported = await svc.exportSessionsToArchive(input.items, saved.filePath);
        return { canceled: false as const, ...exported };
      }),
    'sessions:inspectFile': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['sessions:inspectFile'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        return svc.inspectIrFile(filePath);
      }),
    'sessions:inspectArchive': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['sessions:inspectArchive'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        return svc.inspectImportArchive(filePath);
      }),
    'migrate:preview': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:preview'].parse(payload);
        return svc.previewMigration(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          input.target,
          extractMigrationOptions(input),
        );
      }),
    'migrate:run': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:run'].parse(payload);
        return svc.runMigration(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          input.target,
          extractMigrationOptions(input),
        );
      }),
    'migrate:previewFile': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:previewFile'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        return svc.previewImportFile(filePath, input.target, extractMigrationOptions(input));
      }),
    'migrate:runFile': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:runFile'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        return svc.runImportFile(filePath, input.target, extractMigrationOptions(input));
      }),
    'migrate:previewArchive': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:previewArchive'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        const opts: BatchImportOptions = {
          ...extractMigrationOptions(input),
          ...(input.entryIds !== undefined ? { entryIds: input.entryIds } : {}),
        };
        return svc.previewImportArchive(filePath, input.target, opts);
      }),
    'migrate:runArchive': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:runArchive'].parse(payload);
        const filePath = allowlist.assertAuthorized(input.filePath);
        const opts: BatchImportOptions = {
          ...extractMigrationOptions(input),
          ...(input.entryIds !== undefined ? { entryIds: input.entryIds } : {}),
        };
        return svc.runImportArchive(filePath, input.target, opts);
      }),
    'migrate:mergeBackPreview': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:mergeBackPreview'].parse(payload);
        return svc.previewMergeBack(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          input.target,
          extractMergeBackOptions(input),
        );
      }),
    'migrate:mergeBackRun': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['migrate:mergeBackRun'].parse(payload);
        return svc.runMergeBack(
          input.agent,
          { nativePath: input.nativePath, sessionId: input.sessionId },
          input.target,
          extractMergeBackOptions(input),
        );
      }),
    'history:list': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['history:list'].parse(payload ?? {});
        return svc.listBackups(undefined, input.limit);
      }),
    'history:undo': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['history:undo'].parse(payload ?? {});
        return svc.undoBackup(input.opId, { dryRun: input.dryRun });
      }),
    'app:capabilities': async (_event, payload) =>
      wrapIpc(() => {
        channelSchemas['app:capabilities'].parse(payload ?? {});
        return {
          readable: readableAgents(),
          writable: writableAgents(),
          homes: detectHomes(),
          antigravityApiAvailable: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
        };
      }),
    'official:list': async (_event, payload) =>
      wrapIpc(() => {
        channelSchemas['official:list'].parse(payload ?? {});
        return officialImports();
      }),
    'official:verify': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['official:verify'].parse(payload);
        return officialVerify(input.target, { cwd: input.cwd, title: input.title });
      }),
    'official:open': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['official:open'].parse(payload);
        const launch = officialAppLaunchTarget(input.target);
        if (process.platform === 'darwin') {
          const runOpen = (args: string[]) =>
            new Promise<boolean>((resolveOpen) => {
              const child = spawn('open', args, { stdio: 'ignore' });
              child.on('exit', (code) => resolveOpen(code === 0));
              child.on('error', () => resolveOpen(false));
            });
          if (launch.darwinBundleId !== undefined && (await runOpen(['-b', launch.darwinBundleId]))) {
            return { opened: true };
          }
          return { opened: await runOpen(['-a', launch.darwinAppName]) };
        }
        if (process.platform === 'win32') {
          if (launch.windowsExePath) {
            const error = await deps.shell.openPath(launch.windowsExePath);
            return { opened: error === '' };
          }
          return new Promise<{ opened: boolean }>((resolveOpen) => {
            const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'start', '', launch.windowsCommand], {
              stdio: 'ignore',
              windowsHide: true,
            });
            child.on('exit', (code) => resolveOpen({ opened: code === 0 }));
            child.on('error', () => resolveOpen({ opened: false }));
          });
        }
        return new Promise<{ opened: boolean }>((resolveOpen) => {
          const child = spawn(launch.linuxCommand, [], { detached: true, stdio: 'ignore' });
          child.on('spawn', () => {
            child.unref();
            resolveOpen({ opened: true });
          });
          child.on('error', () => resolveOpen({ opened: false }));
        });
      }),
    'app:paths': async (_event, payload) =>
      wrapIpc(() => {
        channelSchemas['app:paths'].parse(payload ?? {});
        const info = pathsInfo();
        return { ...info, version: deps.app.getVersion(), electron: process.versions.electron ?? '' };
      }),
    'app:doctor': async (_event, payload) =>
      wrapIpc(() => {
        const input = channelSchemas['app:doctor'].parse(payload ?? {});
        return getDoctorReport({ refresh: input.refresh, sessionportVersion: deps.app.getVersion() });
      }),
    'app:openPath': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['app:openPath'].parse(payload);
        const info = pathsInfo();
        const target = input.key === 'registry' ? info.registryDir : info.homes[input.key]?.path;
        if (!target) throw new AppError('path.unknown', '未知目录: ' + input.key, { key: input.key });
        if (!existsSync(target)) throw new AppError('path.notFound', '目录不存在: ' + target, { path: target });
        const error = await deps.shell.openPath(target);
        if (error) throw new AppError('path.openFailed', error, { message: error });
        return { opened: target };
      }),
    'updater:check': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['updater:check'].parse(payload ?? {});
        return svc.checkForUpdates(input.channel, {
          currentVersion: deps.app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          isPackaged: deps.app.isPackaged,
          execPath: process.execPath,
          locale: input.locale,
        });
      }),
    'updater:downloadAndInstall': async (event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['updater:downloadAndInstall'].parse(payload ?? {});
        return svc.downloadAndInstallUpdate(input, {
          currentVersion: deps.app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          isPackaged: deps.app.isPackaged,
          execPath: process.execPath,
          downloadsDir: deps.app.getPath('downloads'),
          onProgress: (progress: UpdateProgressEvent) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('updater:progress', progress);
            }
          },
          openPath: (targetPath) => deps.shell.openPath(targetPath),
          showItemInFolder: (targetPath) => deps.shell.showItemInFolder(targetPath),
          openExternal: (url) => deps.shell.openExternal(url),
          quitApp: () => deps.app.quit(),
        });
      }),
    'updater:openRelease': async (_event, payload) =>
      wrapIpc(async () => {
        const input = channelSchemas['updater:openRelease'].parse(payload ?? {});
        const targetUrl =
          input.url === 'repo'
            ? GITHUB_REPO_URL
            : input.url && isTrustedReleasePageUrl(input.url)
              ? input.url
              : GITHUB_RELEASES_URL;
        await deps.shell.openExternal(targetUrl);
        return { opened: targetUrl };
      }),
  };
}
