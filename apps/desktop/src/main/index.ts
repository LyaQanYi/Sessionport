import { app, BrowserWindow, session, shell } from 'electron';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerIpc } from './ipc.ts';

const dirname = fileURLToPath(new URL('.', import.meta.url));
const rendererDir = resolve(dirname, '../renderer');
const rendererIndexFile = join(rendererDir, 'index.html');

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'";

function isSafeExternalHttpsUrl(rawUrl: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isAllowedRendererNavigation(rawUrl: string, allowedDevOrigin: string | null): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (allowedDevOrigin !== null && parsed.origin === allowedDevOrigin) {
      return true;
    }
    if (parsed.protocol === 'file:') {
      const targetPath = resolve(fileURLToPath(parsed));
      return targetPath === rendererIndexFile || targetPath.startsWith(rendererDir + sep);
    }
    return false;
  } catch {
    return false;
  }
}

function installStrictCspIfNeeded(): void {
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    return;
  }
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') {
        delete responseHeaders[key];
      }
    }
    responseHeaders['Content-Security-Policy'] = [STRICT_CSP];
    callback({ responseHeaders });
  });
}

function createWindow(): void {
  const isUnpackaged = !app.isPackaged;
  const smoke = isUnpackaged && process.env['SESSIONPORT_SMOKE'] === '1';
  const devUrl = isUnpackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined;
  const allowedDevOrigin = devUrl
    ? (() => {
        try {
          return new URL(devUrl).origin;
        } catch {
          return null;
        }
      })()
    : null;

  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    show: !smoke,
    title: 'Sessionport',
    backgroundColor: '#0b0c0f',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // renderer 不允许自己开新窗口，外链交给系统浏览器
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpsUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 禁止主窗口导航或重定向到外部来源
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, allowedDevOrigin)) {
      event.preventDefault();
    }
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedRendererNavigation(url, allowedDevOrigin)) {
      event.preventDefault();
    }
  });

  if (devUrl && allowedDevOrigin !== null) void window.loadURL(devUrl);
  else void window.loadFile(rendererIndexFile);

  // CI / 本地未打包冒烟：不开窗口，等页面加载成功后退出（正式打包版彻底禁用）
  if (isUnpackaged && smoke) {
    const timer = setTimeout(() => {
      console.error('[smoke] timeout waiting for renderer');
      app.exit(1);
    }, 20_000);
    window.webContents.once('did-finish-load', async () => {
      clearTimeout(timer);
      console.log('[smoke] renderer loaded');
      // 冒烟时可选：切到某个导航页 / 打开第一个或指定标题的会话 / 再点进第一个子代理
      const shot = process.env['SESSIONPORT_SMOKE_SHOT'];
      const nav = process.env['SESSIONPORT_SMOKE_NAV'];
      const openFirst = process.env['SESSIONPORT_SMOKE_OPEN_FIRST'] === '1';
      const openMatch = process.env['SESSIONPORT_SMOKE_OPEN_MATCH'];
      const openChild = process.env['SESSIONPORT_SMOKE_OPEN_CHILD'] === '1';
      const searchText = process.env['SESSIONPORT_SMOKE_SEARCH'];
      const openPalette = process.env['SESSIONPORT_SMOKE_PALETTE'] === '1';

      // 若要截图或自动化交互，先等待 paths 与 sessions 列表加载完成（最长 60 秒）
      if (shot || nav || openFirst || openMatch || searchText || openPalette) {
        let ready = false;
        for (let attempt = 0; attempt < 300 && !ready; attempt += 1) {
          try {
            ready = (await window.webContents.executeJavaScript(
              `Boolean(document.querySelector('[data-app-ready="true"]'))`,
            )) as boolean;
          } catch {
            ready = false;
          }
          if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        }
        if (!ready) console.error('[smoke] timeout waiting for data-app-ready');
      }

      if (nav || openFirst || openMatch || searchText) {
        try {
          if (searchText !== undefined && searchText.length > 0) {
            // 会话列表是虚拟滚动的：先用搜索框把目标会话筛出来
            await window.webContents.executeJavaScript(
              `(() => {
                const input = document.querySelector('header input, input');
                if (!input) return false;
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, ${JSON.stringify(searchText)});
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
              })()`,
            );
            await new Promise((resolveWait) => setTimeout(resolveWait, 800));
          }
          // 会话列表是异步加载的：轮询等待目标元素出现（最多 8 秒）
          const rowSelector = '[data-session-row]:not([disabled])';
          let clicked = false;
          for (let attempt = 0; attempt < 80 && !clicked; attempt += 1) {
            clicked = (await window.webContents.executeJavaScript(
              `(() => {
                const navView = ${JSON.stringify(nav ?? '')};
                if (navView) {
                  const target = document.querySelector('[data-nav="' + navView + '"]');
                  if (target) { target.click(); return true; }
                  return false;
                }
                const rows = Array.from(document.querySelectorAll(${JSON.stringify(rowSelector)}));
                const wanted = ${JSON.stringify(openMatch ?? '')};
                const row = wanted.length > 0
                  ? rows.find((candidate) => (candidate.textContent || '').includes(wanted))
                  : rows[0];
                if (row) { row.click(); return true; }
                return false;
              })()`,
            )) as boolean;
            if (!clicked) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
          }
          if (!clicked) console.error('[smoke] target not found:', nav ?? openMatch ?? rowSelector);
          await new Promise((resolveWait) => setTimeout(resolveWait, 1800));

          if (clicked && openChild) {
            let childClicked = false;
            for (let attempt = 0; attempt < 40 && !childClicked; attempt += 1) {
              childClicked = (await window.webContents.executeJavaScript(
                `(() => {
                  const child = document.querySelector('[data-child-row]');
                  if (child) { child.click(); return true; }
                  return false;
                })()`,
              )) as boolean;
              if (!childClicked) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
            }
            if (!childClicked) console.error('[smoke] child row not found');
            await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
          }
        } catch (error) {
          console.error('[smoke] auto navigation failed:', String(error));
        }
      }

      // 冒烟时可选：打开 ⌘K 命令面板（截图/人工检查用）
      if (process.env['SESSIONPORT_SMOKE_PALETTE'] === '1') {
        try {
          await new Promise((resolveWait) => setTimeout(resolveWait, 600));
          await window.webContents.executeJavaScript(
            `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`,
          );
          await new Promise((resolveWait) => setTimeout(resolveWait, 900));
          const paletteQuery = process.env['SESSIONPORT_SMOKE_PALETTE_QUERY'];
          if (paletteQuery !== undefined && paletteQuery.length > 0) {
            await window.webContents.executeJavaScript(
              `(() => {
                const input = document.querySelector('[role="combobox"]');
                if (!input) return false;
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, ${JSON.stringify(paletteQuery)});
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
              })()`,
            );
            await new Promise((resolveWait) => setTimeout(resolveWait, 600));
          }
        } catch (error) {
          console.error('[smoke] palette open failed:', String(error));
        }
      }

      if (shot) {
        // 给 React 一点时间挂载并完成首屏数据加载，再截图
        await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
        try {
          const image = await window.webContents.capturePage();
          const { writeFile } = await import('node:fs/promises');
          await writeFile(shot, image.toPNG());
          console.log('[smoke] screenshot saved:', shot);
        } catch (error) {
          console.error('[smoke] screenshot failed:', String(error));
        }
      }
      app.exit(0);
    });
    window.webContents.once('did-fail-load', (_event, code, description) => {
      clearTimeout(timer);
      console.error('[smoke] load failed:', code, description);
      app.exit(1);
    });
  }
}

app.whenReady().then(() => {
  installStrictCspIfNeeded();
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});