/**
 * 复用目标 app 的「官方导入」能力（纯逻辑，不依赖 Electron / 不直接开 GUI）。
 *
 * - ZCode：内置 Claude Code 迁移（扫描 ~/.claude/projects，写 tasks-index.sqlite）
 * - Qoder / Qoder CN：设置 → 数据导入（原生读取 ~/.workbuddy / ~/.codex / Cursor state.vscdb 等，写 ~/.qoder/projects 或 ~/.qoder-cn/projects）
 * - Codex：设置 → 数据与隐私 → 导入（原生检测 Claude Code / Claude Desktop / Cursor，写入 ~/.codex/state_5.sqlite + sessions/）
 * - Cursor：官方文档没有会话导入；3.25.9 有 Developer 的 Import Chat 命令但只吃 Cursor 自己的
 *   v1 导出（protobuf conversationState + blobs），不是 Claude Code transcript
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { IrBundle } from './ir.ts';
import { pathBaseName } from './paths.ts';

export type OfficialTarget = 'zcode' | 'qoder' | 'qoder-cn' | 'codex' | 'cursor';

const CURSOR_DEFAULT_STORE =
  process.platform === 'darwin'
    ? '~/Library/Application Support/Cursor/User/globalStorage/state.vscdb'
    : process.platform === 'win32'
      ? '%APPDATA%\\Cursor\\User\\globalStorage\\state.vscdb'
      : '~/.config/Cursor/User/globalStorage/state.vscdb';

function defaultCursorDbPath(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  const configHome = process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config');
  return join(configHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

export interface OfficialSupport {
  target: OfficialTarget;
  appName: string;
  supported: boolean;
  mechanism: 'gui-settings' | 'gui-onboarding' | 'none';
  sources: Array<'claude-code' | 'claude-desktop' | 'codex' | 'cursor' | 'workbuddy' | 'qoder' | 'other'>;
  store: string;
  steps: string[];
  notes: string[];
}

export const OFFICIAL_IMPORTS: OfficialSupport[] = [
  {
    target: 'zcode',
    appName: 'ZCode',
    supported: true,
    mechanism: 'gui-onboarding',
    sources: ['claude-code'],
    store: '~/.zcode/v2/tasks-index.sqlite',
    steps: [
      '打开 ZCode',
      '首次引导里勾选「迁移会话数据」，或进入 设置 → 迁移会话数据',
      '选择「从 Claude Code 迁移历史会话数据」，勾选要导入的会话并开始',
      '导回 Sessionport 验证：import --into zcode --source <来源> --verify',
    ],
    notes: [
      'ZCode 内置 ClaudeNativeSessionImportRepo，扫描 ~/.claude/projects（以及 CLAUDE_CONFIG_DIR/HOME）',
      '导入的任务写入 tasks-index.sqlite 的 tasks 表（带 migration_source 标记）',
    ],
  },
  {
    target: 'qoder',
    appName: 'Qoder',
    supported: true,
    mechanism: 'gui-settings',
    sources: ['workbuddy', 'codex', 'cursor'],
    store: '~/.qoder/projects/<projectKey>/<uuid>.jsonl',
    steps: [
      '打开 Qoder → 设置 → 数据导入',
      '选择对应来源（WorkBuddy / Codex / Cursor）→ 重新检测',
      '勾选要导入的会话（还可一并导入 MCP / 记忆 / 技能）→ 开始导入',
      '导回 Sessionport 验证：import --into qoder --source <来源> --verify',
    ],
    notes: [
      'Qoder「设置 → 数据导入」原生支持从 WorkBuddy、Codex、Cursor（以及 Kiro 等其它来源）导入会话、MCP、记忆',
      '导入后写进 ~/.qoder/projects，没有 CLI/深链触发入口',
    ],
  },
  {
    target: 'qoder-cn',
    appName: 'Qoder CN',
    supported: true,
    mechanism: 'gui-settings',
    sources: ['workbuddy', 'codex', 'cursor'],
    store: '~/.qoder-cn/projects/<projectKey>/<uuid>.jsonl',
    steps: [
      '打开 Qoder CN → 设置 → 数据导入',
      '选择对应来源（WorkBuddy / Codex / Cursor）→ 重新检测',
      '勾选要导入的会话（还可一并导入 MCP / 记忆 / 技能）→ 开始导入',
      '导回 Sessionport 验证：import --into qoder-cn --source <来源> --verify',
    ],
    notes: [
      'Qoder CN「设置 → 数据导入」原生支持从 WorkBuddy、Codex、Cursor（以及 Kiro 等其它来源）导入会话、MCP、记忆',
      '导入后写进 ~/.qoder-cn/projects，没有 CLI/深链触发入口',
    ],
  },
  {
    target: 'codex',
    appName: 'Codex',
    supported: true,
    mechanism: 'gui-settings',
    sources: ['claude-code', 'claude-desktop', 'cursor'],
    store: '~/.codex/state_5.sqlite',
    steps: [
      '打开 Codex 桌面端 → 设置 → 数据与隐私 → 导入',
      '在「从其他 AI 应用导入」中选择对应来源（Claude Code / Claude / Cursor）→ 导入',
      '勾选要迁移的配置或会话（支持 Config、AGENTS.md、Skills、Commands、Subagents、Hooks、Plugins、MCP、Memory、Sessions）→ 确认导入',
      '导回 Sessionport 验证：import --into codex --source <来源> --verify',
    ],
    notes: [
      'Codex 桌面端和 Codex CLI 共用 ~/.codex（state_5.sqlite + sessions/），官方导入通过内置 app-server 检测 Claude Code、Claude Desktop / Cowork 与 Cursor',
      '没有独立的官方 CLI/深链触发入口；仅官方不支持的其它来源才需 sessionport push --to codex',
    ],
  },
  {
    target: 'cursor',
    appName: 'Cursor',
    supported: false,
    mechanism: 'none',
    sources: [],
    store: CURSOR_DEFAULT_STORE,
    steps: [],
    notes: [
      '官方文档没有会话导入；Claude Code → Cursor 仍是 feature request',
      '3.25.9 有 Developer 命令 Import Chat... / Bulk Import Chats from Directory...，但只吃 Cursor 自己的 v1 导出（protobuf conversationState + blobs）',
      '当前请用 sessionport push --to cursor --confirm-real 直接写 composer（已验证 app 可见）',
    ],
  },
];

export function officialSupport(target: OfficialTarget): OfficialSupport {
  const found = OFFICIAL_IMPORTS.find((entry) => entry.target === target);
  if (!found) throw new Error('未知目标: ' + target + '（可选 zcode / qoder / qoder-cn / codex / cursor）');
  return found;
}

export interface OfficialImportOptions {
  target: OfficialTarget;
  bundle: IrBundle;
  home?: string;
}

export interface OfficialImportResult {
  support: OfficialSupport;
  sourceAgent: string;
  sourceTitle?: string;
  sourceCwd?: string;
  prepared: string;
  steps: string[];
}

/** 把源会话准备成官方导入器会扫描的形态（只做检查，不写目标 app 的私有存储） */
export async function planOfficialImport(options: OfficialImportOptions): Promise<OfficialImportResult> {
  const support = officialSupport(options.target);
  if (!support.supported) {
    throw new Error(support.target + ' 没有官方导入路径；请用 sessionport push --to cursor --confirm-real');
  }
  const session = options.bundle.root;
  const sourceAgent = session.source.agent;
  const home = options.home;

  if (options.target === 'zcode') {
    if (!support.sources.includes(sourceAgent as never)) {
      throw new Error('ZCode 官方导入只扫描 Claude Code 会话；源是 ' + sourceAgent + '，请先 push --to claude-code 再导入');
    }
    const nativePath = session.source.nativePath;
    if (nativePath === undefined || !existsSync(nativePath)) {
      throw new Error('源会话没有可用的 Claude Code transcript 路径');
    }
    return { support, sourceAgent, sourceTitle: session.meta.title, sourceCwd: session.meta.cwd, prepared: nativePath, steps: support.steps };
  }

  if (!support.sources.includes(sourceAgent as never)) {
    const hint =
      options.target === 'codex'
        ? 'Codex 官方导入的来源是 Claude Code / Claude Desktop / Cursor'
        : support.appName + ' 官方导入的来源是 WorkBuddy / Codex / Cursor（及其它客户端）';
    throw new Error(hint + '；源是 ' + sourceAgent + ' 时请用 push --to ' + options.target + ' 直接写入');
  }
  let prepared: string;
  let sourceLabel: string;
  if (sourceAgent === 'workbuddy') {
    const workbuddyHome = home ?? process.env['WORKBUDDY_HOME'] ?? join(homedir(), '.workbuddy');
    const projects = join(workbuddyHome, 'projects');
    if (!existsSync(projects)) throw new Error('没有找到 WorkBuddy 数据目录：' + projects);
    prepared = projects;
    sourceLabel = 'WorkBuddy';
  } else if (sourceAgent === 'codex') {
    const codexHome = home ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
    const candidates = [
      ...(home === undefined && session.source.nativePath !== undefined ? [session.source.nativePath] : []),
      join(codexHome, 'sessions'),
      join(codexHome, 'archived_sessions'),
    ];
    const existing = candidates.find((candidate) => existsSync(candidate));
    if (existing === undefined) {
      throw new Error('没有找到 Codex 数据目录：' + join(codexHome, 'sessions'));
    }
    prepared = existing;
    sourceLabel = 'Codex';
  } else if (sourceAgent === 'cursor') {
    prepared = resolveCursorOfficialStore(home, session.source.nativePath);
    sourceLabel = 'Cursor';
  } else if (sourceAgent === 'claude-code') {
    prepared = resolveClaudeCodeOfficialStore(home, session.source.nativePath);
    sourceLabel = 'Claude Code';
  } else if (sourceAgent === 'claude-desktop') {
    prepared = resolveClaudeDesktopOfficialStore(home, session.source.nativePath);
    sourceLabel = 'Claude';
  } else {
    throw new Error(support.appName + ' 官方导入暂不支持自动准备来源：' + sourceAgent);
  }
  const secondStep =
    options.target === 'codex'
      ? '在「从其他 AI 应用导入」中选择 ' + sourceLabel + ' → 导入'
      : '选择 ' + sourceLabel + ' → 重新检测';
  const steps = [support.steps[0]!, secondStep, ...support.steps.slice(2)];
  return { support, sourceAgent, sourceTitle: session.meta.title, sourceCwd: session.meta.cwd, prepared, steps };
}

function defaultClaudeDesktopRoots(): string[] {
  const explicit = process.env['SESSIONPORT_CLAUDE_DESKTOP_HOME'];
  if (explicit !== undefined && explicit.trim().length > 0) {
    return [explicit.trim()];
  }
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? (process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
        : (process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'));
  return [join(base, 'Claude'), join(base, 'Claude-3p')];
}

function resolveCursorOfficialStore(home?: string, nativePath?: string): string {
  const candidates =
    home !== undefined
      ? [
          ...(home.endsWith('.vscdb') ? [home] : []),
          join(home, 'User', 'globalStorage', 'state.vscdb'),
          join(home, 'globalStorage', 'state.vscdb'),
          join(home, 'state.vscdb'),
        ]
      : [
          ...(nativePath !== undefined && nativePath.endsWith('.vscdb') ? [nativePath] : []),
          defaultCursorDbPath(),
        ];
  const existing = candidates.find((candidate) => existsSync(candidate));
  if (existing === undefined) {
    throw new Error('没有找到 Cursor 数据文件：' + (candidates[0] ?? defaultCursorDbPath()));
  }
  return existing;
}

function resolveClaudeCodeOfficialStore(home?: string, nativePath?: string): string {
  const claudeHome = home !== undefined ? join(home, '.claude') : (process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'));
  const candidates = [
    ...(home === undefined && nativePath !== undefined ? [nativePath] : []),
    ...(home !== undefined ? [join(home, 'projects')] : []),
    join(claudeHome, 'projects'),
  ];
  const existing = candidates.find((candidate) => existsSync(candidate));
  if (existing === undefined) {
    throw new Error('没有找到 Claude Code 数据目录：' + join(claudeHome, 'projects'));
  }
  return existing;
}

function resolveClaudeDesktopOfficialStore(home?: string, nativePath?: string): string {
  const roots =
    home !== undefined
      ? [
          home,
          join(home, 'Claude'),
          join(home, 'Claude-3p'),
          join(home, 'Library', 'Application Support', 'Claude'),
          join(home, 'Library', 'Application Support', 'Claude-3p'),
          join(home, 'AppData', 'Roaming', 'Claude'),
          join(home, '.config', 'Claude'),
        ]
      : defaultClaudeDesktopRoots();
  const candidates = [
    ...(home === undefined && nativePath !== undefined ? [nativePath] : []),
    ...roots.flatMap((root) => [join(root, 'local-agent-mode-sessions'), join(root, 'claude-code-sessions')]),
  ];
  const existing = candidates.find((candidate) => existsSync(candidate));
  if (existing === undefined) {
    throw new Error('没有找到 Claude Desktop 数据目录：' + (candidates[0] ?? join(roots[0]!, 'local-agent-mode-sessions')));
  }
  return existing;
}

export interface OfficialVerifyResult {
  target: OfficialTarget;
  store: string;
  ok: boolean;
  checked: number;
  matches: Array<{ id: string; title?: string; workspace?: string; at?: string }>;
  lines: string[];
}

/** 读取目标 app 自己的索引/存储，确认官方导入是否落库 */
export async function verifyOfficialImport(options: {
  target: OfficialTarget;
  cwd?: string;
  title?: string;
  home?: string;
}): Promise<OfficialVerifyResult> {
  const support = officialSupport(options.target);
  if (!support.supported) {
    return {
      target: options.target,
      store: support.store,
      ok: false,
      checked: 0,
      matches: [],
      lines: [support.target + ' 没有官方导入，无需验证；用 sessionport verify --agent cursor 校验直接写入的结果'],
    };
  }
  const home = options.home ?? homedir();
  if (options.target === 'zcode') {
    const dbPath = join(home, '.zcode', 'v2', 'tasks-index.sqlite');
    if (!existsSync(dbPath)) throw new Error('找不到 ZCode 任务索引：' + dbPath);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare('select task_id, title, workspace_path, migration_source, updated_at from tasks order by updated_at desc limit 20')
        .all() as Array<{ task_id: string; title: string; workspace_path: string; migration_source: string | null; updated_at: number }>;
      const matches = rows
        .filter((row) => {
          const byCwd = options.cwd !== undefined && row.workspace_path === options.cwd;
          const byTitle = options.title !== undefined && row.title === options.title;
          return byCwd || byTitle;
        })
        .map((row) => ({ id: row.task_id, title: row.title, workspace: row.workspace_path, at: new Date(Number(row.updated_at)).toISOString() }));
      const lines = ['store    ' + dbPath, 'tasks    ' + rows.length + ' 条（最近 20）', 'matches  ' + matches.length + ' 条与来源 cwd/标题一致'];
      for (const match of matches.slice(0, 5)) lines.push('  · ' + match.id + '  ' + (match.title ?? ''));
      return { target: 'zcode', store: dbPath, ok: matches.length > 0, checked: rows.length, matches, lines };
    } finally {
      db.close();
    }
  }

  if (options.target === 'codex') {
    const codexCandidates =
      options.home !== undefined
        ? [join(options.home, '.codex', 'state_5.sqlite'), join(options.home, 'state_5.sqlite')]
        : [join(process.env['CODEX_HOME'] ?? join(homedir(), '.codex'), 'state_5.sqlite')];
    const dbPath = codexCandidates.find((candidate) => existsSync(candidate)) ?? codexCandidates[0]!;
    if (!existsSync(dbPath)) throw new Error('找不到 Codex 索引库：' + dbPath);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const colsRaw = db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: unknown }>;
      const cols = new Set(colsRaw.map((row) => String(row.name ?? '')));
      if (!cols.has('id')) {
        return { target: 'codex', store: dbPath, ok: false, checked: 0, matches: [], lines: ['store    ' + dbPath, 'threads  缺少 threads.id 列'] };
      }
      const wanted = ['id', 'title', 'name', 'cwd', 'updated_at', 'updated_at_ms'].filter((col) => cols.has(col));
      const orderBy =
        cols.has('updated_at_ms') && cols.has('updated_at')
          ? ' order by coalesce(updated_at_ms, updated_at * 1000) desc'
          : cols.has('updated_at_ms')
            ? ' order by updated_at_ms desc'
            : cols.has('updated_at')
              ? ' order by updated_at desc'
              : '';
      const rows = db
        .prepare('select ' + wanted.join(', ') + ' from threads' + orderBy + ' limit 20')
        .all() as Array<Record<string, unknown>>;
      const matches: OfficialVerifyResult['matches'] = [];
      for (const row of rows) {
        const id = typeof row.id === 'string' && row.id.length > 0 ? row.id : undefined;
        if (id === undefined) continue;
        const name = typeof row.name === 'string' && row.name.length > 0 ? row.name : undefined;
        const title = typeof row.title === 'string' && row.title.length > 0 ? row.title : undefined;
        const cwd = typeof row.cwd === 'string' && row.cwd.length > 0 ? row.cwd : undefined;
        const byCwd = options.cwd !== undefined && cwd === options.cwd;
        const byTitle = options.title !== undefined && (name === options.title || title === options.title);
        if (!byCwd && !byTitle) continue;
        const rawMs =
          typeof row.updated_at_ms === 'number' && Number.isFinite(row.updated_at_ms)
            ? row.updated_at_ms
            : typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)
              ? row.updated_at < 1e11
                ? row.updated_at * 1000
                : row.updated_at
              : undefined;
        matches.push({
          id,
          title: name ?? title,
          workspace: cwd,
          at: rawMs !== undefined ? new Date(rawMs).toISOString() : undefined,
        });
      }
      const lines = ['store    ' + dbPath, 'threads  ' + rows.length + ' 条（最近 20）', 'matches  ' + matches.length + ' 条与来源 cwd/标题一致'];
      for (const match of matches.slice(0, 5)) lines.push('  · ' + match.id + '  ' + (match.title ?? ''));
      return { target: 'codex', store: dbPath, ok: matches.length > 0, checked: rows.length, matches, lines };
    } finally {
      db.close();
    }
  }

  const configDir = options.target === 'qoder-cn' ? '.qoder-cn' : '.qoder';
  const projects = join(home, configDir, 'projects');
  if (!existsSync(projects)) throw new Error('找不到 ' + support.appName + ' 数据目录：' + projects);
  const files: Array<{ path: string; mtime: number }> = [];
  for (const project of readdirSync(projects)) {
    const dir = join(projects, project);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const path = join(dir, name);
      files.push({ path, mtime: statSync(path).mtimeMs });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const matches: OfficialVerifyResult['matches'] = [];
  for (const file of files.slice(0, 30)) {
    const firstLines = readFileSync(file.path, 'utf8').split('\n', 10);
    let cwd: string | undefined;
    let title: string | undefined;
    for (const line of firstLines) {
      try {
        const row = JSON.parse(line) as { type?: string; directories?: string[]; customTitle?: string; cwd?: string };
        if (row.type === 'workspace-directories' && Array.isArray(row.directories)) cwd = row.directories[0];
        if (cwd === undefined && typeof row.cwd === 'string') cwd = row.cwd;
        if (row.type === 'custom-title' && typeof row.customTitle === 'string') title = row.customTitle;
      } catch {
        // 坏行忽略
      }
    }
    if ((options.cwd !== undefined && cwd === options.cwd) || (options.title !== undefined && title === options.title)) {
      matches.push({ id: pathBaseName(file.path).replace(/\.jsonl$/, ''), title, workspace: cwd, at: new Date(file.mtime).toISOString() });
    }
  }
  const lines = ['store    ' + projects, 'files    ' + files.length + ' 份 transcript（最近 30 份里匹配 ' + matches.length + '）'];
  for (const match of matches.slice(0, 5)) lines.push('  · ' + match.id + '  ' + (match.title ?? ''));
  return { target: options.target, store: projects, ok: matches.length > 0, checked: Math.min(files.length, 30), matches, lines };
}

export type LaunchableAppTarget = OfficialTarget | 'antigravity';

export interface OfficialAppLaunchTarget {
  darwinAppName: string;
  darwinBundleId?: string;
  windowsExePath?: string;
  windowsCommand: string;
  linuxCommand: string;
}

/** 各官方目标 app 在不同桌面系统上的启动入口 */
export function officialAppLaunchTarget(target: LaunchableAppTarget): OfficialAppLaunchTarget {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  const specs: Record<LaunchableAppTarget, { darwin: string; darwinBundleId?: string; command: string; winCandidates: string[] }> = {
    zcode: {
      darwin: 'ZCode',
      command: 'zcode',
      winCandidates: [
        join(localAppData, 'Programs', 'ZCode', 'ZCode.exe'),
        join(localAppData, 'Programs', 'zcode', 'ZCode.exe'),
        join(programFiles, 'ZCode', 'ZCode.exe'),
      ],
    },
    qoder: {
      darwin: 'Qoder',
      command: 'qoder',
      winCandidates: [
        join(localAppData, 'Programs', 'Qoder', 'Qoder.exe'),
        join(programFiles, 'Qoder', 'Qoder.exe'),
      ],
    },
    'qoder-cn': {
      darwin: 'Qoder CN',
      command: 'qodercn',
      winCandidates: [
        join(localAppData, 'Programs', 'Qoder CN', 'Qoder CN.exe'),
        join(programFiles, 'Qoder CN', 'Qoder CN.exe'),
      ],
    },
    codex: {
      darwin: 'Codex',
      darwinBundleId: 'com.openai.codex',
      command: 'codex',
      winCandidates: [
        join(localAppData, 'Programs', 'Codex', 'Codex.exe'),
        join(programFiles, 'Codex', 'Codex.exe'),
        join(localAppData, 'Programs', 'ChatGPT', 'ChatGPT.exe'),
        join(programFiles, 'ChatGPT', 'ChatGPT.exe'),
      ],
    },
    antigravity: {
      darwin: 'Antigravity',
      command: 'antigravity',
      winCandidates: [
        join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
        join(programFiles, 'Antigravity', 'Antigravity.exe'),
      ],
    },
    cursor: {
      darwin: 'Cursor',
      command: 'cursor',
      winCandidates: [
        join(localAppData, 'Programs', 'cursor', 'Cursor.exe'),
        join(programFiles, 'Cursor', 'Cursor.exe'),
        join(programFilesX86, 'Cursor', 'Cursor.exe'),
      ],
    },
  };

  const spec = specs[target];
  return {
    darwinAppName: spec.darwin,
    darwinBundleId: spec.darwinBundleId,
    windowsExePath: process.platform === 'win32' ? spec.winCandidates.find((p) => existsSync(p)) : undefined,
    windowsCommand: spec.command,
    linuxCommand: spec.command,
  };
}
