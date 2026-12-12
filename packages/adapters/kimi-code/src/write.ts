/**
 * 把 IR Bundle 写成原生 Kimi Code v2 会话目录（state.json + agents/main/wire.jsonl [+ subagents]）。
 *
 * 事实依据（已在本机 Kimi CLI 2.8.1 离线实测验证）：
 * - ~/.kimi-code/sessions/wd_<slug>_<sha256(realCwd).slice(0,12)>/session_<uuid>/state.json
 * - agents/main/wire.jsonl 首行 `{"type":"metadata","protocol_version":"1.5","created_at":<ms>}`
 * - 只有显式传 register=true 时才更新共享的 session_index.jsonl 与 projects.json
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  LossCollector,
  assertSafePathSegment,
  contentToText,
  normalizeToolCall,
  writeFileAtomicAsync,
} from '@sessionport/core';
import type { ExportCaps, IrBundle, IrMessageEvent, IrSession, LossEntry } from '@sessionport/core';

import {
  kimiHome,
  kimiRealCwd,
  kimiSessionDirPath,
  kimiWorkspaceDirName,
  normalizeKimiSessionId,
  parseWireJsonl,
  resolveKimiSessionDir,
} from './wire.ts';
import type { KimiAgentState, KimiIndexEntry, KimiLoopEvent, KimiState, KimiWireLine } from './wire.ts';

export const KIMI_CAPS: ExportCaps = {
  agent: 'kimi-code',
  reasoning: 'plain',
  toolResults: 'separate',
  branching: false,
  subagents: true,
  modelPinned: false,
};

export interface WriteKimiOptions {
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

export interface KimiWrittenChild {
  agentId: string;
  filePath: string;
  label?: string;
  viaToolCallId?: string;
  lines: number;
}

export interface WriteKimiResult {
  target: 'kimi-code';
  sessionId: string;
  sessionDir: string;
  statePath: string;
  filePath: string;
  paths: string[];
  cwd: string;
  wireLines: number;
  totalWireLines: number;
  written: {
    events: number;
    messages: number;
    toolCalls: number;
    toolResults: number;
    reasoning: number;
  };
  children: KimiWrittenChild[];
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

function extractMessageText(parts: IrMessageEvent['parts'], losses: LossCollector): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === 'text') chunks.push(part.text);
    else if (part.type === 'image') {
      losses.add(
        'kimi.image-dropped',
        '源端图片引用无法直写为 Kimi 本地二进制，已降级为文本占位',
        { severity: 'warning' },
      );
      chunks.push('[image: ' + part.ref + ']');
    }
  }
  return chunks.join('\n');
}

interface AssistantAction {
  kind: 'think' | 'text' | 'tool_call' | 'tool_result';
  ms: number;
  text?: string;
  callId?: string;
  name?: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
}

interface BuiltWire {
  lines: KimiWireLine[];
  lastTurnId: number;
  lastPrompt?: string;
  firstMs?: number;
  lastMs?: number;
  written: WriteKimiResult['written'];
  spawnedAtCallId: Map<string, string[]>;
}

function flushAssistantSegment(
  actions: AssistantAction[],
  opts: {
    turnId: number;
    hasUserPrompt: boolean;
    lines: KimiWireLine[];
    callUuidByCallId: Map<string, string>;
    subagentByCallId: Map<string, string[]>;
    agentId: string;
    losses: LossCollector;
  },
): void {
  if (actions.length === 0) return;
  const { turnId, lines, callUuidByCallId, subagentByCallId, agentId, losses } = opts;

  interface StepBucket {
    items: AssistantAction[];
    results: AssistantAction[];
    startMs: number;
    endMs: number;
  }

  const steps: StepBucket[] = [];
  let current: StepBucket | undefined;

  const startStep = (ms: number): StepBucket => {
    if (!current || current.results.length > 0) {
      current = { items: [], results: [], startMs: ms, endMs: ms };
      steps.push(current);
    }
    current.endMs = ms;
    return current;
  };

  for (const action of actions) {
    if (action.kind === 'tool_result') {
      if (!current) {
        current = startStep(action.ms);
      }
      current.results.push(action);
      current.endMs = action.ms;
    } else {
      const bucket = startStep(action.ms);
      bucket.items.push(action);
    }
  }

  const pendingCalls = new Set<string>();
  const stepCallIds: string[][] = steps.map(() => []);

  for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
    const step = steps[sIdx]!;
    const stepNum = sIdx + 1;
    const isLastStep = sIdx === steps.length - 1;
    lines.push({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId, step: stepNum },
      time: step.startMs,
    });

    for (const item of step.items) {
      if (item.kind === 'think' && item.text !== undefined) {
        const ev: KimiLoopEvent = {
          type: 'content.part',
          turnId,
          part: { type: 'think', think: item.text, reasoningKey: 'reasoning_content' },
        };
        lines.push({ type: 'context.append_loop_event', event: ev, time: item.ms });
      } else if (item.kind === 'text' && item.text !== undefined) {
        const ev: KimiLoopEvent = {
          type: 'content.part',
          turnId,
          part: { type: 'text', text: item.text },
        };
        lines.push({ type: 'context.append_loop_event', event: ev, time: item.ms });
      } else if (item.kind === 'tool_call' && item.callId !== undefined) {
        const callUuid = randomUUID();
        callUuidByCallId.set(item.callId, callUuid);
        pendingCalls.add(item.callId);
        stepCallIds[sIdx]!.push(item.callId);
        const ev: KimiLoopEvent = {
          type: 'tool.call',
          uuid: callUuid,
          turnId,
          toolCallId: item.callId,
          name: item.name ?? 'unknown',
          args: item.input ?? {},
        };
        lines.push({ type: 'context.append_loop_event', event: ev, time: item.ms });
      }
    }

    const hasCallsInStep = stepCallIds[sIdx]!.length > 0 || step.results.length > 0;
    const finishReason = hasCallsInStep || !isLastStep ? 'tool_use' : 'stop';
    lines.push({
      type: 'context.append_loop_event',
      event: { type: 'step.end', turnId, step: stepNum, finishReason },
      time: step.endMs,
    });

    for (const res of step.results) {
      if (res.callId !== undefined) pendingCalls.delete(res.callId);
      const ev: KimiLoopEvent = {
        type: 'tool.result',
        turnId,
        toolCallId: res.callId,
        ...(res.callId && callUuidByCallId.has(res.callId) ? { parentUuid: callUuidByCallId.get(res.callId) } : {}),
        result: {
          output: res.output ?? '',
          ...(res.isError ? { isError: true } : {}),
          durationMs: 0,
        },
      };
      lines.push({ type: 'context.append_loop_event', event: ev, time: res.ms });
    }

    // 紧随工具结果之后发出子代理 spawn 关联行（供 readKimiBundle 还原 viaToolCallId）
    for (const callId of stepCallIds[sIdx]!) {
      const subIds = subagentByCallId.get(callId);
      if (!subIds) continue;
      for (const subId of subIds) {
        lines.push({
          type: 'subagent.spawned',
          agentId,
          subagentId: subId,
          parentToolCallId: callId,
          time: step.endMs,
        });
      }
    }
  }

  // 若本轮仍有未闭合的 tool_call，合成占位 tool.result，防止读取或 CLI 报错
  if (pendingCalls.size > 0) {
    const lastMs = steps[steps.length - 1]!.endMs;
    losses.add(
      'kimi.tool-result-synthesized',
      '源会话里工具调用没有对应结果，已合成占位 tool.result 以保持 Kimi 可加载',
      { count: pendingCalls.size },
    );
    for (const callId of pendingCalls) {
      lines.push({
        type: 'context.append_loop_event',
        event: {
          type: 'tool.result',
          turnId,
          toolCallId: callId,
          parentUuid: callUuidByCallId.get(callId),
          result: {
            output: '[sessionport] 源会话里没有这条工具调用的结果',
            isError: true,
            durationMs: 0,
          },
        },
        time: lastMs,
      });
    }
  }

  const endMs = actions[actions.length - 1]!.ms;
  lines.push({
    type: 'context.append_loop_event',
    event: { type: 'turn.ended', turnId },
    time: endMs,
  });
}

function buildAgentWire(
  session: IrSession,
  opts: {
    agentId: string;
    createdMs: number;
    model?: string;
    profile?: string;
    normalizeTools: boolean;
    startTurnId: number;
    skipHeader: boolean;
    subagentByCallId: Map<string, string[]>;
    knownCallIds?: ReadonlySet<string>;
    knownCallUuids?: ReadonlyMap<string, string>;
    losses: LossCollector;
  },
): BuiltWire {
  const { agentId, createdMs, model, profile, normalizeTools, startTurnId, skipHeader, subagentByCallId, losses } = opts;
  const lines: KimiWireLine[] = [];
  if (!skipHeader) {
    lines.push({
      type: 'metadata',
      protocol_version: '1.5',
      created_at: createdMs,
      time: createdMs,
    });
    if (model !== undefined || profile !== undefined) {
      lines.push({
        type: 'profile.bind',
        agentId,
        ...(profile !== undefined ? { profileName: profile } : {}),
        ...(model !== undefined ? { modelAlias: model } : {}),
        time: createdMs,
      });
    }
  }

  let nextTurnId = startTurnId;
  let currentTurnId: number | undefined;
  let currentTurnHasPrompt = false;
  let lastPrompt: string | undefined;
  let firstMs: number | undefined;
  let lastMs: number | undefined;
  const callUuidByCallId = new Map<string, string>(opts.knownCallUuids);
  const knownCallIds = new Set<string>(opts.knownCallIds);
  const written: WriteKimiResult['written'] = {
    events: 0,
    messages: 0,
    toolCalls: 0,
    toolResults: 0,
    reasoning: 0,
  };
  let assistantActions: AssistantAction[] = [];

  const touch = (ms: number): void => {
    if (firstMs === undefined || ms < firstMs) firstMs = ms;
    if (lastMs === undefined || ms > lastMs) lastMs = ms;
  };

  const flushOpenAssistant = (): void => {
    if (assistantActions.length === 0) return;
    const turnId = currentTurnId ?? nextTurnId++;
    flushAssistantSegment(assistantActions, {
      turnId,
      hasUserPrompt: currentTurnHasPrompt,
      lines,
      callUuidByCallId,
      subagentByCallId,
      agentId,
      losses,
    });
    assistantActions = [];
    currentTurnId = undefined;
    currentTurnHasPrompt = false;
  };

  for (const ev of session.events) {
    const ms = parseMs(ev.at, lastMs ?? createdMs);
    touch(ms);

    switch (ev.kind) {
      case 'message': {
        const text = extractMessageText(ev.parts, losses);
        if (text.length === 0) break;

        if (ev.role === 'user' && ev.synthetic !== true) {
          flushOpenAssistant();
          const turnId = nextTurnId++;
          currentTurnId = turnId;
          currentTurnHasPrompt = true;
          const promptId = 'msg_' + randomUUID().replace(/-/gu, '').slice(0, 12);
          lines.push({
            type: 'turn.prompt',
            promptId,
            turnId,
            agentId,
            userInput: text,
            time: ms,
          });
          lines.push({
            type: 'context.append_message',
            message: { id: promptId, role: 'user', content: [{ type: 'text', text }] },
            time: ms,
          });
          lastPrompt = text;
          written.messages += 1;
          written.events += 1;
        } else if (ev.synthetic === true) {
          flushOpenAssistant();
          const wrapped = text.startsWith('<system-reminder>')
            ? text
            : '<system-reminder>\n' + text + '\n</system-reminder>';
          const msgId = 'msg_' + randomUUID().replace(/-/gu, '').slice(0, 12);
          lines.push({
            type: 'context.append_message',
            message: { id: msgId, role: 'user', content: [{ type: 'text', text: wrapped }] },
            time: ms,
          });
          written.messages += 1;
          written.events += 1;
        } else {
          if (currentTurnId === undefined) currentTurnId = nextTurnId++;
          assistantActions.push({ kind: 'text', ms, text });
          written.messages += 1;
          written.events += 1;
        }
        break;
      }

      case 'reasoning': {
        if (ev.reasoning.kind === 'plain' && ev.reasoning.text.length > 0) {
          if (currentTurnId === undefined) currentTurnId = nextTurnId++;
          assistantActions.push({ kind: 'think', ms, text: ev.reasoning.text });
          written.reasoning += 1;
          written.events += 1;
        } else {
          losses.add(
            'kimi.encrypted-reasoning-dropped',
            '密文 reasoning（encrypted signature）无法转为 Kimi 明文 think，已跳过',
            { count: 1, severity: 'info' },
          );
        }
        break;
      }

      case 'tool_call': {
        if (currentTurnId === undefined) currentTurnId = nextTurnId++;
        const normalized = normalizeToolCall({
          target: 'kimi-code',
          sourceAgent: session.source.agent,
          name: ev.name,
          input: ev.input,
          enabled: normalizeTools,
          losses,
        });
        if (normalized.status === 'normalized') {
          losses.add('kimi.tool-normalized', '工具调用已改写为 Kimi 原生工具参数格式（--raw-tools 可关闭）', {
            severity: 'info',
          });
        } else if (normalized.status === 'unmapped') {
          losses.add('kimi.tool-unmapped', '工具调用无法映射到 Kimi 原生工具，已保留源端工具名', {
            severity: 'info',
          });
        }
        knownCallIds.add(ev.callId);
        assistantActions.push({
          kind: 'tool_call',
          ms,
          callId: ev.callId,
          name: normalized.name,
          input: normalized.input,
        });
        written.toolCalls += 1;
        written.events += 1;
        break;
      }

      case 'tool_result': {
        const output = contentToText(ev.content);
        if (!knownCallIds.has(ev.callId)) {
          if (currentTurnId === undefined) currentTurnId = nextTurnId++;
          assistantActions.push({
            kind: 'text',
            ms,
            text: '[tool_result ' + ev.callId + '] ' + output,
          });
          losses.add('kimi.orphan-tool-result', '孤立 tool_result（源会话里找不到对应 tool_call）已降级为文本', {
            severity: 'info',
            count: 1,
          });
        } else {
          if (currentTurnId === undefined) currentTurnId = nextTurnId++;
          assistantActions.push({
            kind: 'tool_result',
            ms,
            callId: ev.callId,
            output,
            isError: ev.isError,
          });
        }
        written.toolResults += 1;
        written.events += 1;
        break;
      }

      case 'boundary': {
        losses.add(
          'kimi.boundary-dropped',
          '会话边界事件（' + ev.boundary + '：分支/撤销/压缩/取消）未作为 Kimi 控制事件重放',
          { severity: 'info', count: 1 },
        );
        break;
      }
    }
  }

  flushOpenAssistant();

  return {
    lines,
    lastTurnId: nextTurnId - 1,
    lastPrompt,
    firstMs,
    lastMs,
    written,
    spawnedAtCallId: new Map(),
  };
}

function serializeWireLines(lines: KimiWireLine[]): string {
  if (lines.length === 0) return '';
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function deriveTitle(explicitTitle: string | undefined, session: IrSession, lastPrompt?: string): {
  title?: string;
  isCustomTitle: boolean;
} {
  const custom = nonEmptyText(explicitTitle) ?? nonEmptyText(session.meta.title);
  if (custom !== undefined) return { title: custom, isCustomTitle: true };
  const prompt = nonEmptyText(session.meta.lastPrompt) ?? nonEmptyText(lastPrompt);
  if (prompt === undefined) return { isCustomTitle: false };
  const firstLine = prompt.split(/\r?\n/u)[0]!.trim().slice(0, 80);
  return { title: firstLine.length > 0 ? firstLine : undefined, isCustomTitle: false };
}

async function upsertKimiIndex(homeDir: string, entry: Required<KimiIndexEntry>): Promise<void> {
  const indexPath = join(homeDir, 'session_index.jsonl');
  const retained: string[] = [];
  if (existsSync(indexPath)) {
    const raw = await readFile(indexPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as KimiIndexEntry;
        if (parsed.sessionId === entry.sessionId || parsed.sessionDir === entry.sessionDir) continue;
        retained.push(trimmed);
      } catch {
        // 丢弃损坏行
      }
    }
  }
  retained.push(JSON.stringify(entry));
  await writeFileAtomicAsync(indexPath, retained.join('\n') + '\n');
}

interface KimiProjectsFile {
  schema_version?: number;
  projects?: Record<
    string,
    {
      root: string;
      name: string;
      created_at: string;
      last_opened_at: string;
      kind: string;
    }
  >;
  deleted_project_ids?: unknown[];
  idempotency_keys?: Record<string, unknown>;
  migration?: Record<string, unknown>;
}

async function upsertKimiProject(homeDir: string, cwd: string): Promise<void> {
  const projectsPath = join(homeDir, 'projects.json');
  const wdName = kimiWorkspaceDirName(cwd);
  const nowIso = new Date().toISOString();
  let data: KimiProjectsFile = {
    schema_version: 2,
    projects: {},
    deleted_project_ids: [],
    idempotency_keys: {},
    migration: { session_index_migrated: true },
  };
  if (existsSync(projectsPath)) {
    try {
      const parsed = JSON.parse(await readFile(projectsPath, 'utf8')) as KimiProjectsFile;
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch {
      // 重建损坏的 projects.json
    }
  }
  if (!data.projects || typeof data.projects !== 'object') data.projects = {};
  if (typeof data.schema_version !== 'number') data.schema_version = 2;
  const existing = data.projects[wdName];
  data.projects[wdName] = {
    root: cwd,
    name: basename(cwd) || cwd,
    created_at: existing?.created_at ?? nowIso,
    last_opened_at: nowIso,
    kind: existing?.kind ?? 'implicit',
  };
  await writeFileAtomicAsync(projectsPath, JSON.stringify(data, null, 2) + '\n');
}

export async function writeKimiSession(bundle: IrBundle, options: WriteKimiOptions = {}): Promise<WriteKimiResult> {
  const session = bundle.root;
  const homeDir = kimiHome(options.home);
  const cwd = kimiRealCwd(options.cwd ?? session.meta.cwd ?? process.cwd());
  const sessionId = normalizeKimiSessionId(options.sessionId ?? options.id);
  const sessionDir = kimiSessionDirPath(cwd, sessionId, homeDir);
  const statePath = join(sessionDir, 'state.json');
  const mainDir = join(sessionDir, 'agents', 'main');
  const mainWirePath = join(mainDir, 'wire.jsonl');

  const nowMs = Date.now();
  const createdMs = parseMs(session.meta.createdAt ?? session.events[0]?.at, nowMs);
  const model = nonEmptyText(options.model) ?? nonEmptyText(session.meta.model);
  const normalizeTools = options.normalizeTools !== false;
  const losses = new LossCollector();

  if (session.source.agent !== 'kimi-code') {
    losses.add('kimi.cross-agent-import', '会话来自 ' + session.source.agent + '，模型/工具语义按 Kimi wire 结构近似还原', {
      severity: 'info',
    });
    if (model !== undefined) {
      losses.add('kimi.model-not-mapped', '源模型 ' + model + ' 已记入 profile.bind，Kimi 运行时可能回退到当前配置模型', {
        severity: 'info',
      });
    }
  }
  if (session.notices.some((n) => n.code === 'kimi.undone-turns-dropped')) {
    losses.add('kimi.source-undo', '源端 undo 回滚的内容已在 IR 阶段裁掉，目标端看到的是回滚后的上下文', { severity: 'info' });
  }

  const children = bundle.children;
  if (children.length > 0 && options.includeChildren !== true) {
    const childEvents = children.reduce((sum, c) => sum + c.session.events.length, 0);
    losses.add('kimi.subagent-dropped', '子代理会话未导出（includeChildren=false，未写入 Kimi subagent wire）', {
      count: children.length,
      severity: 'warning',
    });
    losses.add('kimi.subagent-events-dropped', '子代理会话的事件未导出', {
      count: childEvents,
      severity: 'warning',
    });
  }

  const childPlans: Array<{
    agentId: string;
    dir: string;
    wirePath: string;
    wireText: string;
    linesCount: number;
    label?: string;
    viaToolCallId?: string;
    firstMs: number;
  }> = [];
  const subagentByCallId = new Map<string, string[]>();
  const orphanSubagents: Array<{ agentId: string; time: number }> = [];

  if (options.includeChildren === true && children.length > 0) {
    let idx = 0;
    for (const child of children) {
      const childAgentId = 'agent-' + idx;
      idx += 1;
      const childCreated = parseMs(child.session.meta.createdAt ?? child.session.events[0]?.at, createdMs);
      const childBuilt = buildAgentWire(child.session, {
        agentId: childAgentId,
        createdMs: childCreated,
        model: nonEmptyText(child.session.meta.model) ?? model,
        profile: child.label ?? child.session.meta.profile,
        normalizeTools,
        startTurnId: 1,
        skipHeader: false,
        subagentByCallId: new Map(),
        losses,
      });
      if (childBuilt.written.events === 0) {
        losses.add('kimi.subagent-empty-skipped', '空的子代理会话没有可写入的事件，已跳过', {
          count: 1,
          severity: 'info',
        });
        continue;
      }
      const childDir = join(sessionDir, 'agents', childAgentId);
      const childWirePath = join(childDir, 'wire.jsonl');
      childPlans.push({
        agentId: childAgentId,
        dir: childDir,
        wirePath: childWirePath,
        wireText: serializeWireLines(childBuilt.lines),
        linesCount: childBuilt.lines.length,
        label: child.label ?? child.session.meta.profile,
        viaToolCallId: nonEmptyText(child.viaToolCallId),
        firstMs: childBuilt.firstMs ?? childCreated,
      });

      const viaCall = nonEmptyText(child.viaToolCallId);
      if (viaCall !== undefined && session.events.some((e) => e.kind === 'tool_call' && e.callId === viaCall)) {
        const list = subagentByCallId.get(viaCall) ?? [];
        list.push(childAgentId);
        subagentByCallId.set(viaCall, list);
      } else {
        orphanSubagents.push({ agentId: childAgentId, time: childBuilt.firstMs ?? childCreated });
      }
    }
  }

  const built = buildAgentWire(session, {
    agentId: 'main',
    createdMs,
    model,
    profile: nonEmptyText(session.meta.profile),
    normalizeTools,
    startTurnId: 1,
    skipHeader: false,
    subagentByCallId,
    losses,
  });

  // 源端没有对应 tool_call 的子代理也在主 wire 末尾挂出 subagent.spawned
  for (const orphan of orphanSubagents) {
    built.lines.push({
      type: 'subagent.spawned',
      agentId: 'main',
      subagentId: orphan.agentId,
      time: orphan.time,
    });
  }

  const updatedMs = parseMs(session.meta.updatedAt, built.lastMs ?? createdMs);
  const agentsMap: Record<string, KimiAgentState> = {
    main: { homedir: mainDir, type: 'main' },
  };
  for (const child of childPlans) {
    agentsMap[child.agentId] = {
      homedir: child.dir,
      type: 'sub',
      parentAgentId: 'main',
      labels: {
        parentAgentId: 'main',
        ...(child.label !== undefined ? { profileName: child.label } : {}),
      },
    };
  }

  const lastPrompt = built.lastPrompt ?? nonEmptyText(session.meta.lastPrompt);
  const { title, isCustomTitle } = deriveTitle(options.title, session, lastPrompt);
  const state: KimiState & Record<string, unknown> = {
    id: sessionId,
    version: 2,
    cwd,
    createdAt: createdMs,
    updatedAt: updatedMs,
    archived: session.meta.archived === true,
    agents: agentsMap,
    custom: {},
    ...(lastPrompt !== undefined ? { lastPrompt } : {}),
    ...(title !== undefined ? { title, titleKind: isCustomTitle ? 'custom' : 'replaceable', isCustomTitle } : {}),
    lastTurnReason: 'completed',
  };

  const mainWireText = serializeWireLines(built.lines);
  const paths = [statePath, mainWirePath, ...childPlans.map((c) => c.wirePath)];

  if (options.dryRun !== true) {
    await writeFileAtomicAsync(statePath, JSON.stringify(state, null, 2) + '\n');
    await writeFileAtomicAsync(mainWirePath, mainWireText);
    for (const child of childPlans) {
      await writeFileAtomicAsync(child.wirePath, child.wireText);
    }
    if (options.register === true) {
      await upsertKimiIndex(homeDir, { sessionId, sessionDir, workDir: cwd });
      await upsertKimiProject(homeDir, cwd);
    }
  }

  return {
    target: 'kimi-code',
    sessionId,
    sessionDir,
    statePath,
    filePath: mainWirePath,
    paths,
    cwd,
    wireLines: built.lines.length,
    totalWireLines: built.lines.length,
    written: built.written,
    children: childPlans.map((c) => ({
      agentId: c.agentId,
      filePath: c.wirePath,
      ...(c.label !== undefined ? { label: c.label } : {}),
      ...(c.viaToolCallId !== undefined ? { viaToolCallId: c.viaToolCallId } : {}),
      lines: c.linesCount,
    })),
    losses: losses.sorted(),
    caps: KIMI_CAPS,
  };
}

function findMaxTurnId(lines: KimiWireLine[]): number {
  let max = 0;
  for (const line of lines) {
    if (typeof line.turnId === 'number' && Number.isFinite(line.turnId) && line.turnId > max) {
      max = line.turnId;
    }
    const ev = line.event as { turnId?: unknown } | undefined;
    if (ev && typeof ev.turnId === 'number' && Number.isFinite(ev.turnId) && ev.turnId > max) {
      max = ev.turnId;
    }
  }
  return max;
}

export async function appendKimiDelta(
  targetPath: string,
  deltaBundle: IrBundle,
  options: WriteKimiOptions = {},
): Promise<WriteKimiResult> {
  const sessionDir = await resolveKimiSessionDir(targetPath, options.home);
  const statePath = join(sessionDir, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8')) as KimiState & Record<string, unknown>;
  const agents = state.agents ?? {};
  const rootAgentId =
    Object.keys(agents).find((id) => agents[id]?.type === 'main') ??
    (agents.main ? 'main' : Object.keys(agents)[0] ?? 'main');
  assertSafePathSegment(rootAgentId, 'agentId');
  const mainWirePath = join(sessionDir, 'agents', rootAgentId, 'wire.jsonl');

  const existingRaw = existsSync(mainWirePath) ? await readFile(mainWirePath, 'utf8') : '';
  const parsed = parseWireJsonl(existingRaw);
  const existingLinesCount = parsed.lines.length;
  const maxTurnId = findMaxTurnId(parsed.lines);

  const knownCallIds = new Set<string>();
  const knownCallUuids = new Map<string, string>();
  for (const line of parsed.lines) {
    if (line.type !== 'context.append_loop_event') continue;
    const ev = line.event as KimiLoopEvent | undefined;
    if (ev?.type === 'tool.call' && typeof ev.toolCallId === 'string' && ev.toolCallId.length > 0) {
      knownCallIds.add(ev.toolCallId);
      if (typeof ev.uuid === 'string' && ev.uuid.length > 0) {
        knownCallUuids.set(ev.toolCallId, ev.uuid);
      }
    }
  }

  const deltaSession = deltaBundle.root;
  const model = nonEmptyText(options.model) ?? nonEmptyText(deltaSession.meta.model);
  const losses = new LossCollector();
  const createdMs = parseMs(deltaSession.events[0]?.at ?? deltaSession.meta.updatedAt, Date.now());
  const built = buildAgentWire(deltaSession, {
    agentId: rootAgentId,
    createdMs,
    model,
    profile: nonEmptyText(deltaSession.meta.profile),
    normalizeTools: options.normalizeTools !== false,
    startTurnId: maxTurnId + 1,
    skipHeader: true,
    subagentByCallId: new Map(),
    knownCallIds,
    knownCallUuids,
    losses,
  });

  const appendText = serializeWireLines(built.lines);
  if (options.dryRun !== true && built.lines.length > 0) {
    const needsNewline = existingRaw.length > 0 && !existingRaw.endsWith('\n');
    const nextWire = existingRaw + (needsNewline ? '\n' : '') + appendText;
    await writeFileAtomicAsync(mainWirePath, nextWire);

    const updatedMs = parseMs(deltaSession.meta.updatedAt, built.lastMs ?? Date.now());
    state.updatedAt = Math.max(typeof state.updatedAt === 'number' ? state.updatedAt : 0, updatedMs);
    if (built.lastPrompt !== undefined) state.lastPrompt = built.lastPrompt;
    await writeFileAtomicAsync(statePath, JSON.stringify(state, null, 2) + '\n');

    if (options.register === true) {
      const homeDir = kimiHome(options.home);
      const cwd = nonEmptyText(state.cwd) ?? options.cwd;
      if (cwd !== undefined) {
        await upsertKimiIndex(homeDir, { sessionId: state.id, sessionDir, workDir: kimiRealCwd(cwd) });
        await upsertKimiProject(homeDir, kimiRealCwd(cwd));
      }
    }
  }

  return {
    target: 'kimi-code',
    sessionId: state.id,
    sessionDir,
    statePath,
    filePath: mainWirePath,
    paths: [statePath, mainWirePath],
    cwd: nonEmptyText(options.cwd) ?? nonEmptyText(state.cwd) ?? process.cwd(),
    wireLines: built.lines.length,
    totalWireLines: existingLinesCount + built.lines.length,
    written: built.written,
    children: [],
    losses: losses.sorted(),
    caps: KIMI_CAPS,
  };
}

export function printKimiWriteReport(report: WriteKimiResult): string {
  const lines: string[] = [];
  lines.push('target      ' + report.target);
  lines.push('session     ' + report.sessionId);
  lines.push('dir         ' + report.sessionDir);
  lines.push('file        ' + report.filePath);
  lines.push('cwd         ' + report.cwd);
  lines.push('wireLines   ' + report.wireLines + ' (total=' + report.totalWireLines + ')');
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
