/**
 * Devin 会话读取：从 SQLite sessions.db 解析主链与子代理消息森林为 IR v0.1。
 *
 * 格式要点（实测 Devin CLI 3000.15.14 / Desktop 3.15.14）：
 * - sessions.main_chain_id 指向主链叶子节点，沿 message_nodes.parent_node_id 回溯到根即完整主对话；
 * - message_nodes.metadata.summarized_from 或 extensions['devin-rs/summary'] 标识压缩摘要断点；
 * - subagent_heads(session_id, agent_id, chain_node_id) 记录子代理链尾，回溯到根或主链即停止；
 * - role='system' 与 telemetry.source='cache_keepalive' 等运行时噪声记录到 IrNotice 后跳过。
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { IR_VERSION, validateIrBundle } from '@sessionport/core';
import type {
  IrBundle,
  IrChildSession,
  IrEvent,
  IrEventInput,
  IrNotice,
  IrSession,
} from '@sessionport/core';

import {
  DEVIN_AGENT,
  DEVIN_FORMAT_VERSION,
  epochToIso,
  hasSqliteTable,
  isPlainObject,
  parseDevinInput,
} from './wire.ts';
import type {
  DevinChatMessage,
  DevinMessageNodeRow,
  DevinNodeMetadata,
  DevinSessionRow,
  DevinSubagentHeadRow,
  DevinToolCall,
} from './wire.ts';

export interface ReadDevinOptions {
  home?: string;
}

interface NoticeCounter {
  notices: IrNotice[];
  add(code: string, message: string, severity: 'info' | 'warning'): void;
}

function createNoticeCounter(): NoticeCounter {
  const notices: IrNotice[] = [];
  return {
    notices,
    add(code, message, severity) {
      const existing = notices.find((item) => item.code === code);
      if (existing !== undefined) {
        existing.count = (existing.count ?? 1) + 1;
        return;
      }
      notices.push({ code, message, count: 1, severity });
    },
  };
}

function clipSummary(text: string, maxLen: number = 300): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (isPlainObject(block) && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }
  return '';
}

function parseJsonObject<T>(raw: string | null | undefined): T | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function parseToolArgs(raw: unknown): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
  }
  return raw ?? {};
}

function walkChain(
  byNodeId: Map<number, DevinMessageNodeRow>,
  headNodeId: number | null,
  stopAt?: ReadonlySet<number>,
): DevinMessageNodeRow[] {
  const chain: DevinMessageNodeRow[] = [];
  const seen = new Set<number>();
  let cursor = headNodeId;
  while (cursor !== null && cursor !== undefined && byNodeId.has(cursor) && !seen.has(cursor)) {
    if (stopAt?.has(cursor)) break;
    seen.add(cursor);
    const node = byNodeId.get(cursor)!;
    chain.push(node);
    cursor = node.parent_node_id;
  }
  chain.reverse();
  return chain;
}

function attachEvents(inputs: IrEventInput[], prefix: string): { events: IrEvent[]; head: string | null } {
  const events: IrEvent[] = [];
  let prevId: string | null = null;
  for (let i = 0; i < inputs.length; i += 1) {
    const id = prefix + '_e' + (i + 1);
    events.push({ ...inputs[i]!, id, parentId: prevId } as IrEvent);
    prevId = id;
  }
  return { events, head: prevId };
}

function convertNodesToEvents(
  nodes: DevinMessageNodeRow[],
  fallbackAt: string,
  noticeCounter: NoticeCounter,
  subRefs: Map<string, { viaToolCallId?: string; profile?: string; model?: string }>,
): IrEventInput[] {
  const out: IrEventInput[] = [];

  for (const node of nodes) {
    const msg = parseJsonObject<DevinChatMessage>(node.chat_message);
    if (msg === undefined || typeof msg.role !== 'string') {
      noticeCounter.add('devin.bad-node-json', '存在无法解析的 message_nodes.chat_message 记录并已跳过', 'warning');
      continue;
    }

    const nodeMeta = parseJsonObject<DevinNodeMetadata>(node.metadata);
    const msgExt = isPlainObject(msg.metadata?.extensions) ? msg.metadata!.extensions! : {};
    const at =
      (typeof msg.metadata?.created_at === 'string' && !Number.isNaN(Date.parse(msg.metadata.created_at))
        ? new Date(msg.metadata.created_at).toISOString()
        : undefined) ??
      epochToIso(node.created_at) ??
      fallbackAt;

    const agentRefId =
      typeof msgExt['subagent/agent_id'] === 'string' && msgExt['subagent/agent_id'].length > 0
        ? msgExt['subagent/agent_id']
        : undefined;
    if (agentRefId !== undefined) {
      const existingRef = subRefs.get(agentRefId) ?? {};
      if (typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0 && existingRef.viaToolCallId === undefined) {
        existingRef.viaToolCallId = msg.tool_call_id;
      }
      if (typeof msgExt['subagent/profile_name'] === 'string' && msgExt['subagent/profile_name'].length > 0) {
        existingRef.profile = msgExt['subagent/profile_name'];
      }
      if (typeof msgExt['subagent/model'] === 'string' && msgExt['subagent/model'].length > 0) {
        existingRef.model = msgExt['subagent/model'];
      }
      subRefs.set(agentRefId, existingRef);
    }

    const text = extractMessageText(msg.content);

    if (msg.role === 'system') {
      const isSummary = msgExt['devin-rs/summary'] !== undefined || (nodeMeta?.summarized_from !== undefined && nodeMeta.summarized_from !== null);
      if (isSummary) {
        out.push({
          kind: 'boundary',
          boundary: 'compact',
          at,
          ...(text.trim().length > 0 ? { detail: clipSummary(text) } : {}),
          _native: { node_id: node.node_id, nodeMeta, msg },
        });
      } else {
        noticeCounter.add('devin.system-skipped', '运行时 system 上下文消息已跳过（目标端会自行注入）', 'info');
      }
      continue;
    }

    if (msg.role === 'user') {
      const isUserInput = msg.metadata?.is_user_input === true;
      const isKeepalive =
        msg.metadata?.telemetry?.source === 'cache_keepalive' ||
        msgExt['barista/prompt_cache_footer'] !== undefined;
      if (isKeepalive && !isUserInput) {
        noticeCounter.add('devin.cache-keepalive-skipped', 'Prompt cache keepalive 占位用户行已跳过', 'info');
        continue;
      }
      out.push({
        kind: 'message',
        role: 'user',
        at,
        parts: [{ type: 'text', text }],
        ...(isUserInput ? {} : { synthetic: true }),
        _native: msg,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      if (isPlainObject(msg.thinking) && typeof msg.thinking.thinking === 'string' && msg.thinking.thinking.length > 0) {
        const sig = typeof msg.thinking.signature === 'string' && msg.thinking.signature.length > 0 ? msg.thinking.signature : undefined;
        out.push({
          kind: 'reasoning',
          at,
          reasoning: {
            kind: 'plain',
            text: msg.thinking.thinking,
            ...(sig !== undefined ? { signature: sig } : {}),
          },
          _native: msg.thinking,
        });
      }
      if (text.length > 0) {
        out.push({
          kind: 'message',
          role: 'assistant',
          at,
          parts: [{ type: 'text', text }],
          _native: msg,
        });
      }
      if (Array.isArray(msg.tool_calls)) {
        msg.tool_calls.forEach((tc: DevinToolCall, index: number) => {
          if (!isPlainObject(tc) || typeof tc.name !== 'string') return;
          const callId =
            typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : 'devin_tc_' + node.node_id + '_' + index;
          out.push({
            kind: 'tool_call',
            at,
            callId,
            name: tc.name,
            input: parseToolArgs(tc.arguments),
            _native: tc,
          });
        });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const resultMeta = isPlainObject(msgExt['chisel/tool_result_meta']) ? msgExt['chisel/tool_result_meta']! : undefined;
      const isError = resultMeta?.success === false || msgExt['chisel/tool_failure'] !== undefined;
      const callId =
        typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0
          ? msg.tool_call_id
          : 'devin_tr_' + node.node_id;
      out.push({
        kind: 'tool_result',
        at,
        callId,
        content: [{ type: 'text', text }],
        ...(isError ? { isError: true } : {}),
        _native: msg,
      });
      continue;
    }

    noticeCounter.add('devin.unknown-role-skipped', '存在未知 role 的消息节点并已跳过: ' + msg.role, 'info');
  }

  return out;
}

function firstRealUserPrompt(events: readonly IrEvent[]): string | undefined {
  for (const ev of events) {
    if (ev.kind === 'message' && ev.role === 'user' && ev.synthetic !== true) {
      const text = ev.parts
        .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join(' ')
        .trim();
      if (text.length > 0) return clipSummary(text, 80);
    }
  }
  return undefined;
}

export async function readDevinSession(input: string, options: ReadDevinOptions = {}): Promise<IrBundle> {
  const parsed = parseDevinInput(input, options.home);
  if (!existsSync(parsed.dbPath)) {
    throw new Error('找不到 Devin 会话库：' + parsed.dbPath);
  }

  const db = new DatabaseSync(parsed.dbPath, { readOnly: true });
  try {
    if (!hasSqliteTable(db, 'sessions')) {
      throw new Error('Devin 数据库缺少 sessions 表：' + parsed.dbPath);
    }
    const session = db
      .prepare(
        'SELECT id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id, shell_last_seen_index, cogs_json, workspace_dirs, hidden, metadata FROM sessions WHERE id = ?',
      )
      .get(parsed.sessionId) as unknown as DevinSessionRow | undefined;
    if (session === undefined) {
      throw new Error('找不到 Devin 会话 ' + parsed.sessionId + '（库：' + parsed.dbPath + '）');
    }

    const nodeRows = db
      .prepare(
        'SELECT row_id, session_id, node_id, parent_node_id, chat_message, created_at, metadata FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC',
      )
      .all(session.id) as unknown as DevinMessageNodeRow[];
    const byNodeId = new Map<number, DevinMessageNodeRow>(nodeRows.map((row) => [row.node_id, row]));

    const fallbackHead = nodeRows.length > 0 ? nodeRows[nodeRows.length - 1]!.node_id : null;
    const mainHead =
      session.main_chain_id !== null && byNodeId.has(session.main_chain_id) ? session.main_chain_id : fallbackHead;
    const mainNodes = walkChain(byNodeId, mainHead);
    const mainNodeIds = new Set<number>(mainNodes.map((n) => n.node_id));

    const createdAt = epochToIso(session.created_at) ?? new Date().toISOString();
    const updatedAt = epochToIso(session.last_activity_at) ?? createdAt;

    const rootNotices = createNoticeCounter();
    const subRefs = new Map<string, { viaToolCallId?: string; profile?: string; model?: string }>();
    const mainInputs = convertNodesToEvents(mainNodes, createdAt, rootNotices, subRefs);
    const rootSessionId = 'devin:' + session.id;
    const rootChain = attachEvents(mainInputs, rootSessionId);

    const resolvedTitle =
      typeof session.title === 'string' && session.title.trim().length > 0
        ? session.title.trim()
        : firstRealUserPrompt(rootChain.events);

    const root: IrSession = {
      id: rootSessionId,
      source: {
        agent: DEVIN_AGENT,
        formatVersion: DEVIN_FORMAT_VERSION,
        nativeSessionId: session.id,
        nativePath: parsed.dbPath,
      },
      meta: {
        ...(typeof session.working_directory === 'string' && session.working_directory.trim().length > 0
          ? { cwd: session.working_directory.trim() }
          : {}),
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        createdAt,
        updatedAt,
        ...(typeof session.model === 'string' && session.model.trim().length > 0 ? { model: session.model.trim() } : {}),
        ...(typeof session.agent_mode === 'string' && session.agent_mode.trim().length > 0
          ? { profile: session.agent_mode.trim() }
          : {}),
      },
      events: rootChain.events,
      head: rootChain.head,
      notices: rootNotices.notices,
    };

    const children: IrChildSession[] = [];
    if (hasSqliteTable(db, 'subagent_heads')) {
      const subRows = db
        .prepare('SELECT session_id, agent_id, chain_node_id, updated_at FROM subagent_heads WHERE session_id = ? ORDER BY updated_at ASC')
        .all(session.id) as unknown as DevinSubagentHeadRow[];
      for (const sub of subRows) {
        const subNodes = walkChain(byNodeId, sub.chain_node_id, mainNodeIds);
        if (subNodes.length === 0) continue;
        const subNotices = createNoticeCounter();
        const subAt = epochToIso(sub.updated_at) ?? updatedAt;
        const subInputs = convertNodesToEvents(subNodes, subAt, subNotices, new Map());
        const childId = rootSessionId + '#sub:' + sub.agent_id;
        const subChain = attachEvents(subInputs, childId);
        const refInfo = subRefs.get(sub.agent_id);
        const label = refInfo?.profile ? refInfo.profile + ' (' + sub.agent_id + ')' : sub.agent_id;
        const childTitle = firstRealUserPrompt(subChain.events) ?? label;
        const subSession: IrSession = {
          id: childId,
          source: {
            agent: DEVIN_AGENT,
            formatVersion: DEVIN_FORMAT_VERSION,
            nativeSessionId: sub.agent_id,
            nativePath: parsed.dbPath,
          },
          meta: {
            ...(root.meta.cwd !== undefined ? { cwd: root.meta.cwd } : {}),
            title: childTitle,
            createdAt: epochToIso(subNodes[0]?.created_at) ?? subAt,
            updatedAt: subAt,
            ...(refInfo?.model !== undefined ? { model: refInfo.model } : {}),
            ...(refInfo?.profile !== undefined ? { profile: refInfo.profile } : {}),
          },
          events: subChain.events,
          head: subChain.head,
          notices: subNotices.notices,
        };
        children.push({
          session: subSession,
          parentSessionId: rootSessionId,
          ...(refInfo?.viaToolCallId !== undefined ? { viaToolCallId: refInfo.viaToolCallId } : {}),
          label,
        });
      }
    }

    const bundle: IrBundle = {
      irVersion: IR_VERSION,
      createdAt: new Date().toISOString(),
      root,
      children,
    };
    const errors = validateIrBundle(bundle);
    if (errors.length > 0) {
      throw new Error('Devin IR 校验失败: ' + errors.join('; '));
    }
    return bundle;
  } finally {
    db.close();
  }
}
