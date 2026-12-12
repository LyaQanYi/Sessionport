import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import {
  assertSafePathSegment,
  LossCollector,
  normalizeToolCall,
  writeFileAtomicAsync,
} from '@sessionport/core';
import type { ExportCaps, IrBundle, IrContent, IrEvent, IrSession, LossEntry, WriteReport } from '@sessionport/core';

import {
  isoToMs,
  ccSessionPaths,
  commandCodeHome,
  commandCodeProjectDir,
  newEntryId,
  normalizeIso,
} from './wire.ts';
import type { CcBlock, CcEntry, CcMessageEntry, CcSessionHeader, CcToolResultBlock } from './wire.ts';
import { registerCommandCodeThread } from './register.ts';
import type { RegisterResult } from './register.ts';

/** Command Code 能力声明：thinking 可原样写回（探针 v3/v12 实测），工具结果独立成 user 消息 */
export const COMMAND_CODE_CAPS: ExportCaps = {
  agent: 'command-code',
  reasoning: 'plain',
  toolResults: 'separate',
  branching: false,
  subagents: false,
  modelPinned: false,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeChildSessionId(raw: string | undefined, used: Set<string>): string {
  let candidate = raw ?? '';
  if (candidate.startsWith('session-')) candidate = candidate.slice('session-'.length);
  if (candidate.startsWith('session_')) candidate = candidate.slice('session_'.length);
  if (!UUID_RE.test(candidate) || used.has(candidate)) candidate = randomUUID();
  used.add(candidate);
  return candidate;
}

export interface WriteCommandCodeOptions {
  /** 目标数据根目录，默认 ~/.commandcode（测试请传工作区内临时目录） */
  home?: string;
  /** 目标项目 cwd，默认取 bundle.root.meta.cwd */
  cwd?: string;
  /** 目标会话 uuid，默认随机 */
  id?: string;
  /** assistant 行的 model 字段，默认取 IR meta.model */
  model?: string;
  /** <id>.meta.json 的 title，默认取 IR meta.title */
  title?: string;
  /** 只生成不落盘 */
  dryRun?: boolean;
  /** 保留源端注入的 synthetic 消息（默认丢弃，因为目标端自会注入自己的上下文） */
  keepInjected?: boolean;
  /** 把子代理会话导出为独立 transcript（Command Code 没有父子会话概念，只能平铺） */
  includeChildren?: boolean;
  /** 写完后注册进 Command Code 桌面端列表（thread-index.db + app-state.json） */
  register?: boolean;
  /** 桌面端数据目录覆盖（默认 ~/Library/Application Support/Command Code） */
  userDataDir?: string;
  /** 是否把跨源工具调用改写为 Command Code 原生工具（默认 true；--raw-tools 可关闭） */
  normalizeTools?: boolean;
  /** 内部使用：appendCommandCodeDelta 预加载的历史 tool_use id 集合 */
  _knownToolUseIds?: Iterable<string>;
}

export interface WriteCommandCodeResult extends WriteReport {
  /** 写入的 entry（不含 session 头） */
  rows: CcEntry[];
  /** 桌面端注册结果（未启用 register 时为 undefined） */
  registration?: RegisterResult;
  /** 子代理会话（includeChildren=true 时各写一份独立 transcript） */
  children: Array<{ sessionId: string; label?: string; filePath: string }>;
  header: CcSessionHeader;
  filePath: string;
  metaPath: string;
  projectDir: string;
  cwd: string;
  /** 计划中但未写的 sidecar（checkpoints / history） */
  plannedSidecars: string[];
}

interface Chunk {
  role: 'user' | 'assistant';
  at: string;
  isMeta?: boolean;
  source: 'user' | 'model' | 'tool';
  blocks: CcBlock[];
  toolUseIds: string[];
  toolResultIds: string[];
}

type Item = { kind: 'chunk'; chunk: Chunk } | { kind: 'native'; at: string; entry: CcEntry };

interface BuildResult {
  items: Item[];
  losses: LossCollector;
  counts: { messages: number; toolCalls: number; toolResults: number; reasoning: number };
}

const ALLOWED_IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * IR 的 image ref -> Command Code block。
 * 安全边界（C-3）：绝不读取任意本地文件路径（即使在 dryRun 模式下）；
 * 仅允许白名单图片 MIME（png/jpeg/gif/webp）且不超过 10 MiB 的 base64 data URL，其余降级为文本引用并显式记录损失。
 */
function imageBlockFromRef(ref: string, losses: LossCollector): CcBlock | undefined {
  if (typeof ref !== 'string' || ref.length === 0) return undefined;
  if (ref.startsWith('data:')) {
    const match = ALLOWED_IMAGE_DATA_URL_RE.exec(ref);
    if (!match || !match[1] || match[2] === undefined) {
      losses.add(
        'command-code.image-dropped',
        'IR image data URL 非允许的图片 MIME（仅允许 png/jpeg/gif/webp base64），已降级为文本引用',
        { count: 1, severity: 'warning' },
      );
      return { type: 'text', text: '[image: unsupported-data-url]' };
    }
    const base64Data = match[2].replace(/\s+/gu, '');
    const decodedBytes = Buffer.from(base64Data, 'base64').length;
    if (decodedBytes > MAX_INLINE_IMAGE_BYTES) {
      losses.add(
        'command-code.image-dropped',
        'IR 内联图片超过 10 MiB 安全上限，已降级为文本引用',
        { count: 1, severity: 'warning' },
      );
      return { type: 'text', text: '[image: oversized-inline-image]' };
    }
    return {
      type: 'image',
      source: { type: 'base64', media_type: match[1].toLowerCase(), data: base64Data },
    };
  }
  losses.add(
    'command-code.image-local-path-not-inlined',
    '出于安全边界限制，不读取本地文件路径内联图片，已降级为文本引用',
    { count: 1, severity: 'warning' },
  );
  return { type: 'text', text: '[image: ' + ref + ']' };
}

function contentBlocksFromIr(content: IrContent[], losses: LossCollector): CcBlock[] {
  const blocks: CcBlock[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image') {
      const block = imageBlockFromRef(part.ref, losses);
      if (block) blocks.push(block);
      continue;
    }
    if (part.type === 'json') {
      blocks.push({ type: 'text', text: JSON.stringify(part.value) });
      continue;
    }
    blocks.push({ type: 'text', text: part.text });
  }
  return blocks;
}

function messagePartsToBlocks(event: Extract<IrEvent, { kind: 'message' }>, losses: LossCollector): CcBlock[] {
  const blocks: CcBlock[] = [];
  for (const part of event.parts) {
    if (part.type === 'text') {
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    const block = imageBlockFromRef(part.ref, losses);
    if (block) blocks.push(block);
  }
  return blocks;
}

function toolResultText(content: CcBlock[] | string | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block.type === 'text' ? block.text : '[' + block.type + ']')).join('\n');
}

function buildItems(session: IrSession, options: { keepInjected?: boolean; normalizeTools?: boolean } = {}): BuildResult {
  const losses = new LossCollector();
  const counts = { messages: 0, toolCalls: 0, toolResults: 0, reasoning: 0 };
  const items: Item[] = [];
  let assistant: Chunk | null = null;
  let results: Chunk | null = null;
  let fallbackAt: string | undefined;

  const pushChunk = (chunk: Chunk): void => {
    items.push({ kind: 'chunk', chunk });
  };
  const flushAssistant = (): void => {
    if (assistant && assistant.blocks.length > 0) pushChunk(assistant);
    assistant = null;
  };
  const flushResults = (): void => {
    if (results && results.blocks.length > 0) pushChunk(results);
    results = null;
  };
  const flushAll = (): void => {
    flushAssistant();
    flushResults();
  };
  const ensureAssistant = (at: string): Chunk => {
    flushResults();
    if (!assistant) assistant = { role: 'assistant', at, source: 'model', blocks: [], toolUseIds: [], toolResultIds: [] };
    return assistant;
  };
  const ensureResults = (at: string): Chunk => {
    flushAssistant();
    if (!results) results = { role: 'user', at, source: 'tool', blocks: [], toolUseIds: [], toolResultIds: [] };
    return results;
  };
  const eventAt = (event: IrEvent): string => {
    const iso = normalizeIso(event.at);
    if (iso) return iso;
    losses.add('command-code.invalid-timestamp', 'IR 事件时间戳不是合法 ISO 8601，已用邻近时间兜底', { severity: 'info' });
    return fallbackAt ?? new Date(0).toISOString();
  };

  for (const event of session.events) {
    const at = eventAt(event);
    fallbackAt = at;
    if (event.kind === 'message') {
      const blocks = messagePartsToBlocks(event, losses);
      if (event.role === 'user') {
        flushAll();
        if (blocks.length === 0) {
          losses.add('command-code.empty-message-dropped', '空用户消息已丢弃', { severity: 'info' });
          continue;
        }
        if (event.synthetic && !options.keepInjected) {
          losses.add('command-code.injected-message-dropped', '目标端注入的消息（如运行时上下文、技能目录、子代理通知）已丢弃；目标 agent 会生成自己的运行时上下文', { severity: 'info' });
          continue;
        }
        const chunk: Chunk = { role: 'user', at, source: 'user', blocks, toolUseIds: [], toolResultIds: [] };
        if (event.synthetic) chunk.isMeta = true;
        pushChunk(chunk);
        counts.messages += 1;
        continue;
      }
      const chunk = ensureAssistant(at);
      chunk.blocks.push(...blocks);
      counts.messages += 1;
      continue;
    }
    if (event.kind === 'reasoning') {
      if (event.reasoning.kind !== 'plain') {
        losses.add('command-code.reasoning-opaque-dropped', 'opaque reasoning 没有 Command Code 原生结构，已丢弃', { severity: 'warning' });
        continue;
      }
      if (event.reasoning.text.length === 0) continue;
      const chunk = ensureAssistant(at);
      const signature = event.reasoning.signature ?? '';
      chunk.blocks.push({ type: 'thinking', thinking: event.reasoning.text, signature });
      counts.reasoning += 1;
      continue;
    }
    if (event.kind === 'tool_call') {
      const chunk = ensureAssistant(at);
      const normalized = normalizeToolCall({
        target: 'command-code',
        sourceAgent: session.source.agent,
        name: event.name,
        input: event.input,
        enabled: options.normalizeTools,
        losses,
      });
      if (normalized.status === 'normalized') {
        losses.add('command-code.tool-normalized', '工具调用已改写为目标端原生工具（--raw-tools 可关闭）', { severity: 'info' });
      } else if (normalized.status === 'unmapped') {
        losses.add('command-code.tool-unmapped', '工具调用无法映射到目标端原生工具，保留源端工具名', { severity: 'info' });
      }
      const isPlainObject =
        normalized.input !== null && typeof normalized.input === 'object' && !Array.isArray(normalized.input);
      const toolInput = normalized.status === 'unmapped' && !isPlainObject ? { input: normalized.input } : normalized.input;
      chunk.blocks.push({ type: 'tool_use', id: event.callId, name: normalized.name, input: toolInput ?? {} });
      chunk.toolUseIds.push(event.callId);
      counts.toolCalls += 1;
      continue;
    }
    if (event.kind === 'tool_result') {
      const chunk = ensureResults(at);
      const content = contentBlocksFromIr(event.content, losses);
      const block: CcToolResultBlock = { type: 'tool_result', tool_use_id: event.callId, content };
      if (event.isError === true) {
        losses.add('command-code.tool-error-flag-dropped', 'Command Code 的 tool_result 没有 is_error 字段，错误标记已丢弃（错误文本仍在 content 里）', { severity: 'info' });
      }
      chunk.blocks.push(block);
      chunk.toolResultIds.push(event.callId);
      counts.toolResults += 1;
      continue;
    }
    // boundary
    flushAll();
    const native = event._native as CcEntry | undefined;
    if (native && (native.type === 'compaction' || native.type === 'branch_summary')) {
      items.push({ kind: 'native', at, entry: native });
      continue;
    }
    losses.add('command-code.boundary-dropped', '会话边界事件（' + event.boundary + '：分支/撤销/压缩/取消）在 Command Code 中没有对应结构', { severity: 'info' });
  }
  flushAll();
  return { items, losses, counts };
}

function repairToolPairs(items: Item[], losses: LossCollector, knownToolUseIds?: Iterable<string>): Item[] {
  const out = items.slice();
  for (let index = 0; index < out.length; index += 1) {
    const item = out[index]!;
    if (item.kind !== 'chunk') continue;
    const chunk = item.chunk;
    if (chunk.role !== 'assistant' || chunk.toolUseIds.length === 0) continue;
    const next = out[index + 1];
    const nextIds = next && next.kind === 'chunk' && next.chunk.role === 'user' ? next.chunk.toolResultIds : [];
    const missing = chunk.toolUseIds.filter((id) => !nextIds.includes(id));
    if (missing.length === 0) continue;
    const synthetic: Chunk = {
      role: 'user',
      at: chunk.at,
      source: 'tool',
      blocks: missing.map((id) => ({
        type: 'tool_result' as const,
        tool_use_id: id,
        content: [{ type: 'text' as const, text: '[sessionport] 源会话里没有这条工具调用的结果' }],
      })),
      toolUseIds: [],
      toolResultIds: missing,
    };
    out.splice(index + 1, 0, { kind: 'chunk', chunk: synthetic });
    losses.add('command-code.tool-result-synthesized', '源会话里工具调用没有对应结果，已合成占位 tool_result 以保持可加载', { count: missing.length });
    index += 1;
  }
  const allUses = new Set<string>(knownToolUseIds ?? []);
  for (const item of out) if (item.kind === 'chunk') for (const id of item.chunk.toolUseIds) allUses.add(id);
  for (const item of out) {
    if (item.kind !== 'chunk') continue;
    const chunk = item.chunk;
    if (chunk.role !== 'user' || chunk.toolResultIds.length === 0) continue;
    const keptBlocks: CcBlock[] = [];
    const keptIds: string[] = [];
    for (const block of chunk.blocks) {
      if (block.type === 'tool_result' && !allUses.has(block.tool_use_id)) {
        keptBlocks.push({ type: 'text', text: '[tool_result ' + block.tool_use_id + '] ' + toolResultText(block.content) });
        losses.add('command-code.orphan-tool-result', '孤立 tool_result（找不到对应 tool_use）已降级为文本', { severity: 'info' });
        continue;
      }
      keptBlocks.push(block);
      if (block.type === 'tool_result') keptIds.push(block.tool_use_id);
    }
    chunk.blocks = keptBlocks;
    chunk.toolResultIds = keptIds;
  }
  return out;
}

function materialize(items: Item[], context: { sessionId: string; cwd: string; model?: string; losses: LossCollector }): CcEntry[] {
  const rows: CcEntry[] = [];
  const used = new Set<string>();
  let parentId: string | null = null;
  let fallbackAt = new Date().toISOString();
  for (const item of items) {
    const id = newEntryId(used);
    used.add(id);
    if (item.kind === 'native') {
      const native = item.entry;
      const timestamp = normalizeIso(native.timestamp) ?? normalizeIso(item.at) ?? fallbackAt;
      fallbackAt = timestamp;
      const row = { ...native, id, parentId, timestamp } as CcEntry;
      rows.push(row);
      parentId = id;
      continue;
    }
    const chunk = item.chunk;
    const timestamp = normalizeIso(chunk.at) ?? fallbackAt;
    fallbackAt = timestamp;
    const createdAt = Date.parse(timestamp);
    const meta: Record<string, unknown> = {
      messageId: randomUUID(),
      source: chunk.source,
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    };
    if (chunk.isMeta === true) meta.isMeta = true;
    const message: CcMessageEntry['message'] = {
      role: chunk.role,
      content: chunk.blocks,
      meta: meta as CcMessageEntry['message']['meta'],
    };
    const row: CcMessageEntry = { type: 'message', id, parentId, timestamp, message };
    if (chunk.role === 'assistant' && context.model) row.model = context.model;
    rows.push(row);
    parentId = id;
  }
  return rows;
}

/**
 * 把 IR 写成 Command Code v3 transcript + <id>.meta.json。
 *
 * 落盘位置：<home>/projects/<slug(cwd)>/<id>.jsonl（home 默认 ~/.commandcode）。
 * 结构校准依据：真实 23 个会话 + CLI 源码 createSessionStoreV3；resume 验收走
 * `cmd -p --session <file>`（已实测 RESUME_OK，见 .spikes/cc-verify）。
 */
export async function writeCommandCodeSession(bundle: IrBundle, options: WriteCommandCodeOptions = {}): Promise<WriteCommandCodeResult> {
  const session = bundle.root;
  const cwd = options.cwd ?? session.meta.cwd ?? process.cwd();
  const home = commandCodeHome(options.home);
  const sessionId = assertSafePathSegment(options.id ?? randomUUID(), 'command-code sessionId');
  const model = options.model ?? session.meta.model;
  const projectDir = commandCodeProjectDir(home, cwd);
  const paths = ccSessionPaths(projectDir, sessionId);

  const built = buildItems(session, { keepInjected: options.keepInjected, normalizeTools: options.normalizeTools });
  const items = repairToolPairs(built.items, built.losses, options._knownToolUseIds);
  const rows = materialize(items, { sessionId, cwd, model, losses: built.losses });
  const header: CcSessionHeader = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: session.meta.createdAt && normalizeIso(session.meta.createdAt)
      ? (normalizeIso(session.meta.createdAt) as string)
      : (rows[0]?.timestamp ?? new Date().toISOString()),
    cwd,
  };

  const losses = built.losses;
  const sourceAgent = session.source.agent;
  if (sourceAgent !== 'command-code') {
    losses.add('command-code.cross-agent-import', '会话来自 ' + sourceAgent + '，消息/工具语义按 Command Code 结构近似还原', { severity: 'info' });
  }
  if (model === undefined) {
    losses.add('command-code.model-omitted', 'IR 未提供模型，assistant 行不写 model 字段，目标端会回落到自身配置模型', { severity: 'info' });
  }
  if (bundle.children.length > 0 && options.includeChildren !== true) {
    const childEvents = bundle.children.reduce((sum, child) => sum + child.session.events.length, 0);
    losses.add('command-code.subagent-dropped', '子代理会话未导出（可用 --include-children 导出为独立会话）', { count: bundle.children.length });
    losses.add('command-code.subagent-events-dropped', '子代理会话的事件未导出', { count: childEvents });
  }
  if (session.notices.some((notice) => notice.code === 'kimi.undone-turns-dropped')) {
    losses.add('command-code.source-undo', '源端 undo 回滚的内容已在 IR 阶段裁掉，目标端看到的是回滚后的上下文', { severity: 'info' });
  }
  losses.add('command-code.sidecars-not-written', 'checkpoints/prompts/history/thread-index 等 UI 索引未写；resume 不需要它们，只是 /rewind 与历史列表里没有额外元数据', { severity: 'info' });

  // 子代理：Command Code 没有 sidechain，只能导出成独立会话（内容不丢，但父子关系丢失）
  const childResults: Array<{ sessionId: string; label?: string; filePath: string }> = [];
  if (options.includeChildren === true && bundle.children.length > 0) {
    const usedIds = new Set<string>([sessionId]);
    for (const child of bundle.children) {
      const childId = normalizeChildSessionId(child.session.source.nativeSessionId, usedIds);
      const label = child.label ?? child.session.meta.title;
      const childTitle = '子代理 · ' + (label ?? 'subagent');
      const childBundle: IrBundle = {
        irVersion: bundle.irVersion,
        createdAt: bundle.createdAt,
        root: child.session,
        children: [],
      };
      const childReport = await writeCommandCodeSession(childBundle, {
        ...options,
        id: childId,
        title: childTitle,
        includeChildren: false,
        register: false,
      });
      childResults.push({ sessionId: childReport.sessionId, label, filePath: childReport.filePath });
      if (!options.dryRun && options.register === true) {
        registerCommandCodeThread(
          {
            id: childReport.sessionId,
            title: childTitle,
            projectPath: cwd,
            model,
            createdAt: Date.parse(childReport.header.timestamp) || undefined,
          },
          { userDataDir: options.userDataDir },
        );
      }
    }
    if (childResults.length > 0) {
      losses.add('command-code.subagent-separate-session', '子代理会话已导出为独立会话；Command Code 没有父子会话结构，关系无法表达', {
        count: childResults.length,
        severity: 'info',
      });
    }
  }

  const title = options.title ?? session.meta.title ?? 'Sessionport import';
  const metaFile = {
    entrypoint: 'interactive',
    title,
    ...(model ? { model } : {}),
    importedFrom: sourceAgent,
    importedAt: new Date().toISOString(),
  };

  let registration: RegisterResult | undefined;
  if (!options.dryRun) {
    const body = [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n';
    await writeFileAtomicAsync(paths.jsonl, body);
    await writeFileAtomicAsync(paths.meta, JSON.stringify(metaFile, null, 2));
    if (options.register) {
      registration = registerCommandCodeThread(
        {
          id: sessionId,
          title,
          projectPath: cwd,
          model,
          createdAt: isoToMs(header.timestamp),
        },
        { userDataDir: options.userDataDir },
      );
      if (!registration.installed) {
        losses.add('command-code.register-skipped', '桌面端注册未完成：' + (registration.reason ?? '未知原因'), { severity: 'warning' });
      }
    }
  }

  const lossList: LossEntry[] = losses.sorted();
  return {
    target: 'command-code',
    sessionId,
    paths: [paths.jsonl, paths.meta],
    rows,
    header,
    filePath: paths.jsonl,
    metaPath: paths.meta,
    registration,
    children: childResults,
    projectDir,
    cwd,
    plannedSidecars: [paths.checkpoints, home + '/history.jsonl'],
    written: {
      events: session.events.length,
      messages: built.counts.messages,
      toolCalls: built.counts.toolCalls,
      toolResults: built.counts.toolResults,
      reasoning: built.counts.reasoning,
    },
    losses: lossList,
    caps: COMMAND_CODE_CAPS,
  };
}

export interface AppendCommandCodeDeltaResult extends WriteCommandCodeResult {
  totalLines: number;
}

/** 仅向已有 Command Code v3 transcript 尾部追加增量行，保留头文件与既有行字节原样不动 */
export async function appendCommandCodeDelta(
  filePath: string,
  deltaBundle: IrBundle,
  options: WriteCommandCodeOptions = {},
): Promise<AppendCommandCodeDeltaResult> {
  const existingBuf = await readFile(filePath);
  const existingLines = existingBuf
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  if (existingLines.length === 0) {
    throw new Error('Command Code transcript 为空，无法尾部追加: ' + filePath);
  }

  let header: Partial<CcSessionHeader>;
  try {
    const parsedHeader = JSON.parse(existingLines[0]!) as unknown;
    if (parsedHeader === null || typeof parsedHeader !== 'object' || Array.isArray(parsedHeader)) {
      throw new Error('not object');
    }
    header = parsedHeader as Partial<CcSessionHeader>;
  } catch {
    throw new Error('Command Code transcript 首行不是合法 JSON v3 header: ' + filePath);
  }
  if (header.type !== 'session' || typeof header.id !== 'string' || typeof header.cwd !== 'string') {
    throw new Error('Command Code transcript 首行不是合法 v3 header: ' + filePath);
  }
  assertSafePathSegment(header.id, 'command-code header.id');

  const existingIds = new Set<string>();
  const historicalToolUseIds = new Set<string>();
  let tailId: string | null = null;
  let lastMs = Number.isFinite(Date.parse(String(header.timestamp ?? '')))
    ? Date.parse(String(header.timestamp))
    : 0;

  for (const rawLine of existingLines.slice(1)) {
    try {
      const entry = JSON.parse(rawLine) as {
        type?: unknown;
        id?: unknown;
        timestamp?: unknown;
        message?: { role?: unknown; content?: unknown };
      };
      if (typeof entry.id === 'string' && entry.id.length > 0) {
        existingIds.add(entry.id);
        tailId = entry.id;
      }
      if (typeof entry.timestamp === 'string') {
        const ms = Date.parse(entry.timestamp);
        if (Number.isFinite(ms)) lastMs = Math.max(lastMs, ms);
      }
      if (entry.type === 'message' && entry.message?.role === 'assistant' && Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (
            block !== null &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'tool_use' &&
            typeof (block as { id?: unknown }).id === 'string' &&
            ((block as { id: string }).id.length > 0)
          ) {
            historicalToolUseIds.add((block as { id: string }).id);
          }
        }
      }
    } catch {
      // 跳过损坏行
    }
  }

  const dryReport = await writeCommandCodeSession(deltaBundle, {
    ...options,
    id: header.id,
    cwd: options.cwd ?? header.cwd,
    includeChildren: false,
    register: false,
    dryRun: true,
    _knownToolUseIds: historicalToolUseIds,
  });

  let prevId: string | null = tailId;
  for (const row of dryReport.rows) {
    if (existingIds.has(row.id)) {
      row.id = newEntryId(existingIds);
    }
    existingIds.add(row.id);
    row.parentId = prevId;
    prevId = row.id;

    const ms = Date.parse(row.timestamp);
    if (!Number.isFinite(ms) || ms < lastMs) {
      row.timestamp = new Date(lastMs).toISOString();
    } else {
      lastMs = ms;
    }
  }

  if (dryReport.rows.length > 0 && options.dryRun !== true) {
    const needsNewline = existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a;
    const appendText = (needsNewline ? '\n' : '') + dryReport.rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await writeFileAtomicAsync(filePath, Buffer.concat([existingBuf, Buffer.from(appendText, 'utf8')]));
  }

  return {
    ...dryReport,
    paths: [filePath],
    filePath,
    totalLines: existingLines.length + dryReport.rows.length,
  };
}

export function printWriteReport(report: WriteCommandCodeResult): string {
  const lines: string[] = [];
  lines.push('target      ' + report.target);
  lines.push('session     ' + report.sessionId);
  lines.push('file        ' + report.filePath);
  lines.push('meta        ' + report.metaPath);
  lines.push('cwd         ' + report.cwd);
  lines.push('rows        ' + report.rows.length);
  lines.push(
    'written     events=' + report.written.events +
      ' messages=' + report.written.messages +
      ' tool_calls=' + report.written.toolCalls +
      ' tool_results=' + report.written.toolResults +
      ' reasoning=' + report.written.reasoning,
  );
  lines.push('resume      cmd -p --session ' + report.filePath);
  lines.push('losses      ' + (report.losses.length === 0 ? 'none' : ''));
  for (const loss of report.losses) {
    lines.push('  [' + loss.severity + '] ' + loss.code + ' x' + loss.count + ' — ' + loss.message);
  }
  return lines.join('\n');
}