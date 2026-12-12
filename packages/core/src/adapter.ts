import type { AgentId, IrBundle } from './ir.ts';
import type { LossEntry } from './loss.ts';

export interface AdapterWriteOptions {
  /** 受控的摘要引擎枚举（由桌面端 IPC 或适配器安全透传，不接受任意 shell 字符串） */
  summaryEngine?: 'claude' | 'codex';
  /** 显式 opt-in 开关（例如 Antigravity 创建实时对话） */
  createConversation?: boolean;
  [key: string]: unknown;
}

export interface AdapterWriteOutcome {
  target: AgentId;
  targetId: string;
  paths: string[];
  unit: 'rows' | 'events';
  units: number;
  report: {
    written?: {
      events: number;
      messages: number;
      toolCalls: number;
      toolResults: number;
      reasoning: number;
    };
    losses?: LossEntry[];
    [k: string]: unknown;
  };
}

export interface AgentAdapter {
  readonly id: AgentId;
  readonly displayName: string;
  readonly sourcePrefixes: readonly string[];
  /** 是否支持就地重写/合回已有会话（默认 true；降级建新会话类目标如 antigravity 设为 false） */
  readonly supportsInPlaceRewrite?: boolean;
  read?(input: string): Promise<IrBundle>;
  write?(bundle: IrBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome>;
  /** 对已有原生会话文件执行无损尾部追加（仅追加新增 delta 行，保留既有字节与特定元数据） */
  appendDelta?(
    targetPath: string,
    deltaBundle: IrBundle,
    opts: AdapterWriteOptions,
  ): Promise<AdapterWriteOutcome>;
  countTarget?(outcome: AdapterWriteOutcome, opts: AdapterWriteOptions): Promise<{ exists: boolean; units: number }>;
}
