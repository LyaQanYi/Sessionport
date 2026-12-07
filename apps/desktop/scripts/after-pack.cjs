'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

/**
 * Electron 打包后钩子：在未配置 Apple Developer 证书时为 macOS .app 补做 ad-hoc 深度签名，
 * 避免 Apple Silicon 因 Electron 资源/可执行文件修改后签名残缺而报“已损坏，无法打开”。
 */
async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }

  // 若后续配置了正式 Developer ID 证书（CSC_LINK），交由 electron-builder 默认签名流程处理
  if (typeof process.env.CSC_LINK === 'string' && process.env.CSC_LINK.trim().length > 0) {
    console.log('[afterPack] CSC_LINK detected; skipping ad-hoc signing.');
    return;
  }

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);

  console.log(`[afterPack] Ad-hoc signing ${appPath}`);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  });
}

module.exports = afterPack;
module.exports.afterPack = afterPack;
module.exports.default = afterPack;
