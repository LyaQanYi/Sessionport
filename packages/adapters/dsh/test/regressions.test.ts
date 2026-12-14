import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';

import { IR_VERSION, planSync } from '@sessionport/core';
import type { IrBundle } from '@sessionport/core';

import { dshAdapter } from '../src/adapter.ts';
import { verifyDshSession } from '../src/verify.ts';
import { writeDshSession } from '../src/write.ts';
import { chainEvents, makeTempDir } from './fixtures.ts';

function buildStepsBundle(cwd: string, count: number, unclosedOldCall = false): IrBundle {
  const partials: Parameters<typeof chainEvents>[0] = [];
  for (let step = 0; step < count; step += 1) {
    partials.push({ kind: 'message', role: 'user', parts: [{ type: 'text', text: 'user step ' + step + ' ' + 'u'.repeat(120) }] });
    partials.push({ kind: 'reasoning', reasoning: { kind: 'plain', text: 'thinking ' + step } });
    partials.push({ kind: 'tool_call', callId: 'call_' + step, name: 'bash', input: { command: 'echo ' + 'a'.repeat(300) } });
    if (!(unclosedOldCall && step === 0)) {
      partials.push({ kind: 'tool_result', callId: 'call_' + step, content: [{ type: 'text', text: 'result ' + step }] });
    }
    partials.push({ kind: 'message', role: 'assistant', parts: [{ type: 'text', text: 'assistant step ' + step + ' ' + 'r'.repeat(120) }] });
  }
  const events = chainEvents(partials);
  return {
    irVersion: IR_VERSION,
    createdAt: new Date().toISOString(),
    root: {
      id: 'dsh-reg:root',
      source: { agent: 'claude-code', nativeSessionId: 'dsh-reg-session', formatVersion: '1' },
      meta: { cwd, title: 'regression test', createdAt: '2026-10-19T06:00:00.000Z', updatedAt: '2026-10-19T06:10:00.000Z' },
      events,
      head: events[events.length - 1]!.id,
      notices: [],
    },
    children: [],
  };
}

test('C-6: dshAdapter.write -> countTarget -> planSync 单位一致，不再误报 diverged', async () => {
  const home = await makeTempDir('c6-sync-');
  try {
    const bundle = buildStepsBundle('/tmp/sessionport-c6/project', 2);
    const outcome = await dshAdapter.write!(bundle, { home, id: 'session-c6000000-0000-4000-8000-000000000001' });
    assert.equal(outcome.unit, 'rows');
    const targetCount = await dshAdapter.countTarget!(outcome, { home });
    assert.equal(targetCount.exists, true);
    assert.equal(targetCount.units, outcome.units);

    const plan = planSync({
      ref: {
        sourceKey: 'claude-code:' + bundle.root.source.nativeSessionId,
        sourceAgent: 'claude-code',
        target: 'dsh',
        targetId: outcome.targetId,
        targetPath: outcome.paths[0]!,
        unit: outcome.unit,
        targetUnits: outcome.units,
        sourceEvents: bundle.root.events.length,
        sourceHead: bundle.root.head,
        updatedAt: new Date().toISOString(),
      },
      source: {
        head: bundle.root.head,
        events: bundle.root.events.length,
      },
      target: {
        exists: targetCount.exists,
        units: targetCount.units,
      },
    });
    assert.equal(plan.kind, 'up-to-date');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('H-13: slim 模式丢弃旧未闭合 tool_call 时不生成孤儿 tool/result、不误标 finish=tool-calls，且透传 keepRecentSteps/maxToolCallChars', async () => {
  const home = await makeTempDir('h13-slim-');
  try {
    const bundle = buildStepsBundle('/tmp/sessionport-h13/project', 8, true);
    const report = await writeDshSession(bundle, {
      home,
      id: 'session-h1300000-0000-4000-8000-000000000001',
      slim: true,
      keepRecentSteps: 2,
      keepRecentReasoning: 0,
      maxToolCallChars: 20,
    });

    // written.reasoning 应为实际写出的数量（0），而不是丢弃前的 8
    assert.equal(report.written.reasoning, 0);

    // 仅保留最近 2 个 step 的 tool/call，且没有孤儿 tool/result
    const emittedCalls = report.rows.filter((row) => row.type === 'tool/call');
    const emittedResults = report.rows.filter((row) => row.type === 'tool/result');
    assert.equal(emittedCalls.length, 2);
    assert.equal(emittedResults.length, 2);
    assert.equal(emittedResults.some((row) => (row.data as { message?: { toolCallId?: string } }).message?.toolCallId === 'call_0'), false);

    // maxToolCallChars: 20 生效（参数被截断）
    const firstKeptArgs = String((emittedCalls[0]!.data as { arguments?: string }).arguments ?? '');
    assert.ok(firstKeptArgs.includes('sessionport slim: truncated'), 'expected maxToolCallChars=20 to truncate arguments');

    // 旧 step 的 assistant/message 应标 finish.kind === 'stop'，不能标 'tool-calls'
    const firstAssistant = report.rows.find((row) => row.type === 'assistant/message')!;
    const stream = (firstAssistant.data as { stream?: Array<{ chunk?: { type?: string; reason?: { kind?: string } } }> }).stream ?? [];
    const finish = stream.find((item) => item.chunk?.type === 'finish');
    assert.equal(finish?.chunk?.reason?.kind, 'stop');

    const verify = await verifyDshSession({ home, sessionId: report.sessionId });
    assert.equal(verify.ok, true, 'verifyDshSession failed: ' + JSON.stringify(verify.checks.filter((c) => !c.ok)));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Low-5: compact 抽取式摘要完全确定性（无 Math.random 抖动）', async () => {
  const home = await makeTempDir('low5-det-');
  try {
    const bundle = buildStepsBundle('/tmp/sessionport-low5/project', 30);
    const run1 = await writeDshSession(bundle, { home, dryRun: true, compact: true, compactKeepRecentSteps: 2 });
    const run2 = await writeDshSession(bundle, { home, dryRun: true, compact: true, compactKeepRecentSteps: 2 });
    const s1 = run1.rows.find((row) => row.type === 'compaction/summary')!;
    const s2 = run2.rows.find((row) => row.type === 'compaction/summary')!;
    assert.deepEqual(s1.data.summary, s2.data.summary);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('C-1: summaryEngine 拒绝非法值，且 dryRun 不执行外部引擎', async () => {
  const home = await makeTempDir('c1-engine-');
  try {
    const bundle = buildStepsBundle('/tmp/sessionport-c1/project', 4);
    await assert.rejects(
      () =>
        writeDshSession(bundle, {
          home,
          dryRun: true,
          compact: true,
          compactKeepRecentSteps: 1,
          summaryEngine: 'sh -c evil' as unknown as 'claude',
        }),
      /不支持的 summaryEngine/,
    );

    const dry = await writeDshSession(bundle, {
      home,
      dryRun: true,
      compact: true,
      compactKeepRecentSteps: 1,
      summaryEngine: 'claude',
    });
    assert.ok(dry.rows.some((row) => row.type === 'compaction/summary'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
