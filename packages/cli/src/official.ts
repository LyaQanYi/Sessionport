/** 薄封装：核心逻辑在 @sessionport/core 的 official.ts，这里补 CLI 特有的「打开 app」 */
import { spawn, spawnSync } from 'node:child_process';

import { officialAppLaunchTarget } from '@sessionport/core';
import type { LaunchableAppTarget } from '@sessionport/core';

export {
  OFFICIAL_IMPORTS,
  officialSupport,
  planOfficialImport,
  verifyOfficialImport,
} from '@sessionport/core';
export type {
  OfficialImportOptions,
  OfficialImportResult,
  OfficialSupport,
  OfficialTarget,
  OfficialVerifyResult,
} from '@sessionport/core';

/** 打开目标 app（仅 CLI 使用；桌面端走自己的 shell.openPath） */
export function openTargetApp(target: LaunchableAppTarget): boolean {
  const launch = officialAppLaunchTarget(target);
  if (process.platform === 'darwin') {
    if (launch.darwinBundleId !== undefined) {
      const byBundle = spawnSync('open', ['-b', launch.darwinBundleId], { stdio: 'ignore' });
      if (byBundle.status === 0) return true;
    }
    const result = spawnSync('open', ['-a', launch.darwinAppName], { stdio: 'ignore' });
    return result.status === 0;
  }
  if (process.platform === 'win32') {
    if (launch.windowsExePath) {
      try {
        const child = spawn(launch.windowsExePath, [], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return typeof child.pid === 'number' && child.pid > 0;
      } catch {
        return false;
      }
    }
    // 仅当目标命令可被 where.exe 解析时才触发 start，避免在无头/未安装环境弹出 Windows 找不到文件模态弹窗导致阻塞
    const probe = spawnSync('where.exe', [launch.windowsCommand], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000,
    });
    if (probe.status !== 0) return false;
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'start', '', launch.windowsCommand], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
    return result.status === 0;
  }
  try {
    const child = spawn(launch.linuxCommand, [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return typeof child.pid === 'number' && child.pid > 0;
  } catch {
    return false;
  }
}