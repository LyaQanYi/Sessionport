import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

import {
  LossCollector,
  normalizeToolCall,
  writeFileAtomicAsync,
} from '@sessionport/core';
import type { ExportCaps, IrBundle, IrContent, IrEvent, IrSession, LossEntry, WriteReport } from '@sessionport/core';

import {
  EMPTY_USAGE,
  isPlainObject,
  isValidStepSessionId,
  isoToMs,
  newEntryId,
  normalizeIso,
  stepCodeAgentDir,
  stepCodeProjectDir,
  stepCodeSessionFileName,
  SUBAGENT_SESSION_ID_PREFIX,
  WORKFLOW_SESSION_ID_PREFIX,
} from './wire.ts';
import type {
  StepBlock,
  StepEntry,
  StepMessageEntry,
  StepSessionHeader,
  StepSessionInfoEntry,
} from './wire.ts';

export const STEP_CODE_CAPS: ExportCaps = {
  agent: 'step-code',
  reasoning: 'plain',
  toolResults: 'separate',
  branching: true,
  subagents: true,
  modelPinned: false,
};

export interface WriteStepCodeOptions {
  /** 目标数据根目录（接受 ~/.stepcode 或 ~/.stepcode/agent） */
  home?: string;
  /** 目标项目 cwd，默认取 bundle.root.meta.cwd */
  cwd?: string;
  /** 指定目标会话 id，默认新建 UUID */
  id?: string;
  /** 直接覆盖写入到指定 .jsonl 路径（同 id sync / 重推时保持原文件名） */
  targetPath?: string;
  /** assistant 行的 model 字段，默认取 IR meta.model */
  model?: string;
  /** session_info 标题，默认取 IR meta.title */
  title?: string;
  /** 只生成不落盘 */
  dryRun?: boolean;
  /** 保留源端注入的 synthetic 消息（默认丢弃） */
  keepInjected?: boolean;
  /** 把子代理会话导出为带 origin:"subagent" 与 parentSessionId 的子会话文件 */
  includeChildren?: boolean;
  /** 写完顺带写入 <agentDir>/web-workspaces.json */
  register?: boolean;
  registerWorkspace?: boolean;
  /** 是否把跨源工具调用改写为 Step Code 原生工具（默认 true；--raw-tools 可关闭） */
  normalizeTools?: boolean;
  /** 是否写首条 session_info 标题条目（默认 true；appendDelta 时关闭） */
  emitTitleEntry?: boolean;
  /** @internal 内部递归写子代理时附带 parent metadata */
  _childHeader?: {
    parentSessionId: string;
    parentSession: string;
    parentToolCallId?: string;
  };
  /** @internal appendStepCodeDelta 预加载的历史 toolCall id -> name 映射 */
  _knownToolCalls?: ReadonlyMap<string, string>;
}

export interface WorkspaceRegisterResult {
  installed: boolean;
  path: string;
  reason?: string;
}

export interface WriteStepCodeResult extends WriteReport {
  rows: StepEntry[];
  header: StepSessionHeader;
  filePath: string;
  projectDir: string;
  cwd: string;
  children: Array<{ sessionId: string; label?: string; filePath: string }>;
  registration?: WorkspaceRegisterResult;
}

interface AssistantChunk {
  kind: 'assistant';
  at: string;
  blocks: StepBlock[];
  toolCallIds: string[];
  toolNames: Map<string, string>;
}

interface UserChunk {
  kind: 'user';
  at: string;
  blocks: StepBlock[];
}

interface ToolResultChunk {
  kind: 'toolResult';
  at: string;
  toolCallId: string;
  toolName: string;
  content: StepBlock[];
  isError: boolean;
}

type BuildItem =
  | AssistantChunk
  | UserChunk
  | ToolResultChunk
  | { kind: 'native'; at: string; entry: StepEntry };

interface BuildResult {
  items: BuildItem[];
  losses: LossCollector;
  counts: { messages: number; toolCalls: number; toolResults: number; reasoning: number };
}

const ALLOWED_IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * IR 的 image ref -> Step Code block。
 * 安全边界（C-3）：绝不读取任意本地文件路径（即使后缀是 .png）；
 * 仅允许白名单图片 MIME（png/jpeg/gif/webp）且不超过 10 MiB 的 base64 data URL，其余降级为文本引用并显式记录损失。
 */
function imageBlockFromRef(ref: string, losses: LossCollector): StepBlock | undefined {
  if (typeof ref !== 'string' || ref.length === 0) return undefined;
  if (ref.startsWith('data:')) {
    const match = ALLOWED_IMAGE_DATA_URL_RE.exec(ref);
    if (!match || !match[1] || match[2] === undefined) {
      losses.add(
        'step-code.image-dropped',
        'IR image data URI 非允许的图片 MIME（仅允许 png/jpeg/gif/webp base64），已降级为文本引用',
        { count: 1, severity: 'warning' },
      );
      return { type: 'text', text: '[image: unsupported-data-url]' };
    }
    const base64Data = match[2].replace(/\s+/gu, '');
    const decodedBytes = Buffer.from(base64Data, 'base64').length;
    if (decodedBytes > MAX_INLINE_IMAGE_BYTES) {
      losses.add(
        'step-code.image-dropped',
        'IR 内联图片超过 10 MiB 安全上限，已降级为文本引用',
        { count: 1, severity: 'warning' },
      );
      return { type: 'text', text: '[image: oversized-inline-image]' };
    }
    return { type: 'image', mimeType: match[1].toLowerCase(), data: base64Data };
  }
  losses.add(
    'step-code.image-local-path-not-inlined',
    '出于安全边界限制，不读取本地文件路径内联图片，已降级为文本引用',
    { count: 1, severity: 'warning' },
  );
  return { type: 'text', text: '[image: ' + ref + ']' };
}

function irPartsToBlocks(
  event: Extract<IrEvent, { kind: 'message' }>,
  losses: LossCollector,
  allowImages: boolean,
): StepBlock[] {
  const blocks: StepBlock[] = [];
  for (const part of event.parts) {
    if (part.type === 'text') {
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (!allowImages) {
      losses.add('step-code.assistant-image-dropped', 'Step Code assistant 消息不支持内嵌图片块，已丢弃', {
        severity: 'info',
      });
      continue;
    }
    const block = imageBlockFromRef(part.ref, losses);
    if (block) blocks.push(block);
  }
  return blocks;
}

function irContentToBlocks(content: IrContent[], losses: LossCollector): StepBlock[] {
  const blocks: StepBlock[] = [];
  for (const part of content) {
    if (part.type === 'text' || part.type === 'diff' || part.type === 'terminal') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'json') {
      blocks.push({ type: 'text', text: JSON.stringify(part.value) });
      continue;
    }
    const block = imageBlockFromRef(part.ref, losses);
    if (block) blocks.push(block);
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return blocks;
}

function blocksToText(blocks: StepBlock[]): string {
  return blocks.map((b) => (b.type === 'text' ? b.text : '[' + b.type + ']')).join('\n');
}

function buildItems(
  session: IrSession,
  options: { keepInjected?: boolean; normalizeTools?: boolean; knownToolCalls?: ReadonlyMap<string, string> } = {},
): BuildResult {
  const losses = new LossCollector();
  const counts = { messages: 0, toolCalls: 0, toolResults: 0, reasoning: 0 };
  const items: BuildItem[] = [];
  const callNames = new Map<string, string>(options.knownToolCalls ?? []);
  let assistant: AssistantChunk | null = null;
  let fallbackAt: string | undefined;

  const flushAssistant = (): void => {
    if (assistant && assistant.blocks.length > 0) items.push(assistant);
    assistant = null;
  };
  const ensureAssistant = (at: string): AssistantChunk => {
    if (!assistant) {
      assistant = { kind: 'assistant', at, blocks: [], toolCallIds: [], toolNames: new Map() };
    }
    return assistant;
  };
  const eventAt = (event: IrEvent): string => {
    const iso = normalizeIso(event.at);
    if (iso) return iso;
    losses.add('step-code.invalid-timestamp', 'IR 事件时间戳不是合法 ISO 8601，已用邻近时间兜底', {
      severity: 'info',
    });
    return fallbackAt ?? new Date(0).toISOString();
  };

  for (const event of session.events) {
    const at = eventAt(event);
    fallbackAt = at;

    if (event.kind === 'message') {
      if (event.role === 'user') {
        flushAssistant();
        if (event.synthetic && !options.keepInjected) {
          losses.add(
            'step-code.injected-message-dropped',
            '目标端注入的消息（如运行时上下文、技能目录）已丢弃；Step Code 会生成自己的上下文',
            { severity: 'info' },
          );
          continue;
        }
        const blocks = irPartsToBlocks(event, losses, true);
        if (blocks.length === 0) {
          losses.add('step-code.empty-message-dropped', '空用户消息已丢弃', { severity: 'info' });
          continue;
        }
        items.push({ kind: 'user', at, blocks });
        counts.messages += 1;
        continue;
      }

      const blocks = irPartsToBlocks(event, losses, false);
      if (blocks.length > 0) {
        const chunk = ensureAssistant(at);
        chunk.blocks.push(...blocks);
        counts.messages += 1;
      }
      continue;
    }

    if (event.kind === 'reasoning') {
      if (event.reasoning.kind !== 'plain') {
        losses.add('step-code.reasoning-opaque-dropped', 'opaque reasoning 没有 Step Code 明文结构，已丢弃', {
          severity: 'warning',
        });
        continue;
      }
      if (event.reasoning.text.length === 0) continue;
      const chunk = ensureAssistant(at);
      chunk.blocks.push({
        type: 'thinking',
        thinking: event.reasoning.text,
        ...(event.reasoning.signature !== undefined && event.reasoning.signature.length > 0
          ? { thinkingSignature: event.reasoning.signature }
          : {}),
      });
      counts.reasoning += 1;
      continue;
    }

    if (event.kind === 'tool_call') {
      const chunk = ensureAssistant(at);
      const normalized = normalizeToolCall({
        target: 'step-code',
        sourceAgent: session.source.agent,
        name: event.name,
        input: event.input,
        enabled: options.normalizeTools,
        losses,
      });
      if (normalized.status === 'normalized') {
        losses.add('step-code.tool-normalized', '工具调用已改写为 Step Code 原生工具（--raw-tools 可关闭）', {
          severity: 'info',
        });
      } else if (normalized.status === 'unmapped') {
        losses.add('step-code.tool-unmapped', '工具调用无法映射到 Step Code 原生工具，保留源端工具名', {
          severity: 'info',
        });
      }
      const args: Record<string, unknown> = isPlainObject(normalized.input)
        ? normalized.input
        : normalized.input === undefined
          ? {}
          : { input: normalized.input };
      chunk.blocks.push({ type: 'toolCall', id: event.callId, name: normalized.name, arguments: args });
      chunk.toolCallIds.push(event.callId);
      chunk.toolNames.set(event.callId, normalized.name);
      callNames.set(event.callId, normalized.name);
      counts.toolCalls += 1;
      continue;
    }

    if (event.kind === 'tool_result') {
      flushAssistant();
      const blocks = irContentToBlocks(event.content, losses);
      items.push({
        kind: 'toolResult',
        at,
        toolCallId: event.callId,
        toolName: callNames.get(event.callId) ?? 'unknown',
        content: blocks,
        isError: event.isError === true,
      });
      counts.toolResults += 1;
      continue;
    }

    // boundary
    flushAssistant();
    const native = event._native as StepEntry | undefined;
    if (native && (native.type === 'compaction' || native.type === 'branch_summary')) {
      items.push({ kind: 'native', at, entry: native });
      continue;
    }
    losses.add(
      'step-code.boundary-dropped',
      '会话边界事件（' + event.boundary + '）在目标 Step Code 会话中没有对应结构，已丢弃',
      { severity: 'info' },
    );
  }

  flushAssistant();
  return { items, losses, counts };
}

function repairToolPairs(
  items: BuildItem[],
  losses: LossCollector,
  knownToolCallIds?: Iterable<string>,
): BuildItem[] {
  const seenCalls = new Set<string>(knownToolCallIds ?? []);
  const out: BuildItem[] = [];

  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    if (item.kind === 'assistant') {
      out.push(item);
      for (const id of item.toolCallIds) seenCalls.add(id);

      // 收集紧随该 assistant 回合的 toolResult 项
      const answeredIds = new Set<string>();
      let j = i + 1;
      while (j < items.length && items[j]!.kind === 'toolResult') {
        const res = items[j] as ToolResultChunk;
        if (seenCalls.has(res.toolCallId)) {
          answeredIds.add(res.toolCallId);
          out.push(res);
        } else {
          out.push({
            kind: 'user',
            at: res.at,
            blocks: [{ type: 'text', text: '[tool_result ' + res.toolCallId + '] ' + blocksToText(res.content) }],
          });
          losses.add('step-code.orphan-tool-result', '孤立 toolResult（找不到对应 toolCall）已降级为文本消息', {
            severity: 'info',
          });
        }
        j += 1;
      }

      const missing = item.toolCallIds.filter((id) => !answeredIds.has(id));
      if (missing.length > 0) {
        for (const id of missing) {
          out.push({
            kind: 'toolResult',
            at: item.at,
            toolCallId: id,
            toolName: item.toolNames.get(id) ?? 'unknown',
            content: [{ type: 'text', text: '[sessionport] 源会话里没有这条工具调用的结果' }],
            isError: false,
          });
        }
        losses.add(
          'step-code.tool-result-synthesized',
          '源会话里部分工具调用没有对应结果，已合成占位 toolResult 以保持可加载',
          { count: missing.length },
        );
      }
      i = j;
      continue;
    }

    if (item.kind === 'toolResult') {
      if (!seenCalls.has(item.toolCallId)) {
        out.push({
          kind: 'user',
          at: item.at,
          blocks: [{ type: 'text', text: '[tool_result ' + item.toolCallId + '] ' + blocksToText(item.content) }],
        });
        losses.add('step-code.orphan-tool-result', '孤立 toolResult（找不到对应 toolCall）已降级为文本消息', {
          severity: 'info',
        });
        i += 1;
        continue;
      }
    }

    out.push(item);
    i += 1;
  }

  return out;
}

function materialize(
  items: BuildItem[],
  context: {
    sourceAgent: string;
    model?: string;
    title?: string;
    headerTimestamp: string;
    emitTitleEntry: boolean;
  },
): StepEntry[] {
  const rows: StepEntry[] = [];
  const used = new Set<string>();
  let parentId: string | null = null;
  let lastMs = isoToMs(context.headerTimestamp) ?? Date.now();

  const nextTimestamp = (rawAt: string | undefined): { iso: string; ms: number } => {
    const parsed = isoToMs(rawAt);
    const ms = parsed !== undefined && parsed >= lastMs ? parsed : lastMs;
    lastMs = ms;
    return { iso: new Date(ms).toISOString(), ms };
  };

  if (context.emitTitleEntry && context.title && context.title.trim().length > 0) {
    const id = newEntryId(used);
    used.add(id);
    const titleEntry: StepSessionInfoEntry = {
      type: 'session_info',
      id,
      parentId,
      timestamp: context.headerTimestamp,
      name: context.title.replace(/[\r\n]+/gu, ' ').trim(),
    };
    rows.push(titleEntry);
    parentId = id;
  }

  for (const item of items) {
    const id = newEntryId(used);
    used.add(id);

    if (item.kind === 'native') {
      const stamp = nextTimestamp(normalizeIso(item.entry.timestamp) ?? item.at);
      rows.push({ ...item.entry, id, parentId, timestamp: stamp.iso });
      parentId = id;
      continue;
    }

    const stamp = nextTimestamp(item.at);
    if (item.kind === 'user') {
      const entry: StepMessageEntry = {
        type: 'message',
        id,
        parentId,
        timestamp: stamp.iso,
        message: {
          role: 'user',
          content: item.blocks,
          timestamp: stamp.ms,
        },
      };
      rows.push(entry);
      parentId = id;
      continue;
    }

    if (item.kind === 'assistant') {
      const hasToolCall = item.toolCallIds.length > 0;
      const entry: StepMessageEntry = {
        type: 'message',
        id,
        parentId,
        timestamp: stamp.iso,
        message: {
          role: 'assistant',
          content: item.blocks,
          api: 'imported',
          provider: context.sourceAgent,
          model: context.model ?? 'historical',
          usage: structuredClone(EMPTY_USAGE),
          stopReason: hasToolCall ? 'toolUse' : 'stop',
          timestamp: stamp.ms,
        },
      };
      rows.push(entry);
      parentId = id;
      continue;
    }

    const entry: StepMessageEntry = {
      type: 'message',
      id,
      parentId,
      timestamp: stamp.iso,
      message: {
        role: 'toolResult',
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        content: item.content,
        isError: item.isError,
        timestamp: stamp.ms,
      },
    };
    rows.push(entry);
    parentId = id;
  }

  return rows;
}

function normalizeStepSessionId(raw: string | undefined): string {
  if (typeof raw === 'string' && raw.trim().length > 0 && isValidStepSessionId(raw.trim())) {
    return raw.trim();
  }
  return randomUUID();
}

function normalizeChildStepSessionId(raw: string | undefined, used: Set<string>): string {
  const cleaned = typeof raw === 'string' ? raw.trim().replace(/[^A-Za-z0-9._-]+/gu, '-') : '';
  const hasPrefix =
    cleaned.startsWith(SUBAGENT_SESSION_ID_PREFIX) || cleaned.startsWith(WORKFLOW_SESSION_ID_PREFIX);
  let candidate = cleaned.length > 0 ? (hasPrefix ? cleaned : SUBAGENT_SESSION_ID_PREFIX + cleaned) : SUBAGENT_SESSION_ID_PREFIX + randomUUID();
  candidate = candidate.replace(/^[-._]+|[-._]+$/gu, '');
  if (!isValidStepSessionId(candidate) || used.has(candidate)) {
    candidate = SUBAGENT_SESSION_ID_PREFIX + randomUUID();
  }
  used.add(candidate);
  return candidate;
}

async function findExistingSessionFile(projectDir: string, sessionId: string): Promise<string | undefined> {
  try {
    const names = await readdir(projectDir);
    const suffix = '_' + sessionId + '.jsonl';
    const match = names.find((name) => name.endsWith(suffix) || name === sessionId + '.jsonl');
    return match ? join(projectDir, match) : undefined;
  } catch {
    return undefined;
  }
}

/** 将 cwd 登记到 <agentDir>/web-workspaces.json，保留既有字段 */
export async function registerStepCodeWorkspace(agentDir: string, cwd: string): Promise<WorkspaceRegisterResult> {
  const regPath = join(agentDir, 'web-workspaces.json');
  const resolvedCwd = resolve(cwd);
  try {
    let data: Record<string, unknown> = {
      workspaces: [],
      removedWorkspaces: [],
      independentWorkspaces: [],
    };
    if (existsSync(regPath)) {
      const parsed = JSON.parse(await readFile(regPath, 'utf8')) as unknown;
      if (!isPlainObject(parsed)) {
        return { installed: false, path: regPath, reason: 'web-workspaces.json 不是 JSON 对象' };
      }
      data = { ...parsed };
    }
    const existing = Array.isArray(data.workspaces)
      ? data.workspaces.filter((item): item is string => typeof item === 'string')
      : [];
    const removed = Array.isArray(data.removedWorkspaces)
      ? data.removedWorkspaces.filter((item): item is string => typeof item === 'string' && item !== resolvedCwd && item !== cwd)
      : [];
    if (!existing.includes(resolvedCwd) && !existing.includes(cwd)) {
      existing.push(resolvedCwd);
    }
    data.workspaces = existing;
    data.removedWorkspaces = removed;
    await writeFileAtomicAsync(regPath, JSON.stringify(data, null, 2) + '\n');
    return { installed: true, path: regPath };
  } catch (error) {
    return {
      installed: false,
      path: regPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function writeStepCodeSession(
  bundle: IrBundle,
  options: WriteStepCodeOptions = {},
): Promise<WriteStepCodeResult> {
  const session = bundle.root;
  const agentDir = stepCodeAgentDir(options.home);
  const cwd = options.cwd ?? session.meta.cwd ?? process.cwd();
  const projectDir = stepCodeProjectDir(agentDir, cwd);
  const sessionId = normalizeStepSessionId(options.id);
  const model = options.model ?? session.meta.model;
  const title = options.title !== undefined ? options.title : session.meta.title;

  const built = buildItems(session, {
    keepInjected: options.keepInjected,
    normalizeTools: options.normalizeTools,
    knownToolCalls: options._knownToolCalls,
  });
  const items = repairToolPairs(built.items, built.losses, options._knownToolCalls?.keys());

  const firstItemIso =
    items.find((item) => normalizeIso(item.at) !== undefined)?.at;
  const headerTimestamp =
    normalizeIso(session.meta.createdAt) ??
    normalizeIso(firstItemIso) ??
    new Date().toISOString();

  const rows = materialize(items, {
    sourceAgent: session.source.agent,
    model,
    title,
    headerTimestamp,
    emitTitleEntry: options.emitTitleEntry !== false,
  });

  const existingPath = options.targetPath ? undefined : await findExistingSessionFile(projectDir, sessionId);
  const filePath = options.targetPath
    ? resolve(options.targetPath)
    : (existingPath ?? join(projectDir, stepCodeSessionFileName(headerTimestamp, sessionId)));

  const header: StepSessionHeader = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: headerTimestamp,
    cwd,
    ...(options._childHeader !== undefined
      ? {
          origin: 'subagent',
          parentSessionId: options._childHeader.parentSessionId,
          parentSession: options._childHeader.parentSession,
          ...(options._childHeader.parentToolCallId !== undefined
            ? { parentToolCallId: options._childHeader.parentToolCallId }
            : {}),
        }
      : {}),
  };

  const losses = built.losses;
  const sourceAgent = session.source.agent;
  if (sourceAgent !== 'step-code') {
    losses.add(
      'step-code.cross-agent-import',
      '会话来自 ' + sourceAgent + '，已转换为 Step Code v3 结构与工具格式',
      { severity: 'info' },
    );
  }
  if (model === undefined) {
    losses.add(
      'step-code.model-omitted',
      'IR 未提供模型名，assistant 历史记录标记为 historical，续聊时由 Step Code 配置决定模型',
      { severity: 'info' },
    );
  }
  if (bundle.children.length > 0 && options.includeChildren !== true) {
    const childEvents = bundle.children.reduce((sum, child) => sum + child.session.events.length, 0);
    losses.add('step-code.subagent-dropped', '子代理会话未导出（可用 --include-children 一并写入）', {
      count: bundle.children.length,
    });
    losses.add('step-code.subagent-events-dropped', '子代理会话的事件未导出', { count: childEvents });
  }
  if (session.notices.some((notice) => notice.code === 'kimi.undone-turns-dropped')) {
    losses.add('step-code.source-undo', '源端 undo 回滚的内容已在 IR 阶段裁掉，目标端看到的是回滚后的上下文', {
      severity: 'info',
    });
  }

  const childResults: Array<{ sessionId: string; label?: string; filePath: string }> = [];
  if (options.includeChildren === true && bundle.children.length > 0) {
    const usedIds = new Set<string>([sessionId]);
    for (const child of bundle.children) {
      const childId = normalizeChildStepSessionId(child.session.source.nativeSessionId, usedIds);
      const label = child.label ?? child.session.meta.title;
      const childBundle: IrBundle = {
        irVersion: bundle.irVersion,
        createdAt: bundle.createdAt,
        root: child.session,
        children: [],
      };
      const childReport = await writeStepCodeSession(childBundle, {
        ...options,
        id: childId,
        targetPath: undefined,
        title: label,
        includeChildren: false,
        register: false,
        registerWorkspace: false,
        _childHeader: {
          parentSessionId: sessionId,
          parentSession: filePath,
          ...(child.viaToolCallId !== undefined ? { parentToolCallId: child.viaToolCallId } : {}),
        },
      });
      childResults.push({
        sessionId: childReport.sessionId,
        ...(label !== undefined ? { label } : {}),
        filePath: childReport.filePath,
      });
    }
  }

  let registration: WorkspaceRegisterResult | undefined;
  if (!options.dryRun) {
    const body = [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n';
    await writeFileAtomicAsync(filePath, body);
    if (options.register === true || options.registerWorkspace === true) {
      registration = await registerStepCodeWorkspace(agentDir, cwd);
      if (!registration.installed) {
        losses.add(
          'step-code.workspace-register-failed',
          'web-workspaces.json 注册失败：' + (registration.reason ?? '未知错误') + '（不影响会话文件本身）',
          { severity: 'warning' },
        );
      }
    }
  }

  return {
    target: 'step-code',
    sessionId,
    paths: [filePath, ...childResults.map((c) => c.filePath)],
    rows,
    header,
    filePath,
    projectDir,
    cwd,
    children: childResults,
    ...(registration !== undefined ? { registration } : {}),
    written: {
      events: session.events.length,
      messages: built.counts.messages,
      toolCalls: built.counts.toolCalls,
      toolResults: built.counts.toolResults,
      reasoning: built.counts.reasoning,
    },
    losses: losses.sorted(),
    caps: STEP_CODE_CAPS,
  };
}

export interface AppendStepCodeDeltaResult extends WriteStepCodeResult {
  totalLines: number;
}

/** 仅向已有 Step Code v3 jsonl 尾部追加增量 entry，保留头文件与既有行字节原样不动 */
export async function appendStepCodeDelta(
  filePath: string,
  deltaBundle: IrBundle,
  options: WriteStepCodeOptions = {},
): Promise<AppendStepCodeDeltaResult> {
  const absPath = resolve(filePath);
  const existingBuf = await readFile(absPath);
  const existingLines = existingBuf
    .toString('utf8')
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0);
  if (existingLines.length === 0) {
    throw new Error('Step Code 会话文件为空，无法尾部追加: ' + absPath);
  }

  let header: Partial<StepSessionHeader>;
  try {
    const parsedHeader = JSON.parse(existingLines[0]!) as unknown;
    if (!isPlainObject(parsedHeader)) throw new Error('not object');
    header = parsedHeader as Partial<StepSessionHeader>;
  } catch {
    throw new Error('Step Code 会话首行不是合法 JSON v3 header: ' + absPath);
  }
  if (header.type !== 'session' || header.version !== 3 || typeof header.id !== 'string' || typeof header.cwd !== 'string') {
    throw new Error('Step Code 会话首行不是合法 v3 header: ' + absPath);
  }

  const existingIds = new Set<string>();
  const historicalToolCalls = new Map<string, string>();
  let tailId: string | null = null;
  let lastMs = isoToMs(header.timestamp) ?? 0;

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
      const ms = isoToMs(entry.timestamp);
      if (ms !== undefined && ms > lastMs) lastMs = ms;
      if (entry.type === 'message' && entry.message?.role === 'assistant' && Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (
            isPlainObject(block) &&
            block.type === 'toolCall' &&
            typeof block.id === 'string' &&
            block.id.length > 0
          ) {
            historicalToolCalls.set(block.id, typeof block.name === 'string' ? block.name : 'unknown');
          }
        }
      }
    } catch {
      // 跳过损坏行
    }
  }

  const dryReport = await writeStepCodeSession(deltaBundle, {
    ...options,
    id: header.id,
    cwd: options.cwd ?? header.cwd,
    targetPath: absPath,
    includeChildren: false,
    register: false,
    registerWorkspace: false,
    emitTitleEntry: false,
    dryRun: true,
    _knownToolCalls: historicalToolCalls,
  });

  let prevId: string | null = tailId;
  for (const row of dryReport.rows) {
    if (existingIds.has(row.id)) {
      row.id = newEntryId(existingIds);
    }
    existingIds.add(row.id);
    row.parentId = prevId;
    prevId = row.id;

    const ms = isoToMs(row.timestamp);
    const effectiveMs = ms !== undefined && ms >= lastMs ? ms : lastMs;
    lastMs = effectiveMs;
    row.timestamp = new Date(effectiveMs).toISOString();
    if (row.type === 'message' && typeof row.message.timestamp === 'number') {
      row.message.timestamp = effectiveMs;
    }
  }

  if (dryReport.rows.length > 0 && options.dryRun !== true) {
    const needsNewline = existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a;
    const appendText = (needsNewline ? '\n' : '') + dryReport.rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await writeFileAtomicAsync(absPath, Buffer.concat([existingBuf, Buffer.from(appendText, 'utf8')]));
  }

  return {
    ...dryReport,
    paths: [absPath],
    filePath: absPath,
    totalLines: existingLines.length + dryReport.rows.length,
  };
}
