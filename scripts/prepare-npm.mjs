#!/usr/bin/env node
/**
 * npm 发布前准备：把根目录的 LICENSE/NOTICE 复制进每个发布包，并生成最小 README。
 * 这些文件是发布产物，不入库（见 .gitignore）。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const packageDirs = [
  'packages/core',
  'packages/cli',
  ...readdirSync(join(root, 'packages/adapters')).map((name) => 'packages/adapters/' + name),
];

let prepared = 0;
for (const dir of packageDirs) {
  const pkgPath = join(root, dir, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  for (const file of ['LICENSE', 'NOTICE']) {
    const source = join(root, file);
    if (!existsSync(source)) throw new Error('missing root ' + file);
    copyFileSync(source, join(root, dir, file));
  }
  const runtimeNote =
    dir === 'packages/cli' || pkg.name === 'sesport'
      ? '- Node.js >= 24 (ships as a single pre-bundled ESM JavaScript CLI with zero third-party runtime dependencies; bins: `sesport`, `sesp`, `sessionport`).'
      : '- Node.js >= 24 (monorepo source package: TypeScript sources are executed directly via Node type stripping).';
  const readme = [
    '# ' + pkg.name,
    '',
    pkg.description ?? '',
    '',
    'This package is part of [Sessionport](' + (pkg.homepage ?? 'https://github.com/LyaQanYi/Sessionport') + ') — a local-first CLI that moves live AI coding-agent sessions between CLIs via a lossless IR.',
    '',
    runtimeNote,
    '- License: Apache-2.0 (see LICENSE / NOTICE).',
    '',
  ].join('\n');
  writeFileSync(join(root, dir, 'README.md'), readme);
  prepared += 1;
  console.log('prepared', pkg.name + '@' + pkg.version);
}
console.log('done:', prepared, 'packages');