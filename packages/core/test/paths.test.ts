import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { expandHome, fileUriToPath, isAbsolutePath, pathBaseName } from '../src/paths.ts';

test('core paths: 跨平台家目录展开、绝对路径判定与 basename 提取', () => {
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/sub/dir'), join(homedir(), 'sub/dir'));
  assert.equal(expandHome('~\\sub\\dir'), join(homedir(), 'sub\\dir'));
  assert.equal(expandHome('relative/dir'), 'relative/dir');

  assert.equal(isAbsolutePath('/Users/demo/project'), true);
  assert.equal(isAbsolutePath('C:\\Users\\demo\\project'), true);
  assert.equal(isAbsolutePath('d:/repo'), true);
  assert.equal(isAbsolutePath('\\\\server\\share\\repo'), true);
  assert.equal(isAbsolutePath('relative/project'), false);
  assert.equal(isAbsolutePath('missing'), false);

  assert.equal(pathBaseName('/Users/demo/project/'), 'project');
  assert.equal(pathBaseName('C:\\Users\\demo\\project\\'), 'project');
  assert.equal(pathBaseName('C:\\Users\\demo\\file.jsonl'), 'file.jsonl');

  assert.equal(fileUriToPath('file:///tmp/repo-main'), '/tmp/repo-main');
  assert.equal(fileUriToPath('file:///tmp/my%20repo'), '/tmp/my repo');
  assert.equal(fileUriToPath('https://example.com/repo'), undefined);
  assert.equal(fileUriToPath('not-a-uri'), undefined);
});
