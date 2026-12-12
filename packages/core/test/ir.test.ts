import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  IR_VERSION,
  LossCollector,
  bundleEventCount,
  contentToText,
  eventKindCounts,
  validateIrBundle,
} from '../src/index.ts';
import type { AdapterWriteOptions, IrBundle, IrEvent, IrEventDraft } from '../src/index.ts';

function bundleWith(events: IrEvent[]): IrBundle {
  return {
    irVersion: IR_VERSION,
    createdAt: new Date(0).toISOString(),
    root: {
      id: 'ir_test',
      source: { agent: 'kimi-code' },
      meta: { cwd: '/tmp/x' },
      events,
      head: events.length > 0 ? events[events.length - 1]!.id : null,
      notices: [],
    },
    children: [],
  };
}

function chain(events: IrEventDraft[]): IrEvent[] {
  return events.map((e, i) => ({ ...e, parentId: i === 0 ? null : events[i - 1]!.id })) as IrEvent[];
}

test('空会话是合法的', () => {
  const errors = validateIrBundle(bundleWith([]));
  assert.deepEqual(errors, []);
});

test('链断裂会被校验出来', () => {
  const events = chain([
    { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    { kind: 'message', id: 'e2', at: '2026-01-01T00:00:01Z', role: 'assistant', parts: [{ type: 'text', text: 'hey' }] },
  ] as IrEventDraft[]);
  const bundle = bundleWith(events);
  assert.deepEqual(validateIrBundle(bundle), []);
  events[1]!.parentId = 'nope';
  const errors = validateIrBundle(bundle);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /parentId/);
});

test('head 与链尾不一致会被校验出来', () => {
  const events = chain([
    { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
  ] as IrEventDraft[]);
  const bundle = bundleWith(events);
  bundle.root.head = 'e1';
  assert.deepEqual(validateIrBundle(bundle), []);
  bundle.root.head = 'e2';
  assert.equal(validateIrBundle(bundle).length, 1);
});

test('事件统计与内容抽取', () => {
  const events = chain([
    { kind: 'message', id: 'e1', at: '2026-01-01T00:00:00Z', role: 'user', parts: [{ type: 'text', text: 'a' }] },
    { kind: 'tool_call', id: 'e2', at: '2026-01-01T00:00:01Z', callId: 'c1', name: 'Bash', input: {} },
    { kind: 'tool_result', id: 'e3', at: '2026-01-01T00:00:02Z', callId: 'c1', content: [{ type: 'text', text: 'out' }] },
    { kind: 'reasoning', id: 'e4', at: '2026-01-01T00:00:03Z', reasoning: { kind: 'plain', text: 'think' } },
  ] as IrEventDraft[]);
  const bundle = bundleWith(events);
  assert.equal(bundleEventCount(bundle), 4);
  assert.deepEqual(eventKindCounts(bundle.root), { message: 1, tool_call: 1, tool_result: 1, reasoning: 1 });
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'json', value: { b: 1 } }]), 'a\n{"b":1}');
});

test('M-2 validateIrBundle: 校验 children/source/meta/kind，且遇到 null/非对象事件不抛 TypeError', () => {
  // 缺少 children
  const missingChildren = { ...bundleWith([]), children: undefined };
  assert.ok(validateIrBundle(missingChildren).some((e) => e.includes('children')));

  // 缺少 source / meta
  const badRoot = bundleWith([]);
  const missingSourceMeta = {
    ...badRoot,
    root: { ...badRoot.root, source: undefined, meta: null },
  };
  const smErrors = validateIrBundle(missingSourceMeta);
  assert.ok(smErrors.some((e) => e.includes('root.source.agent')));
  assert.ok(smErrors.some((e) => e.includes('root.meta')));

  // events 含 null / 原始值 / 非法 kind 不应抛 TypeError
  const malformedEvents = {
    ...bundleWith([]),
    root: {
      ...bundleWith([]).root,
      events: [null, 'bad', { id: 'e1', parentId: null, kind: 'bogus_kind', at: '2026-01-01T00:00:00Z' }],
      head: 'e1',
    },
  };
  const evErrors = validateIrBundle(malformedEvents);
  assert.ok(evErrors.some((e) => e.includes('root.events[0]')));
  assert.ok(evErrors.some((e) => e.includes('root.events[1]')));
  assert.ok(evErrors.some((e) => e.includes('root.events[2].kind')));

  // children 内含 null 或缺 session
  const badChild = { ...bundleWith([]), children: [null, { parentSessionId: 'ir_test' }] };
  const childErrors = validateIrBundle(badChild);
  assert.ok(childErrors.some((e) => e.includes('children[0]')));
  assert.ok(childErrors.some((e) => e.includes('children[1].session')));
});

test('M-5 LossCollector 与 AdapterWriteOptions: 同键严重度升级且 entries_() 返回浅拷贝', () => {
  const losses = new LossCollector();
  losses.add('x.dup', 'same msg', { severity: 'info', count: 1 });
  losses.add('x.dup', 'same msg', { severity: 'warning', count: 2 });
  assert.equal(losses.entries_()[0]!.severity, 'warning');
  assert.equal(losses.entries_()[0]!.count, 3);

  // 升级到 error 后，再追加 info 不降级
  losses.add('x.dup', 'same msg', { severity: 'error', count: 1 });
  losses.add('x.dup', 'same msg', { severity: 'info', count: 1 });
  assert.equal(losses.entries_()[0]!.severity, 'error');
  assert.equal(losses.entries_()[0]!.count, 5);

  losses.add('a.info', 'info msg', { severity: 'info' });
  losses.add('b.warn', 'warn msg', { severity: 'warning' });
  const sorted = losses.sorted();
  assert.deepEqual(
    sorted.map((e) => e.severity),
    ['error', 'warning', 'info'],
  );

  // 外部篡改 entries_() 返回值不应污染内部状态
  const snapshot = losses.entries_();
  snapshot[0]!.count = 999;
  snapshot.push({ code: 'injected', message: 'bad', count: 1, severity: 'error' });
  assert.equal(losses.entries_().length, 3);
  assert.equal(losses.entries_()[0]!.count, 5);

  const typedOpts: AdapterWriteOptions = {
    summaryEngine: 'claude',
    createConversation: true,
    customExtra: 42,
  };
  assert.equal(typedOpts.summaryEngine, 'claude');
  assert.equal(typedOpts.createConversation, true);
});
