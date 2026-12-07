import { useCallback, useMemo, useState } from 'react';

const KEY = 'sessionport.enabledAgents';

/** 本机数据目录 key → agent id */
export const HOME_TO_AGENT: Record<string, string> = {
  kimi: 'kimi-code',
  claude: 'claude-code',
  claudeDesktop: 'claude-desktop',
  commandCode: 'command-code',
  dsh: 'dsh',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor',
  qoder: 'qoder',
  qoderCn: 'qoder-cn',
  workbuddy: 'workbuddy',
  antigravity: 'antigravity',
  stepCode: 'step-code',
  devin: 'devin',
};

/** agent id → 本机数据目录 key */
export const AGENT_TO_HOME: Record<string, string> = Object.fromEntries(
  Object.entries(HOME_TO_AGENT).map(([homeKey, agent]) => [agent, homeKey]),
);

export const ALL_AGENTS = ['claude-code', 'claude-desktop', 'codex', 'command-code', 'dsh', 'opencode', 'kimi-code', 'cursor', 'qoder', 'qoder-cn', 'workbuddy', 'antigravity', 'step-code', 'devin'];

export function resolveEnabledAgents(detected: readonly string[], stored: readonly string[] | null): string[] {
  const base = stored ?? detected;
  // 保持稳定顺序：按 ALL_AGENTS 的顺序输出
  return ALL_AGENTS.filter((agent) => base.includes(agent));
}

export function filterSessionsByEnabled<T extends { agent: string }>(
  sessions: readonly T[],
  enabledAgents: readonly string[],
  ready: boolean,
): T[] {
  if (!ready) return [...sessions];
  return sessions.filter((row) => enabledAgents.includes(row.agent));
}

export function filterWritableTargets<T extends string>(
  writableAll: readonly T[],
  enabledAgents: readonly string[],
  ready: boolean,
): T[] {
  if (!ready) return [...writableAll];
  if (enabledAgents.length === 0) return [];
  const filtered = writableAll.filter((agent) => enabledAgents.includes(agent));
  // 仅启用了只读 harness 时，仍允许用户选择可写目标进行迁出
  return filtered.length > 0 ? filtered : [...writableAll];
}

function readStored(): string[] | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((value): value is string => typeof value === 'string' && ALL_AGENTS.includes(value));
  } catch {
    return null;
  }
}

export interface AgentPreferences {
  /** 当前用于侧栏/会话/迁移的 agent 列表 */
  enabled: string[];
  /** 本机检测到数据目录的 agent */
  detected: string[];
  /** 用户是否自定义过（false 表示跟随检测） */
  customized: boolean;
  toggle: (agent: string) => void;
  setAll: (agents: string[]) => void;
  resetToDetected: () => void;
}

export function useAgentPreferences(detected: string[]): AgentPreferences {
  const [stored, setStored] = useState<string[] | null>(readStored);

  const enabled = useMemo(() => resolveEnabledAgents(detected, stored), [stored, detected]);

  const save = useCallback((next: string[] | null) => {
    setStored(next);
    try {
      if (next === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // localStorage 不可用时仅内存生效
    }
  }, []);

  const toggle = useCallback(
    (agent: string) => {
      const current = stored ?? detected;
      const next = current.includes(agent) ? current.filter((item) => item !== agent) : [...current, agent];
      save(next);
    },
    [stored, detected, save],
  );

  return {
    enabled,
    detected,
    customized: stored !== null,
    toggle,
    setAll: (agents: string[]) => save(agents),
    resetToDetected: () => save(null),
  };
}
