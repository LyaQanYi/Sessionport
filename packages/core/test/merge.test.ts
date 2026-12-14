import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  IR_VERSION,
  buildDeltaAndMergedBundles,
  describeMergeBackDecision,
  eventFingerprint,
  extractTargetDelta,
  planMergeBack,
  tailEventFingerprints,
  validateIrBundle,
} from '../src/index.ts';
import type { ExternalRef, IrBundle, IrEvent, IrSession } from '../src/index.ts';

function makeSession(agent: IrSession['source']['agent'], id: string, events: IrEvent[]): IrSession {
  return {
    id,
    source: { agent, nativeSessionId: id },
    meta: { cwd: '/tmp/merge-test', title: 'merge test' },
    events,
    head: events[events.length - 1]?.id ?? null,
    notices: [],
  };
}

function baseRef(overrides: Partial<ExternalRef> = {}): ExternalRef {
  return {
    sourceKey: 'claude-code:src-1',
    target: 'codex',
    targetId: 'tgt-1',
    targetPath: '/tmp/tgt.jsonl',
    unit: 'rows',
    targetUnits: 5,
    sourceEvents: 2,
    sourceHead: 's2',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sourceAgent: 'claude-code',
    targetIrEvents: 2,
    targetIrHead: 't2',
    targetIrHeadHash: 'dummy',
    ...overrides,
  };
}

const s1: IrEvent = { kind: 'message', id: 's1', parentId: null, at: '2026-01-01T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
const s2: IrEvent = { kind: 'message', id: 's2', parentId: 's1', at: '2026-01-01T00:00:01.000Z', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] };
const t1: IrEvent = { ...s1, id: 't1', parentId: null };
const t2: IrEvent = { ...s2, id: 't2', parentId: 't1' };
const t3: IrEvent = { kind: 'tool_call', id: 't3', parentId: 't2', at: '2026-01-01T00:01:00.000Z', callId: 'c1', name: 'exec_command', input: { cmd: 'ls' } };
const t4: IrEvent = { kind: 'tool_result', id: 't4', parentId: 't3', at: '2026-01-01T00:01:01.000Z', callId: 'c1', content: [{ type: 'text', text: 'a.ts' }] };
const t5: IrEvent = { kind: 'message', id: 't5', parentId: 't4', at: '2026-01-01T00:01:02.000Z', role: 'assistant', parts: [{ type: 'text', text: 'done' }] };

test('merge: 覆盖 planMergeBack 六种决策、head 漂移扫描与旧 registry 指纹兜底', () => {
  const source = makeSession('claude-code', 'src-1', [s1, s2]);
  const targetSame = makeSession('codex', 'tgt-1', [t1, t2]);
  const targetGrown = makeSession('codex', 'tgt-1', [t1, t2, t3, t4, t5]);
  const ref = baseRef({ targetIrHeadHash: eventFingerprint(t2) });

  assert.equal(planMergeBack({ ref: undefined, source, target: targetGrown, sourceWritable: true }).kind, 'no-ref');
  assert.equal(planMergeBack({ ref, source, target: targetGrown, sourceWritable: false }).kind, 'source-read-only');
  assert.equal(planMergeBack({ ref, source, target: targetSame, sourceWritable: true }).kind, 'up-to-date');

  const ff = planMergeBack({ ref, source, target: targetGrown, sourceWritable: true });
  assert.equal(ff.kind, 'fast-forward');
  if (ff.kind === 'fast-forward') {
    assert.equal(ff.anchorMode, 'ref-index');
    assert.equal(ff.deltaEvents.length, 3);
    assert.match(describeMergeBackDecision(ff), /可快进回写/);
  }

  // index 偏移（前置多了一条注入消息）应落入 ref-head-scan
  const prepended: IrEvent = { kind: 'message', id: 't0', parentId: null, at: '2026-01-01T00:00:00.000Z', role: 'user', synthetic: true, parts: [{ type: 'text', text: 'meta' }] };
  const shiftedTarget = makeSession('codex', 'tgt-1', [
    prepended,
    { ...t1, id: 'x1', parentId: 't0' },
    { ...t2, id: 'x2', parentId: 'x1' },
    { ...t3, id: 'x3', parentId: 'x2' },
  ]);
  const shifted = extractTargetDelta({ source, target: shiftedTarget, ref });
  assert.equal(shifted.ok, true);
  if (shifted.ok) {
    assert.equal(shifted.anchorMode, 'ref-head-scan');
    assert.equal(shifted.deltaEvents.length, 1);
  }

  // 旧版 registry 无 targetIrEvents，走 fingerprint-fallback
  const legacyRef = baseRef({ targetIrEvents: undefined, targetIrHead: undefined, targetIrHeadHash: undefined });
  const legacy = extractTargetDelta({ source, target: targetGrown, ref: legacyRef });
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(legacy.anchorMode, 'fingerprint-fallback');
    assert.equal(legacy.deltaEvents.length, 3);
  }

  // 目标端找不到锚点 -> unanchored
  const unrelatedTarget = makeSession('codex', 'tgt-1', [
    { kind: 'message', id: 'u1', parentId: null, at: '2026-01-01T00:00:00.000Z', role: 'user', parts: [{ type: 'text', text: 'other' }] },
  ]);
  assert.equal(planMergeBack({ ref, source, target: unrelatedTarget, sourceWritable: true }).kind, 'unanchored');

  // 源与目标都增长 -> both-changed
  const sourceGrown = makeSession('claude-code', 'src-1', [
    s1,
    s2,
    { kind: 'message', id: 's3', parentId: 's2', at: '2026-01-01T00:02:00.000Z', role: 'user', parts: [{ type: 'text', text: 'local' }] },
  ]);
  const both = planMergeBack({ ref, source: sourceGrown, target: targetGrown, sourceWritable: true });
  assert.equal(both.kind, 'both-changed');
  if (both.kind === 'both-changed') assert.equal(both.sourceDelta, 1);
});

test('merge: buildDeltaAndMergedBundles 归一工具、不撞 id、可选 fork 边界且 validateIrBundle 通过', () => {
  const sourceBundle: IrBundle = {
    irVersion: IR_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    root: makeSession('claude-code', 'src-1', [s1, s2]),
    children: [],
  };
  const built = buildDeltaAndMergedBundles({
    sourceBundle,
    targetAgent: 'codex',
    targetId: 'tgt-1',
    deltaEvents: [t3, t4, t5],
    normalizeTools: true,
    includeDivergedBoundary: true,
  });

  assert.equal(validateIrBundle(built.deltaBundle).length, 0);
  assert.equal(validateIrBundle(built.mergedBundle).length, 0);
  assert.equal(built.deltaBundle.root.events[0]!.kind, 'boundary');
  const toolEvent = built.deltaBundle.root.events.find((e) => e.kind === 'tool_call');
  assert.equal(toolEvent?.kind === 'tool_call' ? toolEvent.name : undefined, 'Bash');
  assert.ok(built.losses.some((l) => l.code === 'claude.tool-normalized' && l.count === 1));
  assert.equal(built.mergedBundle.root.events.length, 6);
  assert.equal(built.mergedBundle.root.events[2]!.parentId, 's2');

  const raw = buildDeltaAndMergedBundles({
    sourceBundle,
    targetAgent: 'codex',
    targetId: 'tgt-1',
    deltaEvents: [t3],
    normalizeTools: false,
  });
  const rawTool = raw.deltaBundle.root.events.find((e) => e.kind === 'tool_call');
  assert.equal(rawTool?.kind === 'tool_call' ? rawTool.name : undefined, 'exec_command');
});

test('H-8 merge: 位置 ID 同号但内容哈希不同时绝不误锚定，且重复短消息 "ok" 不丢中间轮次', () => {
  const msg = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string): IrEvent => ({
    kind: 'message',
    id,
    parentId,
    at: '2026-01-01T00:00:00.000Z',
    role,
    parts: [{ type: 'text', text }],
  });

  // 1. 位置 ID 同号（:e000002）但内容被压缩改写 -> 必须报 unanchored 而非静默误锚定
  const src1 = msg('src:e000001', null, 'user', 'start');
  const src2 = msg('src:e000002', 'src:e000001', 'assistant', 'original answer');
  const source = makeSession('claude-code', 'src-pos', [src1, src2]);
  const rewrittenTarget = makeSession('claude-code', 'tgt-pos', [
    msg('tgt:e000001', null, 'user', 'compacted summary'),
    msg('tgt:e000002', 'tgt:e000001', 'assistant', 'completely different text'),
    msg('tgt:e000003', 'tgt:e000002', 'user', 'follow-up'),
  ]);
  const posRef = baseRef({
    sourceEvents: 2,
    sourceHead: 'src:e000002',
    sourceHeadHash: eventFingerprint(src2),
    targetIrEvents: 2,
    targetIrHead: 'tgt:e000002',
    targetIrHeadHash: eventFingerprint(src2),
  });
  const posDecision = planMergeBack({ ref: posRef, source, target: rewrittenTarget, sourceWritable: true });
  assert.equal(posDecision.kind, 'unanchored');

  // 2. 重复短消息 "ok"：即使索引偏移落入 ref-head-scan，自适应 3 事件窗口必须锚定到前一个 "ok"，绝不丢中间 3 条事件
  const u1 = msg('s1', null, 'user', 'init project');
  const a1 = msg('s2', 's1', 'assistant', 'plan ready');
  const u2 = msg('s3', 's2', 'user', 'ok');
  const srcShort = makeSession('claude-code', 'src-ok', [u1, a1, u2]);
  const targetWithRepeatOk = makeSession('codex', 'tgt-ok', [
    { kind: 'message', id: 'm0', parentId: null, at: '2026-01-01T00:00:00.000Z', role: 'user', synthetic: true, parts: [{ type: 'text', text: 'system' }] },
    msg('x1', 'm0', 'user', 'init project'),
    msg('x2', 'x1', 'assistant', 'plan ready'),
    msg('x3', 'x2', 'user', 'ok'),
    msg('x4', 'x3', 'assistant', 'step 1 done'),
    msg('x5', 'x4', 'user', 'please run tests'),
    msg('x6', 'x5', 'assistant', 'tests passed'),
    msg('x7', 'x6', 'user', 'ok'),
    msg('x8', 'x7', 'assistant', 'all set'),
  ]);
  const okRef = baseRef({
    sourceEvents: 3,
    sourceHead: 's3',
    sourceHeadHash: eventFingerprint(u2),
    targetIrEvents: 3,
    targetIrHead: 'old_t3',
    targetIrHeadHash: eventFingerprint(u2),
  });
  const extracted = extractTargetDelta({ source: srcShort, target: targetWithRepeatOk, ref: okRef });
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.equal(extracted.anchorMode, 'ref-head-scan');
    assert.equal(extracted.deltaEvents.length, 5);
    assert.deepEqual(
      extracted.deltaEvents.map((e) => e.id),
      ['x4', 'x5', 'x6', 'x7', 'x8'],
    );
  }

  // 3. 旧版 registry（无 targetIrEvents）走 fingerprint-fallback 同样用自适应窗口避免被后续 "ok" 欺骗
  const legacyOkRef = baseRef({
    sourceEvents: 3,
    sourceHead: 's3',
    targetIrEvents: undefined,
    targetIrHead: undefined,
    targetIrHeadHash: undefined,
  });
  const legacyExtracted = extractTargetDelta({ source: srcShort, target: targetWithRepeatOk, ref: legacyOkRef });
  assert.equal(legacyExtracted.ok, true);
  if (legacyExtracted.ok) {
    assert.equal(legacyExtracted.anchorMode, 'fingerprint-fallback');
    assert.equal(legacyExtracted.deltaEvents.length, 5);
  }

  // 4. 源端位置 ID 未变但 sourceHeadHash 已变 -> planMergeBack 必须判 both-changed 而非 fast-forward
  const srcModified = makeSession('claude-code', 'src-ok', [u1, a1, msg('s3', 's2', 'user', 'changed content')]);
  const validTarget = makeSession('codex', 'tgt-ok', [
    msg('old_t1', null, 'user', 'init project'),
    msg('old_t2', 'old_t1', 'assistant', 'plan ready'),
    msg('old_t3', 'old_t2', 'user', 'ok'),
    msg('old_t4', 'old_t3', 'assistant', 'new turn'),
  ]);
  const bothChanged = planMergeBack({ ref: okRef, source: srcModified, target: validTarget, sourceWritable: true });
  assert.equal(bothChanged.kind, 'both-changed');
});

test('P1-4 merge: 旧版 registry 跨适配器工具归一时固定链尾缩短窗口，绝不回退匹配前轮导致重复追加', () => {
  const msg = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string): IrEvent => ({
    kind: 'message',
    id,
    parentId,
    at: '2026-01-01T00:00:00.000Z',
    role,
    parts: [{ type: 'text', text }],
  });

  // 1. 源端 [提问, Bash, 结果, 回答] vs 目标端 [提问, exec_command, 结果, 回答, 新消息]
  //    3 事件窗口因 Bash != exec_command 失配，缩短到固定链尾的 2 事件窗口 [结果, 回答] 唯一命中，只提取 [新消息]
  const q1 = msg('s1', null, 'user', 'run check');
  const tc: IrEvent = { kind: 'tool_call', id: 's2', parentId: 's1', at: '2026-01-01T00:00:01.000Z', callId: 'c1', name: 'Bash', input: { command: 'ls' } };
  const tr: IrEvent = { kind: 'tool_result', id: 's3', parentId: 's2', at: '2026-01-01T00:00:02.000Z', callId: 'c1', content: [{ type: 'text', text: 'file.ts' }] };
  const a1 = msg('s4', 's3', 'assistant', 'all checked');
  const source = makeSession('claude-code', 'src-norm', [q1, tc, tr, a1]);

  const target = makeSession('codex', 'tgt-norm', [
    { ...q1, id: 't1', parentId: null },
    { kind: 'tool_call', id: 't2', parentId: 't1', at: '2026-01-01T00:00:01.000Z', callId: 'c1', name: 'exec_command', input: { cmd: 'ls' } },
    { ...tr, id: 't3', parentId: 't2' },
    { ...a1, id: 't4', parentId: 't3' },
    msg('t5', 't4', 'user', 'new follow-up'),
  ]);
  const legacyRef = baseRef({
    sourceEvents: 4,
    sourceHead: 's4',
    targetIrEvents: undefined,
    targetIrHead: undefined,
    targetIrHeadHash: undefined,
  });

  const extracted = extractTargetDelta({ source, target, ref: legacyRef });
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.equal(extracted.anchorMode, 'fingerprint-fallback');
    assert.deepEqual(
      extracted.deltaEvents.map((e) => e.id),
      ['t5'],
      '只应提取新消息，绝不能把已同步的 exec_command/结果/回答 重复当成增量',
    );
  }

  // 2. 链尾本身是被归一的工具调用（[提问, Bash] vs [提问, exec_command, 新消息]）：
  //    链尾无法匹配时应直接返回 ok=false，绝不能向前滑窗匹配到 [提问] 而重复追加 exec_command
  const srcToolTail = makeSession('claude-code', 'src-tail-tool', [q1, tc]);
  const tgtToolTail = makeSession('codex', 'tgt-tail-tool', [
    { ...q1, id: 't1', parentId: null },
    { kind: 'tool_call', id: 't2', parentId: 't1', at: '2026-01-01T00:00:01.000Z', callId: 'c1', name: 'exec_command', input: { cmd: 'ls' } },
    msg('t3', 't2', 'assistant', 'after tool'),
  ]);
  const toolTailRef = baseRef({
    sourceEvents: 2,
    sourceHead: 's2',
    targetIrEvents: undefined,
    targetIrHead: undefined,
    targetIrHeadHash: undefined,
  });
  const unanchored = extractTargetDelta({ source: srcToolTail, target: tgtToolTail, ref: toolTailRef });
  assert.equal(unanchored.ok, false);

  // 3. 链尾在目标端出现多处歧义匹配（如 [提问, Bash, "ok"] vs [提问, exec_command, "ok", ..., "ok"]）-> 必须停止合并
  const srcAmbig = makeSession('claude-code', 'src-ambig', [q1, tc, msg('s3', 's2', 'assistant', 'ok')]);
  const tgtAmbig = makeSession('codex', 'tgt-ambig', [
    { ...q1, id: 't1', parentId: null },
    { kind: 'tool_call', id: 't2', parentId: 't1', at: '2026-01-01T00:00:01.000Z', callId: 'c1', name: 'exec_command', input: { cmd: 'ls' } },
    msg('t3', 't2', 'assistant', 'ok'),
    msg('t4', 't3', 'user', 'next'),
    msg('t5', 't4', 'assistant', 'ok'),
  ]);
  const ambigRef = baseRef({
    sourceEvents: 3,
    sourceHead: 's3',
    targetIrEvents: undefined,
    targetIrHead: undefined,
    targetIrHeadHash: undefined,
  });
  const ambig = extractTargetDelta({ source: srcAmbig, target: tgtAmbig, ref: ambigRef });
  assert.equal(ambig.ok, false);
});

test('P2-3: 工具归一化 + 目标端前插事件移位 + 末尾追加时，持久化 targetIrWindowHashes 精确定位同步点并仅回写新增消息', () => {
  const msg = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string): IrEvent => ({
    kind: 'message',
    id,
    parentId,
    at: '2026-12-10T00:00:02.000Z',
    role,
    parts: [{ type: 'text', text }],
  });
  // 源端尾部为 [Bash, tool_result, answer]
  const s1: IrEvent = {
    kind: 'tool_call',
    id: 's1',
    parentId: null,
    at: '2026-12-10T00:00:00.000Z',
    callId: 'call_norm_1',
    name: 'Bash',
    input: { command: 'ls -la' },
  };
  const s2: IrEvent = {
    kind: 'tool_result',
    id: 's2',
    parentId: 's1',
    at: '2026-12-10T00:00:01.000Z',
    callId: 'call_norm_1',
    content: [{ type: 'text', text: 'README.md' }],
  };
  const s3 = msg('s3', 's2', 'assistant', 'done listing');
  const source = makeSession('claude-code', 'src-p23', [s1, s2, s3]);

  // 同步刚完成回读目标时，Bash 已归一化为 exec_command
  const tOrig1: IrEvent = {
    kind: 'tool_call',
    id: 'pos-0',
    parentId: null,
    at: '2026-12-10T00:00:00.000Z',
    callId: 'call_norm_1',
    name: 'exec_command',
    input: { cmd: 'ls -la' },
  };
  const tOrig2: IrEvent = {
    kind: 'tool_result',
    id: 'pos-1',
    parentId: 'pos-0',
    at: '2026-12-10T00:00:01.000Z',
    callId: 'call_norm_1',
    content: [{ type: 'text', text: 'README.md' }],
  };
  const tOrig3 = msg('pos-2', 'pos-1', 'assistant', 'done listing');
  const initialTargetEvents: IrEvent[] = [tOrig1, tOrig2, tOrig3];

  const windowHashes = tailEventFingerprints(initialTargetEvents);
  assert.ok(windowHashes && windowHashes.length === 3);

  const ref = baseRef({
    sourceEvents: 3,
    sourceHead: 's3',
    sourceHeadHash: eventFingerprint(s3),
    targetIrEvents: 3,
    targetIrHead: 'pos-2',
    targetIrHeadHash: eventFingerprint(tOrig3),
    targetIrWindowHashes: windowHashes,
  });

  // 目标端前端插入 2 条新事件导致位置 ID 全部重排，且末尾追加 1 轮新对话
  const prepended1 = msg('pos-0', null, 'user', 'injected context 1');
  const prepended2 = msg('pos-1', 'pos-0', 'assistant', 'injected ack 2');
  const shifted1: IrEvent = { ...tOrig1, id: 'pos-2', parentId: 'pos-1' };
  const shifted2: IrEvent = { ...tOrig2, id: 'pos-3', parentId: 'pos-2' };
  const shifted3 = msg('pos-4', 'pos-3', 'assistant', 'done listing');
  const appendedUser = msg('pos-5', 'pos-4', 'user', 'follow-up question');
  const appendedAssistant = msg('pos-6', 'pos-5', 'assistant', 'follow-up answer');
  const target = makeSession('codex', 'tgt-p23', [
    prepended1,
    prepended2,
    shifted1,
    shifted2,
    shifted3,
    appendedUser,
    appendedAssistant,
  ]);

  const extracted = extractTargetDelta({ source, target, ref });
  assert.equal(extracted.ok, true, '具备 targetIrWindowHashes 时必须定位到同步点而非 unanchored');
  assert.equal(extracted.anchorMode, 'ref-head-scan');
  assert.equal(extracted.deltaEvents.length, 2, '仅应提取末尾新增的两条消息');
  assert.equal(extracted.deltaEvents[0]!.id, 'pos-5');
  assert.equal(extracted.deltaEvents[1]!.id, 'pos-6');
});

