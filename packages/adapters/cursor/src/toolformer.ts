/**
 * toolFormerData：IR 的 tool_call / tool_result → Cursor 气泡里的工具调用数据。
 *
 * 重要事实（与任务描述里的“bubble 是 protobuf”不同，见 research/cursor-toolformer.md）：
 * - state.vscdb 里的 bubble value 是 **JSON**；toolFormerData 也是 JSON 对象。
 * - 只有 toolFormerData.toolCallBinary 是 base64(protobuf agent.v1.ToolCall)。
 * - params / result 是 **JSON 字符串**，内容是 aiserver.v1.* 消息的 protobuf JSON 形态；
 *   app 用 wQd() 里的 Xxx.fromJsonString(e.params / e.result) 解码。
 *
 * 本文件把常见工具的 IR 参数/结果编码成这些 JSON 结构。字段名来自
 * Cursor 3.25.9 workbench.desktop.main.js 的 protobuf-es 定义（makeMessageType）
 * 和真实库样本；证据与边界写在 research/cursor-toolformer.md。
 */
import { classifyTool, isAbsolutePath, pathBaseName, renderTool } from '@sessionport/core';
import type { IrContent } from '@sessionport/core';

import { parseUnifiedDiff } from './diff.ts';
import { encodeToolCallBinary, TOOL_CALL_FIELD } from './toolcall-binary.ts';
import type {
  EditToolBinaryInput,
  LsTreeNodeInput,
  ToolCallBinaryInput,
  ToolCallBinaryKind,
} from './toolcall-binary.ts';
import { isRecord, tryParseJson } from './wire.ts';
import type { CursorToolFormerData } from './wire.ts';

/** app 里 COMPOSER_CAPABILITY_TYPE_TOOL_FORMER = 15 */
export const CAPABILITY_TOOL_FORMER = 15;

export const CURSOR_TOOL_STATUSES = ['completed', 'error', 'cancelled', 'loading'] as const;
export type CursorToolStatus = (typeof CURSOR_TOOL_STATUSES)[number];

/** aiserver.v1.ClientSideToolV2 的实测数值（Cursor 3.25.9 bundle） */
export const CURSOR_TOOL = {
  UNSPECIFIED: 0,
  READ_SEMSEARCH_FILES: 1,
  RIPGREP_SEARCH: 3,
  READ_FILE: 5,
  LIST_DIR: 6,
  EDIT_FILE: 7,
  FILE_SEARCH: 8,
  SEMANTIC_SEARCH_FULL: 9,
  DELETE_FILE: 11,
  REAPPLY: 12,
  RUN_TERMINAL_COMMAND_V2: 15,
  FETCH_RULES: 16,
  WEB_SEARCH: 18,
  MCP: 19,
  SEARCH_SYMBOLS: 23,
  BACKGROUND_COMPOSER_FOLLOWUP: 24,
  KNOWLEDGE_BASE: 25,
  FETCH_PULL_REQUEST: 26,
  DEEP_SEARCH: 27,
  CREATE_DIAGRAM: 28,
  FIX_LINTS: 29,
  READ_LINTS: 30,
  GO_TO_DEFINITION: 31,
  TASK: 32,
  AWAIT_TASK: 33,
  TODO_READ: 34,
  TODO_WRITE: 35,
  EDIT_FILE_V2: 38,
  LIST_DIR_V2: 39,
  READ_FILE_V2: 40,
  RIPGREP_RAW_SEARCH: 41,
  GLOB_FILE_SEARCH: 42,
  CREATE_PLAN: 43,
  LIST_MCP_RESOURCES: 44,
  READ_MCP_RESOURCE: 45,
  READ_PROJECT: 46,
  UPDATE_PROJECT: 47,
  TASK_V2: 48,
  CALL_MCP_TOOL: 49,
  APPLY_AGENT_DIFF: 50,
  ASK_QUESTION: 51,
  SWITCH_MODE: 52,
  GENERATE_IMAGE: 53,
  COMPUTER_USE: 54,
  WRITE_SHELL_STDIN: 55,
  RECORD_SCREEN: 56,
  WEB_FETCH: 57,
  REPORT_BUGFIX_RESULTS: 58,
  AI_ATTRIBUTION: 59,
  MCP_AUTH: 60,
  REFLECT: 61,
  AWAIT: 62,
  GET_MCP_TOOLS: 63,
  SEND_TO_USER: 65,
  CONNECT_SCM: 66,
} as const;

export type CursorToolKind = 'shell' | 'read' | 'edit' | 'write' | 'grep' | 'glob' | 'list' | 'delete' | 'todo';

interface CursorToolDefinition {
  kind: CursorToolKind;
  /** 写进 toolFormerData.name 的 Cursor 规范名 */
  cursorName: string;
  tool: number;
  aliases: string[];
}

const TOOL_DEFINITIONS: CursorToolDefinition[] = [
  {
    kind: 'shell',
    cursorName: 'run_terminal_command_v2',
    tool: CURSOR_TOOL.RUN_TERMINAL_COMMAND_V2,
    aliases: ['run_terminal_command', 'bash', 'shell', 'shell_command', 'exec_command', 'terminal', 'run_command'],
  },
  {
    kind: 'read',
    cursorName: 'read_file_v2',
    tool: CURSOR_TOOL.READ_FILE_V2,
    aliases: ['read_file', 'read', 'view', 'readfile', 'open_file'],
  },
  {
    kind: 'edit',
    cursorName: 'edit_file_v2',
    tool: CURSOR_TOOL.EDIT_FILE_V2,
    aliases: ['edit_file', 'edit', 'str_replace', 'str_replace_editor'],
  },
  {
    kind: 'write',
    cursorName: 'edit_file_v2',
    tool: CURSOR_TOOL.EDIT_FILE_V2,
    aliases: ['write', 'write_file', 'create_file', 'create', 'save_file'],
  },
  {
    kind: 'grep',
    cursorName: 'ripgrep_raw_search',
    tool: CURSOR_TOOL.RIPGREP_RAW_SEARCH,
    aliases: ['grep', 'ripgrep_search', 'ripgrep', 'grep_search', 'search', 'rg'],
  },
  {
    kind: 'glob',
    cursorName: 'glob_file_search',
    tool: CURSOR_TOOL.GLOB_FILE_SEARCH,
    aliases: ['glob', 'file_search', 'search_files', 'glob_search'],
  },
  {
    kind: 'list',
    cursorName: 'list_dir_v2',
    tool: CURSOR_TOOL.LIST_DIR_V2,
    aliases: ['list_dir', 'ls', 'list', 'list_directory', 'listdir', 'dir'],
  },
  {
    kind: 'delete',
    cursorName: 'delete_file',
    tool: CURSOR_TOOL.DELETE_FILE,
    aliases: ['delete', 'remove_file', 'rm', 'delete_path'],
  },
  {
    kind: 'todo',
    cursorName: 'todo_write',
    tool: CURSOR_TOOL.TODO_WRITE,
    aliases: ['todos', 'update_plan', 'update_todos', 'todowrite'],
  },
];

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

const TOOL_BY_NAME = new Map<string, CursorToolDefinition>();
for (const definition of TOOL_DEFINITIONS) {
  // edit 和 write 共用 cursorName=edit_file_v2：先到先得，保证原生 edit_file_v2 仍按 edit 解码。
  const cursorKey = normalizeToolName(definition.cursorName);
  if (!TOOL_BY_NAME.has(cursorKey)) TOOL_BY_NAME.set(cursorKey, definition);
  for (const alias of definition.aliases) {
    const key = normalizeToolName(alias);
    if (!TOOL_BY_NAME.has(key)) TOOL_BY_NAME.set(key, definition);
  }
}

/** 只给读取侧用：枚举数值 → Cursor 规范名（不认识的返回 undefined） */
const TOOL_NAME_BY_NUMBER = new Map<number, string>();
for (const definition of TOOL_DEFINITIONS) TOOL_NAME_BY_NUMBER.set(definition.tool, definition.cursorName);
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.READ_SEMSEARCH_FILES, 'read_semsearch_files');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.RIPGREP_SEARCH, 'ripgrep_search');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.READ_FILE, 'read_file');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.LIST_DIR, 'list_dir');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.EDIT_FILE, 'edit_file');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.FILE_SEARCH, 'file_search');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.SEMANTIC_SEARCH_FULL, 'semantic_search_full');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.REAPPLY, 'reapply');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.FETCH_RULES, 'fetch_rules');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.WEB_SEARCH, 'web_search');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.MCP, 'mcp');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.SEARCH_SYMBOLS, 'search_symbols');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.READ_LINTS, 'read_lints');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.TASK, 'task');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.AWAIT_TASK, 'await_task');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.TODO_READ, 'todo_read');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.CREATE_PLAN, 'create_plan');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.TASK_V2, 'task_v2');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.ASK_QUESTION, 'ask_question');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.SWITCH_MODE, 'switch_mode');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.WEB_FETCH, 'web_fetch');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.AWAIT, 'await');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.GET_MCP_TOOLS, 'get_mcp_tools');
TOOL_NAME_BY_NUMBER.set(CURSOR_TOOL.SEND_TO_USER, 'send_to_user');

export function resolveCursorTool(name: string): CursorToolDefinition | undefined {
  return TOOL_BY_NAME.get(normalizeToolName(name));
}

export function cursorToolName(tool: number): string | undefined {
  return TOOL_NAME_BY_NUMBER.get(tool);
}

/**
 * aiserver.v1.ClientSideToolV2 枚举 → agent.v1.ToolCall 的 oneof 分支。
 *
 * 写侧用它选 toolCallBinary 的字段；verify 用它校验「tool 枚举与 oneof 分支匹配」。
 * 只有本 adapter 会写 binary 的工具在表里（edit/write 共用 EDIT_FILE_V2）。
 */
const TOOL_CALL_KIND_BY_TOOL = new Map<number, ToolCallBinaryKind>([
  [CURSOR_TOOL.RUN_TERMINAL_COMMAND_V2, 'shell'],
  [CURSOR_TOOL.DELETE_FILE, 'delete'],
  [CURSOR_TOOL.GLOB_FILE_SEARCH, 'glob'],
  [CURSOR_TOOL.RIPGREP_RAW_SEARCH, 'grep'],
  [CURSOR_TOOL.READ_FILE_V2, 'read'],
  [CURSOR_TOOL.EDIT_FILE_V2, 'edit'],
  [CURSOR_TOOL.LIST_DIR_V2, 'ls'],
]);

/** tool 枚举 → toolCallBinary 期望的 oneof 分支（不写 binary 的工具返回 undefined） */
export function cursorToolCallKind(tool: number): ToolCallBinaryKind | undefined {
  return TOOL_CALL_KIND_BY_TOOL.get(tool);
}

/** oneof 分支 → ToolCall 字段号（verify 报错信息用） */
export function cursorToolCallField(kind: ToolCallBinaryKind): number {
  return TOOL_CALL_FIELD[kind];
}

export function isCursorToolStatus(value: unknown): value is CursorToolStatus {
  return typeof value === 'string' && (CURSOR_TOOL_STATUSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// 输入/结果的小工具
// ---------------------------------------------------------------------------

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value === 'string') {
    const parsed = tryParseJson(value.trim());
    if (isRecord(parsed)) return parsed;
  }
  return undefined;
}

/** 有些 agent 的 tool_call.input 直接是字符串（命令/路径/pattern），按工具语义兜底 */
function stringInput(kind: CursorToolKind, value: string): Record<string, unknown> | undefined {
  const text = value.trim();
  if (text.length === 0) return undefined;
  switch (kind) {
    case 'shell':
      return { command: value };
    case 'read':
    case 'edit':
    case 'delete':
      return { path: value };
    case 'list':
      return { path: value };
    case 'grep':
      return { pattern: value };
    case 'glob':
      return { pattern: value };
    default:
      return undefined;
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function boolOf(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = stringOf(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = numberOf(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function firstBoolean(record: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = boolOf(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function stringArrayOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return out.length > 0 ? out : undefined;
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? '{}' : text;
  } catch {
    return '{}';
  }
}

function contentJson(content: IrContent[] | undefined, allowOtherBlocks = false): unknown {
  if (content === undefined || content.length === 0) return undefined;
  const jsonParts = content.filter((part) => part.type === 'json');
  if (jsonParts.length !== 1) return undefined;
  if (!allowOtherBlocks && content.length !== 1) return undefined;
  return jsonParts[0]?.type === 'json' ? jsonParts[0].value : undefined;
}

/** IR content 拍平成文本（和 core 的 contentToText 语义一致） */
export function irContentText(content: IrContent[] | undefined): string {
  if (content === undefined || content.length === 0) return '';
  return content
    .map((part) => {
      switch (part.type) {
        case 'text':
        case 'diff':
        case 'terminal':
          return part.text;
        case 'image':
          return '[image: ' + part.ref + ']';
        case 'json':
          return safeStringify(part.value);
        default:
          return '';
      }
    })
    .join('\n');
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
}

function stripDotSlash(value: string): string {
  return value.startsWith('./') ? value.slice(2) : value;
}

function extensionOf(path: string): string | undefined {
  const base = pathBaseName(path);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

// ---------------------------------------------------------------------------
// 公开类型
// ---------------------------------------------------------------------------

export interface CursorToolCallSpec {
  callId: string;
  name: string;
  input: unknown;
  /** 工具调用发生时间（毫秒） */
  atMs: number;
}

export interface CursorToolResultSpec {
  content: IrContent[];
  isError?: boolean;
  /** 工具结果发生时间（毫秒），用于 completedAtMs */
  atMs?: number;
}

export interface ToolFormerWarning {
  code: string;
  message: string;
  severity?: 'info' | 'warning';
}

export interface BuiltToolFormer {
  ok: true;
  data: CursorToolFormerData;
  canonicalName: string;
  tool: number;
  status: CursorToolStatus;
  warnings: ToolFormerWarning[];
}

export interface RejectedToolFormer {
  ok: false;
  reason: 'unsupported' | 'unusable-input';
  detail: string;
  warnings: ToolFormerWarning[];
}

export type BuildToolFormerResult = BuiltToolFormer | RejectedToolFormer;

interface MappedToolInput {
  params: Record<string, unknown>;
  /** 路径（read/edit/delete/list 等） */
  path?: string;
  command?: string;
  /** 完整的新文件内容（edit/write） */
  content?: string;
  /** 替换片段（edit 的 new_string） */
  patchText?: string;
  todos?: Array<Record<string, unknown>>;
  outputMode?: string;
  isWrite?: boolean;
}

interface MappedToolResult {
  result?: unknown;
  additionalData?: Record<string, unknown>;
  /**
   * toolCallBinary 的输入（app 靠它把气泡还原成原生工具卡片）。
   * 没有可用字段时省略，气泡保持纯文本摘要的旧行为。
   */
  toolCallBinary?: ToolCallBinaryInput;
  warnings: ToolFormerWarning[];
}

// ---------------------------------------------------------------------------
// 参数映射
// ---------------------------------------------------------------------------

function mapShellInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const raw = input.command ?? input.cmd ?? input.script ?? input.shell_command;
  let command: string | undefined;
  if (typeof raw === 'string') command = raw;
  else if (Array.isArray(raw)) {
    command = raw
      .map((part) => (typeof part === 'string' ? part : safeStringify(part)))
      .join(' ');
  } else if (isRecord(raw)) command = stringOf(raw.command);
  if (command === undefined || command.trim().length === 0) return undefined;
  const params: Record<string, unknown> = { command };
  const cwd = firstString(input, ['cwd', 'workdir', 'working_directory', 'workingDirectory']);
  if (cwd !== undefined) params.cwd = cwd;
  const isBackground = firstBoolean(input, ['is_background', 'isBackground', 'background']);
  if (isBackground === true) params.isBackground = true;
  const nestedOptions = isRecord(input.options) ? input.options : undefined;
  const timeout =
    firstNumber(input, ['timeout', 'timeout_ms', 'timeoutMs', 'yield_time_ms', 'command_timeout_ms']) ??
    (nestedOptions === undefined
      ? undefined
      : numberOf(nestedOptions.timeout ?? nestedOptions.commandRunTimeoutMs ?? nestedOptions.command_run_timeout_ms));
  if (timeout !== undefined) params.options = { timeout };
  const description = firstString(input, ['description', 'command_description', 'commandDescription', 'explanation']);
  if (description !== undefined) params.commandDescription = description;
  return { params, command };
}

function mapReadInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const path = firstString(input, ['targetFile', 'target_file', 'file_path', 'filePath', 'path', 'absolute_path', 'file']);
  if (path === undefined) return undefined;
  const params: Record<string, unknown> = {
    targetFile: path,
    charsLimit: firstNumber(input, ['charsLimit', 'chars_limit']) ?? 1000000,
    effectiveUri: firstString(input, ['effectiveUri', 'effective_uri']) ?? path,
  };
  const offset = firstNumber(input, ['offset', 'start_line', 'startLine', 'start']);
  // 与 app 的 protobuf JSON 一致：0/false 这类默认值省略（fromJsonString 仍按默认值解释）
  if (offset !== undefined && offset > 0) params.offset = offset;
  const limit = firstNumber(input, ['limit', 'line_count', 'lineCount', 'lines', 'end_line']);
  if (limit !== undefined && limit > 0) params.limit = limit;
  const enableLineNumbers = firstBoolean(input, ['enableLineNumbers', 'enable_line_numbers']);
  if (enableLineNumbers === true) params.enableLineNumbers = true;
  return { params, path };
}

function mapEditInput(input: Record<string, unknown>, isWrite: boolean): MappedToolInput | undefined {
  const path = firstString(input, [
    'relativeWorkspacePath',
    'relative_workspace_path',
    'file_path',
    'filePath',
    'path',
    'targetFile',
    'target_file',
  ]);
  if (path === undefined) return undefined;
  const fullContent = firstString(input, [
    'contentsAfterEdit',
    'contents_after_edit',
    'content',
    'contents',
    'new_content',
    'newContent',
    'file_text',
    'text',
  ]);
  const patchText = firstString(input, ['new_string', 'newString', 'new_text', 'newText', 'new_str', 'replacement', 'new_code']);
  const params: Record<string, unknown> = { relativeWorkspacePath: path, noCodeblock: true, cloudAgentEdit: false };
  const streamingContent = firstString(input, ['streamingContent', 'streaming_content']);
  if (fullContent !== undefined) params.contentsAfterEdit = fullContent;
  else if (patchText !== undefined) params.streamingContent = patchText;
  else if (streamingContent !== undefined) params.streamingContent = streamingContent;
  const resultForModel = firstString(input, ['result_for_model', 'resultForModel']);
  if (resultForModel !== undefined) params.resultForModel = resultForModel;
  if (isWrite && fullContent === undefined) return undefined;
  return { params, path, content: fullContent, patchText, isWrite };
}

function mapGrepInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const rawPattern = input.pattern ?? input.query ?? input.regex ?? input.search_term;
  let pattern: string | undefined;
  if (typeof rawPattern === 'string') pattern = rawPattern;
  else if (Array.isArray(rawPattern)) pattern = rawPattern.map((item) => String(item)).join('|');
  if (pattern === undefined || pattern.length === 0) return undefined;
  const params: Record<string, unknown> = { pattern };
  const path = firstString(input, ['path', 'directory', 'target_directory', 'targetDirectory', 'cwd']);
  if (path !== undefined) params.path = path;
  const glob = firstString(input, ['glob', 'include', 'include_pattern', 'file_pattern', 'filePattern']);
  if (glob !== undefined) params.glob = glob;
  const outputMode = firstString(input, ['output_mode', 'outputMode', 'mode']);
  const normalizedMode =
    outputMode === 'files_with_matches' || outputMode === 'files' || outputMode === 'content' || outputMode === 'count'
      ? outputMode === 'files'
        ? 'files_with_matches'
        : outputMode
      : undefined;
  if (normalizedMode !== undefined) params.outputMode = normalizedMode;
  const contextBefore = firstNumber(input, ['context_before', 'contextBefore', '-B', 'before']);
  const contextAfter = firstNumber(input, ['context_after', 'contextAfter', '-A', 'after']);
  const context = firstNumber(input, ['context', '-C']);
  if (contextBefore !== undefined && contextBefore > 0) params.contextBefore = contextBefore;
  if (contextAfter !== undefined && contextAfter > 0) params.contextAfter = contextAfter;
  if (context !== undefined && context > 0) params.context = context;
  const caseInsensitive = firstBoolean(input, ['case_insensitive', 'caseInsensitive', '-i', 'ignore_case']);
  if (caseInsensitive === true) params.caseInsensitive = true;
  const type = firstString(input, ['type', 'file_type']);
  if (type !== undefined) params.type = type;
  const headLimit = firstNumber(input, ['head_limit', 'headLimit', 'limit']);
  if (headLimit !== undefined && headLimit > 0) params.headLimit = headLimit;
  const multiline = firstBoolean(input, ['multiline', 'multi_line']);
  if (multiline === true) params.multiline = true;
  const offset = firstNumber(input, ['offset']);
  if (offset !== undefined && offset > 0) params.offset = offset;
  const ignoreGlobs = stringArrayOf(input.ignore_globs ?? input.ignoreGlobs);
  if (ignoreGlobs !== undefined) params.ignoreGlobs = ignoreGlobs;
  return { params, path, outputMode: normalizedMode ?? 'content' };
}

function mapGlobInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const pattern = firstString(input, ['globPattern', 'glob_pattern', 'pattern', 'glob', 'query']);
  if (pattern === undefined) return undefined;
  const targetDirectory =
    firstString(input, ['targetDirectory', 'target_directory', 'path', 'cwd', 'directory', 'root']) ?? '.';
  return { params: { targetDirectory, globPattern: pattern }, path: targetDirectory };
}

function mapListInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const targetDirectory =
    firstString(input, ['targetDirectory', 'target_directory', 'path', 'directory', 'dir', 'cwd']) ?? '.';
  const params: Record<string, unknown> = { targetDirectory };
  const ignoreGlobs = stringArrayOf(input.ignore_globs ?? input.ignoreGlobs);
  if (ignoreGlobs !== undefined) params.ignoreGlobs = ignoreGlobs;
  return { params, path: targetDirectory };
}

function mapDeleteInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const path = firstString(input, [
    'relativeWorkspacePath',
    'relative_workspace_path',
    'file_path',
    'filePath',
    'path',
    'targetFile',
    'target_file',
  ]);
  if (path === undefined) return undefined;
  return { params: { relativeWorkspacePath: path }, path };
}

function normalizeTodoStatus(value: unknown): string {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (text === 'in_progress' || text === 'in-progress' || text === 'running' || text === 'active') return 'in_progress';
  if (text === 'completed' || text === 'done' || text === 'complete') return 'completed';
  if (text === 'cancelled' || text === 'canceled' || text === 'blocked') return 'cancelled';
  return 'pending';
}

function mapTodoInput(input: Record<string, unknown>): MappedToolInput | undefined {
  const rawTodos = input.todos ?? input.items ?? input.plan;
  if (!Array.isArray(rawTodos)) return undefined;
  const todos: Array<Record<string, unknown>> = [];
  rawTodos.forEach((item, index) => {
    if (isRecord(item)) {
      const content = stringOf(item.content) ?? stringOf(item.step) ?? stringOf(item.title) ?? stringOf(item.text);
      if (content === undefined) return;
      todos.push({
        id: stringOf(item.id) ?? 'todo-' + String(index + 1),
        content,
        status: normalizeTodoStatus(item.status),
      });
      return;
    }
    if (typeof item === 'string' && item.trim().length > 0) {
      todos.push({ id: 'todo-' + String(index + 1), content: item, status: 'pending' });
    }
  });
  const merge = firstBoolean(input, ['merge']) ?? false;
  return { params: { todos, merge }, todos };
}

function mapInput(kind: CursorToolKind, input: Record<string, unknown> | undefined): MappedToolInput | undefined {
  if (input === undefined) {
    if (kind === 'list') return mapListInput({});
    return undefined;
  }
  switch (kind) {
    case 'shell':
      return mapShellInput(input);
    case 'read':
      return mapReadInput(input);
    case 'edit':
      return mapEditInput(input, false);
    case 'write':
      return mapEditInput(input, true);
    case 'grep':
      return mapGrepInput(input);
    case 'glob':
      return mapGlobInput(input);
    case 'list':
      return mapListInput(input);
    case 'delete':
      return mapDeleteInput(input);
    case 'todo':
      return mapTodoInput(input);
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// 结果映射
// ---------------------------------------------------------------------------

function shellResult(text: string, isError: boolean, exitCode: number): Record<string, unknown> {
  return {
    output: text,
    exitCode,
    rejected: false,
    notInterrupted: true,
    outputRaw: text,
  };
}

interface GrepCounts {
  counts: Map<string, number>;
  totalMatches: number;
}

/** grep 结果文本 → 每文件命中数（additionalData 摘要用） */
function collectGrepCounts(text: string, outputMode: string | undefined): GrepCounts {
  const mode = outputMode ?? 'content';
  const lines = splitLines(text);
  const counts = new Map<string, number>();
  let totalMatches = 0;
  if (mode === 'count') {
    for (const line of lines) {
      const match = /^(.*?):(\d+)$/.exec(line);
      if (match !== null) {
        const file = match[1] as string;
        const count = Number(match[2]);
        counts.set(file, (counts.get(file) ?? 0) + (Number.isFinite(count) ? count : 0));
        totalMatches += Number.isFinite(count) ? count : 0;
      }
    }
  } else if (mode === 'files_with_matches') {
    for (const line of lines) {
      const file = stripDotSlash(line);
      counts.set(file, 1);
      totalMatches += 1;
    }
  } else {
    for (const line of lines) {
      const match = /^(.*?):(\d+):/.exec(line);
      if (match !== null) {
        const file = match[1] as string;
        counts.set(file, (counts.get(file) ?? 0) + 1);
      } else {
        const file = stripDotSlash(line);
        counts.set(file, (counts.get(file) ?? 0) + 1);
      }
      totalMatches += 1;
    }
  }
  return { counts, totalMatches };
}

function buildGrepSummary(
  text: string,
  params: Record<string, unknown>,
  outputMode: string | undefined,
): Record<string, unknown> {
  const pattern = typeof params.pattern === 'string' ? params.pattern : '';
  const path = typeof params.path === 'string' ? params.path : undefined;
  const mode = outputMode ?? 'content';
  const { counts, totalMatches } = collectGrepCounts(text, outputMode);
  const topFiles = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([uri, matchCount]) => ({ uri, matchCount }));
  const summary: Record<string, unknown> = {
    isPruned: true,
    pattern,
    outputMode: mode,
    totalFiles: counts.size,
    totalMatches,
    topFiles,
  };
  if (path !== undefined && path.length > 0) summary.path = path;
  return summary;
}

function buildGlobDirectories(text: string, json: unknown, targetDirectory: string): Array<Record<string, unknown>> {
  if (isRecord(json) && Array.isArray(json.directories)) {
    const out: Array<Record<string, unknown>> = [];
    for (const directory of json.directories) {
      if (!isRecord(directory)) continue;
      const absPath = typeof directory.absPath === 'string' ? directory.absPath : targetDirectory;
      const files: Array<Record<string, unknown>> = [];
      if (Array.isArray(directory.files)) {
        for (const file of directory.files) {
          if (isRecord(file) && typeof file.relPath === 'string') files.push({ relPath: file.relPath });
          else if (typeof file === 'string') files.push({ relPath: file });
        }
      }
      const entry: Record<string, unknown> = { absPath, files };
      if (typeof directory.totalFiles === 'number') entry.totalFiles = directory.totalFiles;
      else entry.totalFiles = files.length;
      if (directory.ripgrepTruncated === true) entry.ripgrepTruncated = true;
      out.push(entry);
    }
    return out;
  }
  const relPaths: string[] = [];
  if (isRecord(json) && Array.isArray(json.files)) {
    for (const file of json.files) {
      if (typeof file === 'string') relPaths.push(stripDotSlash(file));
      else if (isRecord(file) && typeof file.relPath === 'string') relPaths.push(file.relPath);
      else if (isRecord(file) && typeof file.path === 'string') relPaths.push(file.path);
    }
  }
  if (relPaths.length === 0) {
    for (const line of splitLines(text)) {
      const cleaned = stripDotSlash(line);
      const prefix = targetDirectory.endsWith('/') ? targetDirectory : targetDirectory + '/';
      relPaths.push(cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned);
    }
  }
  return [
    {
      absPath: targetDirectory,
      files: relPaths.map((relPath) => ({ relPath })),
      totalFiles: relPaths.length,
    },
  ];
}

function buildListSummary(
  text: string,
  json: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const rootPath = typeof params.targetDirectory === 'string' ? params.targetDirectory : '.';
  const topEntries: Array<Record<string, unknown>> = [];
  const extensionCounts: Record<string, number> = {};
  let totalDirs = 0;
  let totalFiles = 0;

  const walk = (node: Record<string, unknown>, prefix: string): void => {
    const childrenDirs = Array.isArray(node.childrenDirs) ? node.childrenDirs : [];
    const childrenFiles = Array.isArray(node.childrenFiles) ? node.childrenFiles : [];
    for (const dir of childrenDirs) {
      if (!isRecord(dir)) continue;
      totalDirs += 1;
      const absPath = typeof dir.absPath === 'string' ? dir.absPath : prefix;
      if (topEntries.length < 100) topEntries.push({ path: absPath, isDir: true });
      walk(dir, absPath);
    }
    for (const file of childrenFiles) {
      if (!isRecord(file) || typeof file.name !== 'string') continue;
      totalFiles += 1;
      const filePath = prefix.endsWith('/') ? prefix + file.name : prefix + '/' + file.name;
      if (topEntries.length < 100) topEntries.push({ path: filePath, isDir: false });
      const ext = extensionOf(file.name);
      if (ext !== undefined) extensionCounts[ext] = (extensionCounts[ext] ?? 0) + 1;
    }
  };

  if (isRecord(json) && isRecord(json.directoryTreeRoot)) {
    const root = json.directoryTreeRoot;
    walk(root, typeof root.absPath === 'string' ? root.absPath : rootPath);
  } else {
    for (const line of splitLines(text)) {
      const raw = line.replace(/\s+$/, '');
      if (raw.length === 0) continue;
      const isDir = raw.endsWith('/') || raw.endsWith('/.') || raw.endsWith('\\') || raw.endsWith('\\.');
      const cleaned = isDir ? raw.replace(/[/\\]+$/, '') : raw;
      if (isDir) totalDirs += 1;
      else {
        totalFiles += 1;
        const ext = extensionOf(cleaned);
        if (ext !== undefined) extensionCounts[ext] = (extensionCounts[ext] ?? 0) + 1;
      }
      const fullPath =
        isAbsolutePath(cleaned) || rootPath === '.' || rootPath === ''
          ? cleaned
          : rootPath.replace(/[/\\]+$/, '') + '/' + cleaned;
      if (topEntries.length < 100) topEntries.push({ path: fullPath, isDir });
    }
  }

  return {
    isPruned: true,
    rootPath,
    totalDirs,
    totalFiles,
    topEntries,
    extensionCounts,
  };
}

// ---------------------------------------------------------------------------
// toolCallBinary 的输入（每个工具只填「确实来自 IR」的字段）
// ---------------------------------------------------------------------------

/** single-file glob 结果很多时截断，避免 toolCallBinary 比会话本身还大 */
const MAX_GLOB_BINARY_FILES = 2000;
/** grep 的 workspace_results 只写每文件命中数，最多这么多文件 */
const MAX_GREP_BINARY_FILES = 200;
/** ls 树最多展开这么多节点，避免深层目录把 binary 撑爆 */
const MAX_LS_BINARY_NODES = 500;

interface LsMutableNode {
  absPath: string;
  files: string[];
  dirs: Map<string, LsMutableNode>;
}

function joinPath(parent: string, name: string): string {
  if (parent.length === 0 || parent === '.') return name;
  return parent.endsWith('/') ? parent + name : parent + '/' + name;
}

function relativeSegments(entryPath: string, rootPath: string): string[] {
  const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  let path = entryPath.replace(/\\/g, '/');
  if (root.length > 0 && root !== '.' && path.startsWith(root + '/')) path = path.slice(root.length + 1);
  else if (root.length > 0 && root !== '.' && path === root) return [];
  else if (path.startsWith('./')) path = path.slice(2);
  return path.split('/').filter((segment) => segment.length > 0 && segment !== '.');
}

/**
 * additionalData 的 topEntries（扁平的 path/isDir）→ LsDirectoryTreeNode 需要的树。
 * app 的 ls 卡片只用 absPath / childrenDirs / childrenFiles 三样，这里就只建这三样。
 */
function buildLsTree(
  rootPath: string,
  entries: Array<{ path: string; isDir: boolean }>,
): LsTreeNodeInput | undefined {
  const root: LsMutableNode = { absPath: rootPath, files: [], dirs: new Map() };
  let nodes = 1;
  for (const entry of entries) {
    const segments = relativeSegments(entry.path, rootPath);
    if (segments.length === 0) continue;
    let node = root;
    let ok = true;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index] as string;
      let child = node.dirs.get(segment);
      if (child === undefined) {
        if (nodes >= MAX_LS_BINARY_NODES) {
          ok = false;
          break;
        }
        child = { absPath: joinPath(node.absPath, segment), files: [], dirs: new Map() };
        node.dirs.set(segment, child);
        nodes += 1;
      }
      node = child;
    }
    if (!ok) break;
    const leaf = segments[segments.length - 1] as string;
    if (entry.isDir) {
      if (!node.dirs.has(leaf)) {
        if (nodes >= MAX_LS_BINARY_NODES) break;
        node.dirs.set(leaf, { absPath: joinPath(node.absPath, leaf), files: [], dirs: new Map() });
        nodes += 1;
      }
    } else if (!node.files.includes(leaf)) {
      node.files.push(leaf);
    }
  }
  const freeze = (node: LsMutableNode): LsTreeNodeInput => {
    const dirs = [...node.dirs.values()].map(freeze);
    return { absPath: node.absPath, files: [...node.files], dirs };
  };
  return freeze(root);
}

/**
 * 结果文本里不像文件名的行（命中的代码正文、分页提示、rg 分隔符）不该进
 * GrepCountResult：会渲染成假文件。这里只做展示层过滤，additionalData 摘要不变。
 */
function isPlausibleGrepFile(file: string): boolean {
  if (file.length === 0 || file === '--') return false;
  if (file.startsWith('[') || file.startsWith('…') || file.startsWith('...')) return false;
  return !/\s/.test(file);
}

/**
 * toolCallBinary 专用的更严格解析：同时认 Cursor/Claude 的 `file:line:content`
 * 和 ripgrep 无 heading 的 `file-line-content`（DSH 的 grep 结果就是后者）。
 * 解析不出就返回空 Map，由调用方回退到宏观摘要。
 */
function collectGrepBinaryCounts(text: string, outputMode: string | undefined): Map<string, number> {
  const mode = outputMode ?? 'content';
  const counts = new Map<string, number>();
  const add = (file: string, count: number): void => {
    if (!isPlausibleGrepFile(file) || !Number.isFinite(count) || count <= 0) return;
    counts.set(file, (counts.get(file) ?? 0) + count);
  };
  for (const line of splitLines(text)) {
    if (mode === 'files_with_matches') {
      add(stripDotSlash(line), 1);
      continue;
    }
    if (mode === 'count') {
      const match = /^(.*?):(\d+)$/.exec(line);
      if (match !== null) add(match[1] as string, Number(match[2]));
      continue;
    }
    const match = /^(.*?):(\d+):(.*)$/.exec(line) ?? /^(.*?)-(\d+)-(.*)$/.exec(line);
    if (match !== null) add(match[1] as string, 1);
  }
  return counts;
}

function grepBinaryCounts(counts: Map<string, number>): {
  fileCounts: Array<{ file: string; count: number }>;
  totalFiles: number;
  totalMatches: number;
} {
  const all = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const plausible = all.filter(([file]) => isPlausibleGrepFile(file));
  const kept = plausible.length > 0 ? plausible : all;
  return {
    fileCounts: kept.slice(0, MAX_GREP_BINARY_FILES).map(([file, count]) => ({ file, count })),
    totalFiles: kept.length,
    totalMatches: kept.reduce((sum, [, count]) => sum + count, 0),
  };
}

function grepBinaryBase(mapped: MappedToolInput): ToolCallBinaryInput & { kind: 'grep' } {
  const params = mapped.params;
  const pattern = typeof params.pattern === 'string' ? params.pattern : '';
  const path = typeof params.path === 'string' ? params.path : undefined;
  const glob = typeof params.glob === 'string' ? params.glob : undefined;
  const outputMode = typeof params.outputMode === 'string' ? params.outputMode : mapped.outputMode;
  return {
    kind: 'grep',
    pattern,
    ...(path !== undefined ? { path } : {}),
    ...(glob !== undefined ? { glob } : {}),
    ...(outputMode !== undefined ? { outputMode } : {}),
    ...(params.caseInsensitive === true ? { caseInsensitive: true } : {}),
    ...(typeof params.headLimit === 'number' ? { headLimit: params.headLimit } : {}),
    ...(params.multiline === true ? { multiline: true } : {}),
  };
}

/** 参数够就能写的「只有 args」的 binary（工具还没结果时用） */
function cancelledToolCallBinary(
  kind: CursorToolKind,
  mapped: MappedToolInput | undefined,
): ToolCallBinaryInput | undefined {
  if (mapped === undefined) return undefined;
  switch (kind) {
    case 'shell':
      return mapped.command !== undefined ? { kind: 'shell', command: mapped.command } : undefined;
    case 'read':
      return mapped.path !== undefined ? { kind: 'read', path: mapped.path } : undefined;
    case 'grep':
      return grepBinaryBase(mapped);
    case 'glob':
      return {
        kind: 'glob',
        pattern: String(mapped.params.globPattern ?? ''),
        targetDirectory: String(mapped.params.targetDirectory ?? '.'),
      };
    case 'list':
      return { kind: 'ls', path: mapped.path ?? '.' };
    case 'delete':
      return mapped.path !== undefined ? { kind: 'delete', path: mapped.path } : undefined;
    default:
      // edit/write 只在有 diff 时才写 binary（缺 diff 时保持旧的纯文本行为）
      return undefined;
  }
}

function resultDiffTexts(content: IrContent[]): string[] {
  const texts: string[] = [];
  for (const part of content) {
    if (part.type === 'diff' && typeof part.text === 'string' && part.text.trim().length > 0) texts.push(part.text);
  }
  return texts;
}

/**
 * IR 的 diff block → Cursor 的 additionalData.precomputedDiff。
 *
 * 之所以走 precomputedDiff 而不是 beforeContentId/afterContentId：Cursor 原生
 * 的 diff 卡片在缺少全文时会从 diff 文本生成 precomputedDiff（bundle 的
 * editToolDiffFallback.js），UI 直接消费它；content id 需要
 * composer.content.<sha256> 全文 blob，IR 里没有可靠来源，不伪造。
 */
function editDiffAdditionalData(
  mapped: MappedToolInput,
  result: CursorToolResultSpec,
  isError: boolean,
  warnings: ToolFormerWarning[],
): { additionalData?: Record<string, unknown>; binary?: EditToolBinaryInput } {
  const diffTexts = resultDiffTexts(result.content);
  if (diffTexts.length === 0) {
    warnings.push({
      code: 'cursor.edit-diff-unavailable',
      message:
        mapped.isWrite === true
          ? 'Write 只有 after 全文，没有 before 全文或 composer.content 文件 blob；为避免伪造 diff，Cursor 气泡只写路径/结果'
          : 'IR 的 tool_result 没有 diff block，也没有 before/after 文件全文；Cursor 只能显示路径/结果，无法生成可展开 diff（原生需要 diff 文本，或 beforeContentId/afterContentId 引用的文件 blob）',
      severity: 'warning',
    });
    return {};
  }
  if (isError) {
    warnings.push({
      code: 'cursor.edit-diff-error-result',
      message: '工具结果是错误态，diff block 未写入 additionalData.precomputedDiff',
      severity: 'info',
    });
    return {};
  }
  if (diffTexts.length > 1) {
    warnings.push({
      code: 'cursor.edit-diff-multiple',
      message: '工具结果有多个 diff block，一个 Cursor edit 气泡只能展示一个文件；只映射第一个',
      severity: 'warning',
    });
  }
  const parsed = parseUnifiedDiff(diffTexts[0] as string);
  if (parsed === undefined) {
    warnings.push({
      code: 'cursor.edit-diff-unusable',
      message: 'diff block 里没有可解析的统一 diff 行，未写入 additionalData.precomputedDiff',
      severity: 'warning',
    });
    return {};
  }
  if (!parsed.hasChanges) {
    warnings.push({
      code: 'cursor.edit-diff-empty',
      message: 'diff block 没有实际增删行（全部是 context），未写入 additionalData.precomputedDiff',
      severity: 'warning',
    });
    return {};
  }
  warnings.push({
    code: 'cursor.edit-diff-mapped',
    message:
      'diff 文本已按 Cursor 的 diff fallback 写成 additionalData.precomputedDiff；' +
      '没有 before/after 文件全文，未写 composer.content blob 与 beforeContentId/afterContentId' +
      '（diff 卡片可展开，但打开文件/checkpoint 类操作没有内容引用）',
    severity: 'info',
  });
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of parsed.lines) {
    if (line.type === 'added') linesAdded += 1;
    else if (line.type === 'removed') linesRemoved += 1;
  }
  return {
    additionalData: { precomputedDiff: parsed },
    binary: {
      path: stringOf(mapped.params['relativeWorkspacePath']) ?? mapped.path ?? 'file',
      linesAdded,
      linesRemoved,
      diffText: diffTexts[0] as string,
    },
  };
}

function mapResult(
  kind: CursorToolKind,
  mapped: MappedToolInput,
  result: CursorToolResultSpec | undefined,
  call: CursorToolCallSpec,
): MappedToolResult {
  const warnings: ToolFormerWarning[] = [];
  const text = result === undefined ? '' : irContentText(result.content);
  const json = result === undefined ? undefined : contentJson(result.content);
  const isError = result?.isError === true;

  if (result === undefined) {
    const binary = cancelledToolCallBinary(kind, mapped);
    const withBinary = binary === undefined ? {} : { toolCallBinary: binary };
    if (kind === 'shell') return { additionalData: { status: 'cancelled' }, ...withBinary, warnings };
    return { ...withBinary, warnings };
  }

  switch (kind) {
    case 'shell': {
      const additionalData: Record<string, unknown> = {
        status: isError ? 'error' : 'success',
        startedAtMs: call.atMs,
      };
      let output = text;
      let exitCode = isError ? 1 : 0;
      if (isRecord(json)) {
        if (typeof json.output === 'string') output = json.output;
        if (typeof json.exitCode === 'number') exitCode = json.exitCode;
        else if (typeof json.exit_code === 'number') exitCode = json.exit_code;
      }
      const options = isRecord(mapped.params.options) ? mapped.params.options : undefined;
      const binary: ToolCallBinaryInput = {
        kind: 'shell',
        command: mapped.command ?? '',
        ...(typeof mapped.params.cwd === 'string' ? { workingDirectory: mapped.params.cwd } : {}),
        ...(typeof mapped.params.commandDescription === 'string' ? { description: mapped.params.commandDescription } : {}),
        ...(options !== undefined && typeof options.timeout === 'number' ? { timeoutMs: options.timeout } : {}),
        ...(mapped.params.isBackground === true ? { isBackground: true } : {}),
        outcome: { ok: !isError, output, exitCode },
      };
      return { result: shellResult(output, isError, exitCode), additionalData, toolCallBinary: binary, warnings };
    }
    case 'read': {
      let contents = text;
      if (isRecord(json) && typeof json.contents === 'string') contents = json.contents;
      const resultObj: Record<string, unknown> = { contents };
      if (isRecord(json) && typeof json.totalLinesInFile === 'number') resultObj.totalLinesInFile = json.totalLinesInFile;
      const offset = numberOf(mapped.params.offset);
      const limit = numberOf(mapped.params.limit);
      const totalLines = isRecord(json) && typeof json.totalLinesInFile === 'number' ? json.totalLinesInFile : undefined;
      const binary: ToolCallBinaryInput = {
        kind: 'read',
        path: mapped.path ?? (typeof mapped.params.targetFile === 'string' ? mapped.params.targetFile : ''),
        ...(offset !== undefined && offset > 0 ? { offset } : {}),
        ...(limit !== undefined && limit > 0 ? { limit } : {}),
        outcome: isError
          ? { ok: false, errorMessage: text }
          : { ok: true, ...(totalLines !== undefined ? { totalLines } : {}) },
      };
      return { result: resultObj, toolCallBinary: binary, warnings };
    }
    case 'edit':
    case 'write': {
      // resultForModel 是模型可见的结果文本；diff block 单独进 precomputedDiff，
      // 不把它重复塞进 resultForModel。
      const modelText = irContentText(result.content.filter((part) => part.type !== 'diff'));
      const resultObj: Record<string, unknown> = {
        rejected: false,
        resultForModel: modelText,
      };
      if (mapped.content !== undefined) {
        resultObj.contentsAfterEdit = mapped.content;
        if (mapped.isWrite === true) resultObj.fileWasCreated = true;
      }
      // 读取方向会产出 [diff, json] 两个 block；json 仍可用于 fileWasCreated 等元数据。
      const editJson = result === undefined ? undefined : contentJson(result.content, true);
      if (isRecord(editJson)) {
        if (typeof editJson.fileWasCreated === 'boolean') resultObj.fileWasCreated = editJson.fileWasCreated;
        if (typeof editJson.contentsAfterEdit === 'string') {
          resultObj.contentsAfterEdit = editJson.contentsAfterEdit;
          if (mapped.isWrite === true) resultObj.fileWasCreated = true;
        }
        if (typeof editJson.detectedLanguage === 'string') resultObj.detectedLanguage = editJson.detectedLanguage;
      }
      const outcome = editDiffAdditionalData(mapped, result, isError, warnings);
      if (mapped.isWrite === true) {
        warnings.push({
          code: 'cursor.write-mapped-to-edit',
          message: 'Write 工具按 Cursor 的 edit_file_v2 + fileWasCreated 近似写入（内容保留；有 diff 时另写 precomputedDiff）',
          severity: 'info',
        });
      }
      return {
        result: resultObj,
        ...(outcome.additionalData !== undefined ? { additionalData: outcome.additionalData } : {}),
        ...(outcome.binary !== undefined ? { toolCallBinary: { kind: 'edit' as const, ...outcome.binary } } : {}),
        warnings,
      };
    }
    case 'grep': {
      // 错误文本不是 grep 结果，别把它解析成 totalFiles/topFiles；错误信息在 error 字段里。
      const base = grepBinaryBase(mapped);
      if (isError) {
        return { toolCallBinary: { ...base, errorMessage: text }, warnings };
      }
      // 从原生 Cursor 读回来的摘要已经是我们需要的形状，直接复用。
      if (isRecord(json) && json.isPruned === true) {
        const fileCounts: Array<{ file: string; count: number }> = [];
        for (const item of Array.isArray(json.topFiles) ? json.topFiles : []) {
          if (!isRecord(item)) continue;
          const file = stringOf(item.uri);
          const count = numberOf(item.matchCount);
          if (file !== undefined && count !== undefined && isPlausibleGrepFile(file)) {
            fileCounts.push({ file, count });
          }
        }
        const totalFiles = numberOf(json.totalFiles);
        const totalMatches = numberOf(json.totalMatches);
        return {
          additionalData: json,
          toolCallBinary: {
            ...base,
            ...(fileCounts.length > 0 ? { fileCounts } : {}),
            ...(totalFiles !== undefined ? { totalFiles } : {}),
            ...(totalMatches !== undefined ? { totalMatches } : {}),
          },
          warnings,
        };
      }
      // additionalData 保持原摘要；binary 用更严格的解析，解析不出再回退到摘要计数。
      const strictCounts = collectGrepBinaryCounts(text, mapped.outputMode);
      const counts = strictCounts.size > 0 ? strictCounts : collectGrepCounts(text, mapped.outputMode).counts;
      return {
        additionalData: buildGrepSummary(text, mapped.params, mapped.outputMode),
        toolCallBinary: { ...base, ...grepBinaryCounts(counts) },
        warnings,
      };
    }
    case 'glob': {
      const targetDirectory =
        typeof mapped.params.targetDirectory === 'string' ? mapped.params.targetDirectory : '.';
      const pattern = typeof mapped.params.globPattern === 'string' ? mapped.params.globPattern : '';
      if (isError) {
        return { toolCallBinary: { kind: 'glob', pattern, targetDirectory, errorMessage: text }, warnings };
      }
      const directories = buildGlobDirectories(text, json, targetDirectory);
      const files: string[] = [];
      for (const directory of directories) {
        for (const file of Array.isArray(directory.files) ? directory.files : []) {
          if (isRecord(file) && typeof file.relPath === 'string') files.push(file.relPath);
        }
      }
      const truncated = files.length > MAX_GLOB_BINARY_FILES;
      return {
        result: { directories },
        toolCallBinary: {
          kind: 'glob',
          pattern,
          targetDirectory,
          files: truncated ? files.slice(0, MAX_GLOB_BINARY_FILES) : files,
          totalFiles: files.length,
          ...(truncated ? { clientTruncated: true } : {}),
        },
        warnings,
      };
    }
    case 'list': {
      const lsPath = mapped.path ?? (typeof mapped.params.targetDirectory === 'string' ? mapped.params.targetDirectory : '.');
      if (isError) {
        return { toolCallBinary: { kind: 'ls', path: lsPath, errorMessage: text }, warnings };
      }
      const pruned = isRecord(json) && json.isPruned === true;
      const summary = pruned ? (json as Record<string, unknown>) : buildListSummary(text, json, mapped.params);
      const rootPath = typeof summary.rootPath === 'string' ? summary.rootPath : lsPath;
      const entries: Array<{ path: string; isDir: boolean }> = [];
      for (const item of Array.isArray(summary.topEntries) ? summary.topEntries : []) {
        if (!isRecord(item) || typeof item.path !== 'string') continue;
        entries.push({ path: item.path, isDir: item.isDir === true });
      }
      const root = buildLsTree(rootPath, entries);
      return {
        additionalData: summary,
        toolCallBinary: { kind: 'ls', path: rootPath, ...(root !== undefined ? { root } : {}) },
        warnings,
      };
    }
    case 'delete': {
      let fileNonExistent = false;
      if (isError) fileNonExistent = /not\s*found|no such file|does not exist/i.test(text);
      const deletePath = mapped.path ?? String(mapped.params.relativeWorkspacePath ?? '');
      return {
        result: { rejected: false, fileNonExistent, fileDeletedSuccessfully: !isError },
        toolCallBinary: {
          kind: 'delete',
          path: deletePath,
          outcome: isError ? { ok: false, notFound: fileNonExistent, errorMessage: text } : { ok: true },
        },
        warnings,
      };
    }
    case 'todo': {
      let todos = mapped.todos ?? [];
      if (isRecord(json) && Array.isArray(json.finalTodos)) {
        const finalTodos: Array<Record<string, unknown>> = [];
        for (const item of json.finalTodos) {
          if (!isRecord(item)) continue;
          const content = stringOf(item.content) ?? stringOf(item.step) ?? stringOf(item.title);
          if (content === undefined) continue;
          finalTodos.push({
            id: stringOf(item.id) ?? 'todo-' + String(finalTodos.length + 1),
            content,
            status: normalizeTodoStatus(item.status),
          });
        }
        if (finalTodos.length > 0) todos = finalTodos;
      }
      const resultObj: Record<string, unknown> = {
        success: !isError,
        finalTodos: todos,
        initialTodos: todos,
        wasMerge: false,
      };
      if (isRecord(json) && typeof json.success === 'boolean') resultObj.success = json.success;
      return { result: resultObj, warnings };
    }
    default:
      return { warnings };
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

function emptyToUndefined<T extends Record<string, unknown>>(value: T): T | undefined {
  return Object.keys(value).length === 0 ? undefined : value;
}

function toolExtension(
  call: CursorToolCallSpec,
  result: CursorToolResultSpec | undefined,
): Record<string, unknown> {
  const extension: Record<string, unknown> = { v: 1, name: call.name };
  if (call.input !== undefined) extension.input = call.input;
  if (result !== undefined) {
    extension.content = result.content;
    extension.isError = result.isError === true;
  }
  return extension;
}

export function buildCursorToolFormerData(
  call: CursorToolCallSpec,
  result: CursorToolResultSpec | undefined,
  options?: { normalizeTools?: boolean },
): BuildToolFormerResult {
  let definition = resolveCursorTool(call.name);
  let effectiveInput: unknown = call.input;
  let normalizedViaCore = false;
  if (definition === undefined && options?.normalizeTools !== false) {
    const classified = classifyTool(call.name, call.input);
    const rendered = classified === undefined ? undefined : renderTool('generic', classified);
    if (classified !== undefined && rendered !== undefined) {
      const targetKind = classified.kind === 'list' ? 'list' : classified.kind;
      const fallback = TOOL_DEFINITIONS.find((item) => item.kind === targetKind);
      if (fallback !== undefined) {
        definition = fallback;
        effectiveInput = rendered.input;
        normalizedViaCore = true;
      }
    }
  }
  if (definition === undefined) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: call.name,
      warnings: [
        {
          code: 'cursor.tool-call-unsupported',
          message: '该工具在 Cursor 3.25.9 里没有已确认的 toolFormerData 编码，调用与结果已显式丢弃',
          severity: 'warning',
        },
      ],
    };
  }
  let input = effectiveInput === undefined ? undefined : recordOf(effectiveInput);
  if (input === undefined && typeof effectiveInput === 'string') {
    input = stringInput(definition.kind, effectiveInput);
  }
  let mapped = mapInput(definition.kind, input);
  if (mapped === undefined && definition.kind === 'write') {
    // Write 至少要拿到路径和内容；mapEditInput 已经检查 content。
    mapped = mapEditInput(input ?? {}, true);
  }
  if (mapped === undefined) {
    return {
      ok: false,
      reason: 'unusable-input',
      detail: definition.cursorName,
      warnings: [
        {
          code: 'cursor.tool-input-unusable',
          message: '工具参数缺少可编码字段（如 command/path/pattern），调用已显式丢弃',
          severity: 'warning',
        },
      ],
    };
  }

  const mappedResult = mapResult(definition.kind, mapped, result, call);
  const status: CursorToolStatus = result === undefined ? 'cancelled' : result.isError === true ? 'error' : 'completed';
  const errorText = result?.isError === true ? irContentText(result.content) : '';
  const data: CursorToolFormerData = {
    toolCallId: call.callId,
    toolIndex: 0,
    modelCallId: call.callId,
    status,
    name: definition.cursorName,
    rawArgs: call.input === undefined ? '{}' : typeof call.input === 'string' ? call.input : safeStringify(call.input),
    tool: definition.tool,
    params: safeStringify(mapped.params),
    ...(mappedResult.result !== undefined ? { result: safeStringify(mappedResult.result) } : {}),
    ...(result?.isError === true
      ? {
          error: safeStringify({
            clientVisibleErrorMessage: errorText,
            modelVisibleErrorMessage: errorText,
          }),
        }
      : {}),
    ...(mappedResult.additionalData !== undefined
      ? { additionalData: emptyToUndefined(mappedResult.additionalData) }
      : {}),
    ...(mappedResult.toolCallBinary !== undefined
      ? { toolCallBinary: encodeToolCallBinary(mappedResult.toolCallBinary) }
      : {}),
    _sessionport: toolExtension(call, result),
  };
  const additional = data.additionalData;
  if (additional === undefined) delete data.additionalData;

  const warnings = [...mappedResult.warnings];
  if (normalizedViaCore) {
    warnings.push({
      code: 'cursor.tool-normalized',
      message: '工具调用已改写为目标端原生工具（--raw-tools 可关闭）',
      severity: 'info',
    });
  }

  return {
    ok: true,
    data,
    canonicalName: definition.cursorName,
    tool: definition.tool,
    status,
    warnings,
  };
}
