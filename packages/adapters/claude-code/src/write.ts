import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  LossCollector,
  assistantMessageId,
  contentToText,
  normalizeToolCall,
  randomUuid,
  writeFileAtomicAsync,
} from '@sessionport/core';
import type {
  ExportCaps,
  IrBundle,
  IrChildSession,
  IrSession,
  IrToolCallEvent,
  IrToolResultEvent,
  LossEntry,
  WriteReport,
} from '@sessionport/core';

import { claudeConfigDir, sessionFilePath, subagentFilePath, subagentMetaPath } from './paths.ts';
import { buildAssistantRow, buildUserRow, textBlock, toolResultBlock, toolUseBlock } from './rows.ts';
import type { ClaudeRow, RowContext } from './rows.ts';

export const CLAUDE_CAPS: ExportCaps = {
  agent: 'claude-code',
  reasoning: 'none',
  toolResults: 'separate',
  branching: false,
  subagents: true,
  modelPinned: false,
};

/** meta.json 里 agentType 的默认值（与真实 Claude 的 general-purpose 一致） */
export const CLAUDE_DEFAULT_SUBAGENT_TYPE = 'general-purpose';

/** 真实 Claude 的 agentId 只含字母数字（样本 17 位十六进制）；文件名规则同样要求 */
const AGENT_ID_RE = /^[A-Za-z0-9]+$/u;
const AGENT_ID_MAX_LENGTH = 64;

export interface WriteClaudeOptions {
  /** 目标配置目录，默认 CLAUDE_CONFIG_DIR 或 ~/.claude */
  configDir?: string;
  /** 目标会话 uuid，默认随机 */
  sessionId?: string;
  /** 目标 cwd，默认取 IR 的 meta.cwd */
  cwd?: string;
  /** 写入每行的 target CLI version 字段 */
  version?: string;
  gitBranch?: string;
  /** assistant message.model 字段 */
  model?: string;
  /** thinking 是否降级为普通 text 块（默认丢弃并计入损失） */
  keepThinking?: boolean;
  /** 只生成不落盘 */
  dryRun?: boolean;
  /** 是否把 bundle.children 写成 Claude 原生 subagents transcript（默认否） */
  includeChildren?: boolean;
  /**
   * 源端子代理缺 viaToolCallId 时，在父会话里补一对合成的 Agent tool_use/tool_result，
   * 让 Claude 能把 subagents transcript 挂到父会话的调用下（默认否，会记一条 info 损失）。
   */
  synthesizeAgentCalls?: boolean;
  /** 是否把跨源工具调用改写为 Claude 原生工具（默认 true；--raw-tools 可关闭） */
  normalizeTools?: boolean;
  /** 写入行的 entrypoint（Claude Desktop Code 模式用 'claude-desktop' / 'claude-desktop-3p'） */
  entrypoint?: string;
}

/** 子代理 meta.json 内容（字段对齐真实 Claude Code 2.1.303） */
export interface ClaudeSubagentMeta {
  agentType: string;
  description?: string;
  requestShape: 'foreground';
  requestNonInteractive: true;
  spawnDepth: 1;
  toolUseId?: string;
}

export interface WriteClaudeChild {
  /** agent-<agentId>.jsonl 里的 agentId */
  agentId: string;
  label?: string;
  /** 同时写入 agent-<agentId>.meta.json 的内容 */
  meta: ClaudeSubagentMeta;
  filePath: string;
  metaPath: string;
}

export interface WriteClaudeResult extends WriteReport {
  rows: ClaudeRow[];
  /** 原生子代理 transcript（includeChildren=true 时） */
  children: WriteClaudeChild[];
  filePath: string;
  sessionId: string;
  cwd: string;
}

interface Chunk {
  role: 'user' | 'assistant';
  at: string;
  isMeta?: boolean;
  blocks: unknown[];
  toolUseIds: string[];
  toolResultIds: string[];
}

interface BuiltChunks {
  chunks: Chunk[];
  counts: { messages: number; toolCalls: number; toolResults: number; reasoning: number };
}

interface ChildPlan {
  agentId: string;
  label?: string;
  meta: ClaudeSubagentMeta;
  rows: ClaudeRow[];
  filePath: string;
  metaPath: string;
}

function chunkHas(chunk: Chunk, kind: 'tool_use' | 'tool_result'): boolean {
  return chunk.blocks.some((b) => (b as { type?: string }).type === kind);
}

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 子代理 agentId：优先沿用源端 agentId（Claude -> Claude 往返时保持稳定），
 * 其它源端 id（UUID、含非法字符）用 child id 的 sha256 前缀生成稳定值，
 * 重复时加盐，保证同一 bundle 内的文件名不冲突。
 */
function normalizeAgentId(child: IrChildSession, used: Set<string>): string {
  const native = nonEmptyText(child.session.source.nativeSessionId);
  if (native !== undefined && native.length <= AGENT_ID_MAX_LENGTH && AGENT_ID_RE.test(native) && !used.has(native)) {
    used.add(native);
    return native;
  }
  for (let salt = 0; ; salt += 1) {
    const seed = child.session.id + '\u0000' + (native ?? '') + '\u0000' + String(salt);
    const candidate = createHash('sha256').update(seed).digest('hex').slice(0, 17);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function buildSubagentMeta(child: IrChildSession): ClaudeSubagentMeta {
  const meta: ClaudeSubagentMeta = {
    agentType: nonEmptyText(child.session.meta.profile) ?? CLAUDE_DEFAULT_SUBAGENT_TYPE,
    requestShape: 'foreground',
    requestNonInteractive: true,
    spawnDepth: 1,
  };
  const description = nonEmptyText(child.session.meta.title) ?? nonEmptyText(child.label);
  if (description !== undefined) meta.description = description;
  const toolUseId = nonEmptyText(child.viaToolCallId);
  if (toolUseId !== undefined) meta.toolUseId = toolUseId;
  return meta;
}

/** 从 IR parts / tool_result content 里取纯文本（用于 toolUseResult.prompt/content） */
function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => {
      if (part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      }
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

/** 子代理的展示统计：真实耗时 + 按文本长度估算的 token 数（IR 不携带 usage） */
function childStats(session: IrSession): { durationMs: number; estimatedTokens: number } {
  const times = session.events.map((event) => Date.parse(event.at)).filter((value) => Number.isFinite(value));
  const durationMs = times.length >= 2 ? Math.max(0, Math.max(...times) - Math.min(...times)) : 0;
  let chars = 0;
  for (const event of session.events) {
    if (event.kind === 'message') chars += textFromParts(event.parts).length;
    else if (event.kind === 'reasoning' && event.reasoning.kind === 'plain') chars += event.reasoning.text.length;
    else if (event.kind === 'tool_call') chars += JSON.stringify(event.input ?? {}).length;
    else if (event.kind === 'tool_result') chars += textFromParts(event.content).length;
  }
  return { durationMs, estimatedTokens: Math.ceil(chars / 4) };
}

/** 子代理会话的第一条真实用户消息（Claude 的 toolUseResult.prompt 用它） */
function firstUserText(session: IrSession): string {
  for (const event of session.events) {
    if (event.kind !== 'message' || event.role !== 'user' || event.synthetic === true) continue;
    const text = textFromParts(event.parts);
    if (text.length > 0) return text;
  }
  return '';
}

/**
 * 给与子代理对应的 tool_result 行补 Claude 的 toolUseResult。
 * 真实样本里 Claude 用 { status:'completed', agentId, agentType, prompt, content, ... }
 * 关联 <sessionId>/subagents/agent-<agentId>.jsonl；缺这个字段时 CLI 只显示一行
 * "explore(...)"，不会展开子代理转录。
 */
/** Claude 渲染子代理 "Done (N tool uses · X tokens · Ys)" 需要完整 usage 形状，缺字段时整行不渲染 */
const SUBAGENT_USAGE_SKELETON = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: 'standard',
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  inference_geo: 'not_available',
  iterations: [],
  speed: 'standard',
  fallback_credit: null,
} as const;

function buildSubagentToolUseResult(
  link: {
    toolUseId: string;
    agentId: string;
    agentType: string;
    description?: string;
    prompt: string;
    toolCalls: number;
    durationMs: number;
    estimatedTokens: number;
  },
  contentBlock: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const text = typeof contentBlock.content === 'string' ? contentBlock.content : textFromParts(contentBlock.content);
  return {
    status: 'completed',
    prompt: link.prompt,
    agentId: link.agentId,
    agentType: link.agentType,
    ...(link.description !== undefined ? { description: link.description } : {}),
    ...(text.length > 0 ? { content: [{ type: 'text', text }] } : {}),
    resolvedModel: model,
    totalDurationMs: link.durationMs,
    totalTokens: link.estimatedTokens,
    totalToolUseCount: link.toolCalls,
    usage: { ...SUBAGENT_USAGE_SKELETON, output_tokens: link.estimatedTokens },
    canContinueAgent: true,
  };
}

function attachSubagentToolUseResults(
  rows: ClaudeRow[],
  links: Array<{
    toolUseId: string;
    agentId: string;
    agentType: string;
    description?: string;
    prompt: string;
    toolCalls: number;
    durationMs: number;
    estimatedTokens: number;
  }>,
  model: string,
): number {
  if (links.length === 0) return 0;
  const byToolUseId = new Map(links.map((link) => [link.toolUseId, link]));
  let applied = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.type !== 'user') continue;

    const matched: Array<{ block: unknown; record: Record<string, unknown>; link: (typeof links)[number] }> = [];
    const unmatched: unknown[] = [];

    for (const block of row.message.content) {
      if (block !== null && typeof block === 'object') {
        const record = block as Record<string, unknown>;
        const toolUseId =
          record.type === 'tool_result' && typeof record.tool_use_id === 'string' ? record.tool_use_id : undefined;
        const link = toolUseId !== undefined ? byToolUseId.get(toolUseId) : undefined;
        if (link !== undefined) {
          matched.push({ block, record, link });
          continue;
        }
      }
      unmatched.push(block);
    }

    if (matched.length === 0) continue;

    if (matched.length === 1) {
      const only = matched[0]!;
      row.toolUseResult = buildSubagentToolUseResult(only.link, only.record, model);
      applied += 1;
      continue;
    }

    // 同一轮有多个子代理 tool_result 时，拆分为独立 user 行，避免后者静默覆盖前者 row.toolUseResult
    const replacement: ClaudeRow[] = [];
    let prevUuid = row.parentUuid;
    let firstUsedOriginalUuid = false;

    const pushSplitRow = (content: unknown[], toolUseResult?: Record<string, unknown>): void => {
      const uuid = !firstUsedOriginalUuid ? row.uuid : randomUuid();
      firstUsedOriginalUuid = true;
      const cloned: ClaudeRow = {
        ...row,
        uuid,
        parentUuid: prevUuid,
        message: {
          ...row.message,
          content,
        },
        ...(toolUseResult !== undefined ? { toolUseResult } : {}),
      };
      if (toolUseResult === undefined) {
        delete cloned.toolUseResult;
      }
      replacement.push(cloned);
      prevUuid = uuid;
    };

    if (unmatched.length > 0) {
      pushSplitRow(unmatched);
    }
    for (const item of matched) {
      pushSplitRow([item.block], buildSubagentToolUseResult(item.link, item.record, model));
      applied += 1;
    }

    const tailUuid = replacement[replacement.length - 1]!.uuid;
    rows.splice(i, 1, ...replacement);
    for (let j = i + replacement.length; j < rows.length; j += 1) {
      if (rows[j]!.parentUuid === row.uuid) {
        rows[j]!.parentUuid = tailUuid;
      }
    }
    i += replacement.length - 1;
  }

  return applied;
}

function serializeRows(rows: ClaudeRow[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

interface AgentCallSynthesis {
  session: IrSession;
  children: IrChildSession[];
  synthesized: number;
}

/**
 * 源端没有 viaToolCallId 时，在父会话里补一对合成的 Agent tool_use / tool_result。
 *
 * Claude 靠主会话里的 tool_use + tool_result(`toolUseResult.agentId`) 把
 * `subagents/agent-*.jsonl` 挂到父会话；只写 sidecar 文件、没有这对调用时，UI 不会展示。
 * 这里按子代理 meta 生成调用（description/subagent_type 取自 title/label/profile），
 * 并在父会话链上按子代理的 createdAt 插入，随后重新串 parentId。
 */
function synthesizeAgentCalls(
  session: IrSession,
  children: IrChildSession[],
  losses: LossCollector,
): AgentCallSynthesis {
  const events = session.events.map((event) => ({ ...event }));
  const updated = children.slice();
  const usedCallIds = new Set(events.flatMap((event) => (event.kind === 'tool_call' ? [event.callId] : [])));
  const hasCall = (callId: string | undefined): boolean =>
    callId !== undefined && events.some((event) => event.kind === 'tool_call' && event.callId === callId);
  const missing = children.filter((child) => !hasCall(nonEmptyText(child.viaToolCallId)));
  if (missing.length === 0) return { session, children, synthesized: 0 };

  const firstAt = events[0]?.at;
  const lastAt = events[events.length - 1]?.at;
  let synthesized = 0;

  for (const [index, child] of children.entries()) {
    const declared = nonEmptyText(child.viaToolCallId);
    if (hasCall(declared)) continue;
    const base = child.session.id.replace(/[^A-Za-z0-9]/gu, '').slice(-24) || String(index);
    let callId = declared ?? 'toolu_synthesized_' + base;
    while (usedCallIds.has(callId)) callId += 'x';
    usedCallIds.add(callId);

    let at =
      child.session.meta.createdAt ??
      child.session.events[0]?.at ??
      lastAt ??
      firstAt ??
      new Date(0).toISOString();
    if (firstAt !== undefined && at < firstAt) at = firstAt;
    if (lastAt !== undefined && at > lastAt) at = lastAt;
    let insertAt = 0;
    for (let cursor = events.length - 1; cursor >= 0; cursor -= 1) {
      if (events[cursor]!.at <= at) {
        insertAt = cursor + 1;
        break;
      }
    }

    const title = nonEmptyText(child.session.meta.title) ?? nonEmptyText(child.label) ?? 'subagent';
    const call: IrToolCallEvent = {
      kind: 'tool_call',
      id: 'synthetic-agent-call-' + base,
      parentId: null,
      at,
      callId,
      name: 'Agent',
      input: {
        description: title,
        subagent_type: nonEmptyText(child.session.meta.profile) ?? CLAUDE_DEFAULT_SUBAGENT_TYPE,
        prompt: title,
      },
    };
    const result: IrToolResultEvent = {
      kind: 'tool_result',
      id: 'synthetic-agent-result-' + base,
      parentId: null,
      at,
      callId,
      content: [],
    };
    events.splice(insertAt, 0, call, result);
    updated[index] = declared === undefined ? { ...child, viaToolCallId: callId } : child;
    synthesized += 1;
  }

  let previous: string | null = null;
  for (const event of events) {
    event.parentId = previous;
    previous = event.id;
  }

  losses.add(
    'claude.subagent-agent-call-synthesized',
    '源端子代理缺少触发它的工具调用（viaToolCallId 缺失，或父会话里没有该 tool_use）；已在父会话里补一对合成的 Agent tool_use/tool_result（description/subagent_type 取自子代理 title/profile），让 Claude 把 subagents transcript 挂到调用下。这对调用在源端并不存在',
    { count: synthesized, severity: 'info' },
  );
  return { session: { ...session, events, head: previous }, children: updated, synthesized };
}

function buildChunks(session: IrSession, opts: WriteClaudeOptions, losses: LossCollector): BuiltChunks {
  const counts = { messages: 0, toolCalls: 0, toolResults: 0, reasoning: 0 };
  const chunks: Chunk[] = [];
  let assistant: Chunk | null = null;
  let results: Chunk | null = null;

  const flushAssistant = (): void => {
    if (assistant && assistant.blocks.length > 0) chunks.push(assistant);
    assistant = null;
  };
  const flushResults = (): void => {
    if (results && results.blocks.length > 0) chunks.push(results);
    results = null;
  };
  const flushAll = (): void => {
    flushAssistant();
    flushResults();
  };
  const ensureAssistant = (at: string): Chunk => {
    flushResults();
    if (!assistant) assistant = { role: 'assistant', at, blocks: [], toolUseIds: [], toolResultIds: [] };
    return assistant;
  };
  const ensureResults = (at: string): Chunk => {
    flushAssistant();
    if (!results) results = { role: 'user', at, blocks: [], toolUseIds: [], toolResultIds: [] };
    return results;
  };

  for (const ev of session.events) {
    switch (ev.kind) {
      case 'message': {
        const droppedImages = ev.parts.filter((p) => p.type === 'image').length;
        if (droppedImages > 0) {
          losses.add(
            'claude.image-dropped',
            '图片内容块未导出（Claude JSONL 写入器当前仅导出文本内容块）',
            { count: droppedImages, severity: 'warning' },
          );
        }
        if (ev.role === 'user') {
          flushAll();
          const texts = ev.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text);
          if (texts.length === 0) break;
          const chunk: Chunk = {
            role: 'user',
            at: ev.at,
            blocks: texts.map((t) => textBlock(t)),
            toolUseIds: [],
            toolResultIds: [],
          };
          if (ev.synthetic) chunk.isMeta = true;
          chunks.push(chunk);
          counts.messages += 1;
        } else {
          const chunk = ensureAssistant(ev.at);
          let addedText = 0;
          for (const p of ev.parts) {
            if (p.type === 'text') {
              chunk.blocks.push(textBlock(p.text));
              addedText += 1;
            }
          }
          if (addedText > 0) counts.messages += 1;
        }
        break;
      }
      case 'reasoning': {
        if (opts.keepThinking && ev.reasoning.kind === 'plain') {
          const chunk = ensureAssistant(ev.at);
          chunk.blocks.push(textBlock(ev.reasoning.text));
          counts.reasoning += 1;
        } else {
          losses.add('claude.reasoning-dropped', 'thinking / reasoning 块未导出（Claude 要求带 Anthropic 签名的 thinking 块，跨源无法伪造）', {
            count: 1,
          });
        }
        break;
      }
      case 'tool_call': {
        const chunk = ensureAssistant(ev.at);
        const normalized = normalizeToolCall({
          target: 'claude-code',
          sourceAgent: session.source.agent,
          name: ev.name,
          input: ev.input,
          enabled: opts.normalizeTools,
          losses,
        });
        if (normalized.status === 'normalized') {
          losses.add('claude.tool-normalized', '工具调用已改写为目标端原生工具（--raw-tools 可关闭）', { severity: 'info' });
        } else if (normalized.status === 'unmapped') {
          losses.add('claude.tool-unmapped', '工具调用无法映射到目标端原生工具，保留源端工具名', { severity: 'info' });
        }
        const isPlainObject =
          normalized.input !== null && typeof normalized.input === 'object' && !Array.isArray(normalized.input);
        const toolInput = normalized.status === 'unmapped' && !isPlainObject ? { input: normalized.input } : normalized.input;
        chunk.blocks.push(toolUseBlock(ev.callId, normalized.name, toolInput));
        chunk.toolUseIds.push(ev.callId);
        counts.toolCalls += 1;
        break;
      }
      case 'tool_result': {
        const chunk = ensureResults(ev.at);
        chunk.blocks.push(toolResultBlock(ev.callId, contentToText(ev.content), ev.isError));
        chunk.toolResultIds.push(ev.callId);
        counts.toolResults += 1;
        break;
      }
      case 'boundary': {
        losses.add('claude.boundary-dropped', '会话边界事件（' + ev.boundary + '：分支/撤销/压缩/取消）在 Claude 中没有对应结构', {
          severity: 'info',
          count: 1,
        });
        break;
      }
    }
  }
  flushAll();
  return { chunks, counts };
}

/** 修补 tool_use ↔ tool_result 配对，保证 Claude 加载时不报「缺 tool_result」 */
function repairToolPairs(
  chunks: Chunk[],
  losses: LossCollector,
  knownToolUseIds?: ReadonlySet<string>,
): Chunk[] {
  const out: Chunk[] = [...chunks];
  for (let i = 0; i < out.length; i += 1) {
    const chunk = out[i]!;
    if (chunk.role !== 'assistant' || chunk.toolUseIds.length === 0) continue;
    const next = out[i + 1];
    const nextIds = next && next.role === 'user' ? next.toolResultIds : [];
    const missing = chunk.toolUseIds.filter((id) => !nextIds.includes(id));
    if (missing.length === 0) continue;
    const missingBlocks = missing.map((id) => toolResultBlock(id, '[sessionport] 源会话里没有这条工具调用的结果', true));
    if (next && next.role === 'user' && !next.isMeta && next.toolResultIds.length > 0) {
      next.blocks.push(...missingBlocks);
      next.toolResultIds.push(...missing);
    } else {
      const synthetic: Chunk = {
        role: 'user',
        at: chunk.at,
        blocks: missingBlocks,
        toolUseIds: [],
        toolResultIds: missing,
      };
      out.splice(i + 1, 0, synthetic);
      i += 1;
    }
    losses.add('claude.tool-result-synthesized', '源会话里工具调用没有对应结果，已合成占位 tool_result 以保持 Claude 可加载', {
      count: missing.length,
    });
  }

  // 孤立的 tool_result（前面没有对应 tool_use）：降级为文本，避免 Claude 拒绝
  const allToolUse = new Set<string>(knownToolUseIds);
  for (const chunk of out) for (const id of chunk.toolUseIds) allToolUse.add(id);
  for (const chunk of out) {
    if (chunk.role !== 'user' || chunk.toolResultIds.length === 0) continue;
    const kept: unknown[] = [];
    const keptIds: string[] = [];
    for (const block of chunk.blocks) {
      const b = block as { type?: string; tool_use_id?: string; content?: unknown };
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string' && !allToolUse.has(b.tool_use_id)) {
        kept.push(textBlock('[tool_result ' + b.tool_use_id + '] ' + String(b.content ?? '')));
        losses.add('claude.orphan-tool-result', '孤立 tool_result（源会话里找不到对应 tool_use）已降级为文本', { severity: 'info', count: 1 });
        continue;
      }
      kept.push(block);
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') keptIds.push(b.tool_use_id);
    }
    chunk.blocks = kept;
    chunk.toolResultIds = keptIds;
  }
  return out;
}

const CLAUDE_MODEL_NAME_RE = /^(?:anthropic\/)?claude(?:[-_.]|$)/i;

function isClaudeModelName(model: string): boolean {
  return CLAUDE_MODEL_NAME_RE.test(model.trim());
}

function materialize(chunks: Chunk[], ctx: RowContext, model: string): ClaudeRow[] {
  const rows: ClaudeRow[] = [];
  let parentUuid: string | null = null;
  for (const chunk of chunks) {
    const uuid = randomUuid();
    const common = { uuid } as { uuid: string };
    let row: ClaudeRow;
    if (chunk.role === 'assistant') {
      row = buildAssistantRow(ctx, { uuid: common.uuid, messageId: assistantMessageId(), model }, chunk.blocks);
    } else {
      const opts = chunk.isMeta ? { isMeta: true } : {};
      row = buildUserRow(ctx, common, chunk.blocks, opts);
    }
    row.timestamp = chunk.at;
    row.parentUuid = parentUuid;
    parentUuid = uuid;
    rows.push(row);
  }
  return rows;
}

async function writeClaudeSessionInternal(
  bundle: IrBundle,
  options: WriteClaudeOptions = {},
  knownToolUseIds?: ReadonlySet<string>,
): Promise<WriteClaudeResult> {
  const session = bundle.root;
  const cwd = options.cwd ?? session.meta.cwd ?? process.cwd();
  const configDir = claudeConfigDir(options.configDir);
  const sessionId = options.sessionId ?? randomUuid();
  const version = options.version ?? '2.1.303';
  const gitBranch = options.gitBranch ?? '';
  const model = options.model ?? session.meta.model ?? 'claude-sonnet-5';

  const losses = new LossCollector();
  const agentCalls =
    options.includeChildren === true && options.synthesizeAgentCalls === true
      ? synthesizeAgentCalls(session, bundle.children, losses)
      : { session, children: bundle.children, synthesized: 0 };
  const effectiveSession = agentCalls.session;
  const children = agentCalls.children;
  const ctx: RowContext = {
    cwd,
    sessionId,
    version,
    gitBranch,
    ...(options.entrypoint !== undefined ? { entrypoint: options.entrypoint } : {}),
  };
  const built = buildChunks(effectiveSession, options, losses);
  const chunks = repairToolPairs(built.chunks, losses, knownToolUseIds);
  const rows = materialize(chunks, ctx, model);

  if (session.source.agent !== 'claude-code') {
    losses.add('claude.cross-agent-import', '会话来自 ' + session.source.agent + '，模型/工具语义按 Claude 结构近似还原', {
      severity: 'info',
    });
    if (!isClaudeModelName(model)) {
      losses.add('claude.model-not-mapped', '源模型 ' + model + ' 不是 Claude 模型名，目标端会回落到自身默认模型', {
        severity: 'info',
      });
    }
  }
  if (children.length > 0 && !options.includeChildren) {
    const childEvents = children.reduce((n, c) => n + c.session.events.length, 0);
    losses.add('claude.subagent-dropped', '子代理会话未导出（includeChildren=false，未写入 Claude 原生 subagents transcript）', {
      count: children.length,
      severity: 'warning',
    });
    losses.add('claude.subagent-events-dropped', '子代理会话的事件未导出', { count: childEvents, severity: 'warning' });
  }
  if (session.notices.some((n) => n.code === 'kimi.undone-turns-dropped')) {
    losses.add('claude.source-undo', '源端 undo 回滚的内容已在 IR 阶段裁掉，目标端看到的是回滚后的上下文', { severity: 'info' });
  }

  // 先把子代理全部转换出来，再落盘：避免转换失败时留下半套文件
  const childPlans: ChildPlan[] = [];
  const childLinks: Array<{
    toolUseId: string;
    agentId: string;
    agentType: string;
    description?: string;
    prompt: string;
    toolCalls: number;
    durationMs: number;
    estimatedTokens: number;
  }> = [];
  if (options.includeChildren === true && children.length > 0) {
    const usedAgentIds = new Set<string>();
    for (const child of children) {
      const agentId = normalizeAgentId(child, usedAgentIds);
      const childCwd = nonEmptyText(child.session.meta.cwd) ?? cwd;
      const childCtx: RowContext = {
        cwd: childCwd,
        sessionId,
        version,
        gitBranch,
        ...(options.entrypoint !== undefined ? { entrypoint: options.entrypoint } : {}),
      };
      const childModel = options.model ?? nonEmptyText(child.session.meta.model) ?? model;
      const childBuilt = buildChunks(child.session, options, losses);
      const childChunks = repairToolPairs(childBuilt.chunks, losses);
      const childRows = materialize(childChunks, childCtx, childModel);
      if (childRows.length === 0) {
        losses.add('claude.subagent-empty-skipped', '空的子代理会话没有可写入的事件，已跳过（否则会留下 Claude 无法加载的空 transcript）', {
          count: 1,
          severity: 'info',
        });
        continue;
      }
      for (const row of childRows) {
        row.isSidechain = true;
        row.agentId = agentId;
      }
      const label = nonEmptyText(child.label);
      const meta = buildSubagentMeta(child);
      childPlans.push({
        agentId,
        ...(label !== undefined ? { label } : {}),
        meta,
        rows: childRows,
        filePath: subagentFilePath(configDir, cwd, sessionId, agentId),
        metaPath: subagentMetaPath(configDir, cwd, sessionId, agentId),
      });
      const toolUseId = nonEmptyText(child.viaToolCallId);
      if (toolUseId !== undefined) {
        const stats = childStats(child.session);
        childLinks.push({
          toolUseId,
          agentId,
          agentType: meta.agentType,
          ...(meta.description !== undefined ? { description: meta.description } : {}),
          prompt: firstUserText(child.session),
          toolCalls: child.session.events.filter((event) => event.kind === 'tool_call').length,
          durationMs: stats.durationMs,
          estimatedTokens: stats.estimatedTokens,
        });
      }
    }
    if (childPlans.length > 0) {
      losses.add(
        'claude.subagent-native-writeback',
        '子代理已写成 Claude 原生 subagents transcript（<sessionId>/subagents/agent-<agentId>.jsonl + .meta.json）；Claude Code 会在 Agent 调用下渲染 "Done (N tool uses · X tokens · Ys)"。IR 只建模一层子代理，子代理自己的子代理不会写回',
        { count: childPlans.length, severity: 'info' },
      );
    }
    if (childLinks.length > 0) {
      losses.add(
        'claude.subagent-usage-estimated',
        '子代理的 token 数按转录文本长度估算（源 IR 不携带 usage）；tool use 数与耗时为真实值',
        { severity: 'info' },
      );
    }
  }

  // Claude 靠 toolUseResult.agentId 把 tool_result 行和 subagents/agent-*.jsonl 关联起来
  const linkedChildren = attachSubagentToolUseResults(rows, childLinks, model);
  const unlinkedChildren = childPlans.length - linkedChildren;
  if (unlinkedChildren > 0) {
    losses.add(
      'claude.subagent-unlinked',
      '子代理 transcript 已写出，但主会话里没有对应的 Agent tool_use（源端缺 viaToolCallId/toolUseId），Claude UI 不会在父会话下展示这些子代理',
      { count: unlinkedChildren, severity: 'warning' },
    );
  }

  const filePath = sessionFilePath(configDir, cwd, sessionId);
  if (!options.dryRun) {
    await writeFileAtomicAsync(filePath, serializeRows(rows));
    for (const plan of childPlans) {
      await writeFileAtomicAsync(plan.filePath, serializeRows(plan.rows));
      await writeFileAtomicAsync(plan.metaPath, JSON.stringify(plan.meta) + '\n');
    }
  }

  const lossList: LossEntry[] = losses.sorted();
  return {
    target: 'claude-code',
    sessionId,
    paths: [filePath, ...childPlans.map((plan) => plan.filePath)],
    rows,
    children: childPlans.map((plan) => ({
      agentId: plan.agentId,
      ...(plan.label !== undefined ? { label: plan.label } : {}),
      meta: plan.meta,
      filePath: plan.filePath,
      metaPath: plan.metaPath,
    })),
    filePath,
    cwd,
    written: {
      events: session.events.length,
      messages: built.counts.messages,
      toolCalls: built.counts.toolCalls,
      toolResults: built.counts.toolResults,
      reasoning: built.counts.reasoning,
    },
    losses: lossList,
    caps: CLAUDE_CAPS,
  };
}

export async function writeClaudeSession(bundle: IrBundle, options: WriteClaudeOptions = {}): Promise<WriteClaudeResult> {
  return writeClaudeSessionInternal(bundle, options);
}

export interface AppendClaudeDeltaResult extends WriteClaudeResult {
  /** 追加写入后目标文件里的总非空行数 */
  totalRows: number;
}

/** 仅向已有 Claude JSONL 文件尾部追加增量行，保留既有行字节原样不动 */
export async function appendClaudeDelta(
  filePath: string,
  deltaBundle: IrBundle,
  options: WriteClaudeOptions = {},
): Promise<AppendClaudeDeltaResult> {
  const existingBuf = await readFile(filePath);
  const existingText = existingBuf.toString('utf8');
  const existingLines = existingText.split('\n').filter((line) => line.trim().length > 0);
  if (existingLines.length === 0) {
    throw new Error('Claude transcript 为空，无法尾部追加: ' + filePath);
  }

  let lastUuid: string | null = null;
  let sessionId = options.sessionId;
  let cwd = options.cwd;
  let version = options.version;
  let gitBranch = options.gitBranch;
  let entrypoint = options.entrypoint;
  const knownToolUseIds = new Set<string>();
  for (const rawLine of existingLines) {
    try {
      const parsed = JSON.parse(rawLine) as {
        type?: unknown;
        uuid?: unknown;
        isSidechain?: unknown;
        sessionId?: unknown;
        cwd?: unknown;
        version?: unknown;
        gitBranch?: unknown;
        entrypoint?: unknown;
        message?: { content?: unknown };
      };
      if (sessionId === undefined && typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0) {
        sessionId = parsed.sessionId;
      }
      if (cwd === undefined && typeof parsed.cwd === 'string' && parsed.cwd.length > 0) {
        cwd = parsed.cwd;
      }
      if (version === undefined && typeof parsed.version === 'string' && parsed.version.length > 0) {
        version = parsed.version;
      }
      if (gitBranch === undefined && typeof parsed.gitBranch === 'string') {
        gitBranch = parsed.gitBranch;
      }
      if (entrypoint === undefined && typeof parsed.entrypoint === 'string' && parsed.entrypoint.length > 0) {
        entrypoint = parsed.entrypoint;
      }
      if (
        (parsed.type === 'user' || parsed.type === 'assistant') &&
        parsed.isSidechain !== true &&
        typeof parsed.uuid === 'string' &&
        parsed.uuid.length > 0
      ) {
        lastUuid = parsed.uuid;
      }
      if (parsed.type === 'assistant' && parsed.isSidechain !== true && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message.content) {
          if (
            block !== null &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'tool_use' &&
            typeof (block as { id?: unknown }).id === 'string' &&
            (block as { id: string }).id.length > 0
          ) {
            knownToolUseIds.add((block as { id: string }).id);
          }
        }
      }
    } catch {
      // 容忍旧文件里存在损坏元数据行
    }
  }

  const dryReport = await writeClaudeSessionInternal(
    deltaBundle,
    {
      ...options,
      sessionId,
      cwd,
      version,
      gitBranch,
      ...(entrypoint !== undefined ? { entrypoint } : {}),
      includeChildren: false,
      dryRun: true,
    },
    knownToolUseIds,
  );

  if (dryReport.rows.length > 0) {
    dryReport.rows[0]!.parentUuid = lastUuid;
    if (options.dryRun !== true) {
      const needsNewline = existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a;
      const appendBuf = Buffer.from((needsNewline ? '\n' : '') + serializeRows(dryReport.rows), 'utf8');
      await writeFileAtomicAsync(filePath, Buffer.concat([existingBuf, appendBuf]));
    }
  }

  const totalRows = existingLines.length + dryReport.rows.length;
  return {
    ...dryReport,
    paths: [filePath],
    filePath,
    children: [],
    totalRows,
  };
}

export function printWriteReport(report: WriteClaudeResult): string {
  const lines: string[] = [];
  lines.push('target      ' + report.target);
  lines.push('session     ' + report.sessionId);
  lines.push('file        ' + report.filePath);
  lines.push('cwd         ' + report.cwd);
  lines.push('rows        ' + report.rows.length);
  lines.push(
    'written     events=' + report.written.events +
      ' messages=' + report.written.messages +
      ' tool_calls=' + report.written.toolCalls +
      ' tool_results=' + report.written.toolResults +
      ' reasoning=' + report.written.reasoning,
  );
  for (const child of report.children) {
    lines.push('subagent    ' + child.agentId + '  ' + (child.meta.description ?? '') + '  ' + child.filePath);
  }
  lines.push('losses      ' + (report.losses.length === 0 ? 'none' : ''));
  for (const loss of report.losses) {
    lines.push('  [' + loss.severity + '] ' + loss.code + ' x' + loss.count + ' — ' + loss.message);
  }
  return lines.join('\n');
}
