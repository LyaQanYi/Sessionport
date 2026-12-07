import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ALL_AGENTS,
  filterSessionsByEnabled,
  filterWritableTargets,
  HOME_TO_AGENT,
  resolveEnabledAgents,
} from '../src/renderer/src/preferences.ts';

test('resolveEnabledAgents：未自定义时仅显示已检测到的 harness，新加入但未安装的不出现', () => {
  assert.ok(ALL_AGENTS.includes('step-code'));
  assert.equal(HOME_TO_AGENT.stepCode, 'step-code');
  assert.ok(ALL_AGENTS.includes('devin'));
  assert.equal(HOME_TO_AGENT.devin, 'devin');
  assert.ok(ALL_AGENTS.includes('qoder-cn'));
  assert.equal(HOME_TO_AGENT.qoderCn, 'qoder-cn');

  const enabled = resolveEnabledAgents(['codex', 'claude-code'], null);
  assert.deepEqual(enabled, ['claude-code', 'codex']);
  assert.equal(enabled.includes('step-code'), false);

  const customized = resolveEnabledAgents(['codex', 'claude-code', 'step-code'], ['step-code']);
  assert.deepEqual(customized, ['step-code']);

  const allOff = resolveEnabledAgents(['codex', 'claude-code'], []);
  assert.deepEqual(allOff, []);
});

test('filterSessionsByEnabled：ready 时严格按已启用列表过滤（全禁用返回空数组）', () => {
  const rows = [
    { agent: 'claude-code', id: '1' },
    { agent: 'codex', id: '2' },
    { agent: 'step-code', id: '3' },
  ];

  // 尚未探测完前先展示已加载行
  assert.deepEqual(
    filterSessionsByEnabled(rows, [], false).map((r) => r.id),
    ['1', '2', '3'],
  );

  // 探测完成或用户自定义后，严格隐藏未启用 harness
  assert.deepEqual(
    filterSessionsByEnabled(rows, ['codex'], true).map((r) => r.id),
    ['2'],
  );
  assert.deepEqual(filterSessionsByEnabled(rows, [], true), []);
});

test('filterWritableTargets：全禁用时返回空；仅启用只读端时回退到全部可写目标', () => {
  const writable = ['claude-code', 'codex', 'step-code'] as const;

  assert.deepEqual(filterWritableTargets(writable, [], false), ['claude-code', 'codex', 'step-code']);
  assert.deepEqual(filterWritableTargets(writable, [], true), []);
  assert.deepEqual(filterWritableTargets(writable, ['codex', 'step-code'], true), ['codex', 'step-code']);
  assert.deepEqual(filterWritableTargets(writable, ['kimi-code'], true), ['claude-code', 'codex', 'step-code']);
});
