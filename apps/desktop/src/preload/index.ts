import { contextBridge, ipcRenderer } from 'electron';

/** 允许 renderer 调用的渠道白名单（主进程里还有 zod 校验兜底） */
const CHANNELS = new Set([
  'sessions:list',
  'sessions:read',
  'sessions:exportFile',
  'sessions:exportArchive',
  'sessions:inspectFile',
  'sessions:inspectArchive',
  'dialog:pickIrFile',
  'dialog:pickDirectory',
  'migrate:preview',
  'migrate:run',
  'migrate:previewFile',
  'migrate:runFile',
  'migrate:previewArchive',
  'migrate:runArchive',
  'migrate:mergeBackPreview',
  'migrate:mergeBackRun',
  'history:list',
  'history:undo',
  'app:capabilities',
  'app:paths',
  'app:doctor',
  'app:openPath',
  'official:list',
  'official:verify',
  'official:open',
  'updater:check',
  'updater:downloadAndInstall',
  'updater:openRelease',
]);

const api = {
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (!CHANNELS.has(channel)) return Promise.reject(new Error('未授权的 IPC 渠道: ' + channel));
    return ipcRenderer.invoke(channel, payload ?? {});
  },
  onUpdateProgress: (listener: (progress: unknown) => void): (() => void) => {
    const handler = (_event: unknown, progress: unknown): void => listener(progress);
    ipcRenderer.on('updater:progress', handler);
    return () => ipcRenderer.removeListener('updater:progress', handler);
  },
  platform: process.platform,
  /** 环境变量 SESSIONPORT_SMOKE=1（冒烟/截图时禁用自动网络请求） */
  isSmoke: process.env.SESSIONPORT_SMOKE === '1',
  /** 环境变量 SESSIONPORT_THEME=light|dark|system（截图/测试用） */
  initialTheme: process.env.SESSIONPORT_THEME ?? null,
  /** 截图/测试用：预设迁移目标 agent */
  initialTarget: process.env.SESSIONPORT_SMOKE_TARGET ?? null,
};

contextBridge.exposeInMainWorld('sessionport', api);