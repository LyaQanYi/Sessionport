import type { LossCollector } from './loss.ts';
import { pathBaseName } from './paths.ts';

export type CanonicalTool =
  | { kind: 'shell'; command: string; cwd?: string; timeoutMs?: number; description?: string }
  | { kind: 'read'; path: string; offset?: number; limit?: number }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'edit'; path: string; oldText: string; newText: string; replaceAll?: boolean }
  | { kind: 'patch'; patch: string }
  | {
      kind: 'grep';
      pattern: string;
      path?: string;
      glob?: string;
      caseInsensitive?: boolean;
      outputMode?: 'content' | 'files_with_matches' | 'count';
    }
  | { kind: 'glob'; pattern: string; path?: string }
  | { kind: 'list'; path: string }
  | { kind: 'todo'; todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> };

export type ToolRenderTarget = 'claude-code' | 'codex' | 'opencode' | 'kimi-code' | 'command-code' | 'qoder' | 'qoder-cn' | 'workbuddy' | 'step-code' | 'devin' | 'generic';

export interface RenderedTool {
  name: string;
  input: unknown;
  custom?: boolean;
}

export interface NormalizeResult {
  name: string;
  input: unknown;
  custom?: boolean;
  status: 'native' | 'normalized' | 'unmapped' | 'skipped';
  /** 跨源归一时因目标工具不支持而被丢弃的源字段名列表（非空时存在） */
  droppedFields?: string[];
}

export function normalizeToolKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

const SAFE_UNQUOTED_ARG_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;

function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''";
  if (SAFE_UNQUOTED_ARG_RE.test(token)) return token;
  return shellQuote(token);
}

/** 源端 shell `timeout` 字段以秒（而非毫秒）为单位的 harness 集合 */
const SECONDS_TIMEOUT_AGENTS = new Set(['kimi-code', 'step-code']);

const SHELL_ALIASES = new Set([
  'bash',
  'shell',
  'shellcommand',
  'exec',
  'execcommand',
  'runterminalcommand',
  'runterminalcommandv2',
  'terminal',
  'runcommand',
  'localshell',
]);

const READ_ALIASES = new Set(['read', 'readfile', 'readfilev2', 'view', 'viewfile', 'openfile']);
const WRITE_ALIASES = new Set(['write', 'writefile', 'writetofile', 'createfile', 'savefile']);
const EDIT_ALIASES = new Set(['edit', 'editfile', 'editfilev2', 'replacefilecontent', 'strreplace', 'strreplaceeditor']);
const PATCH_ALIASES = new Set(['applypatch']);
const GREP_ALIASES = new Set(['grep', 'ripgrep', 'ripgrepsearch', 'ripgreprawsearch', 'grepsearch', 'rg']);
const GLOB_ALIASES = new Set(['glob', 'globfilesearch', 'filesearch', 'globsearch', 'findbyname', 'findfilebyname', 'find']);
const LIST_ALIASES = new Set(['ls', 'list', 'listdir', 'listdirv2', 'listdirectory', 'readdirectory']);
const TODO_ALIASES = new Set(['todowrite', 'todolist', 'updateplan', 'todos', 'updatetodos', 'updatesteps']);

const CLAUDE_STYLE_NATIVE_TOOLS = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Grep',
  'Glob',
  'TodoWrite',
  'Agent',
  'Task',
  'WebFetch',
  'WebSearch',
  'NotebookEdit',
]);

const NATIVE_TOOL_NAMES: Record<ToolRenderTarget, ReadonlySet<string>> = {
  'claude-code': CLAUDE_STYLE_NATIVE_TOOLS,
  qoder: CLAUDE_STYLE_NATIVE_TOOLS,
  'qoder-cn': CLAUDE_STYLE_NATIVE_TOOLS,
  codex: new Set(['exec_command', 'shell', 'apply_patch', 'update_plan', 'write_stdin', 'view_image']),
  opencode: new Set(['bash', 'read', 'write', 'edit', 'grep', 'glob', 'list', 'todowrite', 'todoread', 'task', 'webfetch', 'patch']),
  'command-code': new Set([
    'shell_command',
    'bash',
    'read_file',
    'write_file',
    'edit_file',
    'grep',
    'read_directory',
    'todo_write',
    'run_code',
    'agent',
    'web_fetch',
    'ask_user_question',
    'exit_plan_mode',
    'plugin_manager',
  ]),
  'kimi-code': new Set([
    'Bash',
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'TodoList',
    'Agent',
    'AgentSwarm',
    'AskUserQuestion',
    'FetchURL',
    'NotifyUser',
    'ReadMediaFile',
    'Skill',
    'TaskList',
    'TaskOutput',
    'TaskStop',
    'WaitFor',
    'WebSearch',
  ]),
  'step-code': new Set(['bash', 'read', 'write', 'edit', 'grep', 'find', 'ls', 'powershell']),
  devin: new Set([
    'exec',
    'read',
    'write',
    'edit',
    'grep',
    'find_file_by_name',
    'todo_write',
    'get_output',
    'kill_shell',
    'run_subagent',
    'read_subagent',
    'sidekick',
    'ask_user_question',
    'web_search',
    'webfetch',
    'code_search',
    'request_scope',
  ]),
  workbuddy: new Set([
    ...CLAUDE_STYLE_NATIVE_TOOLS,
    'TaskCreate',
    'TaskUpdate',
    'TaskList',
    'TaskGet',
    'TaskOutput',
    'AskUserQuestion',
    'ToolSearch',
    'present_files',
    'SendMessage',
  ]),
  generic: new Set(),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '{}';
  } catch {
    return '{}';
  }
}

function firstNonEmptyString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function firstStringValue(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function firstFiniteNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function firstBoolValue(record: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function parseInput(input: unknown): { record?: Record<string, unknown>; rawString?: string } {
  if (isRecord(input)) return { record: input };
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) return { record: parsed };
      } catch {
        // 保持原始字符串
      }
    }
    return { rawString: input };
  }
  return {};
}

function extractShellCommand(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.length > 0) {
    if (raw.length === 3 && typeof raw[0] === 'string' && typeof raw[1] === 'string' && typeof raw[2] === 'string') {
      const exe = pathBaseName(raw[0]).toLowerCase().replace(/\.exe$/, '');
      const flag = raw[1].toLowerCase();
      const isUnixShell = ['bash', 'sh', 'zsh'].includes(exe) && (flag === '-c' || flag === '-lc');
      const isCmd = exe === 'cmd' && flag === '/c';
      const isPwsh = (exe === 'powershell' || exe === 'pwsh') && (flag === '-c' || flag === '-command');
      if (isUnixShell || isCmd || isPwsh) return raw[2];
    }
    return raw.map((part) => quoteArgvToken(typeof part === 'string' ? part : safeStringify(part))).join(' ');
  }
  return undefined;
}

function normalizeTodoStatus(value: unknown): 'pending' | 'in_progress' | 'completed' {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (text === 'in_progress' || text === 'in-progress' || text === 'running' || text === 'active') return 'in_progress';
  if (text === 'completed' || text === 'done' || text === 'complete') return 'completed';
  return 'pending';
}

function normalizeGrepOutputMode(value: string | undefined): 'content' | 'files_with_matches' | 'count' | undefined {
  if (value === 'content' || value === 'files_with_matches' || value === 'count') return value;
  if (value === 'count_matches') return 'count';
  if (value === 'files') return 'files_with_matches';
  return undefined;
}

export function classifyTool(name: string, input: unknown, sourceAgent?: string): CanonicalTool | undefined {
  const key = normalizeToolKey(name);
  const { record, rawString } = parseInput(input);

  if (SHELL_ALIASES.has(key)) {
    const command =
      rawString !== undefined
        ? (key === 'exec' ? undefined : rawString)
        : record !== undefined
          ? extractShellCommand(record.command ?? record.cmd ?? record.script ?? record.CommandLine)
          : undefined;
    if (command === undefined || command.trim().length === 0) return undefined;
    const cwd = record ? firstNonEmptyString(record, ['cwd', 'workdir', 'working_directory', 'Cwd']) : undefined;
    const explicitMs = record ? firstFiniteNumber(record, ['timeout_ms', 'timeoutMs', 'WaitMsBeforeAsync']) : undefined;
    const rawTimeout = record ? firstFiniteNumber(record, ['timeout']) : undefined;
    const timeoutMs =
      explicitMs !== undefined
        ? explicitMs
        : rawTimeout !== undefined
          ? sourceAgent !== undefined && SECONDS_TIMEOUT_AGENTS.has(sourceAgent)
            ? Math.round(rawTimeout * 1000)
            : rawTimeout
          : undefined;
    const description = record ? firstNonEmptyString(record, ['description', 'toolSummary']) : undefined;
    return {
      kind: 'shell',
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(description !== undefined ? { description } : {}),
    };
  }

  if (READ_ALIASES.has(key)) {
    if (!record) return undefined;
    const path = firstNonEmptyString(record, ['file_path', 'filePath', 'path', 'target_file', 'targetFile', 'absolute_path', 'Path', 'AbsolutePath']);
    if (path === undefined) return undefined;
    const offset = firstFiniteNumber(record, ['offset', 'line_offset', 'lineOffset', 'start_line', 'startLine', 'StartLine']);
    let limit = firstFiniteNumber(record, ['limit', 'n_lines', 'nLines', 'line_count', 'lineCount']);
    if (limit === undefined) {
      const endLine = firstFiniteNumber(record, ['EndLine', 'endLine', 'end_line']);
      if (endLine !== undefined) {
        const start = offset ?? 1;
        if (endLine >= start) limit = endLine - start + 1;
      }
    }
    return {
      kind: 'read',
      path,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }

  if (WRITE_ALIASES.has(key)) {
    if (!record) return undefined;
    const path = firstNonEmptyString(record, ['file_path', 'filePath', 'path', 'target_file', 'targetFile', 'Path', 'TargetFile']);
    const content = firstStringValue(record, ['content', 'contents', 'file_text', 'new_content', 'newContent', 'text', 'Content', 'CodeContent']);
    if (path === undefined || content === undefined) return undefined;
    return { kind: 'write', path, content };
  }

  if (EDIT_ALIASES.has(key)) {
    if (!record) return undefined;
    const path = firstNonEmptyString(record, [
      'file_path',
      'filePath',
      'path',
      'target_file',
      'targetFile',
      'Path',
      'TargetFile',
      'relativeWorkspacePath',
      'relative_workspace_path',
    ]);
    if (path === undefined) return undefined;
    let oldText = firstStringValue(record, ['old_string', 'oldString', 'old_str', 'old_text', 'oldText', 'Target', 'TargetContent']);
    let newText = firstStringValue(record, ['new_string', 'newString', 'new_str', 'new_text', 'newText', 'Replacement', 'ReplacementContent']);
    if (oldText === undefined && newText === undefined && Array.isArray(record.edits) && record.edits.length === 1 && isRecord(record.edits[0])) {
      oldText = firstStringValue(record.edits[0], ['oldText', 'old_text', 'old_string', 'oldString']);
      newText = firstStringValue(record.edits[0], ['newText', 'new_text', 'new_string', 'newString']);
    }
    if (oldText !== undefined && newText !== undefined) {
      const replaceAll = firstBoolValue(record, ['replace_all', 'replaceAll']);
      return {
        kind: 'edit',
        path,
        oldText,
        newText,
        ...(replaceAll === true ? { replaceAll: true } : {}),
      };
    }
    if (oldText === undefined) {
      const content = firstStringValue(record, [
        'content',
        'contents',
        'contentsAfterEdit',
        'contents_after_edit',
        'file_text',
        'new_content',
        'newContent',
        'Content',
        'CodeContent',
      ]);
      if (content !== undefined) return { kind: 'write', path, content };
    }
    return undefined;
  }

  if (PATCH_ALIASES.has(key)) {
    const patch = rawString ?? (record ? firstStringValue(record, ['input', 'patch', 'patchText']) : undefined);
    if (patch === undefined || !patch.includes('*** Begin Patch')) return undefined;
    return { kind: 'patch', patch };
  }

  if (GREP_ALIASES.has(key)) {
    if (!record) return undefined;
    const pattern = firstNonEmptyString(record, ['pattern', 'query', 'regex', 'Query', 'Pattern']);
    if (pattern === undefined) return undefined;
    const path = firstNonEmptyString(record, ['path', 'directory', 'target_directory', 'targetDirectory', 'SearchDirectory', 'SearchPath', 'Path']);
    const glob = firstNonEmptyString(record, ['glob', 'glob_pattern', 'include']);
    const caseInsensitive = firstBoolValue(record, ['-i', 'case_insensitive', 'caseInsensitive', 'CaseInsensitive', 'ignoreCase', 'ignore_case']);
    const outputMode = normalizeGrepOutputMode(firstNonEmptyString(record, ['output_mode', 'outputMode']));
    return {
      kind: 'grep',
      pattern,
      ...(path !== undefined ? { path } : {}),
      ...(glob !== undefined ? { glob } : {}),
      ...(caseInsensitive === true ? { caseInsensitive: true } : {}),
      ...(outputMode !== undefined ? { outputMode } : {}),
    };
  }

  if (GLOB_ALIASES.has(key)) {
    if (!record) return undefined;
    const pattern = firstNonEmptyString(record, ['pattern', 'glob_pattern', 'globPattern', 'Pattern']);
    if (pattern === undefined) return undefined;
    const path = firstNonEmptyString(record, ['path', 'target_directory', 'targetDirectory', 'SearchDirectory', 'Path']);
    return {
      kind: 'glob',
      pattern,
      ...(path !== undefined ? { path } : {}),
    };
  }

  if (LIST_ALIASES.has(key)) {
    const path = (record ? firstNonEmptyString(record, ['path', 'target_directory', 'targetDirectory', 'directory', 'dir', 'DirectoryPath', 'Path']) : undefined) ?? '.';
    return { kind: 'list', path };
  }

  if (TODO_ALIASES.has(key)) {
    if (!record) return undefined;
    const rawTodos = record.todos ?? record.items ?? record.plan ?? record.steps;
    if (!Array.isArray(rawTodos)) return undefined;
    const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> = [];
    for (const item of rawTodos) {
      if (isRecord(item)) {
        const content = firstNonEmptyString(item, ['content', 'step', 'title', 'text']);
        if (content === undefined) continue;
        todos.push({ content, status: normalizeTodoStatus(item.status) });
      } else if (typeof item === 'string' && item.trim().length > 0) {
        todos.push({ content: item, status: 'pending' });
      }
    }
    if (rawTodos.length > 0 && todos.length === 0) return undefined;
    return { kind: 'todo', todos };
  }

  return undefined;
}

function codexReadCommand(path: string, offset?: number, limit?: number): string {
  const quoted = shellQuote(path);
  if (offset === undefined && limit === undefined) return 'cat ' + quoted;
  const start = offset !== undefined && offset >= 1 ? Math.trunc(offset) : 1;
  if (limit !== undefined && limit >= 1) {
    const end = start + Math.trunc(limit) - 1;
    return `sed -n '${start},${end}p' ` + quoted;
  }
  return `sed -n '${start},$p' ` + quoted;
}

function renderPatchLines(text: string, prefix: '+' | '-'): string[] {
  return text.split(/\r?\n/).map((line) => prefix + line);
}

function grepInputFields(tool: Extract<CanonicalTool, { kind: 'grep' }>): Record<string, unknown> {
  return {
    pattern: tool.pattern,
    ...(tool.path !== undefined ? { path: tool.path } : {}),
    ...(tool.glob !== undefined ? { glob: tool.glob } : {}),
    ...(tool.outputMode !== undefined ? { output_mode: tool.outputMode } : {}),
    ...(tool.caseInsensitive === true ? { '-i': true } : {}),
  };
}

export function renderTool(target: ToolRenderTarget, tool: CanonicalTool): RenderedTool | undefined {
  switch (target) {
    case 'claude-code':
    case 'qoder':
    case 'qoder-cn':
    case 'workbuddy':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'Bash',
            input: {
              command: tool.command,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              ...(tool.timeoutMs !== undefined ? { timeout: tool.timeoutMs } : {}),
            },
          };
        case 'read':
          return {
            name: 'Read',
            input: {
              file_path: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'Write', input: { file_path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'Edit',
            input: {
              file_path: tool.path,
              old_string: tool.oldText,
              new_string: tool.newText,
              ...(tool.replaceAll === true ? { replace_all: true } : {}),
            },
          };
        case 'grep':
          return { name: 'Grep', input: grepInputFields(tool) };
        case 'glob':
          return {
            name: 'Glob',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'Bash', input: { command: 'ls -la ' + shellQuote(tool.path) } };
        case 'todo':
          return {
            name: 'TodoWrite',
            input: { todos: tool.todos.map((item) => ({ content: item.content, status: item.status, activeForm: item.content })) },
          };
        case 'patch':
          return undefined;
      }

    case 'command-code':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'shell_command',
            input: {
              command: tool.command,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              ...(tool.timeoutMs !== undefined ? { timeout: tool.timeoutMs } : {}),
            },
          };
        case 'read':
          return {
            name: 'read_file',
            input: {
              file_path: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'write_file', input: { file_path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'edit_file',
            input: {
              file_path: tool.path,
              old_string: tool.oldText,
              new_string: tool.newText,
              ...(tool.replaceAll === true ? { replace_all: true } : {}),
            },
          };
        case 'grep':
          return { name: 'grep', input: grepInputFields(tool) };
        case 'list':
          return { name: 'read_directory', input: { path: tool.path } };
        case 'todo':
          return { name: 'todo_write', input: { todos: tool.todos } };
        case 'glob':
        case 'patch':
          return undefined;
      }

    case 'codex':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'exec_command',
            input: {
              cmd: tool.command,
              ...(tool.cwd !== undefined ? { workdir: tool.cwd } : {}),
            },
          };
        case 'read':
          return { name: 'exec_command', input: { cmd: codexReadCommand(tool.path, tool.offset, tool.limit) } };
        case 'grep':
          return {
            name: 'exec_command',
            input: {
              cmd:
                'rg -n' +
                (tool.caseInsensitive === true ? ' -i' : '') +
                (tool.glob !== undefined ? ' -g ' + shellQuote(tool.glob) : '') +
                ' ' +
                shellQuote(tool.pattern) +
                (tool.path !== undefined ? ' ' + shellQuote(tool.path) : ''),
            },
          };
        case 'glob':
          return {
            name: 'exec_command',
            input: {
              cmd:
                'rg --files' +
                (tool.path !== undefined ? ' ' + shellQuote(tool.path) : '') +
                ' -g ' +
                shellQuote(tool.pattern),
            },
          };
        case 'list':
          return { name: 'exec_command', input: { cmd: 'ls -la ' + shellQuote(tool.path) } };
        case 'write': {
          const added = tool.content.length === 0 ? [] : renderPatchLines(tool.content, '+');
          return {
            name: 'apply_patch',
            custom: true,
            input: ['*** Begin Patch', '*** Add File: ' + tool.path, ...added, '*** End Patch'].join('\n'),
          };
        }
        case 'edit':
          return {
            name: 'apply_patch',
            custom: true,
            input: [
              '*** Begin Patch',
              '*** Update File: ' + tool.path,
              '@@',
              ...renderPatchLines(tool.oldText, '-'),
              ...renderPatchLines(tool.newText, '+'),
              '*** End Patch',
            ].join('\n'),
          };
        case 'patch':
          return { name: 'apply_patch', custom: true, input: tool.patch };
        case 'todo':
          return {
            name: 'update_plan',
            input: { plan: tool.todos.map((item) => ({ step: item.content, status: item.status })) },
          };
      }

    case 'opencode':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'bash',
            input: {
              command: tool.command,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              ...(tool.timeoutMs !== undefined ? { timeout: tool.timeoutMs } : {}),
            },
          };
        case 'read':
          return {
            name: 'read',
            input: {
              filePath: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'write', input: { filePath: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'edit',
            input: {
              filePath: tool.path,
              oldString: tool.oldText,
              newString: tool.newText,
              ...(tool.replaceAll === true ? { replaceAll: true } : {}),
            },
          };
        case 'grep':
          return {
            name: 'grep',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
              ...(tool.glob !== undefined ? { include: tool.glob } : {}),
            },
          };
        case 'glob':
          return {
            name: 'glob',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'list', input: { path: tool.path } };
        case 'todo':
          return {
            name: 'todowrite',
            input: {
              todos: tool.todos.map((item, index) => ({
                id: 'todo-' + String(index + 1),
                content: item.content,
                status: item.status,
                priority: 'medium',
              })),
            },
          };
        case 'patch':
          return undefined;
      }

    case 'step-code':
      switch (tool.kind) {
        case 'shell': {
          const timeoutSec =
            tool.timeoutMs !== undefined && tool.timeoutMs > 0
              ? Math.min(2147483, Math.max(1, Math.round(tool.timeoutMs / 1000)))
              : undefined;
          return {
            name: 'bash',
            input: {
              command: tool.command,
              ...(timeoutSec !== undefined ? { timeout: timeoutSec } : {}),
            },
          };
        }
        case 'read':
          return {
            name: 'read',
            input: {
              path: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'write', input: { path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'edit',
            input: {
              path: tool.path,
              edits: [{ oldText: tool.oldText, newText: tool.newText }],
            },
          };
        case 'grep':
          return {
            name: 'grep',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
              ...(tool.glob !== undefined ? { glob: tool.glob } : {}),
              ...(tool.caseInsensitive === true ? { ignoreCase: true } : {}),
            },
          };
        case 'glob':
          return {
            name: 'find',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'ls', input: { path: tool.path } };
        case 'todo':
        case 'patch':
          return undefined;
      }

    case 'devin':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'exec',
            input: {
              command: tool.command,
              ...(tool.cwd !== undefined ? { workdir: tool.cwd } : {}),
              ...(tool.timeoutMs !== undefined && tool.timeoutMs > 0 ? { timeout: tool.timeoutMs } : {}),
            },
          };
        case 'read':
          return {
            name: 'read',
            input: {
              file_path: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'write', input: { file_path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'edit',
            input: {
              file_path: tool.path,
              old_string: tool.oldText,
              new_string: tool.newText,
            },
          };
        case 'grep':
          return {
            name: 'grep',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
              ...(tool.glob !== undefined ? { glob_pattern: tool.glob } : {}),
              ...(tool.outputMode !== undefined ? { output_mode: tool.outputMode } : {}),
              ...(tool.caseInsensitive === true ? { case_insensitive: true } : {}),
            },
          };
        case 'glob':
          return {
            name: 'find_file_by_name',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'exec', input: { command: 'ls -la ' + shellQuote(tool.path) } };
        case 'todo':
          return { name: 'todo_write', input: { todos: tool.todos } };
        case 'patch':
          return undefined;
      }

    case 'kimi-code':
      switch (tool.kind) {
        case 'shell': {
          const timeoutSec =
            tool.timeoutMs !== undefined && tool.timeoutMs > 0
              ? Math.min(300, Math.max(1, Math.round(tool.timeoutMs / 1000)))
              : undefined;
          return {
            name: 'Bash',
            input: {
              command: tool.command,
              ...(tool.cwd !== undefined ? { cwd: tool.cwd } : {}),
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              ...(timeoutSec !== undefined ? { timeout: timeoutSec } : {}),
            },
          };
        }
        case 'read':
          return {
            name: 'Read',
            input: {
              path: tool.path,
              ...(tool.offset !== undefined ? { line_offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { n_lines: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'Write', input: { path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'Edit',
            input: {
              path: tool.path,
              old_string: tool.oldText,
              new_string: tool.newText,
              ...(tool.replaceAll === true ? { replace_all: true } : {}),
            },
          };
        case 'grep': {
          const fields = grepInputFields(tool);
          if (fields.output_mode === 'count') fields.output_mode = 'count_matches';
          return { name: 'Grep', input: fields };
        }
        case 'glob':
          return {
            name: 'Glob',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'Bash', input: { command: 'ls -la ' + shellQuote(tool.path) } };
        case 'todo':
          return {
            name: 'TodoList',
            input: {
              todos: tool.todos.map((item) => ({
                title: item.content,
                status: item.status === 'completed' ? 'done' : item.status,
              })),
            },
          };
        case 'patch':
          return undefined;
      }

    case 'generic':
      switch (tool.kind) {
        case 'shell':
          return {
            name: 'shell',
            input: {
              command: tool.command,
              ...(tool.cwd !== undefined ? { cwd: tool.cwd } : {}),
              ...(tool.timeoutMs !== undefined ? { timeout: tool.timeoutMs } : {}),
              ...(tool.description !== undefined ? { description: tool.description } : {}),
            },
          };
        case 'read':
          return {
            name: 'read',
            input: {
              file_path: tool.path,
              ...(tool.offset !== undefined ? { offset: tool.offset } : {}),
              ...(tool.limit !== undefined ? { limit: tool.limit } : {}),
            },
          };
        case 'write':
          return { name: 'write', input: { file_path: tool.path, content: tool.content } };
        case 'edit':
          return {
            name: 'edit',
            input: {
              file_path: tool.path,
              old_string: tool.oldText,
              new_string: tool.newText,
              ...(tool.replaceAll === true ? { replace_all: true } : {}),
            },
          };
        case 'grep':
          return {
            name: 'grep',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
              ...(tool.glob !== undefined ? { glob: tool.glob } : {}),
              ...(tool.caseInsensitive === true ? { '-i': true } : {}),
              ...(tool.outputMode !== undefined ? { output_mode: tool.outputMode } : {}),
            },
          };
        case 'glob':
          return {
            name: 'glob',
            input: {
              pattern: tool.pattern,
              ...(tool.path !== undefined ? { path: tool.path } : {}),
            },
          };
        case 'list':
          return { name: 'list', input: { path: tool.path } };
        case 'todo':
          return { name: 'todo', input: { todos: tool.todos } };
        case 'patch':
          return undefined;
      }
  }
}

export function isNativeToolName(target: ToolRenderTarget, name: string): boolean {
  return NATIVE_TOOL_NAMES[target].has(name);
}

function renderedInputMatchesRaw(renderedInput: unknown, rawInput: unknown): boolean {
  if (!isRecord(renderedInput) || !isRecord(rawInput)) return renderedInput === rawInput;
  const renderedEntries = Object.entries(renderedInput).filter(([, value]) => value !== undefined);
  const rawEntries = Object.entries(rawInput).filter(([, value]) => value !== undefined);
  if (renderedEntries.length !== rawEntries.length) return false;
  for (const [key, value] of renderedEntries) {
    if (!(key in rawInput)) return false;
    const rawValue = rawInput[key];
    if (rawValue === value) continue;
    try {
      if (JSON.stringify(rawValue) === JSON.stringify(value)) continue;
    } catch {
      return false;
    }
    return false;
  }
  return true;
}

const SHELL_CMD_KEYS = new Set(['command', 'cmd', 'script', 'CommandLine']);
const SHELL_CWD_KEYS = new Set(['cwd', 'workdir', 'working_directory', 'Cwd']);
const SHELL_TIMEOUT_KEYS = new Set(['timeout', 'timeout_ms', 'timeoutMs', 'WaitMsBeforeAsync']);
const SHELL_DESC_KEYS = new Set(['description', 'toolSummary']);

const READ_KEYS = new Set([
  'file_path', 'filePath', 'path', 'target_file', 'targetFile', 'absolute_path', 'Path', 'AbsolutePath',
  'offset', 'line_offset', 'lineOffset', 'start_line', 'startLine', 'StartLine',
  'limit', 'n_lines', 'nLines', 'line_count', 'lineCount', 'EndLine', 'endLine', 'end_line',
]);
const WRITE_KEYS = new Set([
  'file_path', 'filePath', 'path', 'target_file', 'targetFile', 'Path', 'TargetFile',
  'relativeWorkspacePath', 'relative_workspace_path',
  'content', 'contents', 'contentsAfterEdit', 'contents_after_edit', 'file_text',
  'new_content', 'newContent', 'text', 'Content', 'CodeContent',
]);
const EDIT_BASE_KEYS = new Set([
  'file_path', 'filePath', 'path', 'target_file', 'targetFile', 'Path', 'TargetFile',
  'relativeWorkspacePath', 'relative_workspace_path',
  'old_string', 'oldString', 'old_str', 'old_text', 'oldText', 'Target', 'TargetContent',
  'new_string', 'newString', 'new_str', 'new_text', 'newText', 'Replacement', 'ReplacementContent',
  'edits',
]);
const EDIT_REPLACE_ALL_KEYS = new Set(['replace_all', 'replaceAll']);
const PATCH_KEYS = new Set(['input', 'patch', 'patchText']);
const GREP_BASE_KEYS = new Set([
  'pattern', 'query', 'regex', 'Query', 'Pattern',
  'path', 'directory', 'target_directory', 'targetDirectory', 'SearchDirectory', 'SearchPath', 'Path',
  'glob', 'glob_pattern', 'include',
]);
const GREP_CI_KEYS = new Set(['-i', 'case_insensitive', 'caseInsensitive', 'CaseInsensitive', 'ignoreCase', 'ignore_case']);
const GREP_MODE_KEYS = new Set(['output_mode', 'outputMode']);
const GLOB_KEYS = new Set(['pattern', 'glob_pattern', 'globPattern', 'Pattern', 'path', 'target_directory', 'targetDirectory', 'SearchDirectory', 'Path']);
const LIST_KEYS = new Set(['path', 'target_directory', 'targetDirectory', 'directory', 'dir', 'DirectoryPath', 'Path']);
const TODO_KEYS = new Set(['todos', 'items', 'plan', 'steps']);

const SHELL_CWD_TARGETS = new Set<ToolRenderTarget>(['codex', 'devin', 'kimi-code', 'generic']);
const SHELL_DESC_TARGETS = new Set<ToolRenderTarget>(['claude-code', 'qoder', 'qoder-cn', 'workbuddy', 'command-code', 'opencode', 'kimi-code', 'generic']);
const EDIT_REPLACE_ALL_TARGETS = new Set<ToolRenderTarget>(['claude-code', 'qoder', 'qoder-cn', 'workbuddy', 'command-code', 'opencode', 'kimi-code', 'generic']);
const GREP_MODE_TARGETS = new Set<ToolRenderTarget>(['claude-code', 'qoder', 'qoder-cn', 'workbuddy', 'command-code', 'devin', 'kimi-code', 'generic']);

function detectDroppedInputFields(
  canonical: CanonicalTool,
  target: ToolRenderTarget,
  rawInput: unknown,
): string[] {
  if (!isRecord(rawInput)) return [];
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(rawInput)) {
    if (value === undefined) continue;
    let preserved = false;
    switch (canonical.kind) {
      case 'shell':
        if (SHELL_CMD_KEYS.has(key)) preserved = true;
        else if (SHELL_CWD_KEYS.has(key)) preserved = SHELL_CWD_TARGETS.has(target);
        else if (SHELL_TIMEOUT_KEYS.has(key)) preserved = target !== 'codex';
        else if (SHELL_DESC_KEYS.has(key)) preserved = SHELL_DESC_TARGETS.has(target);
        break;
      case 'read':
        preserved = READ_KEYS.has(key);
        break;
      case 'write':
        preserved = WRITE_KEYS.has(key);
        break;
      case 'edit':
        if (EDIT_BASE_KEYS.has(key)) preserved = true;
        else if (EDIT_REPLACE_ALL_KEYS.has(key)) preserved = canonical.replaceAll !== true || EDIT_REPLACE_ALL_TARGETS.has(target);
        break;
      case 'patch':
        preserved = PATCH_KEYS.has(key);
        break;
      case 'grep':
        if (GREP_BASE_KEYS.has(key)) preserved = true;
        else if (GREP_CI_KEYS.has(key)) preserved = canonical.caseInsensitive !== true || target !== 'opencode';
        else if (GREP_MODE_KEYS.has(key)) preserved = canonical.outputMode === undefined || GREP_MODE_TARGETS.has(target);
        break;
      case 'glob':
        preserved = GLOB_KEYS.has(key);
        break;
      case 'list':
        preserved = LIST_KEYS.has(key);
        break;
      case 'todo':
        preserved = TODO_KEYS.has(key);
        break;
    }
    if (!preserved) dropped.push(key);
  }
  return dropped;
}

export function normalizeToolCall(args: {
  target: ToolRenderTarget;
  sourceAgent: string;
  name: string;
  input: unknown;
  enabled?: boolean;
  losses?: LossCollector;
}): NormalizeResult {
  const { target, sourceAgent, name, input, enabled, losses } = args;
  if (enabled === false || sourceAgent === target) {
    return { name, input, status: 'skipped' };
  }
  const canonical = classifyTool(name, input, sourceAgent);
  const rendered = canonical === undefined ? undefined : renderTool(target, canonical);
  if (isNativeToolName(target, name)) {
    if (!isRecord(input) || rendered === undefined || (rendered.name === name && renderedInputMatchesRaw(rendered.input, input))) {
      return { name, input, status: 'native' };
    }
  }
  if (rendered !== undefined) {
    const droppedFields = canonical !== undefined ? detectDroppedInputFields(canonical, target, input) : [];
    if (droppedFields.length > 0 && losses !== undefined) {
      losses.add(
        'tool.fields-dropped',
        `跨源工具 ${name} -> ${rendered.name} 归一时丢弃目标端不支持的参数: ${droppedFields.join(', ')}`,
        { severity: 'warning' },
      );
    }
    return {
      name: rendered.name,
      input: rendered.input,
      ...(rendered.custom === true ? { custom: true } : {}),
      ...(droppedFields.length > 0 ? { droppedFields } : {}),
      status: 'normalized',
    };
  }
  return { name, input, status: 'unmapped' };
}
