/**
 * Devin 会话写入与尾部增量追加：写入 ~/.local/share/devin/cli/sessions.db（与 Devin Desktop 共用）。
 *
 * 关键不变量（经 devin CLI 3000.15.14 acp session/load 实测验证）：
 * - sessions.created_at / last_activity_at、message_nodes.created_at、subagent_heads.updated_at 均使用 Unix 秒；
 * - message_nodes 构成树（main_chain_id 指向主链末端）；subagent_heads 各自从 parent_node_id=NULL 独立成链；
 * - assistant 的 thinking 字段若保留，signature 必须是非 null 字符串（占位写 "" + is_stale:true + signature_type:"anthropic"），
 *   否则 Rust ACP 反序列化会报 -32603 Internal error。
 */
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  LossCollector,
  contentToText,
  hasSqliteTable,
  normalizeToolCall,
  openSqliteSafe,
  runSqliteTransaction,
} from '@sessionport/core';
import type {
  ExportCaps,
  IrBundle,
  IrChildSession,
  IrEvent,
  IrReasoning,
  LossEntry,
  WriteReport,
} from '@sessionport/core';

import {
  DEVIN_AGENT,
  DEVIN_CAPS,
  DEVIN_DEFAULT_BACKEND,
  DEVIN_DEFAULT_MODE,
  DEVIN_DEFAULT_MODEL,
  devinDbPath,
  ensureDevinDatabase,
  isoToEpochSec,
  parseDevinInput,
} from './wire.ts';
import type {
  DevinChatMessage,
  DevinThinkingBlock,
  DevinToolCall,
} from './wire.ts';

export interface WriteDevinOptions {
  /** 覆盖数据根目录或直接指定 sessions.db 路径 */
  home?: string;
  /** 覆写目标工作目录 */
  cwd?: string;
  /** 指定目标会话 id，默认新建 sp-<12位hex> */
  id?: string;
  /** 目标 sessions.db 路径（支持 <db>#<id>） */
  targetPath?: string;
  /** 覆写 sessions.model */
  model?: string;
  /** 覆写 sessions.title */
  title?: string;
  /** 覆写 sessions.agent_mode（默认 accept-edits） */
  agentMode?: string;
  /** 只生成计划与损失统计，不写磁盘 */
  dryRun?: boolean;
  /** 是否保留明文 reasoning 为 is_stale:true thinking（默认丢弃） */
  keepThinking?: boolean;
  /** 是否保留源端 synthetic 用户消息（默认丢弃） */
  keepInjected?: boolean;
  /** 是否将子代理会话写入 subagent_heads（默认 false） */
  includeChildren?: boolean;
  /** 跨家导入时是否把工具名归一到 Devin 原生工具集（默认 true） */
  normalizeTools?: boolean;
  /** 会话 id 已存在时允许覆盖重写 */
  allowOverwrite?: boolean;
  /** allowOverwrite 同义开关（与 CLI / 桌面端对齐） */
  overwrite?: boolean;
}

export interface WriteDevinReport extends WriteReport {
  dbPath: string;
  nodeCount: number;
  subagentsWritten: number;
  dryRun: boolean;
  resumeHint: string;
}

export interface AppendDevinDeltaOptions {
  id?: string;
  home?: string;
  cwd?: string;
  model?: string;
  dryRun?: boolean;
  keepThinking?: boolean;
  keepInjected?: boolean;
  normalizeTools?: boolean;
}

export interface AppendDevinDeltaReport {
  target: 'devin';
  sessionId: string;
  dbPath: string;
  paths: string[];
  appendedNodes: number;
  totalNodes: number;
  written: WriteReport['written'];
  losses: LossEntry[];
  caps: ExportCaps;
  dryRun: boolean;
}

interface PreparedDevinNode {
  nodeId: number;
  parentNodeId: number | null;
  chatMessage: string;
  createdAt: number;
}

function devinToolKind(toolName: string): 'execute' | 'read' | 'search' | 'edit' | 'other' {
  switch (toolName) {
    case 'exec':
    case 'get_output':
    case 'kill_shell':
      return 'execute';
    case 'read':
      return 'read';
    case 'grep':
    case 'find_file_by_name':
    case 'code_search':
      return 'search';
    case 'edit':
    case 'write':
      return 'edit';
    default:
      return 'other';
  }
}

function buildDevinThinking(
  reasoning: IrReasoning,
  sourceAgent: string,
  nativePayload: unknown,
  keepThinking: boolean,
  losses: LossCollector,
): DevinThinkingBlock | undefined {
  if (
    sourceAgent === DEVIN_AGENT &&
    nativePayload !== null &&
    typeof nativePayload === 'object' &&
    !Array.isArray(nativePayload) &&
    typeof (nativePayload as { thinking?: unknown }).thinking === 'string' &&
    typeof (nativePayload as { signature?: unknown }).signature === 'string'
  ) {
    const raw = nativePayload as DevinThinkingBlock;
    return {
      thinking: raw.thinking,
      signature: raw.signature,
      ...(typeof raw.signature_type === 'string' ? { signature_type: raw.signature_type } : {}),
      ...(typeof raw.is_stale === 'boolean' ? { is_stale: raw.is_stale } : {}),
    };
  }

  if (reasoning.kind === 'plain' && keepThinking) {
    losses.add(
      'devin.thinking-marked-stale',
      '明文 reasoning 以 is_stale:true + 空 signature 形式保留（Devin 对跨源 thinking 仅展示历史、不校验签名）',
      { severity: 'info' },
    );
    return {
      thinking: reasoning.text,
      signature: typeof reasoning.signature === 'string' ? reasoning.signature : '',
      signature_type: 'anthropic',
      is_stale: true,
    };
  }

  losses.add(
    'devin.reasoning-dropped',
    reasoning.kind === 'opaque'
      ? '源端加密/不透明 reasoning 无法还原为 Devin thinking 块，已丢弃'
      : '源端 reasoning 默认不写入 Devin（传入 --keep-thinking 可按 is_stale 保留）',
    { severity: reasoning.kind === 'opaque' ? 'warning' : 'info' },
  );
  return undefined;
}

interface BuildChainContext {
  sourceAgent: string;
  startNodeId: number;
  initialParentId: number | null;
  normalizeTools: boolean;
  keepThinking: boolean;
  keepInjected: boolean;
  childViaMap?: ReadonlyMap<string, string>;
  knownCallKinds?: ReadonlyMap<string, ReturnType<typeof devinToolKind>>;
  losses: LossCollector;
  written: WriteReport['written'];
}

function buildDevinNodes(
  events: readonly IrEvent[],
  ctx: BuildChainContext,
): { nodes: PreparedDevinNode[]; lastNodeId: number | null; nextNodeId: number } {
  const nodes: PreparedDevinNode[] = [];
  let nextNodeId = ctx.startNodeId;
  let parentId = ctx.initialParentId;

  interface PendingAssistant {
    atIso: string;
    atSec: number;
    textParts: string[];
    thinking?: DevinThinkingBlock;
    toolCalls: DevinToolCall[];
  }
  let pending: PendingAssistant | undefined;

  const knownCallKinds = new Map<string, ReturnType<typeof devinToolKind>>(ctx.knownCallKinds);
  const unmatchedCalls = new Set<string>();

  const pushNode = (chatMsg: DevinChatMessage, atSec: number): void => {
    const nodeId = nextNodeId;
    nextNodeId += 1;
    nodes.push({
      nodeId,
      parentNodeId: parentId,
      chatMessage: JSON.stringify(chatMsg),
      createdAt: atSec,
    });
    parentId = nodeId;
  };

  const flushPending = (): void => {
    if (pending === undefined) return;
    const msg: DevinChatMessage = {
      message_id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16),
      role: 'assistant',
      content: pending.textParts.join('\n'),
      ...(pending.thinking !== undefined ? { thinking: pending.thinking } : {}),
      ...(pending.toolCalls.length > 0 ? { tool_calls: pending.toolCalls } : {}),
      metadata: { created_at: pending.atIso },
    };
    pushNode(msg, pending.atSec);
    if (pending.textParts.length > 0 || (pending.toolCalls.length === 0 && pending.thinking === undefined)) {
      ctx.written.messages += 1;
    }
    if (pending.thinking !== undefined) ctx.written.reasoning += 1;
    ctx.written.toolCalls += pending.toolCalls.length;
    pending = undefined;
  };

  const ensurePending = (atIso: string): PendingAssistant => {
    if (pending === undefined) {
      pending = {
        atIso,
        atSec: isoToEpochSec(atIso),
        textParts: [],
        toolCalls: [],
      };
    }
    return pending;
  };

  for (const ev of events) {
    ctx.written.events += 1;
    const atIso = typeof ev.at === 'string' && !Number.isNaN(Date.parse(ev.at))
      ? new Date(ev.at).toISOString()
      : new Date().toISOString();

    if (ev.kind === 'boundary') {
      flushPending();
      ctx.losses.add(
        'devin.boundary-dropped',
        '源端会话边界事件（fork/undo/compact/cancel）在 Devin messages 中无对应控制记录，已略过',
        { severity: 'info' },
      );
      continue;
    }

    if (ev.kind === 'message' && ev.role === 'user') {
      flushPending();
      if (ev.synthetic === true && !ctx.keepInjected) {
        ctx.losses.add(
          'devin.synthetic-user-dropped',
          '源端运行时注入的上下文消息默认跳过，避免污染 Devin 上下文',
          { severity: 'info' },
        );
        continue;
      }
      const textChunks: string[] = [];
      for (const part of ev.parts) {
        if (part.type === 'text') {
          textChunks.push(part.text);
        } else if (part.type === 'image') {
          ctx.losses.add('devin.image-dropped', '源端图片引用无法直写为 Devin 本地二进制，已转为文本占位', {
            severity: 'warning',
          });
          textChunks.push('[image: ' + part.ref + ']');
        }
      }
      const userMsg: DevinChatMessage = {
        message_id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16),
        role: 'user',
        content: textChunks.join('\n'),
        metadata: {
          is_user_input: ev.synthetic !== true,
          created_at: atIso,
        },
      };
      pushNode(userMsg, isoToEpochSec(atIso));
      ctx.written.messages += 1;
      continue;
    }

    if (ev.kind === 'reasoning') {
      if (pending !== undefined && (pending.thinking !== undefined || pending.toolCalls.length > 0)) {
        flushPending();
      }
      const built = buildDevinThinking(ev.reasoning, ctx.sourceAgent, ev._native, ctx.keepThinking, ctx.losses);
      if (built !== undefined) {
        ensurePending(atIso).thinking = built;
      }
      continue;
    }

    if (ev.kind === 'message' && ev.role === 'assistant') {
      if (pending !== undefined && pending.toolCalls.length > 0) {
        flushPending();
      }
      const textChunks: string[] = [];
      for (const part of ev.parts) {
        if (part.type === 'text') {
          if (part.text.length > 0) textChunks.push(part.text);
        } else if (part.type === 'image') {
          ctx.losses.add('devin.image-dropped', '源端图片引用无法直写为 Devin 本地二进制，已转为文本占位', {
            severity: 'warning',
          });
          textChunks.push('[image: ' + part.ref + ']');
        }
      }
      const cur = ensurePending(atIso);
      if (textChunks.length > 0) cur.textParts.push(textChunks.join('\n'));
      continue;
    }

    if (ev.kind === 'tool_call') {
      const cur = ensurePending(atIso);
      const norm = normalizeToolCall({
        target: DEVIN_AGENT,
        sourceAgent: ctx.sourceAgent,
        name: ev.name,
        input: ev.input,
        enabled: ctx.normalizeTools,
        losses: ctx.losses,
      });
      const toolName = norm.name;
      const toolInput = norm.input;
      if (norm.status === 'normalized') {
        ctx.losses.add('devin.tool-normalized', '工具调用已按目标格式自动归一为 Devin 原生工具（--raw-tools 可保留原名）', {
          severity: 'info',
        });
      } else if (norm.status === 'unmapped') {
        ctx.losses.add('devin.tool-unmapped', '部分源端工具在 Devin 中无对应原生工具，保留原工具名', {
          severity: 'info',
        });
      }
      const kind = devinToolKind(toolName);
      knownCallKinds.set(ev.callId, kind);
      unmatchedCalls.add(ev.callId);
      cur.toolCalls.push({
        id: ev.callId,
        name: toolName,
        arguments: toolInput ?? {},
        index: cur.toolCalls.length,
        kind: 'function',
      });
      continue;
    }

    if (ev.kind === 'tool_result') {
      flushPending();
      const text = contentToText(ev.content);
      if (!knownCallKinds.has(ev.callId)) {
        ctx.losses.add('devin.orphan-tool-result', '存在缺少对应 tool_call 的孤立 tool_result，已降级为用户侧文本记录', {
          severity: 'warning',
        });
        pushNode(
          {
            message_id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16),
            role: 'user',
            content: '[Orphan tool_result ' + ev.callId + ']\n' + text,
            metadata: { is_user_input: false, created_at: atIso },
          },
          isoToEpochSec(atIso),
        );
        ctx.written.messages += 1;
        continue;
      }

      unmatchedCalls.delete(ev.callId);
      const kind = knownCallKinds.get(ev.callId) ?? 'other';
      const extensions: Record<string, unknown> = {
        'chisel/tool_result_meta': {
          success: ev.isError !== true,
          ...(ev.isError === true ? { failure_reason: 'ToolError' } : {}),
          kind,
        },
        ...(ev.isError === true ? { 'chisel/tool_failure': { reason: 'ToolError' } } : {}),
      };
      const subAgentId = ctx.childViaMap?.get(ev.callId);
      if (subAgentId !== undefined) {
        extensions['subagent/agent_id'] = subAgentId;
      }

      pushNode(
        {
          message_id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16),
          role: 'tool',
          content: text,
          tool_call_id: ev.callId,
          metadata: {
            created_at: atIso,
            extensions,
          },
        },
        isoToEpochSec(atIso),
      );
      ctx.written.toolResults += 1;
    }
  }

  flushPending();

  for (const callId of unmatchedCalls) {
    ctx.losses.add(
      'devin.tool-result-synthesized',
      '源会话有工具调用缺少结果，已补写入占位 tool_result 以便 Devin 加载',
      { severity: 'warning' },
    );
    const fallbackIso = new Date().toISOString();
    pushNode(
      {
        message_id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 16),
        role: 'tool',
        content: '[Tool result unavailable in source session]',
        tool_call_id: callId,
        metadata: {
          created_at: fallbackIso,
          extensions: {
            'chisel/tool_result_meta': {
              success: false,
              failure_reason: 'MissingResult',
              kind: knownCallKinds.get(callId) ?? 'other',
            },
          },
        },
      },
      isoToEpochSec(fallbackIso),
    );
    ctx.written.toolResults += 1;
  }

  return { nodes, lastNodeId: parentId, nextNodeId };
}

function sanitizeSubagentId(child: IrChildSession, index: number, used: Set<string>): string {
  const rawSource = child.session.source.nativeSessionId ?? child.session.id;
  const raw = rawSource.includes('#sub:')
    ? rawSource.slice(rawSource.lastIndexOf('#sub:') + 5) || 'subagent_' + (index + 1)
    : rawSource || 'subagent_' + (index + 1);
  let candidate = raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32) || 'subagent-' + (index + 1);
  if (used.has(candidate)) {
    candidate = candidate.slice(0, 24) + '-' + (index + 1);
  }
  used.add(candidate);
  return candidate;
}

function assertNotDevinSubagentTarget(spec: string | undefined, action: string): void {
  if (spec !== undefined && spec.includes('#sub:')) {
    throw new Error('暂不支持直接向 Devin 子代理会话执行' + action + ': ' + spec);
  }
}

function resolveWriteDbAndId(options: WriteDevinOptions): { dbPath: string; sessionId: string } {
  assertNotDevinSubagentTarget(options.id, '写入/回写');
  if (options.targetPath !== undefined && options.targetPath.trim().length > 0) {
    const raw = options.targetPath.trim();
    if (raw.includes('#')) {
      const parsed = parseDevinInput(raw, options.home);
      if (parsed.subagentId !== undefined) {
        throw new Error(
          '暂不支持直接向 Devin 子代理会话执行写入/回写: ' + parsed.sessionId + '#sub:' + parsed.subagentId,
        );
      }
      return {
        dbPath: parsed.dbPath,
        sessionId: options.id ?? parsed.sessionId,
      };
    }
    const lower = raw.toLowerCase();
    if ((lower.endsWith('.db') || lower.endsWith('.sqlite')) && options.home === undefined) {
      return {
        dbPath: resolve(raw),
        sessionId: options.id ?? 'sp-' + randomUUID().replace(/-/g, '').slice(0, 12),
      };
    }
  }
  return {
    dbPath: devinDbPath(options.home),
    sessionId: options.id ?? 'sp-' + randomUUID().replace(/-/g, '').slice(0, 12),
  };
}

function sqliteTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare('PRAGMA table_info(' + tableName + ')').all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  return cols;
}

function preloadHistoricalCallKinds(
  db: DatabaseSync,
  sessionId: string,
): Map<string, ReturnType<typeof devinToolKind>> {
  const map = new Map<string, ReturnType<typeof devinToolKind>>();
  if (!hasSqliteTable(db, 'message_nodes')) return map;
  const rows = db
    .prepare('SELECT chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC')
    .all(sessionId) as Array<{ chat_message?: unknown }>;
  for (const row of rows) {
    if (typeof row.chat_message !== 'string') continue;
    try {
      const msg = JSON.parse(row.chat_message) as DevinChatMessage;
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc !== null && typeof tc === 'object' && typeof tc.id === 'string' && tc.id.length > 0) {
            const name = typeof tc.name === 'string' ? tc.name : '';
            map.set(tc.id, devinToolKind(name));
          }
        }
      }
    } catch {
      // 容忍旧记录里存在坏 JSON
    }
  }
  return map;
}

export async function writeDevinSession(bundle: IrBundle, options: WriteDevinOptions = {}): Promise<WriteDevinReport> {
  const { dbPath, sessionId } = resolveWriteDbAndId(options);
  const dryRun = options.dryRun === true;
  const allowOverwrite = options.allowOverwrite === true || options.overwrite === true;
  const keepThinking = options.keepThinking === true;
  const keepInjected = options.keepInjected === true;
  const includeChildren = options.includeChildren === true;
  const normalizeTools = options.normalizeTools !== false;

  const losses = new LossCollector();
  const sourceAgent = bundle.root.source.agent;
  if (sourceAgent !== DEVIN_AGENT) {
    losses.add(
      'devin.cross-agent-import',
      '会话来自 ' + sourceAgent + '，消息节点、工具语义与推理状态已转换适配为 Devin 格式',
      { severity: 'info' },
    );
  }

  const usedSubIds = new Set<string>();
  const childSpecs = bundle.children.map((child, idx) => ({
    child,
    agentId: sanitizeSubagentId(child, idx, usedSubIds),
  }));
  const childViaMap = new Map<string, string>();
  if (includeChildren) {
    for (const spec of childSpecs) {
      if (spec.child.viaToolCallId !== undefined && !childViaMap.has(spec.child.viaToolCallId)) {
        childViaMap.set(spec.child.viaToolCallId, spec.agentId);
      }
    }
  } else if (bundle.children.length > 0) {
    losses.add('devin.subagent-dropped', '存在子代理会话但未传入 --include-children，已跳过子代理链写入', {
      count: bundle.children.length,
      severity: 'warning',
    });
    const childEventTotal = bundle.children.reduce((acc, c) => acc + c.session.events.length, 0);
    if (childEventTotal > 0) {
      losses.add('devin.subagent-events-dropped', '子代理事件数未计入主链写入', {
        count: childEventTotal,
        severity: 'info',
      });
    }
  }

  const written: WriteReport['written'] = {
    events: 0,
    messages: 0,
    toolCalls: 0,
    toolResults: 0,
    reasoning: 0,
  };

  const mainBuilt = buildDevinNodes(bundle.root.events, {
    sourceAgent,
    startNodeId: 1,
    initialParentId: null,
    normalizeTools,
    keepThinking,
    keepInjected,
    childViaMap,
    losses,
    written,
  });

  let nextNodeId = mainBuilt.nextNodeId;
  const allNodes: PreparedDevinNode[] = [...mainBuilt.nodes];
  const subagentHeads: Array<{ agentId: string; chainNodeId: number; updatedAt: number }> = [];

  if (includeChildren) {
    for (const spec of childSpecs) {
      const subBuilt = buildDevinNodes(spec.child.session.events, {
        sourceAgent: spec.child.session.source.agent,
        startNodeId: nextNodeId,
        initialParentId: null,
        normalizeTools,
        keepThinking,
        keepInjected,
        losses,
        written,
      });
      nextNodeId = subBuilt.nextNodeId;
      allNodes.push(...subBuilt.nodes);
      if (subBuilt.lastNodeId !== null) {
        subagentHeads.push({
          agentId: spec.agentId,
          chainNodeId: subBuilt.lastNodeId,
          updatedAt: isoToEpochSec(spec.child.session.meta.updatedAt ?? bundle.root.meta.updatedAt),
        });
      }
    }
  }

  if (!dryRun) {
    const cwd = options.cwd ?? bundle.root.meta.cwd ?? process.cwd();
    const model = options.model ?? bundle.root.meta.model ?? DEVIN_DEFAULT_MODEL;
    const agentMode = options.agentMode ?? DEVIN_DEFAULT_MODE;
    const title = options.title ?? bundle.root.meta.title ?? null;
    const createdAt = isoToEpochSec(bundle.root.meta.createdAt);
    const updatedAt = isoToEpochSec(bundle.root.meta.updatedAt, createdAt);

    const db = ensureDevinDatabase(dbPath);
    try {
      runSqliteTransaction(db, () => {
        if (!hasSqliteTable(db, 'sessions') || !hasSqliteTable(db, 'message_nodes')) {
          throw new Error('Devin 数据库缺少必需的 sessions / message_nodes 表：' + dbPath);
        }
        const existing = db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as { id?: string } | undefined;
        if (existing !== undefined && !allowOverwrite) {
          throw new Error('Devin 会话已存在: ' + sessionId + '（传入 --force 或 allowOverwrite 覆盖）');
        }

        if (existing !== undefined) {
          for (const tbl of [
            'subagent_heads',
            'tool_call_state',
            'message_nodes',
            'prompt_history',
            'rendered_commits',
            'live_row_times',
            'session_window_tools',
          ]) {
            if (hasSqliteTable(db, tbl)) {
              db.prepare('DELETE FROM ' + tbl + ' WHERE session_id = ?').run(sessionId);
            }
          }
          db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
        }

        const sessionCols = sqliteTableColumns(db, 'sessions');
        const insertCols: string[] = [
          'id',
          'working_directory',
          'backend_type',
          'model',
          'agent_mode',
          'created_at',
          'last_activity_at',
          'title',
          'main_chain_id',
        ];
        const insertVals: Array<string | number | null> = [
          sessionId,
          cwd,
          DEVIN_DEFAULT_BACKEND,
          model,
          agentMode,
          createdAt,
          updatedAt,
          title,
          mainBuilt.lastNodeId,
        ];
        if (sessionCols.has('shell_last_seen_index')) {
          insertCols.push('shell_last_seen_index');
          insertVals.push(0);
        }
        if (sessionCols.has('workspace_dirs')) {
          insertCols.push('workspace_dirs');
          insertVals.push(JSON.stringify([]));
        }
        if (sessionCols.has('hidden')) {
          insertCols.push('hidden');
          insertVals.push(0);
        }
        db.prepare(
          'INSERT INTO sessions (' +
            insertCols.join(', ') +
            ') VALUES (' +
            insertCols.map(() => '?').join(', ') +
            ')',
        ).run(...insertVals);

        const insNode = db.prepare(
          'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)',
        );
        for (const node of allNodes) {
          insNode.run(sessionId, node.nodeId, node.parentNodeId, node.chatMessage, node.createdAt);
        }

        if (subagentHeads.length > 0 && hasSqliteTable(db, 'subagent_heads')) {
          const insSub = db.prepare(
            'INSERT INTO subagent_heads (session_id, agent_id, chain_node_id, updated_at) VALUES (?, ?, ?, ?)',
          );
          for (const sub of subagentHeads) {
            insSub.run(sessionId, sub.agentId, sub.chainNodeId, sub.updatedAt);
          }
        }
      });
    } finally {
      db.close();
    }
  }

  return {
    target: DEVIN_AGENT,
    sessionId,
    dbPath,
    paths: [dbPath],
    written,
    nodeCount: allNodes.length,
    subagentsWritten: subagentHeads.length,
    losses: losses.sorted(),
    caps: DEVIN_CAPS,
    dryRun,
    resumeHint: 'devin -r ' + sessionId,
  };
}

export async function appendDevinDelta(
  targetPath: string,
  deltaBundle: IrBundle,
  options: AppendDevinDeltaOptions = {},
): Promise<AppendDevinDeltaReport> {
  assertNotDevinSubagentTarget(options.id, '增量回写');
  let dbPath: string;
  let sessionId = options.id;
  if (targetPath.includes('#')) {
    const parsed = parseDevinInput(targetPath, options.home);
    if (parsed.subagentId !== undefined) {
      throw new Error(
        '暂不支持直接向 Devin 子代理会话执行增量回写: ' + parsed.sessionId + '#sub:' + parsed.subagentId,
      );
    }
    dbPath = parsed.dbPath;
    sessionId = sessionId ?? parsed.sessionId;
  } else {
    const lower = targetPath.toLowerCase();
    dbPath = lower.endsWith('.db') || lower.endsWith('.sqlite') ? resolve(targetPath) : devinDbPath(options.home ?? targetPath);
  }
  assertNotDevinSubagentTarget(sessionId, '增量回写');
  if (sessionId === undefined || sessionId.trim().length === 0) {
    throw new Error('appendDevinDelta 需要指定 sessionId（在 options.id 或 <dbPath>#<id> 中传入）');
  }
  if (!existsSync(dbPath)) {
    throw new Error('找不到 Devin 会话库：' + dbPath);
  }

  const dryRun = options.dryRun === true;
  const normalizeTools = options.normalizeTools !== false;
  const keepThinking = options.keepThinking === true;
  const keepInjected = options.keepInjected === true;

  const db = openSqliteSafe(dbPath, { readonly: dryRun });
  try {
    const losses = new LossCollector();
    const written: WriteReport['written'] = {
      events: 0,
      messages: 0,
      toolCalls: 0,
      toolResults: 0,
      reasoning: 0,
    };

    const runWork = (): { appendedNodes: number; totalNodes: number } => {
      if (!hasSqliteTable(db, 'sessions') || !hasSqliteTable(db, 'message_nodes')) {
        throw new Error('Devin 数据库缺少必需的 sessions / message_nodes 表：' + dbPath);
      }
      const session = db.prepare('SELECT id, main_chain_id FROM sessions WHERE id = ?').get(sessionId) as
        | { id: string; main_chain_id: number | null }
        | undefined;
      if (session === undefined) {
        throw new Error('找不到目标 Devin 会话: ' + sessionId);
      }

      const stats = db
        .prepare('SELECT COALESCE(MAX(node_id), 0) AS maxId, COUNT(*) AS cnt FROM message_nodes WHERE session_id = ?')
        .get(sessionId) as { maxId: number; cnt: number };

      const knownCallKinds = preloadHistoricalCallKinds(db, sessionId);

      const built = buildDevinNodes(deltaBundle.root.events, {
        sourceAgent: deltaBundle.root.source.agent,
        startNodeId: Number(stats.maxId) + 1,
        initialParentId: session.main_chain_id,
        normalizeTools,
        keepThinking,
        keepInjected,
        knownCallKinds,
        losses,
        written,
      });

      if (!dryRun && built.nodes.length > 0) {
        const insNode = db.prepare(
          'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)',
        );
        for (const node of built.nodes) {
          insNode.run(sessionId, node.nodeId, node.parentNodeId, node.chatMessage, node.createdAt);
        }
        const nowSec = Math.floor(Date.now() / 1000);
        db.prepare('UPDATE sessions SET main_chain_id = ?, last_activity_at = ? WHERE id = ?').run(
          built.lastNodeId,
          nowSec,
          sessionId,
        );
      }

      return {
        appendedNodes: built.nodes.length,
        totalNodes: Number(stats.cnt) + built.nodes.length,
      };
    };

    const outcome = dryRun ? runWork() : runSqliteTransaction(db, runWork);

    return {
      target: DEVIN_AGENT,
      sessionId,
      dbPath,
      paths: [dbPath],
      appendedNodes: outcome.appendedNodes,
      totalNodes: outcome.totalNodes,
      written,
      losses: losses.sorted(),
      caps: DEVIN_CAPS,
      dryRun,
    };
  } finally {
    db.close();
  }
}
