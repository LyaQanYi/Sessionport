import { app, dialog, ipcMain, shell } from 'electron';

import {
  FileReadAllowlist,
  channelSchemas,
  createIpcHandlers,
  isLoopbackHttpUrl,
  wrapIpc,
  type IpcChannel,
} from './ipcValidation.ts';

export { FileReadAllowlist, channelSchemas, createIpcHandlers, isLoopbackHttpUrl, wrapIpc };
export type { IpcChannel };

/** 每个 IPC handler 先 zod 校验，再执行；错误统一转成 { ok:false, error } */
export function registerIpc(): void {
  const handlers = createIpcHandlers({
    app,
    dialog,
    shell,
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, payload: unknown) => handler(event, payload));
  }
}