import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isSafeHttpsUrl,
  parseHeadingLine,
  parseInlineTokens,
  parseMarkdownBlocks,
  type InlineToken,
} from '../src/renderer/src/components/readerMarkdown.ts';

function collectTokens(tokens: readonly InlineToken[], out: InlineToken[] = []): InlineToken[] {
  for (const token of tokens) {
    out.push(token);
    if ('children' in token) {
      collectTokens(token.children, out);
    }
  }
  return out;
}

function hasNestedLink(tokens: readonly InlineToken[], insideLink = false): boolean {
  for (const token of tokens) {
    if (token.type === 'link') {
      if (insideLink) return true;
      if (hasNestedLink(token.children, true)) return true;
    } else if ('children' in token) {
      if (hasNestedLink(token.children, insideLink)) return true;
    }
  }
  return false;
}

describe('ReaderBlocks URL & XSS safety', () => {
  it('never uses dangerouslySetInnerHTML in ReaderBlocks.tsx', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, '../src/renderer/src/components/ReaderBlocks.tsx'), 'utf8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.equal(codeOnly.includes('dangerouslySetInnerHTML'), false);
  });

  it('tightens isSafeHttpsUrl against dangerous schemes, control chars, and embedded credentials', () => {
    assert.equal(isSafeHttpsUrl('https://example.com/docs?a=1#top'), true);
    assert.equal(isSafeHttpsUrl('https://github.com/@user/repo'), true);

    assert.equal(isSafeHttpsUrl('http://example.com'), false);
    assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpsUrl('data:text/html,<script>alert(1)</script>'), false);
    assert.equal(isSafeHttpsUrl('vbscript:msgbox(1)'), false);
    assert.equal(isSafeHttpsUrl('file:///etc/passwd'), false);
    assert.equal(isSafeHttpsUrl('https://user:pass@example.com/secret'), false);
    assert.equal(isSafeHttpsUrl('https://user@example.com/secret'), false);
    assert.equal(isSafeHttpsUrl('https://@example.com/secret'), false);
    assert.equal(isSafeHttpsUrl('https://example.com/\x00foo'), false);
    assert.equal(isSafeHttpsUrl('https://example.com/\x1fbar'), false);
    assert.equal(isSafeHttpsUrl('https://example.com/\x7fbaz'), false);
  });

  it('neutralizes XSS payloads and disallows unsafe markdown link targets', () => {
    const payloads = [
      '[click](javascript:alert(1))',
      '[click](data:text/html,<script>alert(1)</script>)',
      '[click](vbscript:msgbox(1))',
      '[click](http://insecure.example.com)',
      '[click](https://user:pass@evil.example.com)',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
    ];
    for (const payload of payloads) {
      const tokens = collectTokens(parseInlineTokens(payload));
      assert.equal(
        tokens.some((t) => t.type === 'link'),
        false,
        `expected no link token for ${payload}`,
      );
    }
  });

  it('prevents nested anchor tags inside markdown link labels (Low-3)', () => {
    const nestedMd = parseInlineTokens('[[inner](https://a.example.com)](https://b.example.com)');
    assert.equal(hasNestedLink(nestedMd), false);
    const outerLinks = nestedMd.filter((t) => t.type === 'link');
    assert.equal(outerLinks.length, 1);

    const nestedBare = parseInlineTokens('[visit https://a.example.com today](https://b.example.com)');
    assert.equal(hasNestedLink(nestedBare), false);
    const bareOuterLinks = nestedBare.filter((t) => t.type === 'link');
    assert.equal(bareOuterLinks.length, 1);

    const nestedBoldBare = parseInlineTokens('[**https://a.example.com**](https://b.example.com)');
    assert.equal(hasNestedLink(nestedBoldBare), false);
  });
});

describe('ReaderBlocks ReDoS & O(N^2) protection (H-3)', () => {
  it('parses ATX headings in strict O(N) without backtracking and preserves trailing # when not preceded by whitespace', () => {
    assert.deepEqual(parseHeadingLine('# Hello World'), { level: 1, text: 'Hello World' });
    assert.deepEqual(parseHeadingLine('## Section ###  '), { level: 2, text: 'Section' });
    assert.deepEqual(parseHeadingLine('### C#'), { level: 3, text: 'C#' });
    assert.equal(parseHeadingLine('#   ###  '), null);

    // Previously took 3,742ms for 2,004 bytes and >20s for 5KB under old HEADING_RE
    const adversarial1 = '# a' + ' '.repeat(5000) + '!';
    const adversarial2 = '# a' + ' '.repeat(5000) + '### ';
    const start = performance.now();
    const h1 = parseHeadingLine(adversarial1);
    const h2 = parseHeadingLine(adversarial2);
    const blocks = parseMarkdownBlocks(adversarial1 + '\n' + adversarial2);
    const elapsed = performance.now() - start;

    assert.equal(h1?.level, 1);
    assert.equal(h2?.text, 'a');
    assert.equal(blocks.length, 2);
    assert.ok(elapsed < 100, `Expected heading ReDoS check to complete in <100ms, got ${elapsed.toFixed(1)}ms`);
  });

  it('parses pathological inline inputs (12KB unclosed delimiters/brackets/backticks) in <100ms', () => {
    const cases = [
      '*a '.repeat(4000),
      '**a '.repeat(4000),
      '_a '.repeat(4000),
      '~~a '.repeat(4000),
      '['.repeat(4000) + '](https://example.com)',
      '[a '.repeat(4000),
      '``a ` '.repeat(2500),
    ];

    for (const input of cases) {
      const start = performance.now();
      const tokens = parseInlineTokens(input);
      const elapsed = performance.now() - start;
      assert.ok(tokens.length > 0);
      assert.ok(elapsed < 100, `Expected parseInlineTokens to finish in <100ms, got ${elapsed.toFixed(1)}ms for ${input.slice(0, 20)}`);
    }
  });
});
