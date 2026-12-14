/**
 * Pure TypeScript Markdown block/inline parser & URL safety helpers for ReaderBlocks.
 * Kept free of JSX/React so it can be unit-tested directly under `node --test`.
 */

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; code: string }
  | { type: 'link'; url: string; bare?: boolean; children: InlineToken[] }
  | { type: 'strong_em'; children: InlineToken[] }
  | { type: 'strong'; children: InlineToken[] }
  | { type: 'em'; children: InlineToken[] }
  | { type: 'del'; children: InlineToken[] };

export type MarkdownListItem = { text: string; children: MarkdownBlock[] };
export type MarkdownBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; blocks: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
  | { type: 'paragraph'; lines: string[] };

/** 仅允许无凭据、无控制字符的 https:// URL */
export function isSafeHttpsUrl(raw: string): boolean {
  if (!/^https:\/\/[^\s<>]+$/i.test(raw)) return false;
  if (/[\x00-\x1f\x7f]/.test(raw)) return false;
  const afterScheme = raw.slice('https://'.length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes('@')) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

const ESCAPABLE_INLINE = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '-', '.', '!', '~']);
const MAX_LINK_BRACKET_DEPTH = 8;
const MAX_LINK_LABEL_LEN = 2048;
const MAX_LINK_URL_LEN = 4096;

function findInlineCodeClose(text: string, start: number, tickLen: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 1;
      while (i + run < text.length && text[i + run] === '`') run += 1;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseMarkdownLinkAt(text: string, start: number): { label: string; url: string; nextIndex: number } | null {
  if (text[start] !== '[') return null;
  let depth = 1;
  let i = start + 1;
  const maxLabelEnd = Math.min(text.length, start + 1 + MAX_LINK_LABEL_LEN);
  while (i < maxLabelEnd && depth > 0) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '[') {
      depth += 1;
      if (depth > MAX_LINK_BRACKET_DEPTH) return null;
    } else if (ch === ']') {
      depth -= 1;
    }
    i += 1;
  }
  if (depth !== 0 || text[i] !== '(') return null;

  const label = text.slice(start + 1, i - 1);
  let urlEnd = i + 1;
  let parenDepth = 1;
  const maxUrlEnd = Math.min(text.length, i + 1 + MAX_LINK_URL_LEN);
  while (urlEnd < maxUrlEnd && parenDepth > 0) {
    const ch = text[urlEnd]!;
    if (ch === '\\') {
      urlEnd += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '(') {
      parenDepth += 1;
      if (parenDepth > MAX_LINK_BRACKET_DEPTH) return null;
    } else if (ch === ')') {
      parenDepth -= 1;
    }
    urlEnd += 1;
  }
  if (parenDepth !== 0) return null;

  const rawTarget = text.slice(i + 1, urlEnd - 1).trim();
  const spaceIdx = rawTarget.search(/\s/);
  const candidate = (spaceIdx === -1 ? rawTarget : rawTarget.slice(0, spaceIdx)).replace(/^<(.+)>$/, '$1');
  if (!isSafeHttpsUrl(candidate)) return null;
  return { label, url: candidate, nextIndex: urlEnd };
}

function consumeBareHttpsUrl(text: string, start: number): string | null {
  if (!text.startsWith('https://', start)) return null;
  if (start > 0 && /[a-zA-Z0-9]/.test(text[start - 1]!)) return null;
  let end = start;
  while (end < text.length && !/[\s<>'"`]/.test(text[end]!)) {
    end += 1;
  }
  let url = text.slice(start, end);
  while (url.length > 8) {
    const last = url[url.length - 1]!;
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?') {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const openChar = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (const c of url) {
        if (c === openChar) opens += 1;
        else if (c === last) closes += 1;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return isSafeHttpsUrl(url) ? url : null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_]/.test(ch);
}

function findClosingDelimiter(text: string, start: number, delim: string, requireWordBoundary: boolean): number {
  let i = start;
  while (i <= text.length - delim.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const closeTick = findInlineCodeClose(text, i + tickLen, tickLen);
      if (closeTick !== -1) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = i + delim.length < text.length ? text[i + delim.length] : undefined;
      if (prev !== undefined && !/\s/.test(prev)) {
        if (!requireWordBoundary || !isWordChar(next)) {
          return i;
        }
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * 解析行内 Markdown 为无嵌套链接、无 O(N^2) 回溯的 token 树。
 */
export function parseInlineTokens(text: string, depth = 0, allowLinks = true): InlineToken[] {
  if (depth > 6) return text.length > 0 ? [{ type: 'text', text }] : [];

  const tokens: InlineToken[] = [];
  let buffer = '';
  const noCloseDelims = new Set<string>();
  const noCloseTicks = new Set<number>();
  let noMoreLinks = !allowLinks;

  const flush = (): void => {
    if (!buffer) return;
    tokens.push({ type: 'text', text: buffer });
    buffer = '';
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_INLINE.has(text[i + 1]!)) {
      buffer += text[i + 1]!;
      i += 2;
      continue;
    }

    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const closeIdx = noCloseTicks.has(tickLen) ? -1 : findInlineCodeClose(text, i + tickLen, tickLen);
      if (closeIdx !== -1) {
        flush();
        let code = text.slice(i + tickLen, closeIdx);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        tokens.push({ type: 'code', code });
        i = closeIdx + tickLen;
        continue;
      }
      noCloseTicks.add(tickLen);
      buffer += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    if (ch === '[' && !noMoreLinks) {
      if (text.indexOf('](', i) === -1) {
        noMoreLinks = true;
      } else {
        const link = parseMarkdownLinkAt(text, i);
        if (link) {
          flush();
          tokens.push({
            type: 'link',
            url: link.url,
            children: parseInlineTokens(link.label, depth + 1, false),
          });
          i = link.nextIndex;
          continue;
        }
      }
    }

    if (allowLinks && ch === 'h' && text.startsWith('https://', i)) {
      const url = consumeBareHttpsUrl(text, i);
      if (url) {
        flush();
        tokens.push({
          type: 'link',
          url,
          bare: true,
          children: [{ type: 'text', text: url }],
        });
        i += url.length;
        continue;
      }
    }

    if (ch === '*' || ch === '_' || ch === '~') {
      const requireWordBoundary = ch === '_';
      const prev = i > 0 ? text[i - 1] : undefined;
      const canOpen = !requireWordBoundary || !isWordChar(prev);
      if (canOpen) {
        const candidates = ch === '~' ? ['~~'] : [ch + ch + ch, ch + ch, ch];
        let matched = false;
        for (const delim of candidates) {
          if (!text.startsWith(delim, i)) continue;
          if (noCloseDelims.has(delim)) continue;
          const afterOpen = text[i + delim.length];
          if (afterOpen === undefined || /\s/.test(afterOpen)) continue;
          if (delim.length === 1 && afterOpen === ch) continue;
          const closeIdx = findClosingDelimiter(text, i + delim.length, delim, requireWordBoundary);
          if (closeIdx === -1) {
            noCloseDelims.add(delim);
            continue;
          }
          if (closeIdx > i + delim.length) {
            flush();
            const inner = text.slice(i + delim.length, closeIdx);
            const children = parseInlineTokens(inner, depth + 1, allowLinks);
            if (delim.length === 3) {
              tokens.push({ type: 'strong_em', children });
            } else if (delim === '**' || delim === '__') {
              tokens.push({ type: 'strong', children });
            } else if (delim === '~~') {
              tokens.push({ type: 'del', children });
            } else {
              tokens.push({ type: 'em', children });
            }
            i = closeIdx + delim.length;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return tokens;
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_PREFIX_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_ITEM_RE = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;

/** 严格 O(N) 非回溯 ATX 标题解析，避免旧 HEADING_RE 立方级 ReDoS */
export function parseHeadingLine(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const match = HEADING_PREFIX_RE.exec(line);
  if (!match) return null;
  const level = match[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
  let text = match[2]!.trimEnd();
  if (text.endsWith('#')) {
    let end = text.length;
    while (end > 0 && text[end - 1] === '#') {
      end -= 1;
    }
    if (end === 0) {
      text = '';
    } else if (/\s/.test(text[end - 1]!)) {
      text = text.slice(0, end).trimEnd();
    }
  }
  if (text.length === 0) return null;
  return { level, text };
}

function stripCommonIndent(lines: string[]): string[] {
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = /^(\s*)/.exec(line);
    const len = match ? match[1]!.length : 0;
    if (len < minIndent) minIndent = len;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return lines;
  return lines.map((line) => (line.length >= minIndent ? line.slice(minIndent) : line.trimStart()));
}

function isBlockStart(line: string): boolean {
  return (
    FENCE_OPEN_RE.test(line) ||
    parseHeadingLine(line) !== null ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_ITEM_RE.test(line)
  );
}

export function parseMarkdownBlocks(source: string, depth = 0): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const lang = fenceMatch[2]!.trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i]!;
        const closeMatch = new RegExp(`^\\s{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`).exec(candidate);
        if (closeMatch) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    const heading = parseHeadingLine(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    if (depth < 8 && QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qMatch = QUOTE_RE.exec(lines[i]!);
        if (!qMatch) break;
        quoteLines.push(qMatch[1]!);
        i += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseMarkdownBlocks(quoteLines.join('\n'), depth + 1) });
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(line);
    if (depth < 8 && listMatch && listMatch[1]!.length <= 3) {
      const baseIndent = listMatch[1]!.length;
      const ordered = listMatch[3] !== undefined;
      const start = ordered ? Math.max(1, Number(listMatch[3])) : 1;
      const items: MarkdownListItem[] = [];

      while (i < lines.length) {
        const itemLine = lines[i]!;
        const itemMatch = LIST_ITEM_RE.exec(itemLine);
        if (!itemMatch) break;
        const itemIndent = itemMatch[1]!.length;
        const itemOrdered = itemMatch[3] !== undefined;
        if (itemIndent > baseIndent + 1 || itemOrdered !== ordered) break;

        const itemText = itemMatch[4]!;
        const childLines: string[] = [];
        i += 1;

        while (i < lines.length) {
          const next = lines[i]!;
          if (!next.trim()) {
            const lookAhead = lines[i + 1];
            if (lookAhead !== undefined && /^\s{2,}\S/.test(lookAhead)) {
              childLines.push('');
              i += 1;
              continue;
            }
            break;
          }
          const nextListMatch = LIST_ITEM_RE.exec(next);
          if (nextListMatch) {
            const nextIndent = nextListMatch[1]!.length;
            if (nextIndent <= baseIndent + 1) break;
            childLines.push(next);
            i += 1;
            continue;
          }
          if (/^\s{2,}/.test(next)) {
            childLines.push(next);
            i += 1;
            continue;
          }
          if (isBlockStart(next)) break;
          childLines.push(next);
          i += 1;
        }

        const children =
          childLines.length > 0 ? parseMarkdownBlocks(stripCommonIndent(childLines).join('\n'), depth + 1) : [];
        items.push({ text: itemText, children });
      }

      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (!next.trim() || isBlockStart(next)) break;
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}
