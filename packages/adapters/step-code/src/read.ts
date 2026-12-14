import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { IR_VERSION, bundleEventCount, readFileHead } from '@sessionport/core';
import type {
  IrBundle,
  IrChildSession,
  IrContent,
  IrEvent,
  IrEventInput,
  IrMessageEvent,
  IrNotice,
  IrPart,
  IrSession,
  SourceFingerprint,
} from '@sessionport/core';

import {
  extractSessionIdFromFileName,
  isChildStepSession,
  isPlainObject,
  isStepEntry,
  isStepHeader,
  isoToMs,
  normalizeIso,
  parseJsonl,
  stepCodeAgentDir,
  stepCodeSessionsDir,
} from './wire.ts';
import type { StepBlock, StepEntry, StepImageBlock, StepSessionHeader } from './wire.ts';

export interface ReadStepCodeOptions {
  /** 覆盖数据根目录（接受 ~/.stepcode 或 ~/.stepcode/agent） */
  home?: string;
  /** 输入是目录或根时指定会话 id */
  sessionId?: string;
  /** 源端 CLI 版本，探测不到就留空 */
  cliVersion?: string;
  /** 是否把源端原始 payload 放进 _native（默认 true） */
  keepNative?: boolean;
  /** 是否递归读取同一项目下的子代理会话（默认 true） */
  includeChildren?: boolean;
}

export interface ReadStepCodeDetailedResult {
  bundle: IrBundle;
  filePath: string;
  sessionId: string;
  header: StepSessionHeader;
  notices: IrNotice[];
}

async function collectJsonlFiles(dir: string, maxDepth: number = 3): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(fullPath);
      } else if (entry.isDirectory() && depth < maxDepth) {
        await walk(fullPath, depth + 1);
      }
    }
  };
  await walk(dir, 0);
  return out;
}

async function readHeaderOnly(filePath: string): Promise<StepSessionHeader | undefined> {
  try {
    const head = readFileHead(filePath, 64 * 1024);
    const firstLine = head.split(/\r?\n/u).find((line) => line.trim().length > 0);
    if (firstLine === undefined) return undefined;
    const parsed = JSON.parse(firstLine) as unknown;
    return isStepHeader(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function findSessionFileById(searchRoot: string, idRef: string): Promise<string> {
  const files = await collectJsonlFiles(searchRoot);
  const candidates: Array<{ id: string; filePath: string }> = [];
  for (const filePath of files) {
    const header = await readHeaderOnly(filePath);
    if (!header) continue;
    candidates.push({ id: header.id, filePath });
  }
  const exact = candidates.filter((item) => item.id === idRef);
  const prefix = candidates.filter((item) => item.id.startsWith(idRef));
  const matches = exact.length > 0 ? exact : prefix;
  if (matches.length === 0) {
    throw new Error('找不到 Step Code 会话: ' + idRef + '（在 ' + searchRoot + ' 下按 id 搜索）');
  }
  if (matches.length > 1) {
    throw new Error('Step Code 会话 id 前缀有歧义: ' + idRef + ' -> ' + matches.map((m) => m.id).join(', '));
  }
  return matches[0]!.filePath;
}

async function resolveFromSearchRoot(searchRoot: string, sessionId?: string): Promise<string> {
  if (sessionId) return findSessionFileById(searchRoot, sessionId);
  const files = await collectJsonlFiles(searchRoot);
  let newestRoot: { filePath: string; mtime: number } | undefined;
  let newestAny: { filePath: string; mtime: number } | undefined;
  for (const filePath of files) {
    const header = await readHeaderOnly(filePath);
    if (!header) continue;
    const st = await stat(filePath);
    if (!newestAny || st.mtimeMs > newestAny.mtime) newestAny = { filePath, mtime: st.mtimeMs };
    if (!isChildStepSession(header) && (!newestRoot || st.mtimeMs > newestRoot.mtime)) {
      newestRoot = { filePath, mtime: st.mtimeMs };
    }
  }
  const picked = newestRoot ?? newestAny;
  if (!picked) throw new Error('Step Code 目录下没有有效 v3 会话: ' + searchRoot);
  return picked.filePath;
}

async function resolveInput(input: string, options: ReadStepCodeOptions): Promise<string> {
  const ref = input.trim();
  if (!ref) throw new Error('readStepCodeSession: input 为空');
  const absolute = resolve(ref);
  if (existsSync(absolute)) {
    const st = await stat(absolute);
    if (st.isFile()) {
      if (!absolute.endsWith('.jsonl')) {
        throw new Error('不是 Step Code jsonl 文件: ' + absolute);
      }
      return absolute;
    }
    if (st.isDirectory()) {
      if (existsSync(join(absolute, 'agent', 'sessions'))) {
        return resolveFromSearchRoot(join(absolute, 'agent', 'sessions'), options.sessionId);
      }
      if (existsSync(join(absolute, 'sessions'))) {
        return resolveFromSearchRoot(join(absolute, 'sessions'), options.sessionId);
      }
      return resolveFromSearchRoot(absolute, options.sessionId);
    }
  }
  const agentDir = stepCodeAgentDir(options.home);
  return findSessionFileById(stepCodeSessionsDir(agentDir), options.sessionId ?? ref);
}

/** 沿 active leaf 的 parentId 回溯，剪除编辑/重试产生的废弃分支（与 Pi SessionManager.getBranch 一致） */
function resolveActiveBranch(entries: StepEntry[]): { branch: StepEntry[]; prunedCount: number } {
  if (entries.length === 0) return { branch: [], prunedCount: 0 };
  const byId = new Map<string, StepEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  const leaf = entries[entries.length - 1]!;
  const path: StepEntry[] = [];
  const visited = new Set<string>();
  let current: StepEntry | undefined = leaf;
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    path.push(current);
    current = current.parentId !== null && current.parentId.length > 0 ? byId.get(current.parentId) : undefined;
  }
  path.reverse();
  const prunedCount = Math.max(0, entries.length - path.length);
  return { branch: path, prunedCount };
}

function imageRef(block: StepImageBlock): string {
  const mime = typeof block.mimeType === 'string' && block.mimeType.length > 0 ? block.mimeType : 'image/png';
  return 'data:' + mime + ';base64,' + (typeof block.data === 'string' ? block.data : '');
}

function contentToIrParts(content: unknown, imageCountRef: { value: number }): IrPart[] {
  const parts: IrPart[] = [];
  if (typeof content === 'string') {
    if (content.length > 0) parts.push({ type: 'text', text: content });
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const raw of content) {
    if (!isPlainObject(raw)) continue;
    if (raw.type === 'text' && typeof raw.text === 'string' && raw.text.length > 0) {
      parts.push({ type: 'text', text: raw.text });
    } else if (raw.type === 'image' && typeof raw.data === 'string' && raw.data.length > 0) {
      imageCountRef.value += 1;
      parts.push({ type: 'image', ref: imageRef(raw as unknown as StepImageBlock) });
    }
  }
  return parts;
}

function toolResultBlocksToIrContent(content: unknown, skipped: Map<string, number>, imageCountRef: { value: number }): IrContent[] {
  if (content == null) return [];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'json', value: content }];
  const out: IrContent[] = [];
  for (const raw of content) {
    if (!isPlainObject(raw)) continue;
    if (raw.type === 'text' && typeof raw.text === 'string') {
      out.push({ type: 'text', text: raw.text });
      continue;
    }
    if (raw.type === 'image' && typeof raw.data === 'string') {
      imageCountRef.value += 1;
      out.push({ type: 'image', ref: imageRef(raw as unknown as StepImageBlock) });
      continue;
    }
    const label = 'tool_result:' + String(raw.type ?? 'unknown');
    skipped.set(label, (skipped.get(label) ?? 0) + 1);
    out.push({ type: 'json', value: raw });
  }
  return out;
}

interface MappingContext {
  keepNative: boolean;
  skippedBlocks: Map<string, number>;
  entryCounts: Map<string, number>;
  toolCallIds: Set<string>;
  toolResultIds: Set<string>;
  imageBlocks: { value: number };
  emptyThinking: number;
  deferredSkipped: number;
  syntheticUsers: number;
}

function pushIfKeep(context: MappingContext, event: IrEvent, native: unknown): IrEventInput {
  if (context.keepNative) event._native = native;
  return event as IrEventInput;
}

function bumpEntry(context: MappingContext, type: string): void {
  context.entryCounts.set(type, (context.entryCounts.get(type) ?? 0) + 1);
}

function mapMessageEntry(entry: Extract<StepEntry, { type: 'message' }>, context: MappingContext): IrEventInput[] {
  const message = entry.message;
  const at = normalizeIso(entry.timestamp) ?? (typeof message.timestamp === 'number' ? normalizeIso(new Date(message.timestamp).toISOString()) : undefined) ?? new Date(0).toISOString();

  if (message.role === 'user') {
    const parts = contentToIrParts(message.content, context.imageBlocks);
    if (parts.length === 0) return [];
    const firstText = parts.find((p): p is Extract<IrPart, { type: 'text' }> => p.type === 'text')?.text.trim() ?? '';
    const isSynthetic = firstText.startsWith('<system-reminder>');
    if (isSynthetic) context.syntheticUsers += 1;
    const event: Omit<IrMessageEvent, 'id' | 'parentId'> = {
      kind: 'message',
      at,
      role: 'user',
      parts,
      ...(isSynthetic ? { synthetic: true } : {}),
    };
    return [pushIfKeep(context, event as IrEvent, entry)];
  }

  if (message.role === 'assistant') {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.stopReason === 'deferred' && blocks.length === 0) {
      context.deferredSkipped += 1;
      return [];
    }
    const out: IrEventInput[] = [];
    let pendingParts: IrPart[] = [];
    const flushParts = (): void => {
      if (pendingParts.length === 0) return;
      const event: Omit<IrMessageEvent, 'id' | 'parentId'> = {
        kind: 'message',
        at,
        role: 'assistant',
        parts: pendingParts,
      };
      out.push(pushIfKeep(context, event as IrEvent, { entryId: entry.id, parts: pendingParts }));
      pendingParts = [];
    };

    for (const raw of blocks as StepBlock[]) {
      if (!isPlainObject(raw)) continue;
      if (raw.type === 'text') {
        if (typeof raw.text === 'string' && raw.text.length > 0) {
          pendingParts.push({ type: 'text', text: raw.text });
        }
        continue;
      }
      if (raw.type === 'image') {
        if (typeof raw.data === 'string' && raw.data.length > 0) {
          context.imageBlocks.value += 1;
          pendingParts.push({ type: 'image', ref: imageRef(raw as StepImageBlock) });
        }
        continue;
      }
      if (raw.type === 'thinking') {
        flushParts();
        const thinking = typeof raw.thinking === 'string' ? raw.thinking : '';
        if (thinking.length === 0) {
          context.emptyThinking += 1;
          continue;
        }
        const signature = typeof raw.thinkingSignature === 'string' && raw.thinkingSignature.length > 0 ? raw.thinkingSignature : undefined;
        const reasoning = signature !== undefined ? { kind: 'plain' as const, text: thinking, signature } : { kind: 'plain' as const, text: thinking };
        out.push(pushIfKeep(context, { kind: 'reasoning', at, reasoning } as IrEvent, raw));
        continue;
      }
      if (raw.type === 'toolCall' || raw.type === 'tool_use') {
        flushParts();
        const callId = typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : '';
        const name = typeof (raw as { name?: unknown }).name === 'string' ? (raw as { name: string }).name : 'unknown';
        if (callId.length === 0) {
          context.skippedBlocks.set('toolCall:no-id', (context.skippedBlocks.get('toolCall:no-id') ?? 0) + 1);
          continue;
        }
        context.toolCallIds.add(callId);
        const rawInput = raw.type === 'toolCall' ? (raw as { arguments?: unknown }).arguments : (raw as { input?: unknown }).input;
        out.push(
          pushIfKeep(
            context,
            {
              kind: 'tool_call',
              at,
              callId,
              name,
              input: rawInput ?? {},
            } as IrEvent,
            raw,
          ),
        );
        continue;
      }
      const key = 'block:' + String((raw as { type?: unknown }).type ?? 'unknown');
      context.skippedBlocks.set(key, (context.skippedBlocks.get(key) ?? 0) + 1);
    }
    flushParts();
    return out;
  }

  if (message.role === 'toolResult') {
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
    if (callId.length === 0) {
      context.skippedBlocks.set('toolResult:no-id', (context.skippedBlocks.get('toolResult:no-id') ?? 0) + 1);
      return [];
    }
    context.toolResultIds.add(callId);
    const content = toolResultBlocksToIrContent(message.content, context.skippedBlocks, context.imageBlocks);
    const event: IrEventInput = {
      kind: 'tool_result',
      at,
      callId,
      content,
      ...(message.isError === true ? { isError: true } : {}),
    };
    return [pushIfKeep(context, event as IrEvent, entry)];
  }

  context.skippedBlocks.set('role:' + String((message as { role?: unknown }).role), (context.skippedBlocks.get('role:' + String((message as { role?: unknown }).role)) ?? 0) + 1);
  return [];
}

async function discoverChildSessions(
  rootFilePath: string,
  rootHeader: StepSessionHeader,
  rootIrId: string,
  options: ReadStepCodeOptions,
): Promise<IrChildSession[]> {
  if (options.includeChildren === false || isChildStepSession(rootHeader)) return [];
  const projectDir = dirname(rootFilePath);
  const files = await collectJsonlFiles(projectDir, 2);
  const absRoot = resolve(rootFilePath);
  const children: Array<{ sortMs: number; child: IrChildSession }> = [];

  for (const candidatePath of files) {
    if (resolve(candidatePath) === absRoot) continue;
    const childHeader = await readHeaderOnly(candidatePath);
    if (!childHeader || !isChildStepSession(childHeader)) continue;
    const matchesParentId = childHeader.parentSessionId === rootHeader.id;
    const matchesParentPath =
      typeof childHeader.parentSession === 'string' &&
      (resolve(childHeader.parentSession) === absRoot ||
        extractSessionIdFromFileName(childHeader.parentSession) === rootHeader.id);
    if (!matchesParentId && !matchesParentPath) continue;

    try {
      const detailed = await readStepCodeSessionDetailed(candidatePath, {
        ...options,
        includeChildren: false,
      });
      const label = detailed.bundle.root.meta.title ?? childHeader.id;
      const sortMs = isoToMs(childHeader.timestamp) ?? 0;
      children.push({
        sortMs,
        child: {
          session: detailed.bundle.root,
          parentSessionId: rootIrId,
          ...(typeof childHeader.parentToolCallId === 'string' && childHeader.parentToolCallId.length > 0
            ? { viaToolCallId: childHeader.parentToolCallId }
            : {}),
          label,
        },
      });
    } catch {
      // 损坏或不完整的子代理文件不阻断主会话读取
    }
  }
  children.sort((a, b) => a.sortMs - b.sortMs);
  return children.map((item) => item.child);
}

export async function readStepCodeSessionDetailed(
  input: string,
  options: ReadStepCodeOptions = {},
): Promise<ReadStepCodeDetailedResult> {
  const filePath = await resolveInput(input, options);
  const text = await readFile(filePath, 'utf8');
  const parsed = parseJsonl(text);
  if (parsed.records.length === 0) throw new Error('Step Code 会话文件为空: ' + filePath);

  const first = parsed.records[0];
  if (!isStepHeader(first)) {
    const version = isPlainObject(first) ? first.version : undefined;
    if (typeof version === 'number' && version > 3) {
      throw new Error('Step Code 会话格式 v' + version + ' 高于本 adapter 支持的 v3：' + filePath);
    }
    throw new Error('不是 Step Code v3 会话（首行缺合法 session 头）: ' + filePath);
  }
  const header = first;

  const validEntries: StepEntry[] = [];
  let invalidEntries = 0;
  for (const record of parsed.records.slice(1)) {
    if (isStepEntry(record)) validEntries.push(record);
    else invalidEntries += 1;
  }

  const { branch, prunedCount } = resolveActiveBranch(validEntries);

  const context: MappingContext = {
    keepNative: options.keepNative !== false,
    skippedBlocks: new Map(),
    entryCounts: new Map(),
    toolCallIds: new Set(),
    toolResultIds: new Set(),
    imageBlocks: { value: 0 },
    emptyThinking: 0,
    deferredSkipped: 0,
    syntheticUsers: 0,
  };

  const notices: IrNotice[] = [];
  const events: IrEvent[] = [];
  let index = 0;
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  let sessionInfoName: string | undefined;
  let lastAt: string | undefined;

  const appendEvent = (event: IrEventInput): void => {
    index += 1;
    const withIds = event as IrEvent;
    withIds.id = 'sc:e' + String(index).padStart(6, '0');
    withIds.parentId = events.length > 0 ? events[events.length - 1]!.id : null;
    events.push(withIds);
  };

  for (const entry of branch) {
    const entryIso = normalizeIso(entry.timestamp);
    if (entryIso !== undefined && (lastAt === undefined || (isoToMs(entryIso) ?? 0) > (isoToMs(lastAt) ?? 0))) {
      lastAt = entryIso;
    }

    if (entry.type === 'message') {
      if (entry.message.role === 'assistant') {
        const msgModel = entry.message.model;
        if (typeof msgModel === 'string' && msgModel.length > 0 && msgModel !== 'historical') {
          model = msgModel;
        }
      }
      for (const mapped of mapMessageEntry(entry, context)) appendEvent(mapped);
      continue;
    }

    if (entry.type === 'compaction') {
      bumpEntry(context, entry.type);
      const detail =
        'tokensBefore=' +
        String(entry.tokensBefore ?? '?') +
        ' firstKeptEntryId=' +
        String(entry.firstKeptEntryId ?? '?');
      appendEvent(
        pushIfKeep(
          context,
          { kind: 'boundary', at: entryIso ?? new Date(0).toISOString(), boundary: 'compact', detail } as IrEvent,
          entry,
        ),
      );
      continue;
    }

    if (entry.type === 'branch_summary') {
      bumpEntry(context, entry.type);
      appendEvent(
        pushIfKeep(
          context,
          { kind: 'boundary', at: entryIso ?? new Date(0).toISOString(), boundary: 'fork', detail: 'branch_summary' } as IrEvent,
          entry,
        ),
      );
      continue;
    }

    if (entry.type === 'custom_message') {
      bumpEntry(context, entry.type);
      const parts = contentToIrParts(entry.content, context.imageBlocks);
      if (parts.length > 0) {
        const event: Omit<IrMessageEvent, 'id' | 'parentId'> = {
          kind: 'message',
          at: entryIso ?? new Date(0).toISOString(),
          role: 'user',
          parts,
          synthetic: true,
        };
        appendEvent(pushIfKeep(context, event as IrEvent, entry));
      }
      continue;
    }

    if (entry.type === 'session_info') {
      bumpEntry(context, entry.type);
      if (typeof entry.name === 'string' && entry.name.trim().length > 0) {
        sessionInfoName = entry.name.trim();
      }
      continue;
    }

    if (entry.type === 'model_change') {
      bumpEntry(context, entry.type);
      if (typeof entry.modelId === 'string' && entry.modelId.trim().length > 0) {
        model = entry.modelId.trim();
      }
      continue;
    }

    if (entry.type === 'thinking_level_change') {
      bumpEntry(context, entry.type);
      if (typeof entry.thinkingLevel === 'string' && entry.thinkingLevel.trim().length > 0) {
        thinkingLevel = entry.thinkingLevel.trim();
      }
      continue;
    }

    bumpEntry(context, entry.type);
  }

  let missingResults = 0;
  let orphanResults = 0;
  for (const id of context.toolCallIds) if (!context.toolResultIds.has(id)) missingResults += 1;
  for (const id of context.toolResultIds) if (!context.toolCallIds.has(id)) orphanResults += 1;

  if (parsed.badLines > 0) {
    notices.push({
      code: 'step-code.bad-lines',
      message: '有无法解析的 JSONL 行（已跳过）',
      count: parsed.badLines,
      severity: 'warning',
    });
  }
  if (invalidEntries > 0) {
    notices.push({
      code: 'step-code.invalid-entries',
      message: '有不符合 Step Code v3 entry 结构的行（已跳过）',
      count: invalidEntries,
      severity: 'warning',
    });
  }
  if (prunedCount > 0) {
    notices.push({
      code: 'step-code.branch-pruned',
      message: '已沿当前 active leaf 回溯分支，剪除编辑/重试留下的历史分叉',
      count: prunedCount,
      severity: 'info',
    });
  }
  if (context.imageBlocks.value > 0) {
    notices.push({
      code: 'step-code.image-block',
      message: '图片块已以 data URI 保留；跨端导出至不支持图片的目标时可能降级',
      count: context.imageBlocks.value,
      severity: 'info',
    });
  }
  if (context.emptyThinking > 0) {
    notices.push({
      code: 'step-code.empty-thinking-block',
      message: '空的 thinking 块已跳过',
      count: context.emptyThinking,
      severity: 'info',
    });
  }
  if (context.deferredSkipped > 0) {
    notices.push({
      code: 'step-code.deferred-skipped',
      message: 'stopReason=deferred 且无内容的占位助手消息已跳过',
      count: context.deferredSkipped,
      severity: 'info',
    });
  }
  if (context.syntheticUsers > 0) {
    notices.push({
      code: 'step-code.synthetic-user-message',
      message: '含系统上下文包装的用户消息已标记为 synthetic',
      count: context.syntheticUsers,
      severity: 'info',
    });
  }
  if (context.entryCounts.has('compaction')) {
    notices.push({
      code: 'step-code.compact-boundary',
      message: 'compaction 边界已映射为 boundary(compact)，摘要保留在 _native',
      count: context.entryCounts.get('compaction'),
      severity: 'info',
    });
  }
  if (context.entryCounts.has('branch_summary')) {
    notices.push({
      code: 'step-code.branch-summary',
      message: 'branch_summary 已映射为 boundary(fork)，摘要保留在 _native',
      count: context.entryCounts.get('branch_summary'),
      severity: 'info',
    });
  }
  if (context.entryCounts.has('custom_message')) {
    notices.push({
      code: 'step-code.custom-message',
      message: 'custom_message 已映射为 synthetic user message',
      count: context.entryCounts.get('custom_message'),
      severity: 'info',
    });
  }
  if (thinkingLevel !== undefined) {
    notices.push({
      code: 'step-code.thinking-level',
      message: '源端推理档位 thinkingLevel=' + thinkingLevel + '（IR 无对应字段，未导出）',
      severity: 'info',
    });
  }
  for (const [key, count] of context.skippedBlocks) {
    notices.push({
      code: 'step-code.unknown-block',
      message: '未映射的内容块: ' + key,
      count,
      severity: 'warning',
    });
  }
  if (missingResults > 0) {
    notices.push({
      code: 'step-code.tool-without-result',
      message: '部分工具调用没有配对结果（可能中断或未完成）',
      count: missingResults,
      severity: 'warning',
    });
  }
  if (orphanResults > 0) {
    notices.push({
      code: 'step-code.orphan-tool-result',
      message: '存在找不到对应 toolCall 的孤立 toolResult',
      count: orphanResults,
      severity: 'warning',
    });
  }

  const rootIrId = 'step-code:' + header.id;
  const children = await discoverChildSessions(filePath, header, rootIrId, options);
  if (children.length > 0) {
    notices.push({
      code: 'step-code.subagents',
      message: '已挂载同一项目下的 Step Code 子代理会话',
      count: children.length,
      severity: 'info',
    });
  }

  const createdAt = normalizeIso(header.timestamp);
  const updatedAt = lastAt ?? createdAt;
  const source: SourceFingerprint = {
    agent: 'step-code',
    formatVersion: String(header.version),
    nativeSessionId: header.id,
    nativePath: filePath,
  };
  if (options.cliVersion) source.cliVersion = options.cliVersion;

  const meta: IrSession['meta'] = {
    cwd: header.cwd,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(sessionInfoName !== undefined ? { title: sessionInfoName } : {}),
    ...(model !== undefined ? { model } : {}),
  };

  const root: IrSession = {
    id: rootIrId,
    source,
    meta,
    events,
    head: events.length > 0 ? events[events.length - 1]!.id : null,
    notices,
  };

  const bundle: IrBundle = {
    irVersion: IR_VERSION,
    createdAt: new Date().toISOString(),
    root,
    children,
  };
  return { bundle, filePath, sessionId: header.id, header, notices };
}

export async function readStepCodeSession(input: string, options: ReadStepCodeOptions = {}): Promise<IrBundle> {
  const detailed = await readStepCodeSessionDetailed(input, options);
  return detailed.bundle;
}

export function summarizeStepCodeBundle(bundle: IrBundle): string {
  const lines = [
    'root ' + bundle.root.id + '  events=' + bundle.root.events.length + '  cwd=' + (bundle.root.meta.cwd ?? '?'),
    '  title=' + (bundle.root.meta.title ?? '(none)') + '  model=' + (bundle.root.meta.model ?? '?'),
  ];
  for (const notice of bundle.root.notices) {
    lines.push('  notice [' + notice.severity + '] ' + notice.code + ' x' + (notice.count ?? 1) + ' — ' + notice.message);
  }
  lines.push('total events=' + bundleEventCount(bundle));
  return lines.join('\n');
}
