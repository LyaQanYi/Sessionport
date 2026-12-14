import { createHash } from 'node:crypto';

import { IR_VERSION, validateIrBundle } from './ir.ts';
import type { AgentId, IrBoundaryEvent, IrBundle, IrEvent, IrSession } from './ir.ts';
import { LossCollector } from './loss.ts';
import type { LossEntry } from './loss.ts';
import type { ExternalRef } from './registry.ts';
import { normalizeToolCall } from './tools.ts';
import type { ToolRenderTarget } from './tools.ts';

export type MergeAnchorMode = 'ref-index' | 'ref-head-scan' | 'fingerprint-fallback';

export type MergeBackDecision =
  | { kind: 'no-ref'; reason: string }
  | { kind: 'source-read-only'; agent: AgentId; ref: ExternalRef }
  | { kind: 'unanchored'; reason: string; ref: ExternalRef }
  | { kind: 'up-to-date'; ref: ExternalRef; anchorMode: MergeAnchorMode }
  | {
      kind: 'fast-forward';
      ref: ExternalRef;
      deltaEvents: IrEvent[];
      anchorMode: MergeAnchorMode;
      sourceDelta: 0;
    }
  | {
      kind: 'both-changed';
      ref: ExternalRef;
      deltaEvents: IrEvent[];
      anchorMode: MergeAnchorMode;
      sourceDelta: number;
    };

export type DeltaExtractionResult =
  | { ok: true; anchorMode: MergeAnchorMode; deltaEvents: IrEvent[] }
  | { ok: false; reason: string };

const TOOL_TARGETS = new Set<ToolRenderTarget>([
  'claude-code',
  'codex',
  'opencode',
  'kimi-code',
  'command-code',
  'qoder',
  'qoder-cn',
  'workbuddy',
  'step-code',
  'devin',
]);

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalSort(item));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalSort(child);
    }
    return out;
  }
  return value;
}

/** 计算事件语义内容指纹（剔除 id / parentId / _native / 毫秒抖动），用于跨读写锚点识别 */
export function eventFingerprint(event: IrEvent | undefined): string | null {
  if (event === undefined) return null;
  let canonical: unknown;
  switch (event.kind) {
    case 'message':
      canonical = {
        kind: 'message',
        role: event.role,
        synthetic: Boolean(event.synthetic),
        parts: event.parts,
      };
      break;
    case 'reasoning':
      canonical = {
        kind: 'reasoning',
        reasoning:
          event.reasoning.kind === 'plain'
            ? { kind: 'plain', text: event.reasoning.text }
            : { kind: 'opaque', format: event.reasoning.format ?? null, payload: event.reasoning.payload },
      };
      break;
    case 'tool_call':
      canonical = {
        kind: 'tool_call',
        callId: event.callId,
        name: event.name,
        input: event.input,
      };
      break;
    case 'tool_result':
      canonical = {
        kind: 'tool_result',
        callId: event.callId,
        isError: Boolean(event.isError),
        content: event.content,
      };
      break;
    case 'boundary':
      canonical = {
        kind: 'boundary',
        boundary: event.boundary,
        detail: event.detail ?? null,
      };
      break;
  }
  const encoded = JSON.stringify(canonicalSort(canonical));
  return createHash('sha256').update(encoded).digest('hex').slice(0, 16);
}

function anchorMatches(
  candidate: IrEvent | undefined,
  headId: string | null | undefined,
  headHash: string | null | undefined,
): boolean {
  if (candidate === undefined) return false;
  const hasId = headId !== undefined && headId !== null;
  const hasHash = headHash !== undefined && headHash !== null;
  if (hasId && hasHash) {
    return candidate.id === headId && eventFingerprint(candidate) === headHash;
  }
  if (hasHash) {
    return eventFingerprint(candidate) === headHash;
  }
  if (hasId) {
    return candidate.id === headId;
  }
  return false;
}

function isFingerprintCandidate(event: IrEvent): boolean {
  if (event.kind === 'message') return event.synthetic !== true;
  return event.kind === 'tool_call' || event.kind === 'tool_result';
}

/**
 * 在目标指纹序列中查找与参考窗口完全匹配的结束下标。
 * 当存在多处匹配（例如极短 1 事件会话出现重复短消息 "ok"）时，优先选择距离 expectedEndIdx 最近的匹配（同距取更早）。
 */
function findWindowMatchIndex(
  targetFingerprints: readonly (string | null)[],
  windowHashes: readonly string[],
  expectedEndIdx: number,
): number {
  const winLen = windowHashes.length;
  if (winLen === 0 || targetFingerprints.length < winLen) return -1;
  let bestEndIdx = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let end = winLen - 1; end < targetFingerprints.length; end += 1) {
    let allMatch = true;
    for (let offset = 0; offset < winLen; offset += 1) {
      if (targetFingerprints[end - winLen + 1 + offset] !== windowHashes[offset]) {
        allMatch = false;
        break;
      }
    }
    if (!allMatch) continue;
    const dist = Math.abs(end - expectedEndIdx);
    if (dist < bestDist) {
      bestDist = dist;
      bestEndIdx = end;
    }
  }
  return bestEndIdx;
}

/**
 * 提取目标端读回事件链尾部的连续事件指纹窗口（默认最多 3 条），
 * 写入 registry.targetIrWindowHashes 以便目标端经过工具归一化且前端插入事件后仍能精确定位同步点。
 */
export function tailEventFingerprints(events: readonly IrEvent[], maxWindow = 3): string[] | undefined {
  if (events.length === 0 || maxWindow <= 0) return undefined;
  const start = Math.max(0, events.length - maxWindow);
  const fps: string[] = [];
  for (let i = start; i < events.length; i += 1) {
    const fp = eventFingerprint(events[i]);
    if (fp === null) return undefined;
    fps.push(fp);
  }
  return fps.length > 0 ? fps : undefined;
}

/**
 * 构建用于自适应窗口匹配的参考指纹窗口（长度 windowSize = Math.min(3, refEventCount)）。
 */
function buildAdaptiveWindowFromSource(
  sourcePrefix: readonly IrEvent[],
  targetHeadHash: string,
  refEventCount: number,
): string[] | undefined {
  const effectiveRefCount = Math.max(0, refEventCount);
  const windowSize = Math.min(3, effectiveRefCount);
  if (windowSize === 0) return undefined;

  // 若 sourcePrefix 长度足够且能找到与 targetHeadHash 对应的事件，取以该事件结尾的 windowSize 条指纹
  const sourceFps = sourcePrefix.map((ev) => eventFingerprint(ev));
  for (let idx = sourceFps.length - 1; idx >= 0; idx -= 1) {
    if (sourceFps[idx] !== targetHeadHash) continue;
    const avail = Math.min(windowSize, idx + 1);
    const slice = sourceFps.slice(idx - avail + 1, idx + 1);
    if (slice.every((fp): fp is string => fp !== null)) {
      return slice;
    }
  }
  // 极短 1 事件会话或无法在源端对齐前缀（如前置全为已归一工具）时，仅在 windowSize === 1 退化为单事件哈希
  if (windowSize === 1) {
    return [targetHeadHash];
  }
  return undefined;
}

export function extractTargetDelta(input: {
  source: IrSession;
  target: IrSession;
  ref: ExternalRef;
}): DeltaExtractionResult {
  const { source, target, ref } = input;
  const expectedEndIdx = Math.max(0, (ref.targetIrEvents ?? ref.sourceEvents) - 1);

  // 1. 首选快速路径：按同步时记录的目标端 IR 事件总数 + 链尾 (id && hash) 联合锚定
  if (ref.targetIrEvents !== undefined) {
    if (ref.targetIrEvents === 0) {
      return { ok: true, anchorMode: 'ref-index', deltaEvents: [...target.events] };
    }
    if (target.events.length >= ref.targetIrEvents) {
      const candidate = target.events[ref.targetIrEvents - 1];
      if (anchorMatches(candidate, ref.targetIrHead, ref.targetIrHeadHash)) {
        return {
          ok: true,
          anchorMode: 'ref-index',
          deltaEvents: target.events.slice(ref.targetIrEvents),
        };
      }
    }
  }

  // 2. 次选扫描：target 前端可能插入/折叠了消息导致索引偏移
  const hasTargetHeadId = ref.targetIrHead !== undefined && ref.targetIrHead !== null;
  const hasTargetHeadHash = ref.targetIrHeadHash !== undefined && ref.targetIrHeadHash !== null;
  if (hasTargetHeadId || hasTargetHeadHash) {
    // 2a. 若同时具备 id 与 hash，先寻找 id && hash 同时命中的事件（优先距 expectedEndIdx 最近）
    if (hasTargetHeadId && hasTargetHeadHash) {
      let bestK = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let k = 0; k < target.events.length; k += 1) {
        if (anchorMatches(target.events[k], ref.targetIrHead, ref.targetIrHeadHash)) {
          const dist = Math.abs(k - expectedEndIdx);
          if (dist < bestDist) {
            bestDist = dist;
            bestK = k;
          }
        }
      }
      if (bestK >= 0) {
        return {
          ok: true,
          anchorMode: 'ref-head-scan',
          deltaEvents: target.events.slice(bestK + 1),
        };
      }
    }

    // 2b. 若位置 ID 已随偏移重编号，则用自适应窗口哈希 windowSize = Math.min(3, refEventCount) 在 target 中匹配
    if (hasTargetHeadHash) {
      const targetFps = target.events.map((ev) => eventFingerprint(ev));
      const prefixEnd = Math.min(Math.max(0, ref.sourceEvents), source.events.length);
      const sourcePrefix = source.events.slice(0, prefixEnd);
      const refEventCount = ref.targetIrEvents ?? sourcePrefix.length;

      const explicitWindow =
        Array.isArray(ref.targetIrWindowHashes) && ref.targetIrWindowHashes.length > 0
          ? ref.targetIrWindowHashes
          : undefined;
      const adaptiveWindow =
        explicitWindow ?? buildAdaptiveWindowFromSource(sourcePrefix, ref.targetIrHeadHash!, refEventCount);

      if (adaptiveWindow !== undefined) {
        const matchedEnd = findWindowMatchIndex(targetFps, adaptiveWindow, expectedEndIdx);
        if (matchedEnd >= 0) {
          return {
            ok: true,
            anchorMode: 'ref-head-scan',
            deltaEvents: target.events.slice(matchedEnd + 1),
          };
        }
      }
    }
  }

  // 3. 兼容兜底：针对 Route A 之前旧 registry（无 targetIrEvents），固定已同步链尾、从宽到窄缩短窗口并校验唯一性
  if (ref.targetIrEvents === undefined) {
    const prefixEnd = Math.min(Math.max(0, ref.sourceEvents), source.events.length);
    const sourceCandidates = source.events.slice(0, prefixEnd).filter(isFingerprintCandidate);
    const targetCandidateEntries: Array<{ origIndex: number; fp: string | null }> = [];
    for (let k = 0; k < target.events.length; k += 1) {
      const ev = target.events[k]!;
      if (isFingerprintCandidate(ev)) {
        targetCandidateEntries.push({ origIndex: k, fp: eventFingerprint(ev) });
      }
    }
    const targetCandidateFps = targetCandidateEntries.map((item) => item.fp);
    const tailIdx = sourceCandidates.length - 1;

    if (tailIdx >= 0) {
      const maxWin = Math.min(3, sourceCandidates.length);
      for (let winSize = maxWin; winSize >= 1; winSize -= 1) {
        const winFps: string[] = [];
        let valid = true;
        for (let i = tailIdx - winSize + 1; i <= tailIdx; i += 1) {
          const fp = eventFingerprint(sourceCandidates[i]);
          if (fp === null) {
            valid = false;
            break;
          }
          winFps.push(fp);
        }
        if (!valid || winFps.length === 0) continue;

        const matchIndices: number[] = [];
        for (let end = winSize - 1; end < targetCandidateFps.length; end += 1) {
          let allMatch = true;
          for (let offset = 0; offset < winSize; offset += 1) {
            if (targetCandidateFps[end - winSize + 1 + offset] !== winFps[offset]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) matchIndices.push(end);
        }

        if (matchIndices.length === 1) {
          const origIdx = targetCandidateEntries[matchIndices[0]!]!.origIndex;
          return {
            ok: true,
            anchorMode: 'fingerprint-fallback',
            deltaEvents: target.events.slice(origIdx + 1),
          };
        }
        if (matchIndices.length > 1) {
          return {
            ok: false,
            reason: '无法在目标会话里唯一确认上次同步链尾的共同祖先锚点（存在多处相同内容匹配），已停止合并以防重复或遗漏消息',
          };
        }
      }
    }
  }

  return {
    ok: false,
    reason: '无法在目标会话里定位上次同步后的共同祖先锚点（目标历史可能已被重写或截断）',
  };
}

export function planMergeBack(input: {
  ref: ExternalRef | undefined;
  source: IrSession;
  target: IrSession;
  sourceWritable: boolean;
}): MergeBackDecision {
  const { ref, source, target, sourceWritable } = input;
  if (ref === undefined) {
    return { kind: 'no-ref', reason: 'registry 里没有该源会话与目标端的同步记录，请先 sync 或 push' };
  }
  if (!sourceWritable) {
    return { kind: 'source-read-only', agent: source.source.agent, ref };
  }
  const extracted = extractTargetDelta({ source, target, ref });
  if (!extracted.ok) {
    return { kind: 'unanchored', reason: extracted.reason, ref };
  }
  if (extracted.deltaEvents.length === 0) {
    return { kind: 'up-to-date', ref, anchorMode: extracted.anchorMode };
  }
  const sourceDelta = source.events.length - ref.sourceEvents;
  const sourceHeadHash = eventFingerprint(source.events.at(-1));
  const sourceHashMatches =
    ref.sourceHeadHash === undefined ||
    ref.sourceHeadHash === null ||
    sourceHeadHash === ref.sourceHeadHash;
  if (source.head === ref.sourceHead && sourceDelta === 0 && sourceHashMatches) {
    return {
      kind: 'fast-forward',
      ref,
      deltaEvents: extracted.deltaEvents,
      anchorMode: extracted.anchorMode,
      sourceDelta: 0,
    };
  }
  return {
    kind: 'both-changed',
    ref,
    deltaEvents: extracted.deltaEvents,
    anchorMode: extracted.anchorMode,
    sourceDelta,
  };
}

export function describeMergeBackDecision(decision: MergeBackDecision): string {
  switch (decision.kind) {
    case 'no-ref':
      return decision.reason;
    case 'source-read-only':
      return '源 harness ' + decision.agent + ' 目前是只读，不支持合并回写';
    case 'unanchored':
      return decision.reason;
    case 'up-to-date':
      return '目标端没有新对话，无需 merge-back（anchor=' + decision.anchorMode + '）';
    case 'fast-forward':
      return (
        '可快进回写：目标端新增 ' +
        decision.deltaEvents.length +
        ' 个事件，源端同步后无分叉（anchor=' +
        decision.anchorMode +
        '）'
      );
    case 'both-changed':
      return (
        '双方均已前进：目标端新增 ' +
        decision.deltaEvents.length +
        ' 个事件，源端也变化了 ' +
        (decision.sourceDelta >= 0 ? '+' + decision.sourceDelta : String(decision.sourceDelta)) +
        ' 个事件（需 --append-diverged 明确追加）'
      );
  }
}

function lossPrefixFor(agent: AgentId): string {
  if (agent === 'claude-code') return 'claude';
  if (agent === 'qoder-cn') return 'qoder';
  return agent;
}

function nextUniqueId(usedIds: Set<string>, counter: { next: number }): string {
  while (true) {
    const candidate = 'mb_' + String(counter.next);
    counter.next += 1;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
}

export interface BuildMergeBundlesResult {
  deltaBundle: IrBundle;
  mergedBundle: IrBundle;
  losses: LossEntry[];
}

export function buildDeltaAndMergedBundles(input: {
  sourceBundle: IrBundle;
  targetAgent: AgentId;
  targetId: string;
  deltaEvents: IrEvent[];
  normalizeTools?: boolean;
  includeDivergedBoundary?: boolean;
}): BuildMergeBundlesResult {
  const {
    sourceBundle,
    targetAgent,
    targetId,
    deltaEvents,
    normalizeTools = true,
    includeDivergedBoundary = false,
  } = input;

  const clonedSource = structuredClone(sourceBundle);
  const usedIds = new Set<string>(clonedSource.root.events.map((event) => event.id));
  const idCounter = { next: 1 };
  const losses = new LossCollector();
  const sourceAgent = clonedSource.root.source.agent;
  const effectiveToolTarget = sourceAgent === 'claude-desktop' ? 'claude-code' : sourceAgent;
  const renderTarget = TOOL_TARGETS.has(effectiveToolTarget as ToolRenderTarget)
    ? (effectiveToolTarget as ToolRenderTarget)
    : undefined;
  const prefix = lossPrefixFor(sourceAgent);

  const rawDelta: IrEvent[] = [];
  if (includeDivergedBoundary) {
    const boundaryEvent: IrBoundaryEvent = {
      kind: 'boundary',
      id: '',
      parentId: null,
      at: deltaEvents[0]?.at ?? new Date().toISOString(),
      boundary: 'fork',
      detail: 'merged-back from ' + targetAgent + ':' + targetId,
    };
    rawDelta.push(boundaryEvent);
  }

  for (const original of deltaEvents) {
    const cloned = structuredClone(original);
    // 剔除源目标原生负载，避免跨 harness 时被按旧格式直写
    delete cloned._native;
    if (
      cloned.kind === 'tool_call' &&
      normalizeTools !== false &&
      renderTarget !== undefined &&
      sourceAgent !== targetAgent
    ) {
      const normalized = normalizeToolCall({
        target: renderTarget,
        sourceAgent: targetAgent,
        name: cloned.name,
        input: cloned.input,
        enabled: normalizeTools,
        losses,
      });
      if (normalized.status === 'normalized') {
        losses.add(prefix + '.tool-normalized', '已将回写增量中的跨源工具调用归一化为目标端原生工具', {
          severity: 'info',
        });
        cloned.name = normalized.name;
        cloned.input = normalized.input;
      } else if (normalized.status === 'unmapped') {
        losses.add(prefix + '.tool-unmapped', '回写增量中有工具无法映射到目标原生工具，已保留源端名称', {
          severity: 'info',
        });
      }
    }
    rawDelta.push(cloned);
  }

  const deltaChain: IrEvent[] = [];
  const mergedDeltaChain: IrEvent[] = [];
  let deltaParent: string | null = null;
  let mergedParent: string | null = clonedSource.root.head;

  for (const event of rawDelta) {
    const id = nextUniqueId(usedIds, idCounter);
    const deltaItem: IrEvent = { ...event, id, parentId: deltaParent };
    const mergedItem: IrEvent = { ...structuredClone(event), id, parentId: mergedParent };
    deltaChain.push(deltaItem);
    mergedDeltaChain.push(mergedItem);
    deltaParent = id;
    mergedParent = id;
  }

  const lastAt = rawDelta[rawDelta.length - 1]?.at ?? clonedSource.root.meta.updatedAt ?? new Date().toISOString();
  const deltaBundle: IrBundle = {
    irVersion: IR_VERSION,
    createdAt: new Date().toISOString(),
    root: {
      id: clonedSource.root.id + '_merge_delta',
      source: {
        agent: sourceAgent,
        ...(clonedSource.root.source.nativeSessionId !== undefined
          ? { nativeSessionId: clonedSource.root.source.nativeSessionId }
          : {}),
        ...(clonedSource.root.source.nativePath !== undefined
          ? { nativePath: clonedSource.root.source.nativePath }
          : {}),
      },
      meta: {
        ...structuredClone(clonedSource.root.meta),
        updatedAt: lastAt,
      },
      events: deltaChain,
      head: deltaParent,
      notices: [],
    },
    children: [],
  };

  clonedSource.root.events = [...clonedSource.root.events, ...mergedDeltaChain];
  clonedSource.root.head = mergedParent;
  clonedSource.root.meta.updatedAt = lastAt;

  const errors = validateIrBundle(clonedSource);
  if (errors.length > 0) {
    throw new Error('合并后的 IR 校验失败: ' + errors.join('; '));
  }

  return {
    deltaBundle,
    mergedBundle: clonedSource,
    losses: losses.sorted(),
  };
}
