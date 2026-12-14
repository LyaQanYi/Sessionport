/**
 * opencode 1.x / 2.x 会话导出格式与 CLI 工具函数。
 *
 * - 1.x（1.19.x，opencode export / import）：
 *   `{ info: { id, directory, version, ... }, messages: [{ info: { role, ... }, parts: [...] }] }`
 * - 2.x（2.2.x，opencode session export / session import）：
 *   `{ info: { id, location: { directory }, ... }, messages: [{ id, type: 'user'|'assistant'|..., ... }] }`
 *   assistant 消息用 `content[]`（text / reasoning / tool），不再用 `info + parts`。
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { expandHome, resolveNodeForScript } from '@sessionport/core';

const execFileAsync = promisify(execFile);

export type OpencodeExportFormat = 'v1' | 'v2';

export interface OpencodeCliVersion {
  raw: string;
  major?: number;
  minor?: number;
  patch?: number;
}

export interface OpencodeModel {
  id?: string;
  providerID?: string;
  modelID?: string;
  variant?: string;
}

export interface OpencodeTime {
  created?: number;
  updated?: number;
  start?: number;
  end?: number;
  completed?: number;
  ran?: number;
  streamed?: number;
  busy?: number;
  idle?: number;
  viewed?: number;
}

export interface OpencodeV2Location {
  directory?: string;
  [key: string]: unknown;
}

export interface OpencodeSessionInfo {
  id?: string;
  slug?: string;
  projectID?: string;
  parentID?: string;
  directory?: string;
  path?: string;
  subpath?: string;
  location?: OpencodeV2Location;
  title?: string;
  agent?: string;
  model?: OpencodeModel;
  version?: string;
  outcome?: string;
  permissions?: unknown[];
  summary?: Record<string, unknown>;
  cost?: number;
  tokens?: Record<string, unknown>;
  time?: OpencodeTime;
  [key: string]: unknown;
}

export interface OpencodeToolState {
  status?: 'pending' | 'running' | 'completed' | 'error' | string;
  input?: unknown;
  output?: string;
  error?: string | OpencodeV2ToolError;
  title?: string;
  time?: OpencodeTime;
  metadata?: Record<string, unknown>;
}

export interface OpencodePart {
  type?: string;
  id?: string;
  sessionID?: string;
  messageID?: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: OpencodeToolState;
  time?: OpencodeTime;
  metadata?: Record<string, unknown>;
  filename?: string;
  mime?: string;
  url?: string;
  source?: unknown;
  [key: string]: unknown;
}

export interface OpencodeMessageInfo {
  id?: string;
  sessionID?: string;
  role?: 'user' | 'assistant' | string;
  parentID?: string | null;
  agent?: string;
  model?: OpencodeModel;
  modelID?: string;
  providerID?: string;
  mode?: string;
  finish?: string;
  time?: OpencodeTime;
  cost?: number;
  tokens?: Record<string, unknown>;
  summary?: unknown;
  path?: { cwd?: string; root?: string };
  [key: string]: unknown;
}

export interface OpencodeV2ToolError {
  type?: string;
  message?: string;
  [key: string]: unknown;
}

export interface OpencodeV2ToolContentItem {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

export interface OpencodeV2ToolState {
  status?: 'pending' | 'running' | 'completed' | 'error' | string;
  input?: Record<string, unknown>;
  content?: OpencodeV2ToolContentItem[];
  error?: OpencodeV2ToolError;
  metadata?: Record<string, unknown>;
}

export interface OpencodeV2ContentBlock {
  type?: 'text' | 'reasoning' | 'tool' | 'file' | string;
  text?: string;
  id?: string;
  name?: string;
  executed?: boolean;
  state?: OpencodeV2ToolState & { signature?: string };
  native?: Record<string, unknown>;
  time?: OpencodeTime;
  [key: string]: unknown;
}

export interface OpencodeV2Message {
  id?: string;
  type?: 'user' | 'assistant' | 'idle' | 'synthetic' | 'system' | 'model-switched' | 'agent-switched' | string;
  time?: OpencodeTime;
  text?: string;
  description?: string;
  files?: unknown[];
  agents?: unknown[];
  metadata?: Record<string, unknown>;
  agent?: string;
  model?: OpencodeModel;
  previous?: unknown;
  content?: OpencodeV2ContentBlock[];
  snapshot?: Record<string, unknown>;
  finish?: string;
  rawFinish?: string;
  error?: Record<string, unknown>;
  outcome?: string;
  cost?: number;
  tokens?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpencodeMessage extends OpencodeV2Message {
  info?: OpencodeMessageInfo;
  parts?: OpencodePart[];
}

export interface OpencodeExport {
  info?: OpencodeSessionInfo;
  messages?: OpencodeMessage[];
}

export function parseOpencodeExport(text: string): OpencodeExport {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object') throw new Error('不是 opencode 导出 JSON（顶层不是对象）');
  return parsed as OpencodeExport;
}

export function readOpencodeExportFile(path: string): OpencodeExport {
  return parseOpencodeExport(readFileSync(path, 'utf8'));
}

/** 识别导出 JSON 属于 1.x（v1: message.info + parts）还是 2.x（v2: 扁平 message.type + content / info.location） */
export function detectOpencodeExportFormat(raw: OpencodeExport): OpencodeExportFormat {
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (typeof message.type === 'string' && message.info === undefined) return 'v2';
    if (message.info !== undefined && typeof message.info === 'object') return 'v1';
  }
  if (raw.info?.location && typeof raw.info.location === 'object' && raw.info.directory === undefined) return 'v2';
  return 'v1';
}

/** opencode 数据目录（XDG_DATA_HOME/opencode，Windows 兼容 APPDATA / LOCALAPPDATA 探测，默认 ~/.local/share/opencode） */
export function opencodeDataDir(explicit?: string): string {
  if (explicit) return expandHome(explicit);
  const fromEnv = process.env.OPENCODE_DATA_DIR;
  if (fromEnv) return expandHome(fromEnv);
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return join(expandHome(xdg), 'opencode');
  if (process.platform === 'win32') {
    const candidates = [
      join(homedir(), '.local', 'share', 'opencode'),
      join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'opencode'),
      join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'opencode'),
    ];
    return (
      candidates.find((dir) => existsSync(join(dir, 'opencode.db'))) ??
      candidates.find((dir) => existsSync(dir)) ??
      candidates[0]!
    );
  }
  return join(homedir(), '.local', 'share', 'opencode');
}

/** 默认数据库路径：$OPENCODE_DB 或 <dataDir>/opencode.db */
export function opencodeDbPath(explicit?: string): string {
  if (explicit) return expandHome(explicit);
  if (process.env.OPENCODE_DB) return expandHome(process.env.OPENCODE_DB);
  return join(opencodeDataDir(), 'opencode.db');
}

export interface OpencodeHomePaths {
  dbPath: string;
  dataDir: string;
  xdgDataHome?: string;
}

/**
 * 统一解析 `--home` 对应的 OpenCode 数据库与数据目录（供 list / read / write / verify 共用）：
 * - 传入 `.db` 文件或既有常规文件 -> 直接定位该文件；
 * - 传入目录 `/foo`：若 `/foo/opencode.db` 存在则用直接布局；
 *   若仅 `/foo/opencode/opencode.db` 存在则兼容 XDG 嵌套布局（`dataDir=/foo/opencode`, `XDG_DATA_HOME=/foo`）；
 *   若均不存在则默认采用 `/foo/opencode.db`（目录名为 `opencode` 时附带 `XDG_DATA_HOME=<dirname>`）。
 */
export function resolveOpencodeHomePaths(home: string): OpencodeHomePaths {
  const resolved = resolve(expandHome(home.trim()));
  let isDbFile = resolved.endsWith('.db');
  if (!isDbFile) {
    try {
      if (statSync(resolved).isFile()) isDbFile = true;
    } catch {
      // ignore
    }
  }
  if (isDbFile) {
    const dir = dirname(resolved);
    return {
      dbPath: resolved,
      dataDir: dir,
      ...(basename(dir).toLowerCase() === 'opencode' ? { xdgDataHome: dirname(dir) } : {}),
    };
  }
  const directDb = join(resolved, 'opencode.db');
  if (existsSync(directDb)) {
    return {
      dbPath: directDb,
      dataDir: resolved,
      ...(basename(resolved).toLowerCase() === 'opencode' ? { xdgDataHome: dirname(resolved) } : {}),
    };
  }
  const nestedDir = join(resolved, 'opencode');
  const nestedDb = join(nestedDir, 'opencode.db');
  if (existsSync(nestedDb)) {
    return {
      dbPath: nestedDb,
      dataDir: nestedDir,
      xdgDataHome: resolved,
    };
  }
  return {
    dbPath: directDb,
    dataDir: resolved,
    ...(basename(resolved).toLowerCase() === 'opencode' ? { xdgDataHome: dirname(resolved) } : {}),
  };
}

/**
 * 统一 `--home` 环境变量映射，与 `resolveOpencodeHomePaths` / `list.ts` 保持完全一致。
 */
export function opencodeHomeEnv(home?: string): Record<string, string> {
  if (typeof home !== 'string' || home.trim().length === 0) return {};
  const paths = resolveOpencodeHomePaths(home);
  return {
    OPENCODE_DB: paths.dbPath,
    OPENCODE_DATA_DIR: paths.dataDir,
    ...(paths.xdgDataHome !== undefined ? { XDG_DATA_HOME: paths.xdgDataHome } : {}),
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(command: string, envPath = process.env.PATH ?? ''): string | undefined {
  const suffixes = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of envPath.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, command + suffix);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * 解析 opencode CLI 路径：
 * explicit > $OPENCODE_BIN > ~/.opencode/bin/opencode(.exe) > PATH 里的 opencode > macOS OpenCode.app 内置 CLI > 'opencode'
 */
export function opencodeCliBinary(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  const standalone = join(homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  if (existsSync(standalone)) return standalone;
  const onPath = findOnPath('opencode');
  if (onPath) return onPath;
  if (process.platform === 'darwin') {
    const appCandidates = [
      '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
      join(homedir(), 'Applications', 'OpenCode.app', 'Contents', 'Resources', 'opencode-cli'),
    ];
    for (const candidate of appCandidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return 'opencode';
}

const CMD_SHELL_META_RE = /[&|<>^%!\r\n\x00-\x1f]/;

/**
 * 从 Windows `.cmd` / `.bat` shim 中解析底层 JS/Node 入口或 `.exe`，
 * 以便用 `shell: false` 直接启动进程，彻底避免 `cmd.exe /d /c` 命令注入（CVE-2024-27980 / BatBadBut）
 * 以及 Node 24 下直接以 `shell: false` 启动 `.cmd` 触发的 `EINVAL`。
 */
function resolveWindowsCmdUnderlyingTarget(
  cmdPath: string,
  args: readonly string[],
): { command: string; args: string[]; envPatch?: Record<string, string> } | undefined {
  const siblingExe = cmdPath.replace(/\.(cmd|bat)$/i, '.exe');
  if (siblingExe !== cmdPath && existsSync(siblingExe)) {
    return { command: siblingExe, args: [...args] };
  }
  try {
    const raw = readFileSync(cmdPath, 'utf8');
    const dir = dirname(cmdPath);

    // 1. 优先匹配显式 JS/MJS/CJS 入口（如 "%dp0%\node_modules\...\cli.mjs"）
    const jsMatch = /"%?(?:~dp0|dp0)%?[\\/]?([^"\r\n]+\.(?:m?c?js))"/i.exec(raw);
    if (jsMatch !== null && jsMatch[1] !== undefined) {
      const candidate = resolve(dir, jsMatch[1].replace(/\\/g, '/'));
      if (existsSync(candidate)) {
        return resolveNodeForScript(candidate, args, { platform: 'win32' });
      }
    }

    // 2. 支持 npm/pnpm/yarn 包装脚本指向的无扩展名 Node 入口（如 "%_prog%" "%dp0%\node_modules\opencode-ai\bin\opencode" %*）
    const nodeInvokedRe =
      /(?:^|[\s&|])"?(?:node(?:\.exe)?|%_prog%)"?\s+(?:(?:--?[A-Za-z0-9_-]+(?:=[^\s"]+)?|"[^"\r\n]+")\s+)*"%?(?:~dp0|dp0)%?[\\/]?([^"\r\n]+)"/gim;
    let nodeMatch: RegExpExecArray | null;
    while ((nodeMatch = nodeInvokedRe.exec(raw)) !== null) {
      const rel = nodeMatch[1];
      if (!rel) continue;
      const candidate = resolve(dir, rel.replace(/\\/g, '/'));
      if (!existsSync(candidate)) continue;
      if (/\.(?:exe|cmd|bat|com)$/i.test(candidate)) continue;
      if (statSync(candidate).isFile()) {
        return resolveNodeForScript(candidate, args, { platform: 'win32' });
      }
    }

    // 3. 兜底匹配包装脚本中引用的嵌套 .exe 或带 node shebang 的无扩展名脚本
    const anyTargetRe = /"%?(?:~dp0|dp0)%?[\\/]?([^"\r\n]+)"/gi;
    let targetMatch: RegExpExecArray | null;
    while ((targetMatch = anyTargetRe.exec(raw)) !== null) {
      const rel = targetMatch[1];
      if (!rel) continue;
      const candidate = resolve(dir, rel.replace(/\\/g, '/'));
      if (!existsSync(candidate)) continue;
      if (/[/\\]node\.exe$/i.test(candidate)) continue;
      if (/\.exe$/i.test(candidate) && statSync(candidate).isFile()) {
        return { command: candidate, args: [...args] };
      }
      if (!/\.(?:cmd|bat|com)$/i.test(candidate) && statSync(candidate).isFile()) {
        const head = readFileSync(candidate, 'utf8').slice(0, 128);
        if (/^#!.*\bnode\b/i.test(head)) {
          return resolveNodeForScript(candidate, args, { platform: 'win32' });
        }
      }
    }
  } catch {
    // ignore read error
  }
  return undefined;
}

export function opencodeSpawnTarget(
  binary: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; envPatch?: Record<string, string> } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    const resolved = resolveWindowsCmdUnderlyingTarget(binary, args);
    if (resolved !== undefined) {
      return resolved;
    }
    if (CMD_SHELL_META_RE.test(binary) || args.some((arg) => CMD_SHELL_META_RE.test(arg))) {
      throw new Error(
        '拒绝通过 Windows .cmd/.bat 传递包含 shell 元字符的参数（请改用直接二进制或移除非法字符以防命令注入）',
      );
    }
    throw new Error(
      '无法解析 Windows .cmd/.bat 包装脚本的底层可执行入口（Node 24 在 shell:false 下无法直接启动批处理文件）: ' +
        binary +
        '（请通过 OPENCODE_BIN 指定 opencode.exe 或 JS 入口路径）',
    );
  }
  return { command: binary, args };
}

export function parseOpencodeVersion(text: string): OpencodeCliVersion | undefined {
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  if (!line) return undefined;
  const match = /\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(text);
  if (!match) return undefined;
  return {
    raw: line,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? undefined : Number(match[3]),
  };
}

const versionCache = new Map<string, OpencodeCliVersion | null>();

/** 探测 opencode CLI 版本（1.x vs 2.x）；失败返回 undefined，不抛错 */
export async function detectOpencodeCliVersion(binary: string, env?: Record<string, string>): Promise<OpencodeCliVersion | undefined> {
  let cacheKey: string | undefined;
  if (isAbsolute(binary)) {
    try {
      const info = statSync(binary);
      cacheKey = binary + '\0' + String(info.mtimeMs) + '\0' + String(info.size);
    } catch {
      cacheKey = undefined;
    }
  }
  if (cacheKey !== undefined && versionCache.has(cacheKey)) {
    return versionCache.get(cacheKey) ?? undefined;
  }
  try {
    const invocation = opencodeSpawnTarget(binary, ['--version']);
    const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
      env: { ...process.env, ...env, ...invocation.envPatch },
      shell: false,
      timeout: 5000,
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
    const parsed = parseOpencodeVersion(stdout + '\n' + stderr);
    if (cacheKey !== undefined) versionCache.set(cacheKey, parsed ?? null);
    return parsed;
  } catch {
    if (cacheKey !== undefined) versionCache.set(cacheKey, null);
    return undefined;
  }
}

export function opencodeExportArgs(sessionId: string, format: OpencodeExportFormat): string[] {
  // 2.x 把 export 挪到了 session 子命令下；--standalone 强制走私有 stdio server，避免与已运行后台服务争端口或串库
  if (format === 'v2') return ['session', 'export', '--standalone', sessionId];
  return ['export', sessionId, '--pure'];
}

export function opencodeImportArgs(jsonPath: string, format: OpencodeExportFormat, directory?: string): string[] {
  if (format === 'v2') {
    return ['session', 'import', '--standalone', ...(directory ? ['--directory', directory] : []), jsonPath];
  }
  return ['import', jsonPath, '--pure'];
}

export function opencodeRunArgs(
  options: { sessionId: string; prompt: string; model?: string },
  format: OpencodeExportFormat,
): string[] {
  return [
    'run',
    ...(format === 'v2' ? ['--standalone'] : []),
    '--session',
    options.sessionId,
    '--format',
    'json',
    ...(options.model === undefined ? [] : ['-m', options.model]),
    options.prompt,
  ];
}

/** 生成 opencode 风格 id：ses_/msg_/prt_ 前缀 + 24 位 hex */
export function opencodeId(prefix: 'ses' | 'msg' | 'prt', randomHex: string): string {
  return prefix + '_' + randomHex.slice(0, 24);
}
