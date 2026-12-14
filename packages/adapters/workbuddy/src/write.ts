/**
 * 把 IR Bundle 写成原生 WorkBuddy JSONL 会话（~/.workbuddy/projects/<slug>/<sessionId>.jsonl [+ subagents]）。
 *
 * 事实依据（已在本机 WorkBuddy 5.11.x 实测）：
 * - OpenAI Responses API 风格行：`session-meta`、`ai-title`、`message`、`reasoning`、`function_call`、`function_call_result`、`resend-fork-notice`
 * - 子代理独立存放在 `<sessionId>/subagents/agent-<uuid>.jsonl`
 * - 仅显式传 register=true 且 workbuddy.db 存在时，才安全 upsert sessions / workspaces 元数据
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  LossCollector,
  assertSafePathSegment,
  contentToText,
  hasSqliteTable,
  isSafePathSegment,
  normalizeToolCall,
  openSqliteSafe,
  randomUuid,
  runSqliteTransaction,
  writeFileAtomicAsync,
} from '@sessionport/core';
import type { ExportCaps, IrBundle, IrMessageEvent, IrSession, LossEntry } from '@sessionport/core';

import type { WorkBuddyLine } from './wire.ts';
import { parseWorkBuddyLines, workBuddyDbPath, workBuddyHome, workBuddySessionFile } from './wire.ts';

export const WORKBUDDY_CAPS: ExportCaps = {
  agent: 'workbuddy',
  reasoning: 'plain',
  toolResults: 'separate',
  branching: true,
  subagents: true,
  modelPinned: false,
};

export interface WriteWorkBuddyOptions {
  home?: string;
  sessionId?: string;
  id?: string;
  cwd?: string;
  model?: string;
  title?: string;
  includeChildren?: boolean;
  normalizeTools?: boolean;
  register?: boolean;
  dryRun?: boolean;
}

export interface WorkBuddyWrittenChild {
  agentId: string;
  filePath: string;
  label?: string;
  lines: number;
}

export interface WriteWorkBuddyResult {
  target: 'workbuddy';
  sessionId: string;
  filePath: string;
  paths: string[];
  cwd: string;
  linesCount: number;
  totalLines: number;
  written: {
    events: number;
    messages: number;
    toolCalls: number;
    toolResults: number;
    reasoning: number;
  };
  children: WorkBuddyWrittenChild[];
  losses: LossEntry[];
  caps: ExportCaps;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseMs(iso: unknown, fallbackMs: number): number {
  if (typeof iso !== 'string') return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function extractMessageText(parts: IrMessageEvent['parts'], losses?: LossCollector): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === 'text') chunks.push(part.text);
    else if (part.type === 'image') {
      losses?.add(
        'workbuddy.image-dropped',
        '源端图片引用无法直写为 WorkBuddy 本地二进制，已降级为文本占位',
        { severity: 'warning' },
      );
      chunks.push('[image: ' + part.ref + ']');
    }
  }
  return chunks.join('\n');
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}) ?? '{}';
  } catch {
    return '{}';
  }
}

interface BuiltWorkBuddyLines {
  lines: WorkBuddyLine[];
  lastId: string | null;
  lastMs: number;
  firstUserText?: string;
  written: WriteWorkBuddyResult['written'];
}

function buildWorkBuddyLines(
  session: IrSession,
  opts: {
    sessionId: string;
    cwd: string;
    model?: string;
    title?: string;
    normalizeTools: boolean;
    skipHeader: boolean;
    initialParentId: string | null;
    knownCallNames?: Map<string, string>;
    losses: LossCollector;
  },
): BuiltWorkBuddyLines {
  const { sessionId, cwd, model, title, normalizeTools, skipHeader, initialParentId, losses } = opts;
  const lines: WorkBuddyLine[] = [];
  const callNames = new Map<string, string>(opts.knownCallNames);
  const pendingCalls = new Map<string, { name: string; ms: number }>();

  const nowMs = Date.now();
  const baseMs = parseMs(session.meta.createdAt ?? session.events[0]?.at, nowMs);
  let lastId: string | null = initialParentId;
  let lastMs = baseMs;
  let firstUserText: string | undefined;

  const written: WriteWorkBuddyResult['written'] = {
    events: 0,
    messages: 0,
    toolCalls: 0,
    toolResults: 0,
    reasoning: 0,
  };

  const pushLine = (line: WorkBuddyLine): string => {
    const id = randomUuid();
    const full: WorkBuddyLine = {
      ...line,
      id,
      parentId: lastId,
      sessionId,
      cwd,
    };
    lines.push(full);
    lastId = id;
    return id;
  };

  if (!skipHeader) {
    pushLine({
      type: 'session-meta',
      timestamp: baseMs,
      meta: { 'codebuddy.ai/hostKind': 'unopted' },
    });
    if (title !== undefined) {
      pushLine({
        type: 'ai-title',
        timestamp: baseMs,
        aiTitle: title,
      });
    }
  }

  for (const ev of session.events) {
    const ms = parseMs(ev.at, lastMs);
    lastMs = ms;

    switch (ev.kind) {
      case 'message': {
        const text = extractMessageText(ev.parts, losses);
        if (text.trim().length === 0) break;

        if (ev.role === 'user') {
          if (pendingCalls.size > 0) {
            flushPendingToolResults(pendingCalls, pushLine, model, ms, losses);
          }
          let finalText = text;
          if (ev.synthetic === true) {
            finalText = text.startsWith('<system-reminder') || text.startsWith('<teammate-message')
              ? text
              : '<system-reminder>\n' + text + '\n</system-reminder>';
          } else if (firstUserText === undefined) {
            firstUserText = text;
          }
          pushLine({
            type: 'message',
            timestamp: ms,
            role: 'user',
            content: [{ type: 'input_text', text: finalText }],
          });
        } else {
          pushLine({
            type: 'message',
            timestamp: ms,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text }],
            ...(model !== undefined ? { providerData: { model } } : {}),
          });
        }
        written.messages += 1;
        written.events += 1;
        break;
      }

      case 'reasoning': {
        if (ev.reasoning.kind === 'plain') {
          const text = ev.reasoning.text;
          if (text.length === 0) break;
          pushLine({
            type: 'reasoning',
            timestamp: ms,
            content: [],
            rawContent: [{ type: 'reasoning_text', text }],
            ...(model !== undefined ? { providerData: { model } } : {}),
          });
          written.reasoning += 1;
          written.events += 1;
        } else {
          losses.add(
            'workbuddy.opaque-reasoning-dropped',
            '密文 reasoning（opaque signature）无法转为 WorkBuddy 明文思考块，已跳过',
            { count: 1, severity: 'info' },
          );
        }
        break;
      }

      case 'tool_call': {
        const normalized = normalizeToolCall({
          target: 'workbuddy',
          sourceAgent: session.source.agent,
          name: ev.name,
          input: ev.input,
          enabled: normalizeTools,
          losses,
        });
        if (normalized.status === 'normalized') {
          losses.add('workbuddy.tool-normalized', '工具调用已改写为 WorkBuddy 原生工具格式（--raw-tools 可关闭）', {
            severity: 'info',
          });
        } else if (normalized.status === 'unmapped') {
          losses.add('workbuddy.tool-unmapped', '工具调用无法映射到 WorkBuddy 原生工具，已保留源端工具名', {
            severity: 'info',
          });
        }
        callNames.set(ev.callId, normalized.name);
        pendingCalls.set(ev.callId, { name: normalized.name, ms });
        pushLine({
          type: 'function_call',
          timestamp: ms,
          callId: ev.callId,
          name: normalized.name,
          arguments: safeJsonStringify(normalized.input),
          ...(model !== undefined ? { providerData: { model } } : {}),
        });
        written.toolCalls += 1;
        written.events += 1;
        break;
      }

      case 'tool_result': {
        const text = contentToText(ev.content);
        const callName = callNames.get(ev.callId);
        if (callName === undefined) {
          pushLine({
            type: 'message',
            timestamp: ms,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '[tool_result ' + ev.callId + '] ' + text }],
            ...(model !== undefined ? { providerData: { model } } : {}),
          });
          losses.add('workbuddy.orphan-tool-result', '孤立 tool_result（源会话里找不到对应 tool_call）已降级为文本', {
            severity: 'info',
            count: 1,
          });
        } else {
          pendingCalls.delete(ev.callId);
          pushLine({
            type: 'function_call_result',
            timestamp: ms,
            callId: ev.callId,
            name: callName,
            status: ev.isError ? 'error' : 'completed',
            output: { type: 'text', text },
          });
        }
        written.toolResults += 1;
        written.events += 1;
        break;
      }

      case 'boundary': {
        if (ev.boundary === 'fork') {
          pushLine({
            type: 'resend-fork-notice',
            timestamp: ms,
          });
        } else {
          losses.add(
            'workbuddy.boundary-dropped',
            '会话边界事件（' + ev.boundary + '：撤销/压缩/取消）在 WorkBuddy 中无直接对应行，已跳过',
            { severity: 'info', count: 1 },
          );
        }
        break;
      }
    }
  }

  if (pendingCalls.size > 0) {
    flushPendingToolResults(pendingCalls, pushLine, model, lastMs, losses);
  }

  return { lines, lastId, lastMs, firstUserText, written };
}

function flushPendingToolResults(
  pendingCalls: Map<string, { name: string; ms: number }>,
  pushLine: (line: WorkBuddyLine) => string,
  model: string | undefined,
  fallbackMs: number,
  losses: LossCollector,
): void {
  losses.add(
    'workbuddy.tool-result-synthesized',
    '源会话里工具调用没有对应结果，已合成占位 function_call_result 以保证配对完整',
    { count: pendingCalls.size },
  );
  for (const [callId, meta] of pendingCalls) {
    pushLine({
      type: 'function_call_result',
      timestamp: Math.max(meta.ms, fallbackMs),
      callId,
      name: meta.name,
      status: 'error',
      output: { type: 'text', text: '[sessionport] 源会话里没有这条工具调用的结果' },
      ...(model !== undefined ? { providerData: { model } } : {}),
    });
  }
  pendingCalls.clear();
}

function serializeLines(lines: WorkBuddyLine[]): string {
  if (lines.length === 0) return '';
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function deriveTitle(explicitTitle: string | undefined, session: IrSession): string {
  const direct = nonEmptyText(explicitTitle) ?? nonEmptyText(session.meta.title);
  if (direct !== undefined) return direct.slice(0, 120);
  const firstUser = session.events.find((e) => e.kind === 'message' && e.role === 'user' && e.synthetic !== true);
  if (firstUser && firstUser.kind === 'message') {
    const text = extractMessageText(firstUser.parts).replace(/\s+/gu, ' ').trim();
    if (text.length > 0) return text.slice(0, 80);
  }
  return 'WorkBuddy session';
}

async function registerWorkBuddyDb(
  home: string,
  params: {
    sessionId: string;
    cwd: string;
    title: string;
    customTitle?: string;
    model?: string;
    createdAt: number;
    updatedAt: number;
  },
  losses: LossCollector,
): Promise<void> {
  const dbPath = workBuddyDbPath(home);
  if (!existsSync(dbPath)) return;
  let db: import('node:sqlite').DatabaseSync | undefined;
  try {
    db = openSqliteSafe(dbPath);
    runSqliteTransaction(db, () => {
      if (hasSqliteTable(db!, 'sessions')) {
        const cols = new Set<string>();
        for (const row of db!.prepare('PRAGMA table_info(sessions)').all() as Array<Record<string, unknown>>) {
          if (typeof row['name'] === 'string') cols.add(row['name']);
        }
        let userId = 'local';
        if (cols.has('user_id')) {
          try {
            const existingUser = db!
              .prepare("SELECT user_id FROM sessions WHERE transport = 'local' AND user_id IS NOT NULL LIMIT 1")
              .get() as { user_id?: unknown } | undefined;
            if (typeof existingUser?.user_id === 'string' && existingUser.user_id.length > 0) {
              userId = existingUser.user_id;
            }
          } catch {
            // 忽略（部分夹具表可能没有 transport 列）
          }
        }
        const values: Record<string, unknown> = {
          id: params.sessionId,
          cwd: params.cwd,
          user_id: userId,
          title: params.title,
          custom_title: params.customTitle ?? null,
          status: 'completed',
          created_at: params.createdAt,
          updated_at: params.updatedAt,
          last_activity_at: params.updatedAt,
          deleted_at: null,
          is_playground: 0,
          mode: 'craft',
          model: params.model ?? null,
          transport: 'local',
          unread: 0,
        };
        const keys = Object.keys(values).filter((k) => cols.has(k));
        if (keys.includes('id')) {
          const placeholders = keys.map(() => '?').join(', ');
          const updates = keys
            .filter((k) => k !== 'id')
            .map((k) => `${k} = excluded.${k}`)
            .join(', ');
          const sql =
            updates.length > 0
              ? `INSERT INTO sessions (${keys.join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`
              : `INSERT OR IGNORE INTO sessions (${keys.join(', ')}) VALUES (${placeholders})`;
          db!.prepare(sql).run(...(keys.map((k) => values[k]) as Array<string | number | null>));
        }
      }

      if (hasSqliteTable(db!, 'workspaces')) {
        db!
          .prepare(
            'INSERT INTO workspaces (path, last_opened_at) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at',
          )
          .run(params.cwd, params.updatedAt);
      }
    });
  } catch (err) {
    losses.add('workbuddy.db-register-failed', '写入 workbuddy.db 索引失败（不影响 .jsonl 会话文件）: ' + (err as Error).message, {
      severity: 'info',
    });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function writeWorkBuddySession(
  bundle: IrBundle,
  options: WriteWorkBuddyOptions = {},
): Promise<WriteWorkBuddyResult> {
  const session = bundle.root;
  const home = workBuddyHome(options.home);
  const cwd = nonEmptyText(options.cwd) ?? nonEmptyText(session.meta.cwd) ?? process.cwd();
  const sessionId = assertSafePathSegment(
    nonEmptyText(options.sessionId) ?? nonEmptyText(options.id) ?? randomUuid(),
    'sessionId',
  );
  const filePath = workBuddySessionFile(home, cwd, sessionId);
  const model = nonEmptyText(options.model) ?? nonEmptyText(session.meta.model);
  const title = deriveTitle(options.title, session);
  const normalizeTools = options.normalizeTools !== false;
  const losses = new LossCollector();

  if (session.source.agent !== 'workbuddy') {
    losses.add('workbuddy.cross-agent-import', '会话来自 ' + session.source.agent + '，工具语义与思考块按 WorkBuddy 格式转换', {
      severity: 'info',
    });
    if (model !== undefined) {
      losses.add('workbuddy.model-not-mapped', '源模型 ' + model + ' 已记入 providerData，WorkBuddy 可能回退到当前配置模型', {
        severity: 'info',
      });
    }
  }
  if (session.notices.some((n) => n.code === 'kimi.undone-turns-dropped')) {
    losses.add('workbuddy.source-undo', '源端 undo 回滚的内容已在 IR 阶段裁掉，目标端看到的是回滚后的上下文', {
      severity: 'info',
    });
  }

  const children = bundle.children;
  if (children.length > 0 && options.includeChildren !== true) {
    const childEvents = children.reduce((sum, c) => sum + c.session.events.length, 0);
    losses.add('workbuddy.subagent-dropped', '子代理会话未导出（includeChildren=false，未写入 WorkBuddy subagents transcript）', {
      count: children.length,
      severity: 'warning',
    });
    losses.add('workbuddy.subagent-events-dropped', '子代理会话的事件未导出', {
      count: childEvents,
      severity: 'warning',
    });
  }

  const built = buildWorkBuddyLines(session, {
    sessionId,
    cwd,
    model,
    title,
    normalizeTools,
    skipHeader: false,
    initialParentId: null,
    losses,
  });

  const childPlans: Array<{ agentId: string; filePath: string; content: string; label?: string; lines: number }> = [];
  if (options.includeChildren === true && children.length > 0) {
    const subDir = join(filePath.slice(0, -'.jsonl'.length), 'subagents');
    const usedChildIds = new Set<string>();
    for (const child of children) {
      const sanitized = nonEmptyText(child.session.source.nativeSessionId)
        ?.replace(/[^a-zA-Z0-9_-]+/gu, '-')
        .replace(/^-+|-+$/gu, '');
      const baseAgentId = sanitized && sanitized.length > 0 ? sanitized : randomUuid();
      let childAgentId = baseAgentId;
      let suffix = 2;
      while (usedChildIds.has(childAgentId) || !isSafePathSegment(childAgentId)) {
        childAgentId = baseAgentId + '-' + String(suffix);
        suffix += 1;
      }
      usedChildIds.add(childAgentId);
      assertSafePathSegment(childAgentId, 'childAgentId');
      const childTitle = nonEmptyText(child.session.meta.title) ?? child.label ?? 'Subagent';
      const childBuilt = buildWorkBuddyLines(child.session, {
        sessionId: childAgentId,
        cwd: nonEmptyText(child.session.meta.cwd) ?? cwd,
        model: nonEmptyText(child.session.meta.model) ?? model,
        title: childTitle,
        normalizeTools,
        skipHeader: false,
        initialParentId: null,
        losses,
      });
      if (childBuilt.written.events === 0) {
        losses.add('workbuddy.subagent-empty-skipped', '空的子代理会话没有可写入的事件，已跳过', {
          count: 1,
          severity: 'info',
        });
        continue;
      }
      childPlans.push({
        agentId: childAgentId,
        filePath: join(subDir, 'agent-' + childAgentId + '.jsonl'),
        content: serializeLines(childBuilt.lines),
        label: child.label ?? child.session.meta.profile,
        lines: childBuilt.lines.length,
      });
    }
  }

  const paths = [filePath, ...childPlans.map((c) => c.filePath)];
  const nowMs = Date.now();
  const createdMs = parseMs(session.meta.createdAt ?? session.events[0]?.at, nowMs);
  const updatedMs = parseMs(session.meta.updatedAt, built.lastMs ?? createdMs);

  if (options.dryRun !== true) {
    await writeFileAtomicAsync(filePath, serializeLines(built.lines));
    for (const child of childPlans) {
      await writeFileAtomicAsync(child.filePath, child.content);
    }
    if (options.register === true) {
      await registerWorkBuddyDb(
        home,
        {
          sessionId,
          cwd,
          title,
          customTitle: nonEmptyText(options.title) ?? nonEmptyText(session.meta.title),
          model,
          createdAt: createdMs,
          updatedAt: updatedMs,
        },
        losses,
      );
    }
  }

  return {
    target: 'workbuddy',
    sessionId,
    filePath,
    paths,
    cwd,
    linesCount: built.lines.length,
    totalLines: built.lines.length,
    written: built.written,
    children: childPlans.map((c) => ({
      agentId: c.agentId,
      filePath: c.filePath,
      ...(c.label !== undefined ? { label: c.label } : {}),
      lines: c.lines,
    })),
    losses: losses.sorted(),
    caps: WORKBUDDY_CAPS,
  };
}

export async function appendWorkBuddyDelta(
  targetPath: string,
  deltaBundle: IrBundle,
  options: WriteWorkBuddyOptions = {},
): Promise<WriteWorkBuddyResult> {
  const existingText = await readFile(targetPath, 'utf8');
  const parsed = parseWorkBuddyLines(existingText);
  if (parsed.lines.length === 0) {
    throw new Error('WorkBuddy transcript 为空，无法增量追加: ' + targetPath);
  }

  let lastId: string | null = null;
  let sessionId = nonEmptyText(options.sessionId) ?? nonEmptyText(options.id);
  let cwd = nonEmptyText(options.cwd);
  const knownCallNames = new Map<string, string>();
  for (const line of parsed.lines) {
    if (typeof line.id === 'string' && line.id.length > 0) lastId = line.id;
    if (sessionId === undefined && typeof line.sessionId === 'string' && line.sessionId.length > 0) {
      sessionId = line.sessionId;
    }
    if (cwd === undefined && typeof line.cwd === 'string' && line.cwd.length > 0) cwd = line.cwd;
    if (line.type === 'function_call' && typeof line.callId === 'string' && typeof line.name === 'string') {
      knownCallNames.set(line.callId, line.name);
    }
  }
  const resolvedSessionId = sessionId ?? randomUuid();
  const resolvedCwd = cwd ?? process.cwd();
  const model = nonEmptyText(options.model) ?? nonEmptyText(deltaBundle.root.meta.model);
  const losses = new LossCollector();

  const built = buildWorkBuddyLines(deltaBundle.root, {
    sessionId: resolvedSessionId,
    cwd: resolvedCwd,
    model,
    normalizeTools: options.normalizeTools !== false,
    skipHeader: true,
    initialParentId: lastId,
    knownCallNames,
    losses,
  });

  if (options.dryRun !== true && built.lines.length > 0) {
    const needsNewline = existingText.length > 0 && !existingText.endsWith('\n');
    const nextContent = existingText + (needsNewline ? '\n' : '') + serializeLines(built.lines);
    await writeFileAtomicAsync(targetPath, nextContent);
  }

  const totalLines = parsed.totalLines + built.lines.length;
  return {
    target: 'workbuddy',
    sessionId: resolvedSessionId,
    filePath: targetPath,
    paths: [targetPath],
    cwd: resolvedCwd,
    linesCount: built.lines.length,
    totalLines,
    written: built.written,
    children: [],
    losses: losses.sorted(),
    caps: WORKBUDDY_CAPS,
  };
}

export async function countWorkBuddyTarget(
  outcome: { paths: string[] },
): Promise<{ exists: boolean; units: number }> {
  const filePath = outcome.paths[0];
  if (!filePath || !existsSync(filePath)) return { exists: false, units: 0 };
  const text = await readFile(filePath, 'utf8');
  return {
    exists: true,
    units: text.split('\n').filter((line) => line.trim().length > 0).length,
  };
}

export function printWorkBuddyWriteReport(report: WriteWorkBuddyResult): string {
  const lines: string[] = [];
  lines.push('target      ' + report.target);
  lines.push('session     ' + report.sessionId);
  lines.push('file        ' + report.filePath);
  lines.push('cwd         ' + report.cwd);
  lines.push('lines       ' + report.linesCount + ' (total=' + report.totalLines + ')');
  lines.push(
    'written     events=' + report.written.events +
      ' messages=' + report.written.messages +
      ' tool_calls=' + report.written.toolCalls +
      ' tool_results=' + report.written.toolResults +
      ' reasoning=' + report.written.reasoning,
  );
  for (const child of report.children) {
    lines.push('subagent    ' + child.agentId + '  ' + (child.label ?? '') + '  ' + child.filePath);
  }
  lines.push('losses      ' + (report.losses.length === 0 ? 'none' : ''));
  for (const loss of report.losses) {
    lines.push('  [' + loss.severity + '] ' + loss.code + ' x' + loss.count + ' — ' + loss.message);
  }
  return lines.join('\n');
}
