import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { enLossMessages } from '../src/renderer/src/i18n/dataMessages.ts';

const CJK = /[\u3400-\u9fff]/u;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('dataMessages English loss coverage (M-12)', () => {
  it('maps 100% of adapter loss codes to English messages without CJK leakage', () => {
    const files = globSync('packages/adapters/*/src/**/*.ts', { cwd: REPO_ROOT });
    assert.ok(files.length > 10, 'expected adapter source files');

    const discovered = new Map<string, string>();
    for (const rel of files) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      for (const match of src.matchAll(/losses\.add\(\s*['"]([a-z0-9-]+\.[a-z0-9-]+)['"]/g)) {
        discovered.set(match[1]!, rel);
      }
    }

    // Cursor toolformer emits structured warnings with code literals that flow into losses.add
    const toolformerPath = join(REPO_ROOT, 'packages/adapters/cursor/src/toolformer.ts');
    const toolformerSrc = readFileSync(toolformerPath, 'utf8');
    for (const match of toolformerSrc.matchAll(/code:\s*['"](cursor\.[a-z0-9-]+)['"]/g)) {
      discovered.set(match[1]!, 'packages/adapters/cursor/src/toolformer.ts');
    }

    assert.ok(discovered.size >= 100, `expected >=100 adapter loss codes, got ${discovered.size}`);

    const missing: string[] = [];
    for (const [code, file] of discovered) {
      const mapped = enLossMessages[code];
      if (!mapped) {
        missing.push(`${code} (${file})`);
      } else {
        assert.ok(!CJK.test(mapped), `enLossMessages['${code}'] must not contain CJK characters`);
      }
    }
    assert.deepEqual(missing, [], `Missing English loss entries in dataMessages.ts:\n${missing.join('\n')}`);
  });

  it('no longer contains outdated claims that Claude or Qoder lack subagent export support', () => {
    assert.equal(enLossMessages['claude.subagent-dropped']?.includes('not implemented yet'), false);
    assert.equal(enLossMessages['claude.subagent-separate-session']?.includes('not implemented'), false);
    assert.equal(enLossMessages['qoder.subagents-dropped']?.includes('v0.1 does not export'), false);
  });
});
