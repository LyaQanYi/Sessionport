#!/usr/bin/env node
/**
 * 把 CLI 打包成单个可发布的 JS 文件（含 core 与全部 adapter）。
 * 背景：Node 的 type stripping 不支持 node_modules 里的 .ts，npm 安装后无法直接跑源码。
 */
import { build } from 'esbuild';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const entry = join(root, 'packages', 'cli', 'src', 'index.ts');
const outfile = join(root, 'packages', 'cli', 'dist', 'index.js');

if (!existsSync(entry)) {
  throw new Error(`CLI entry not found: ${entry}`);
}

mkdirSync(dirname(outfile), { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['node:*'],
  sourcemap: false,
  logLevel: 'info',
});
chmodSync(outfile, 0o755);
console.log('built', outfile);