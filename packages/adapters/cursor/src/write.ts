/**
 * 写：IR → Cursor 新 composer（app 会话列表可见、可继续对话）。
 *
 * 只新增 key，不做任何 update/delete：
 *   composerHeaders 一行（pk=composerId）
 *   cursorDiskKV['composerData:<composerId>']
 *   cursorDiskKV['bubbleId:<composerId>:<bubbleId>'] × N
 *
 * 安全约束：
 * - 单事务（BEGIN IMMEDIATE / COMMIT）、WAL、busy_timeout=5s
 * - 写入前把计划 key 的现值备份到 <backupDir>/cursor-write-backup-*.json（有则备份）
 * - 目标 key 已存在 → 直接拒绝（不覆盖任何旧会话）
 * - 默认 Cursor 用户库路径写入必须显式 confirmReal: true（先 dryRun 看计划）
 *
 * 字段形状来自 app 未压缩 JS（Cursor 3.25.9 workbench.glass.main.js）：
 * createEmptyComposer、getComposerHeaderData(_Ce)、createComposerMessageHeaderData(_R)、
 * createComposerMessageHeaderGroupingData(Lts)；当前 composerData._v=18 / bubble._v=3。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { LossCollector, assertSafePathSegment, sessionportHome, writeFileAtomic } from '@sessionport/core';
import type {
  AgentId,
  ExportCaps,
  IrBundle,
  IrContent,
  IrEvent,
  IrSession,
  LossEntry,
  WriteReport,
} from '@sessionport/core';

import {
  cursorGlobalDbPath,
  defaultCursorUserDataDir,
  resolveCursorPaths,
  resolveWorkspaceId,
  workspaceIdentifierFor,
} from './paths.ts';
import type { CursorPaths, CursorWorkspaceIdentifier } from './paths.ts';
import {
  BUBBLE_KEY_PREFIX,
  BUBBLE_TYPE_AI,
  BUBBLE_TYPE_HUMAN,
  BUBBLE_VERSION,
  CAPABILITY_THINKING,
  COMPOSER_VERSION,
  CURSOR_AGENT,
  HEADER_TABLE,
  UNIFIED_MODE_AGENT,
  bubbleKey,
  closeCursorDb,
  composerDataKey,
  emptyComposerContext,
  ensureCursorSchema,
  isRecord,
  newUuid,
  openCursorDb,
  plainTextToRichTextDoc,
  randomBase64,
  readComposerDataObject,
  readDiskKvValue,
  readHeaderRow,
  readHeaderRows,
  tableExists,
  tryParseJson,
} from './wire.ts';
import type {
  CursorBubble,
  CursorComposerData,
  CursorConversationHeaderEntry,
  CursorHeaderRow,
  CursorHeaderValue,
  CursorModelConfig,
  CursorToolFormerData,
} from './wire.ts';
import { isCursorPrecomputedDiff } from './diff.ts';
import { CAPABILITY_TOOL_FORMER, CURSOR_TOOL, buildCursorToolFormerData } from './toolformer.ts';

export const CURSOR_CAPS: ExportCaps = {
  agent: 'cursor' as unknown as AgentId,
  reasoning: 'plain',
  // tool_result 内联在同一个气泡的 toolFormerData.result 里（Cursor 原生形态）
  toolResults: 'inline',
  branching: false,
  subagents: false,
  modelPinned: false,
};

export interface WriteCursorOptions {
  /** Cursor 用户数据根目录；默认 $SESSIONPORT_CURSOR_HOME 或平台默认 */
  home?: string;
  /** 直接指定 state.vscdb（优先于 home 推导） */
  dbPath?: string;
  /** 只算不写，返回计划（不产生任何文件） */
  dryRun?: boolean;
  /** 目标 workspaceStorage id；默认按 cwd 复用/推导 */
  workspaceId?: string;
  /** 目标 composerId（默认随机 uuid） */
  composerId?: string;
  /** 覆盖目标 cwd（默认 IR meta.cwd） */
  cwd?: string;
  /** 目标模型 id；默认沿用库里最近一个 composer 的 modelConfig */
  model?: string;
  title?: string;
  /** 备份目录；默认 <process.cwd()>/.tmp */
  backupDir?: string;
  /** 写入真实 Cursor 用户库时必须显式置 true */
  confirmReal?: boolean;
  /** 保留源端 synthetic 用户消息（默认丢弃） */
  keepSynthetic?: boolean;
  /**
   * 保留源端会话的 lastUpdatedAt/recency（默认 false：用写入时刻，让导入会话排在列表顶部；
   * 气泡自己的 createdAt 仍保留源时间）
   */
  preserveUpdatedAt?: boolean;
  /** 关闭 key 冲突检查（仅供测试/极端场景，正常不要用） */
  allowOverwrite?: boolean;
  /** 是否在未命中内置别名时回退到 core 工具归一（默认 true；--raw-tools 可关闭） */
  normalizeTools?: boolean;
}

export interface WriteCursorRow {
  kind: 'header' | 'composerData' | 'bubble';
  key: string;
  bytes: number;
}

export interface WriteCursorResult extends WriteReport {
  composerId: string;
  dbPath: string;
  dryRun: boolean;
  title: string;
  cwd: string;
  workspaceId: string;
  rows: WriteCursorRow[];
  backupPath?: string;
  header: CursorHeaderValue;
  composerData: Record<string, unknown>;
}

interface BubbleSpec {
  bubbleId: string;
  type: number;
  atIso: string;
  atMs: number;
  text?: string;
  thinking?: string;
  /** 工具气泡：toolFormerData 已经编码好 */
  tool?: CursorToolFormerData;
  /** 工具结果的时刻；工具气泡的 completedAtMs 用它 */
  completedAtMs?: number;
}

function isoOf(at: string): string {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

function msOf(at: string): number {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : Date.now();
}

function textOfContent(content: IrContent[]): string {
  return content
    .map((block) => {
      switch (block.type) {
        case 'text':
        case 'diff':
        case 'terminal':
          return block.text;
        case 'image':
          return '[image: ' + block.ref + ']';
        case 'json':
          return JSON.stringify(block.value);
        default:
          return '';
      }
    })
    .join('\n');
}

function firstUserText(session: IrSession): string | undefined {
  for (const event of session.events) {
    if (event.kind !== 'message' || event.role !== 'user' || event.synthetic === true) continue;
    const text = event.parts
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

function isRealCursorDb(dbPath: string): boolean {
  const real = cursorGlobalDbPath(defaultCursorUserDataDir());
  return resolve(dbPath) === resolve(real);
}

function pickModelConfig(db: ReturnType<typeof openCursorDb> | undefined, model: string | undefined): CursorModelConfig {
  if (model !== undefined && model.length > 0) {
    return { modelName: model, maxMode: false, selectedModels: [{ modelId: model, parameters: [] }] };
  }
  if (db !== undefined) {
    try {
      for (const row of readHeaderRows(db, { includeSubagents: true, limit: 20 })) {
        const data = readComposerDataObject(db, row.composerId);
        const candidate = data?.modelConfig;
        if (candidate !== undefined && typeof candidate.modelName === 'string' && candidate.modelName.length > 0) {
          return candidate;
        }
      }
    } catch {
      // 读不到就用默认
    }
  }
  return { modelName: 'default', maxMode: false };
}

// ---------------------------------------------------------------------------
// JSON 结构构造（与 app 的 createEmptyComposer / _Ce / _R / Lts 对齐）
// ---------------------------------------------------------------------------

export interface BuildComposerInput {
  composerId: string;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  workspaceIdentifier: CursorWorkspaceIdentifier;
  modelConfig: CursorModelConfig;
  conversationHeaders: CursorConversationHeaderEntry[];
  subtitle?: string;
}

/** composerData 主体（最小但完整的可加载形态） */
export function buildCursorComposerData(input: BuildComposerInput): Record<string, unknown> {
  const data: Record<string, unknown> = {
    _v: COMPOSER_VERSION,
    composerId: input.composerId,
    richText: '',
    hasLoaded: true,
    text: '',
    fullConversationHeadersOnly: input.conversationHeaders,
    conversationMap: {},
    status: 'completed',
    context: emptyComposerContext(),
    generatingBubbleIds: [],
    codeBlockData: {},
    originalFileStates: {},
    newlyCreatedFiles: [],
    newlyCreatedFolders: [],
    lastUpdatedAt: input.updatedAtMs,
    conversationCheckpointLastUpdatedAt: input.updatedAtMs,
    createdAt: input.createdAtMs,
    hasChangedContext: false,
    capabilities: [],
    name: input.title,
    isFileListExpanded: false,
    canvasPillCollapsed: false,
    browserChipManuallyDisabled: false,
    browserChipManuallyEnabled: false,
    unifiedMode: 'agent',
    activeCustomMode: null,
    committedCustomMode: null,
    pendingExitedCustomMode: null,
    forceMode: 'edit',
    usageData: {},
    allAttachedFileCodeChunksUris: [],
    modelConfig: input.modelConfig,
    subComposerIds: [],
    subagentComposerIds: [],
    capabilityContexts: [],
    todos: [],
    isQueueExpanded: true,
    hasUnreadMessages: false,
    gitHubPromptDismissed: false,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    addedFiles: 0,
    removedFiles: 0,
    isDraft: false,
    isCreatingWorktree: false,
    isApplyingWorktree: false,
    isUndoingWorktree: false,
    applied: false,
    pendingCreateWorktree: false,
    worktreeStartedReadOnly: false,
    isBestOfNSubcomposer: false,
    isBestOfNParent: false,
    isSpec: false,
    isProject: false,
    isSpecSubagentDone: false,
    isContinuationInProgress: false,
    stopHookLoopCount: 0,
    trackedGitRepos: [],
    isNAL: true,
    planModeSuggestionUsed: false,
    debugModeSuggestionUsed: false,
    conversationState: '~',
    queueItems: [],
    blobEncryptionKey: randomBase64(32),
    speculativeSummarizationEncryptionKey: randomBase64(32),
    latestChatGenerationUUID: newUuid(),
    isAgentic: true,
    filesChangedCount: 0,
    workspaceIdentifier: input.workspaceIdentifier,
  };
  if (input.subtitle !== undefined && input.subtitle.length > 0) data.subtitle = input.subtitle;
  return data;
}

/** composerHeaders.value：app 里 _Ce(composerData) 的等价物（undefined 字段会被 JSON.stringify 丢弃） */
export function buildCursorHeaderValue(data: Record<string, unknown>): CursorHeaderValue {
  const workspaceIdentifier = data.workspaceIdentifier as CursorWorkspaceIdentifier | undefined;
  const createdAt = typeof data.createdAt === 'number' ? data.createdAt : undefined;
  // app 的 _Ce() 同时写 agentLocation / agentLocationHistory；Agents 窗口按它们做本地项目分组，
  // 缺了虽然还能被 LocalAgentStorage 扫到，但列表里的环境归属会退化。
  const agentLocation =
    workspaceIdentifier !== undefined
      ? {
          type: 'local',
          environment: {
            id: workspaceIdentifier.id,
            ...(workspaceIdentifier.uri !== undefined ? { uri: workspaceIdentifier.uri } : {}),
          },
          status: 'active',
        }
      : undefined;
  return {
    type: 'head',
    composerId: String(data.composerId ?? ''),
    name: typeof data.name === 'string' ? data.name : undefined,
    lastUpdatedAt: typeof data.lastUpdatedAt === 'number' ? data.lastUpdatedAt : undefined,
    unfinishedRunAt: undefined,
    conversationCheckpointLastUpdatedAt:
      typeof data.conversationCheckpointLastUpdatedAt === 'number' ? data.conversationCheckpointLastUpdatedAt : undefined,
    createdAt,
    unifiedMode: 'agent',
    forceMode: 'edit',
    hasUnreadMessages: data.hasUnreadMessages === true,
    lastReadAtMs: undefined,
    contextUsagePercent: undefined,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    filesChangedCount: 0,
    subtitle: typeof data.subtitle === 'string' ? data.subtitle : undefined,
    hasBlockingPendingActions: false,
    hasPendingPlan: false,
    isArchived: undefined,
    isDraft: false,
    isWorktree: false,
    worktreeStartedReadOnly: false,
    isSpec: false,
    isProject: false,
    numSubComposers: 0,
    isBestOfNSubcomposer: false,
    isEphemeral: undefined,
    trackedGitRepos: [],
    referencedPlans: [],
    workspaceIdentifier,
    ...(agentLocation !== undefined
      ? {
          agentLocation,
          agentLocationHistory: [
            {
              id: newUuid(),
              timestamp: createdAt ?? Date.now(),
              destination: { type: 'local' },
              location: agentLocation,
              reason: 'created',
            },
          ],
        }
      : {}),
  };
}

/** app 里 I9a() 的 short plain text 判定：≤100 字符、≤2 行、没有 markdown 块 */
const SHORT_TEXT_MAX_CHARS = 100;
const SHORT_TEXT_MAX_LINES = 2;
const SHORT_TEXT_MARKDOWN = /```|^#{1,6}\s|^\s*[-*]\s|\|.*\|/m;
/** app 里 J_l 的 textPreview 上限 */
const TEXT_PREVIEW_MAX_CHARS = 280;

export function isShortPlainText(text: string): boolean {
  const value = text.trim();
  if (value.length > SHORT_TEXT_MAX_CHARS) return false;
  if (value.split(/\r?\n/).length > SHORT_TEXT_MAX_LINES) return false;
  return !SHORT_TEXT_MARKDOWN.test(value);
}

/**
 * header.grouping.textPreview：app 先取第一行非空文本，拍平 markdown/空白，再截到 280 字符。
 * 真实样本里普通 human / AI 文本 header 都可能带 textPreview（app 加载时 gTf() 会把它清掉）；
 * 它只影响折叠行的预览，不参与 header 与气泡重算的 grouping 比较。
 */
export function textPreview(text: string): string | undefined {
  let line: string | undefined;
  for (const candidate of text.split(/\r?\n/)) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    line = trimmed;
    break;
  }
  if (line === undefined) return undefined;
  const plain = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .replace(/<\/?think>/gi, '')
    .replace(/`{1,3}/g, '')
    .replace(/\*\*|__|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length === 0) return undefined;
  return plain.length <= TEXT_PREVIEW_MAX_CHARS
    ? plain
    : plain.slice(0, TEXT_PREVIEW_MAX_CHARS).trimEnd() + '…';
}

export function userGrouping(text: string): Record<string, unknown> {
  const grouping: Record<string, unknown> = { isRenderable: true, hasText: true };
  if (isShortPlainText(text)) grouping.isShortPlainText = true;
  const preview = textPreview(text);
  if (preview !== undefined) grouping.textPreview = preview;
  grouping.toolDisplayComputed = true;
  return grouping;
}

export function assistantGrouping(text: string): Record<string, unknown> {
  const grouping: Record<string, unknown> = { isRenderable: true, hasText: true };
  if (isShortPlainText(text)) grouping.isShortPlainText = true;
  const preview = textPreview(text);
  if (preview !== undefined) grouping.textPreview = preview;
  grouping.isKeptFinalAiVisibleOutsideWorkedForGroup = true;
  grouping.toolDisplayComputed = true;
  return grouping;
}

export function thinkingGrouping(durationMs: number | undefined): Record<string, unknown> {
  const grouping: Record<string, unknown> = {
    isRenderable: true,
    capabilityType: CAPABILITY_THINKING,
    hasThinking: true,
  };
  if (durationMs !== undefined && durationMs > 0) grouping.thinkingDurationMs = durationMs;
  grouping.toolDisplayComputed = true;
  return grouping;
}

/**
 * toolFormerTool（ClientSideToolV2 枚举）→ header.grouping.toolCallCase。
 * 数值来自 bundle 的 agent.v1.ToolCall oneof；只有本 adapter 会写的工具在表里。
 */
const TOOL_CALL_CASE_BY_TOOL = new Map<number, string>([
  [CURSOR_TOOL.RUN_TERMINAL_COMMAND_V2, 'shellToolCall'],
  [CURSOR_TOOL.READ_FILE_V2, 'readToolCall'],
  [CURSOR_TOOL.EDIT_FILE_V2, 'editToolCall'],
  [CURSOR_TOOL.RIPGREP_RAW_SEARCH, 'grepToolCall'],
  [CURSOR_TOOL.GLOB_FILE_SEARCH, 'globToolCall'],
  [CURSOR_TOOL.LIST_DIR_V2, 'lsToolCall'],
  [CURSOR_TOOL.DELETE_FILE, 'deleteToolCall'],
  [CURSOR_TOOL.TODO_WRITE, 'updateTodosToolCall'],
]);

export function cursorToolCallCase(tool: number): string | undefined {
  return TOOL_CALL_CASE_BY_TOOL.get(tool);
}

/** app 里 GTm 集合：这些工具的调用会折叠进 worked-for 分组 */
const GROUPABLE_TOOLS = new Set<number>([
  CURSOR_TOOL.WEB_SEARCH,
  CURSOR_TOOL.WEB_FETCH,
  CURSOR_TOOL.LIST_DIR,
  CURSOR_TOOL.LIST_DIR_V2,
  CURSOR_TOOL.RIPGREP_SEARCH,
  CURSOR_TOOL.RIPGREP_RAW_SEARCH,
  CURSOR_TOOL.SEMANTIC_SEARCH_FULL,
  CURSOR_TOOL.FILE_SEARCH,
  CURSOR_TOOL.GLOB_FILE_SEARCH,
  CURSOR_TOOL.READ_SEMSEARCH_FILES,
  CURSOR_TOOL.SEARCH_SYMBOLS,
  CURSOR_TOOL.GO_TO_DEFINITION,
  CURSOR_TOOL.READ_FILE,
  CURSOR_TOOL.READ_FILE_V2,
  CURSOR_TOOL.TODO_READ,
  CURSOR_TOOL.FETCH_RULES,
  CURSOR_TOOL.READ_LINTS,
  CURSOR_TOOL.AWAIT,
  CURSOR_TOOL.GET_MCP_TOOLS,
]);

const LS_COMMAND_SEPARATORS = /[|;&]|&&|\|\|/;

/** app 里 TFa()：只有「单独一条 ls」的命令才算可折叠 */
function isSafeLsCommand(command: string | undefined): boolean {
  if (command === undefined) return false;
  const value = command.trim();
  if (value.length === 0 || !/^\s*ls(\s|$)/i.test(value)) return false;
  if (LS_COMMAND_SEPARATORS.test(value)) return false;
  if (/\$\(|`/.test(value)) return false;
  return !/[><]/.test(value);
}

/** app 里 MX0(tool, params)：决定 header.grouping.isToolGroupable */
export function isCursorToolGroupable(tool: number, params: unknown): boolean {
  if (tool === CURSOR_TOOL.RUN_TERMINAL_COMMAND_V2) {
    return isSafeLsCommand(isRecord(params) && typeof params.command === 'string' ? params.command : undefined);
  }
  return GROUPABLE_TOOLS.has(tool);
}

/**
 * header.grouping.toolDisplayPath。app 从解码后的 ToolCall args.path 取；
 * 这里按 params 还原等价路径（glob 的 args 没有 path，所以不写）。
 */
export function cursorToolDisplayPath(tool: number, params: unknown): string | undefined {
  if (!isRecord(params)) return undefined;
  const value = (key: string): string | undefined =>
    typeof params[key] === 'string' && (params[key] as string).length > 0 ? (params[key] as string) : undefined;
  switch (tool) {
    case CURSOR_TOOL.READ_FILE_V2:
      return value('targetFile');
    case CURSOR_TOOL.RIPGREP_RAW_SEARCH:
      return value('path');
    case CURSOR_TOOL.LIST_DIR_V2:
      return value('targetDirectory');
    case CURSOR_TOOL.DELETE_FILE:
    case CURSOR_TOOL.EDIT_FILE_V2:
      return value('relativeWorkspacePath');
    default:
      return undefined;
  }
}

/**
 * 工具气泡的 header.grouping。字段与 app 的 kms()/gok() 重算结果对齐：
 * capabilityType=15、toolFormerTool/Status、toolCallId、toolCallCase、toolDisplayPath、
 * isToolGroupable、shellStatus、editLines*，最后 toolDisplayComputed=true。
 */
export function toolGrouping(tool: CursorToolFormerData): Record<string, unknown> {
  const grouping: Record<string, unknown> = {
    isRenderable: true,
    capabilityType: CAPABILITY_TOOL_FORMER,
  };
  if (typeof tool.tool === 'number') grouping.toolFormerTool = tool.tool;
  if (typeof tool.status === 'string') grouping.toolFormerStatus = tool.status;
  if (tool.tool === CURSOR_TOOL.RUN_TERMINAL_COMMAND_V2) {
    const status = isRecord(tool.additionalData) ? tool.additionalData.status : undefined;
    if (typeof status === 'string' && status.length > 0) grouping.shellStatus = status;
  }
  if (typeof tool.toolCallId === 'string' && tool.toolCallId.length > 0) grouping.toolCallId = tool.toolCallId;
  const params = typeof tool.params === 'string' ? tryParseJson(tool.params) : undefined;
  if (typeof tool.tool === 'number') {
    if (isCursorToolGroupable(tool.tool, params)) grouping.isToolGroupable = true;
    const toolCallCase = cursorToolCallCase(tool.tool);
    if (toolCallCase !== undefined) grouping.toolCallCase = toolCallCase;
    const displayPath = cursorToolDisplayPath(tool.tool, params);
    if (displayPath !== undefined) grouping.toolDisplayPath = displayPath;
  }
  if (tool.tool === CURSOR_TOOL.EDIT_FILE_V2) {
    const additional = tool.additionalData;
    const precomputed = isRecord(additional) ? additional.precomputedDiff : undefined;
    if (isCursorPrecomputedDiff(precomputed)) {
      grouping.editLinesAdded = precomputed.lines.filter((line) => line.type === 'added').length;
      grouping.editLinesRemoved = precomputed.lines.filter((line) => line.type === 'removed').length;
    }
  }
  grouping.toolDisplayComputed = true;
  return grouping;
}

function buildBubble(spec: BubbleSpec): CursorBubble {
  // 真实 bubble 都带同一组空数组字段；补齐它们可以避免 Cursor 渲染时对 undefined 调 map。
  const base: CursorBubble = {
    _v: BUBBLE_VERSION,
    type: spec.type,
    bubbleId: spec.bubbleId,
    createdAt: spec.atIso,
    requestId: '',
    unifiedMode: UNIFIED_MODE_AGENT,
    conversationState: '~',
    tokenCount: { inputTokens: 0, outputTokens: 0 },
    approximateLintErrors: [],
    lints: [],
    codebaseContextChunks: [],
    commits: [],
    pullRequests: [],
    attachedCodeChunks: [],
    assistantSuggestedDiffs: [],
    gitDiffs: [],
    interpreterResults: [],
    images: [],
    attachedFolders: [],
    attachedFoldersNew: [],
    userResponsesToSuggestedCodeBlocks: [],
    suggestedCodeBlocks: [],
    diffsForCompressingFiles: [],
    relevantFiles: [],
    toolResults: [],
    notepads: [],
    capabilities: [],
    multiFileLinterErrors: [],
    diffHistories: [],
    recentLocationsHistory: [],
    recentlyViewedFiles: [],
    isAgentic: false,
    fileDiffTrajectories: [],
    existedSubsequentTerminalCommand: false,
    existedPreviousTerminalCommand: false,
    docsReferences: [],
    webReferences: [],
    aiWebSearchResults: [],
    attachedFoldersListDirResults: [],
    humanChanges: [],
    attachedHumanChanges: false,
    summarizedComposers: [],
    cursorRules: [],
    cursorCommands: [],
    cursorCommandsExplicitlySet: false,
    pastChats: [],
    pastChatsExplicitlySet: false,
    contextPieces: [],
    editTrailContexts: [],
    allThinkingBlocks: [],
    diffsSinceLastApply: [],
    deletedFiles: [],
    supportedTools: [],
    attachedFileCodeChunksMetadataOnly: [],
    consoleLogs: [],
    uiElementPicked: [],
    isRefunded: false,
    knowledgeItems: [],
    documentationSelections: [],
    externalLinks: [],
    projectLayouts: [],
    capabilityContexts: [],
    todos: [],
    mcpDescriptors: [],
    workspaceUris: [],
    context: emptyComposerContext(),
    codeBlocks: [],
    isPlanExecution: false,
  };
  if (spec.type === BUBBLE_TYPE_HUMAN) {
    const text = spec.text ?? '';
    base.text = text;
    base.richText = plainTextToRichTextDoc(text);
    base.agentMode = 1;
    // 原生 human 气泡带 startedAtMs/completedAtMs，header 会从气泡复制这两个值
    base.startedAtMs = spec.atMs;
    base.completedAtMs = spec.atMs;
    return base;
  }
  if (spec.tool !== undefined) {
    base.text = '';
    base.capabilityType = CAPABILITY_TOOL_FORMER;
    base.toolFormerData = spec.tool;
    base.startedAtMs = spec.atMs;
    base.completedAtMs = spec.completedAtMs ?? spec.atMs;
    return base;
  }
  if (spec.thinking !== undefined) {
    base.text = '';
    base.thinking = { text: spec.thinking, signature: '' };
    base.capabilityType = CAPABILITY_THINKING;
    base.thinkingStyle = 1;
    base.startedAtMs = spec.atMs;
    base.completedAtMs = spec.atMs;
    return base;
  }
  base.text = spec.text ?? '';
  base.startedAtMs = spec.atMs;
  base.completedAtMs = spec.atMs;
  return base;
}

function buildConversationHeader(spec: BubbleSpec): CursorConversationHeaderEntry {
  const entry: CursorConversationHeaderEntry = {
    bubbleId: spec.bubbleId,
    type: spec.type,
    createdAt: spec.atIso,
  };
  if (spec.type === BUBBLE_TYPE_HUMAN) {
    entry.grouping = userGrouping(spec.text ?? '');
    entry.startedAtMs = spec.atMs;
    entry.completedAtMs = spec.atMs;
    return entry;
  }
  if (spec.tool !== undefined) {
    entry.grouping = toolGrouping(spec.tool);
    entry.startedAtMs = spec.atMs;
    entry.completedAtMs = spec.completedAtMs ?? spec.atMs;
    return entry;
  }
  if (spec.thinking !== undefined) {
    entry.grouping = thinkingGrouping(undefined);
    entry.startedAtMs = spec.atMs;
    return entry;
  }
  entry.grouping = assistantGrouping(spec.text ?? '');
  entry.startedAtMs = spec.atMs;
  return entry;
}

// ---------------------------------------------------------------------------
// 写
// ---------------------------------------------------------------------------

export async function writeCursorSession(
  bundle: IrBundle,
  options: WriteCursorOptions = {},
): Promise<WriteCursorResult> {
  const session = bundle.root;
  const paths: CursorPaths = resolveCursorPaths(options);
  const dbPath = paths.dbPath;
  const dryRun = options.dryRun === true;
  const realDb = isRealCursorDb(dbPath);
  if (realDb && !dryRun && options.confirmReal !== true) {
    throw new Error(
      '拒绝直接写真实 Cursor 数据库（' +
        dbPath +
        '）：请先 dryRun 检查计划，确认后传 confirmReal: true 再执行',
    );
  }
  if (!existsSync(dbPath)) {
    throw new Error('Cursor 数据库不存在: ' + dbPath + '（Cursor 是否安装/启动过？）');
  }

  const composerId = assertSafePathSegment(options.composerId ?? newUuid(), 'composerId');
  const cwd = resolve(options.cwd ?? session.meta.cwd ?? process.cwd());
  const title =
    options.title ??
    (session.meta.title !== undefined && session.meta.title.trim().length > 0
      ? session.meta.title.trim()
      : undefined) ??
    firstUserText(session)?.slice(0, 80) ??
    'Sessionport import';
  const losses = new LossCollector();
  const counters = {
    messages: 0,
    userMessages: 0,
    assistantMessages: 0,
    reasoning: 0,
    images: 0,
    toolCalls: 0,
    toolResults: 0,
  };
  const specs: BubbleSpec[] = [];

  // 一个工具调用在 Cursor 里是一个 AI 气泡，tool_result 内联在同一个 toolFormerData.result。
  // 所以先按 callId 配对，再按事件顺序生成气泡；tool_result 事件本身不再单独成气泡。
  const resultByCallId = new Map<string, { event: Extract<IrEvent, { kind: 'tool_result' }>; index: number }>();
  const extraResultIndexes = new Set<number>();
  const consumedResultIndexes = new Set<number>();
  session.events.forEach((event, index) => {
    if (event.kind !== 'tool_result') return;
    const existing = resultByCallId.get(event.callId);
    if (existing !== undefined) {
      extraResultIndexes.add(index);
      return;
    }
    resultByCallId.set(event.callId, { event, index });
  });

  const toolSpecByEventIndex = new Map<number, BubbleSpec>();
  for (let index = 0; index < session.events.length; index += 1) {
    const event = session.events[index];
    if (event === undefined || event.kind !== 'tool_call') continue;
    const resultInfo = resultByCallId.get(event.callId);
    const callId = event.callId.trim().length > 0 ? event.callId : 'tool-' + newUuid();
    const built = buildCursorToolFormerData(
      { callId, name: event.name, input: event.input, atMs: msOf(event.at) },
      resultInfo === undefined
        ? undefined
        : {
            content: resultInfo.event.content,
            isError: resultInfo.event.isError === true,
            atMs: msOf(resultInfo.event.at),
          },
      { normalizeTools: session.source.agent === CURSOR_AGENT ? false : options.normalizeTools },
    );
    if (!built.ok) {
      for (const warning of built.warnings) {
        losses.add(warning.code, warning.message, { severity: warning.severity });
      }
      // 结果已经跟着这条调用一起丢弃，不能再算成“孤立结果”
      if (resultInfo !== undefined) consumedResultIndexes.add(resultInfo.index);
      continue;
    }
    for (const warning of built.warnings) {
      losses.add(warning.code, warning.message, { severity: warning.severity });
    }
    if (resultInfo === undefined) {
      losses.add('cursor.tool-result-missing', '工具调用没有对应结果，写入 status=cancelled 的气泡', { severity: 'info' });
    } else {
      const imageParts = resultInfo.event.content.filter((part) => part.type === 'image').length;
      if (imageParts > 0) {
        losses.add('cursor.tool-result-image-dropped', '工具结果里的图片没有本地二进制，只写了占位文本', {
          count: imageParts,
          severity: 'warning',
        });
      }
      consumedResultIndexes.add(resultInfo.index);
      counters.toolResults += 1;
    }
    toolSpecByEventIndex.set(index, {
      bubbleId: newUuid(),
      type: BUBBLE_TYPE_AI,
      atIso: isoOf(event.at),
      atMs: msOf(event.at),
      text: '',
      tool: built.data,
      completedAtMs:
        resultInfo === undefined ? msOf(event.at) : Math.max(msOf(event.at), msOf(resultInfo.event.at)),
    });
    counters.toolCalls += 1;
  }

  for (const index of extraResultIndexes) {
    const event = session.events[index];
    if (event === undefined || event.kind !== 'tool_result') continue;
    losses.add('cursor.extra-tool-result', '同一个工具调用有多个结果，Cursor 一个气泡只能内联一个，额外结果已丢弃', {
      severity: 'warning',
    });
    consumedResultIndexes.add(index);
  }

  for (let index = 0; index < session.events.length; index += 1) {
    const event = session.events[index];
    if (event === undefined) continue;
    if (event.kind === 'message') {
      const text = event.parts
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const images = event.parts.filter((part) => part.type === 'image').length;
      counters.images += images;
      if (event.role === 'user' && event.synthetic === true && options.keepSynthetic !== true) {
        losses.add('cursor.synthetic-user-dropped', '源端运行时注入的用户消息（synthetic）已丢弃；Cursor 会注入自己的上下文', {
          severity: 'info',
        });
        continue;
      }
      if (text.trim().length === 0) {
        losses.add('cursor.empty-message-dropped', '空消息（只有图片/附件）没有可写入的文本，已丢弃', { severity: 'info' });
        continue;
      }
      const type = event.role === 'user' ? BUBBLE_TYPE_HUMAN : BUBBLE_TYPE_AI;
      specs.push({
        bubbleId: newUuid(),
        type,
        atIso: isoOf(event.at),
        atMs: msOf(event.at),
        text,
      });
      counters.messages += 1;
      if (event.role === 'user') counters.userMessages += 1;
      else counters.assistantMessages += 1;
      continue;
    }
    if (event.kind === 'reasoning') {
      if (event.reasoning.kind !== 'plain') {
        losses.add('cursor.opaque-reasoning-dropped', '源端 reasoning 是密文/不透明数据，已丢弃', { severity: 'warning' });
        continue;
      }
      if (event.reasoning.text.trim().length === 0) continue;
      specs.push({
        bubbleId: newUuid(),
        type: BUBBLE_TYPE_AI,
        atIso: isoOf(event.at),
        atMs: msOf(event.at),
        thinking: event.reasoning.text,
      });
      counters.reasoning += 1;
      continue;
    }
    if (event.kind === 'tool_call') {
      const spec = toolSpecByEventIndex.get(index);
      if (spec !== undefined) specs.push(spec);
      continue;
    }
    if (event.kind === 'tool_result') {
      if (consumedResultIndexes.has(index)) continue;
      losses.add('cursor.orphan-tool-result', '找不到对应 tool_call 的工具结果，已显式丢弃', { severity: 'warning' });
      continue;
    }
    if (event.kind === 'boundary') {
      losses.add('cursor.boundary-dropped', '会话边界事件（' + event.boundary + '）在 Cursor 里没有对应结构', {
        severity: 'info',
      });
    }
  }

  if (counters.images > 0) {
    losses.add('cursor.images-dropped', '图片（image part）没有本地二进制，已丢弃', {
      count: counters.images,
      severity: 'warning',
    });
  }
  if (bundle.children.length > 0) {
    const childEvents = bundle.children.reduce((sum, child) => sum + child.session.events.length, 0);
    losses.add('cursor.subagent-dropped', 'Cursor 子代理 composer 结构复杂，本次不导出子代理会话', {
      count: bundle.children.length,
    });
    losses.add('cursor.subagent-events-dropped', '子代理会话的事件未导出', { count: childEvents });
  }
  if (session.source.agent !== CURSOR_AGENT) {
    losses.add('cursor.cross-agent-import', '会话来自 ' + session.source.agent + '，消息按 Cursor composer 近似还原', {
      severity: 'info',
    });
  }
  if (specs.length === 0) {
    throw new Error('IR 里没有可写入的消息（全部被丢弃）: ' + session.id);
  }

  let workspaceId = options.workspaceId;
  if (workspaceId === undefined) {
    workspaceId = resolveWorkspaceId(paths.home, cwd);
    if (workspaceId === undefined) {
      // cwd 不存在时没法用 birthtime 推导；退化为 md5(path)，并在损失清单里说明
      workspaceId = createHash('md5').update(cwd).digest('hex');
      losses.add('cursor.workspace-id-fallback', '目标目录不存在，workspaceId 用 md5(cwd) 兜底（可能与 Cursor 的推导不同）', {
        severity: 'warning',
      });
    }
  }
  const workspaceIdentifier = workspaceIdentifierFor(workspaceId, cwd);

  const inspectDb = openCursorDb(dbPath, { readOnly: true });
  let modelConfig: CursorModelConfig;
  try {
    modelConfig = pickModelConfig(inspectDb, options.model ?? session.meta.model);
  } finally {
    closeCursorDb(inspectDb);
  }

  const firstAt = specs[0] as BubbleSpec;
  const lastAt = specs[specs.length - 1] as BubbleSpec;
  const createdAtMs = Math.min(msOf(session.meta.createdAt ?? firstAt.atIso), firstAt.atMs);
  const sourceUpdatedAtMs = Math.max(msOf(session.meta.updatedAt ?? lastAt.atIso), lastAt.atMs);
  // 默认用写入时刻做 recency：Cursor 列表按 recency 倒序，导入会话应出现在列表顶部；
  // 源端时间仍保留在气泡 createdAt / header 的 createdAt 里。
  const updatedAtMs =
    options.preserveUpdatedAt === true ? sourceUpdatedAtMs : Math.max(Date.now(), createdAtMs);

  const conversationHeaders = specs.map((spec) => buildConversationHeader(spec));
  const composerData = buildCursorComposerData({
    composerId,
    title,
    createdAtMs,
    updatedAtMs,
    workspaceIdentifier,
    modelConfig,
    conversationHeaders,
  });
  const headerValue = buildCursorHeaderValue(composerData);
  const headerValueJson = JSON.stringify(headerValue);
  const composerDataJson = JSON.stringify(composerData);
  const bubbleRows = specs.map((spec) => ({
    spec,
    key: bubbleKey(composerId, spec.bubbleId),
    json: JSON.stringify(buildBubble(spec)),
  }));

  const rows: WriteCursorRow[] = [
    { kind: 'composerData', key: composerDataKey(composerId), bytes: byteLength(composerDataJson) },
    { kind: 'header', key: HEADER_TABLE + ':' + composerId, bytes: byteLength(headerValueJson) },
    ...bubbleRows.map((row) => ({
      kind: 'bubble' as const,
      key: row.key,
      bytes: byteLength(row.json),
    })),
  ];

  const plannedKeys = [composerDataKey(composerId), ...bubbleRows.map((row) => row.key)];
  const backupInfo = inspectPlannedKeys(dbPath, composerId, plannedKeys);
  let backupPath: string | undefined;
  if (!dryRun) {
    backupPath = writeBackup(options.backupDir, {
      dbPath,
      composerId,
      rows,
      existing: backupInfo.existing,
      ...(backupInfo.existingHeaderRow !== undefined ? { existingHeaderRow: backupInfo.existingHeaderRow } : {}),
    });
  }
  if (!options.allowOverwrite && backupInfo.existingKeys.length > 0) {
    throw new Error(
      '目标 key 已存在，拒绝覆盖已有 Cursor 会话: ' +
        backupInfo.existingKeys.slice(0, 5).join(', ') +
        (backupInfo.existingKeys.length > 5 ? ' …' : ''),
    );
  }

  if (!dryRun) {
    const db = openCursorDb(dbPath);
    try {
      ensureCursorSchema(db);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        // 事务内再查一次：避免 inspectPlannedKeys 与 BEGIN 之间的竞态让 INSERT 覆盖旧 key
        // （cursorDiskKV.key 是 UNIQUE ON CONFLICT REPLACE，冲突会静默替换而不是报错）。
        if (options.allowOverwrite !== true) {
          const headerExists = db.prepare('SELECT 1 AS present FROM composerHeaders WHERE composerId = ?').get(composerId);
          if (headerExists !== undefined) {
            throw new Error('目标 key 已存在，拒绝覆盖已有 Cursor 会话: ' + HEADER_TABLE + ':' + composerId);
          }
          const kvExists = db.prepare('SELECT 1 AS present FROM cursorDiskKV WHERE key = ?');
          for (const key of plannedKeys) {
            if (kvExists.get(key) !== undefined) {
              throw new Error('目标 key 已存在，拒绝覆盖已有 Cursor 会话: ' + key);
            }
          }
        }
        const replace = options.allowOverwrite === true;
        if (replace) {
          // 覆写已有会话时先清理旧 bubbleId:<composerId>:*，避免残留旧气泡导致 countCursorTarget 膨胀
          const bubblePrefix = BUBBLE_KEY_PREFIX + ':' + composerId + ':';
          const bubbleUpper = BUBBLE_KEY_PREFIX + ':' + composerId + ';';
          db.prepare('DELETE FROM cursorDiskKV WHERE key >= ? AND key < ?').run(bubblePrefix, bubbleUpper);
        }
        const insertHeader = db.prepare(
          'INSERT' +
            (replace ? ' OR REPLACE' : '') +
            ' INTO ' +
            HEADER_TABLE +
            ' (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, checkpointAt, subagentTypeName, value) ' +
            'VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)',
        );
        insertHeader.run(
          composerId,
          workspaceId,
          createdAtMs,
          updatedAtMs,
          updatedAtMs,
          updatedAtMs,
          '',
          headerValueJson,
        );
        // cursorDiskKV.key 声明了 ON CONFLICT REPLACE；非覆盖写时显式 OR ABORT 防止静默替换旧值。
        const insertKv = db.prepare(
          'INSERT' + (replace ? ' OR REPLACE' : ' OR ABORT') + ' INTO cursorDiskKV (key, value) VALUES (?, ?)',
        );
        insertKv.run(composerDataKey(composerId), composerDataJson);
        for (const bubbleRow of bubbleRows) insertKv.run(bubbleRow.key, bubbleRow.json);
        db.exec('COMMIT;');
      } catch (error) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // 事务可能已自动回滚
        }
        throw error;
      }
    } finally {
      closeCursorDb(db);
    }
  }

  const lossList: LossEntry[] = losses.sorted();
  return {
    target: CURSOR_CAPS.agent,
    sessionId: composerId,
    paths: [dbPath],
    composerId,
    dbPath,
    dryRun,
    title,
    cwd,
    workspaceId,
    rows,
    written: {
      events: specs.length,
      messages: counters.messages,
      toolCalls: counters.toolCalls,
      toolResults: counters.toolResults,
      reasoning: counters.reasoning,
    },
    losses: lossList,
    caps: CURSOR_CAPS,
    header: headerValue,
    composerData,
    ...(backupPath !== undefined ? { backupPath } : {}),
  };
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

interface CursorBackupKvEntry {
  bytes: number;
  valueType?: 'text' | 'blob' | 'null';
  value?: string;
  valueBase64?: string;
  truncated?: boolean;
}

interface ExistingKeys {
  existingKeys: string[];
  existing: Record<string, CursorBackupKvEntry>;
  existingHeaderRow?: CursorHeaderRow;
}

function encodeSqliteKvValueForBackup(key: string, raw: unknown, sqlType: unknown): CursorBackupKvEntry {
  if (raw === null || sqlType === 'null') {
    return { bytes: 0, valueType: 'null' };
  }
  if (typeof raw === 'string') {
    return { bytes: byteLength(raw), valueType: 'text', value: raw };
  }
  if (raw instanceof Uint8Array) {
    const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      bytes: buf.byteLength,
      valueType: 'blob',
      valueBase64: buf.toString('base64'),
    };
  }
  throw new Error(
    'Cursor 覆盖前备份失败：既有键 ' +
      key +
      ' 的 SQLite 值类型不受无损备份支持（typeof=' +
      String(sqlType ?? typeof raw) +
      '），已中止写入以避免原数据无法恢复',
  );
}

function decodeBackupKvValueForRestore(key: string, entry: CursorBackupKvEntry): string | Buffer | null {
  if (entry.valueType === 'blob') {
    if (typeof entry.valueBase64 !== 'string') {
      throw new Error('Cursor 备份里的 BLOB 旧值缺少 valueBase64，拒绝部分还原: ' + key);
    }
    return Buffer.from(entry.valueBase64, 'base64');
  }
  if (entry.valueType === 'null') {
    return null;
  }
  if (typeof entry.value === 'string') {
    return entry.value;
  }
  throw new Error('Cursor 备份里的旧值格式无效，拒绝部分还原: ' + key);
}

function inspectPlannedKeys(dbPath: string, composerId: string, kvKeys: string[]): ExistingKeys {
  const existingKeys: string[] = [];
  const existing: ExistingKeys['existing'] = {};
  let existingHeaderRow: CursorHeaderRow | undefined;
  const db = openCursorDb(dbPath, { readOnly: true });
  try {
    const headerRow = tableExists(db, HEADER_TABLE) ? readHeaderRow(db, composerId) : undefined;
    if (headerRow !== undefined) {
      existingKeys.push(HEADER_TABLE + ':' + composerId);
      existing[HEADER_TABLE + ':' + composerId] = {
        bytes: byteLength(headerRow.value),
        valueType: 'text',
        value: headerRow.value,
      };
      existingHeaderRow = headerRow;
    }
    const seen = new Set<string>();
    const hasKvTable = tableExists(db, 'cursorDiskKV');
    const selectOneKv = hasKvTable
      ? db.prepare('SELECT value, typeof(value) AS valueType FROM cursorDiskKV WHERE key = ?')
      : undefined;
    for (const key of kvKeys) {
      if (seen.has(key)) continue;
      seen.add(key);
      if (selectOneKv === undefined) continue;
      const row = selectOneKv.get(key) as { value?: unknown; valueType?: unknown } | undefined;
      if (row === undefined) continue;
      existingKeys.push(key);
      existing[key] = encodeSqliteKvValueForBackup(key, row.value, row.valueType);
    }
    // 同时检查既有 bubbleId:<composerId>:*，以便 allowOverwrite 删除旧气泡时仍可完整备份与回滚（含 BLOB/Uint8Array）
    if (hasKvTable) {
      const bubblePrefix = BUBBLE_KEY_PREFIX + ':' + composerId + ':';
      const bubbleUpper = BUBBLE_KEY_PREFIX + ':' + composerId + ';';
      const staleRows = db
        .prepare('SELECT key, value, typeof(value) AS valueType FROM cursorDiskKV WHERE key >= ? AND key < ?')
        .all(bubblePrefix, bubbleUpper) as Array<{ key?: unknown; value?: unknown; valueType?: unknown }>;
      for (const row of staleRows) {
        if (typeof row.key !== 'string' || seen.has(row.key)) continue;
        seen.add(row.key);
        existingKeys.push(row.key);
        existing[row.key] = encodeSqliteKvValueForBackup(row.key, row.value, row.valueType);
      }
    }
  } finally {
    closeCursorDb(db);
  }
  return { existingKeys, existing, existingHeaderRow };
}

/** 单条 Cursor 旧值无损备份上限（64 MiB）；超出时拒绝执行无法安全回滚的覆盖写入，绝不截断后删除原键 */
const MAX_LOSSLESS_BACKUP_VALUE = 64 * 1024 * 1024;

function writeBackup(
  backupDir: string | undefined,
  input: {
    dbPath: string;
    composerId: string;
    rows: WriteCursorRow[];
    existing: Record<string, CursorBackupKvEntry>;
    existingHeaderRow?: CursorHeaderRow;
  },
): string {
  assertSafePathSegment(input.composerId, 'composerId');
  for (const [key, entry] of Object.entries(input.existing)) {
    const hasPayload =
      entry.valueType === 'null' ||
      (entry.valueType === 'blob' ? typeof entry.valueBase64 === 'string' : typeof entry.value === 'string');
    if (entry.truncated === true || entry.bytes > MAX_LOSSLESS_BACKUP_VALUE || !hasPayload) {
      throw new Error(
        'Cursor 覆盖前备份失败：既有键 ' +
          key +
          ' 大小为 ' +
          String(entry.bytes) +
          ' 字节（超过无损备份上限 ' +
          String(MAX_LOSSLESS_BACKUP_VALUE) +
          ' 字节或内容缺失），已中止写入以避免原数据无法恢复',
      );
    }
  }
  const dir =
    backupDir !== undefined && backupDir.length > 0
      ? resolve(backupDir)
      : join(sessionportHome(), 'backups', 'cursor');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(dir, 'cursor-write-backup-' + stamp + '-' + input.composerId + '.json');
  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    dbPath: input.dbPath,
    composerId: input.composerId,
    note: '写入前无损备份：按计划 key 与受影响的既有 bubbleId 记录完整旧值（含 TEXT/BLOB 类型与原始字节）',
    planned: input.rows,
    ...(input.existingHeaderRow !== undefined ? { existingHeaderRow: input.existingHeaderRow } : {}),
    existing: input.existing,
  };
  writeFileAtomic(file, JSON.stringify(payload, null, 2) + '\n');
  return file;
}

export interface RestoreCursorBackupResult {
  dbPath: string;
  composerId: string;
  restoredKeys: number;
  deletedKeys: number;
}

/** 按 cursor-write-backup-*.json 对 SQLite 执行单事务键级回滚，不影响其他 composer */
export function restoreCursorBackup(backupPath: string): RestoreCursorBackupResult {
  const absPath = resolve(backupPath);
  const raw = JSON.parse(readFileSync(absPath, 'utf8')) as {
    version?: unknown;
    dbPath?: unknown;
    composerId?: unknown;
    planned?: unknown;
    existing?: unknown;
    existingHeaderRow?: unknown;
  };
  if (
    raw.version !== 1 ||
    typeof raw.dbPath !== 'string' ||
    raw.dbPath.length === 0 ||
    typeof raw.composerId !== 'string' ||
    raw.composerId.length === 0 ||
    !Array.isArray(raw.planned) ||
    !isRecord(raw.existing)
  ) {
    throw new Error('无效的 Cursor 备份文件: ' + absPath);
  }

  const existing = raw.existing as Record<string, CursorBackupKvEntry>;
  for (const [key, entry] of Object.entries(existing)) {
    if (entry?.truncated === true) {
      throw new Error('Cursor 备份里的旧值超过 1MB 被截断，拒绝部分还原: ' + key);
    }
  }

  const dbPath = raw.dbPath;
  const composerId = raw.composerId;
  const planned = raw.planned as Array<{ kind?: unknown; key?: unknown }>;
  const existingHeaderRow = isRecord(raw.existingHeaderRow) ? (raw.existingHeaderRow as unknown as CursorHeaderRow) : undefined;

  let restoredKeys = 0;
  let deletedKeys = 0;
  const db = openCursorDb(dbPath);
  try {
    ensureCursorSchema(db);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (existingHeaderRow !== undefined) {
        db.prepare(
          'INSERT OR REPLACE INTO ' +
            HEADER_TABLE +
            ' (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, checkpointAt, subagentTypeName, value) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          existingHeaderRow.composerId,
          existingHeaderRow.workspaceId,
          existingHeaderRow.createdAt,
          existingHeaderRow.lastUpdatedAt,
          existingHeaderRow.isArchived,
          existingHeaderRow.isSubagent,
          existingHeaderRow.recency,
          existingHeaderRow.checkpointAt,
          existingHeaderRow.subagentTypeName,
          existingHeaderRow.value,
        );
        restoredKeys += 1;
      } else {
        const info = db.prepare('DELETE FROM ' + HEADER_TABLE + ' WHERE composerId = ?').run(composerId);
        deletedKeys += Number((info as { changes?: number | bigint }).changes ?? 0);
      }

      const upsertKv = db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
      const deleteKv = db.prepare('DELETE FROM cursorDiskKV WHERE key = ?');
      const handledKeys = new Set<string>();
      const headerBackupKey = HEADER_TABLE + ':' + composerId;
      for (const row of planned) {
        if (row.kind === 'header' || typeof row.key !== 'string' || row.key.length === 0) continue;
        if (handledKeys.has(row.key)) continue;
        handledKeys.add(row.key);
        const prev = existing[row.key];
        if (prev !== undefined) {
          upsertKv.run(row.key, decodeBackupKvValueForRestore(row.key, prev));
          restoredKeys += 1;
        } else {
          const info = deleteKv.run(row.key);
          deletedKeys += Number((info as { changes?: number | bigint }).changes ?? 0);
        }
      }
      // 还原覆写前被清理的旧 bubbleId:<composerId>:* 等未出现在 planned 中的已有 KV（含 BLOB）
      for (const [key, prev] of Object.entries(existing)) {
        if (key === headerBackupKey || handledKeys.has(key)) continue;
        if (prev !== undefined) {
          upsertKv.run(key, decodeBackupKvValueForRestore(key, prev));
          restoredKeys += 1;
        }
      }
      db.exec('COMMIT;');
    } catch (error) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 已回滚时忽略
      }
      throw error;
    }
  } finally {
    closeCursorDb(db);
  }
  return { dbPath, composerId, restoredKeys, deletedKeys };
}

export function printWriteReport(report: WriteCursorResult): string {
  return [
    'target      ' + report.target,
    'composer    ' + report.composerId,
    'db          ' + report.dbPath,
    'cwd         ' + report.cwd,
    'workspace   ' + report.workspaceId,
    'rows        ' + String(report.rows.length) + '（header 1 + composerData 1 + bubble ' + String(report.rows.length - 2) + '）',
    'title       ' + report.title,
    'dryRun      ' + String(report.dryRun),
    report.backupPath !== undefined ? 'backup      ' + report.backupPath : 'backup      -',
  ].join('\n');
}

export type { IrEvent, IrSession };
