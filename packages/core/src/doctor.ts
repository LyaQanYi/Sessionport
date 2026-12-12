/**
 * 格式漂移检测与环境诊断（只读）：
 * 探测本机各 harness 已安装版本，对比 Sessionport 已知验证基线，
 * 并在 CLI / 桌面端提前告警潜在私有格式漂移；同时可导出不含隐私路径的 Markdown 诊断摘要。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { resolveNodeForScript } from './io.ts';
import type { AgentId } from './ir.ts';
import { SESSION_AGENTS } from './sessions.ts';

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

function dirnameFor(platform: NodeJS.Platform, filePath: string): string {
  return platform === 'win32' ? win32.dirname(filePath) : posix.dirname(filePath);
}

function resolvePathFor(platform: NodeJS.Platform, homeDir: string, rawPath: string): string {
  const pathMod = platform === 'win32' ? win32 : posix;
  let expanded = rawPath;
  if (rawPath === '~') {
    expanded = homeDir;
  } else if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    const sub = rawPath.slice(2);
    expanded = pathMod.join(homeDir, platform === 'win32' ? sub.replace(/\//gu, '\\') : sub.replace(/\\/gu, '/'));
  }
  if (platform === 'win32') {
    const winNormalized = expanded.replace(/\//gu, '\\');
    return win32.isAbsolute(winNormalized) ? win32.normalize(winNormalized) : win32.resolve(homeDir, winNormalized);
  }
  return posix.isAbsolute(expanded) ? posix.normalize(expanded) : posix.resolve(homeDir, expanded);
}

export type VerificationScope = 'resume' | 'structural' | 'handoff' | 'read-only';

export type DriftStatus = 'match' | 'newer' | 'older' | 'unknown' | 'not-installed';

export interface HarnessBaseline {
  agent: AgentId;
  displayName: string;
  /** 可参与 semver 比较的基准版本号；桌面只读或无单一版本号时可省略 */
  verifiedVersion?: string;
  /** 双轨版本号（如 Devin Desktop 3.x vs CLI 3000.x）时的桌面端基线版本 */
  desktopVerifiedVersion?: string;
  /** 面向用户展示的已验证基线标签（与 README 对齐） */
  verifiedLabel: string;
  verifiedAt: string;
  verificationScope: VerificationScope;
}

export interface HarnessDoctorEntry {
  agent: AgentId;
  displayName: string;
  dataDir: string;
  dataDirExists: boolean;
  installedVersion?: string;
  /** 探测来源描述，如 cli:claude / app:Cursor.app */
  probeSource?: string;
  verifiedVersion?: string;
  verifiedLabel: string;
  verifiedAt: string;
  verificationScope: VerificationScope;
  status: DriftStatus;
  warning?: string;
}

export interface DoctorReport {
  sessionportVersion?: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  generatedAt: string;
  entries: HarnessDoctorEntry[];
  warnings: string[];
}

export interface DoctorProbeDeps {
  exec: (command: string, args: string[]) => { code: number; stdout: string; stderr: string };
  readText: (filePath: string) => string | undefined;
  exists: (filePath: string) => boolean;
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
}

export const HARNESS_BASELINES: Record<AgentId, HarnessBaseline> = {
  'claude-code': {
    agent: 'claude-code',
    displayName: 'Claude Code',
    verifiedVersion: '2.1.312',
    verifiedLabel: 'CLI 2.1.312',
    verifiedAt: '2026-11-09',
    verificationScope: 'resume',
  },
  'claude-desktop': {
    agent: 'claude-desktop',
    displayName: 'Claude Desktop',
    verifiedLabel: 'Desktop (Code read/write)',
    verifiedAt: '2026-12-03',
    verificationScope: 'structural',
  },
  codex: {
    agent: 'codex',
    displayName: 'Codex',
    verifiedVersion: '0.174.0',
    verifiedLabel: '0.174.0',
    verifiedAt: '2026-12-07',
    verificationScope: 'resume',
  },
  opencode: {
    agent: 'opencode',
    displayName: 'OpenCode',
    verifiedVersion: '1.19.5',
    verifiedLabel: '1.19.5',
    verifiedAt: '2026-11-09',
    verificationScope: 'resume',
  },
  'kimi-code': {
    agent: 'kimi-code',
    displayName: 'Kimi Code',
    verifiedVersion: '2.8.1',
    verifiedLabel: 'CLI 2.8.1 / format v2',
    verifiedAt: '2026-12-03',
    verificationScope: 'structural',
  },
  'command-code': {
    agent: 'command-code',
    displayName: 'Command Code',
    verifiedVersion: '1.86.1',
    verifiedLabel: '1.86.1',
    verifiedAt: '2026-11-09',
    verificationScope: 'resume',
  },
  dsh: {
    agent: 'dsh',
    displayName: 'DeepSeek Harness',
    verifiedVersion: '0.2.2-rc.1',
    verifiedLabel: '0.2.2-rc.1 (format v4)',
    verifiedAt: '2026-11-09',
    verificationScope: 'resume',
  },
  cursor: {
    agent: 'cursor',
    displayName: 'Cursor',
    verifiedVersion: '3.27.22',
    verifiedLabel: '3.27.22',
    verifiedAt: '2026-10-30',
    verificationScope: 'resume',
  },
  qoder: {
    agent: 'qoder',
    displayName: 'Qoder',
    verifiedVersion: '1.1.103',
    verifiedLabel: 'CLI 1.1.103',
    verifiedAt: '2026-12-03',
    verificationScope: 'structural',
  },
  'qoder-cn': {
    agent: 'qoder-cn',
    displayName: 'Qoder CN',
    verifiedVersion: '1.1.75-hotfix.1',
    verifiedLabel: 'CLI 1.1.75-hotfix.1',
    verifiedAt: '2026-11-09',
    verificationScope: 'structural',
  },
  workbuddy: {
    agent: 'workbuddy',
    displayName: 'WorkBuddy',
    verifiedVersion: '5.11.3',
    verifiedLabel: '5.11.3',
    verifiedAt: '2026-12-03',
    verificationScope: 'structural',
  },
  antigravity: {
    agent: 'antigravity',
    displayName: 'Antigravity',
    verifiedVersion: '2.35.2',
    verifiedLabel: 'App 2.35.2 / CLI',
    verifiedAt: '2026-11-26',
    verificationScope: 'handoff',
  },
  'step-code': {
    agent: 'step-code',
    displayName: 'Step Code',
    verifiedVersion: '1.0.0',
    verifiedLabel: '1.0.0',
    verifiedAt: '2026-12-01',
    verificationScope: 'structural',
  },
  devin: {
    agent: 'devin',
    displayName: 'Devin',
    verifiedVersion: '3000.15.14',
    desktopVerifiedVersion: '3.15.14',
    verifiedLabel: 'CLI 3000.15.14 / Desktop 3.15.14',
    verifiedAt: '2026-12-07',
    verificationScope: 'structural',
  },
};

const WINDOWS_CMD_WRAPPER_RE = /\.(?:cmd|bat)$/iu;
const SHELL_META_RE = /[&|<>^%!;"\r\n]/u;

/**
 * 从 npm/Node 风格的 Windows `.cmd` 包装脚本中解析目标 JS 入口路径（如 `%dp0%\node_modules\...\cli.js`）。
 */
export function parseWindowsCmdJsTarget(cmdContent: string, cmdPath: string): string | undefined {
  const dir = win32.dirname(cmdPath);
  const patterns = [
    /"%(?:~)?dp0%\\([^"\r\n]+\.(?:[cm]?js))"/iu,
    /"%(?:~)?dp0\\([^"\r\n]+\.(?:[cm]?js))"/iu,
    /%(?:~)?dp0%?\\([^\s"\r\n]+\.(?:[cm]?js))/iu,
  ];
  for (const pattern of patterns) {
    const match = cmdContent.match(pattern);
    if (match?.[1] !== undefined) {
      return win32.resolve(dir, match[1]);
    }
  }
  return undefined;
}

export interface SafeExecProbeContext {
  spawn?: typeof spawnSync;
  readText?: (filePath: string) => string | undefined;
  exists?: (filePath: string) => boolean;
  execPath?: string;
  env?: Record<string, string | undefined>;
}

/**
 * 执行只读版本探测命令：兼容 Windows Node 20.12.2+ / Node 24 对 `.cmd` / `.bat` 返回 `EINVAL` 的安全限制。
 * 优先解析 `.cmd` 背后的 JS 入口并以 `process.execPath` (`shell: false`) 直接执行；
 * 若为非 Node 批处理包装且参数严格为固定字面量 `['--version']`，则在校验命令路径不含 shell 元字符后经 `cmd.exe /d /s /c` 回退执行。
 */
export function execVersionProbe(
  command: string,
  args: string[],
  ctx: SafeExecProbeContext = {},
): { code: number; stdout: string; stderr: string } {
  const runSpawn = ctx.spawn ?? spawnSync;
  const readText =
    ctx.readText ??
    ((p: string) => {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        return undefined;
      }
    });
  const exists =
    ctx.exists ??
    ((p: string) => {
      try {
        return existsSync(p);
      } catch {
        return false;
      }
    });
  const execPath = ctx.execPath ?? process.execPath;
  const env = ctx.env ?? process.env;

  const baseOpts = {
    encoding: 'utf8' as const,
    timeout: 2500,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    shell: false as const,
  };

  try {
    const res = runSpawn(command, args, baseOpts);
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'EINVAL' && WINDOWS_CMD_WRAPPER_RE.test(command)) {
      const cmdBody = readText(command);
      if (cmdBody !== undefined) {
        const jsTarget = parseWindowsCmdJsTarget(cmdBody, command);
        if (jsTarget !== undefined && exists(jsTarget)) {
          const launch = resolveNodeForScript(jsTarget, args, {
            platform: 'win32',
            execPath,
            env,
            exists,
          });
          const nodeRes = runSpawn(launch.command, launch.args, {
            ...baseOpts,
            ...(launch.envPatch !== undefined ? { env: { ...env, ...launch.envPatch } } : {}),
          });
          return {
            code: nodeRes.error ? -1 : (nodeRes.status ?? -1),
            stdout: typeof nodeRes.stdout === 'string' ? nodeRes.stdout : '',
            stderr: typeof nodeRes.stderr === 'string' ? nodeRes.stderr : '',
          };
        }
      }
      if (args.length === 1 && args[0] === '--version' && !SHELL_META_RE.test(command)) {
        const comspec = env.ComSpec && env.ComSpec.trim().length > 0 ? env.ComSpec : 'cmd.exe';
        const cmdRes = runSpawn(comspec, ['/d', '/s', '/c', `""${command}" --version"`], {
          ...baseOpts,
          windowsVerbatimArguments: true,
        });
        return {
          code: cmdRes.error ? -1 : (cmdRes.status ?? -1),
          stdout: typeof cmdRes.stdout === 'string' ? cmdRes.stdout : '',
          stderr: typeof cmdRes.stderr === 'string' ? cmdRes.stderr : '',
        };
      }
    }
    if (res.error) {
      return {
        code: -1,
        stdout: typeof res.stdout === 'string' ? res.stdout : '',
        stderr: typeof res.stderr === 'string' ? res.stderr : '',
      };
    }
    return {
      code: res.status ?? -1,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' ? res.stderr : '',
    };
  } catch {
    return { code: -1, stdout: '', stderr: '' };
  }
}

function createDefaultDeps(overrides: Partial<DoctorProbeDeps> = {}): DoctorProbeDeps {
  const readText =
    overrides.readText ??
    ((filePath: string) => {
      try {
        return readFileSync(filePath, 'utf8');
      } catch {
        return undefined;
      }
    });
  const exists =
    overrides.exists ??
    ((filePath: string) => {
      try {
        return existsSync(filePath);
      } catch {
        return false;
      }
    });
  const env = overrides.env ?? process.env;
  return {
    exec: (command, args) => execVersionProbe(command, args, { readText, exists, env }),
    readText,
    exists,
    platform: process.platform,
    homeDir: homedir(),
    env,
    ...overrides,
  };
}

/** 从 CLI 输出或 manifest 字符串中提取 semver 风格版本号（含可选 prerelease 后缀） */
export function extractVersionString(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/WARNING/iu.test(line));
  for (const line of lines) {
    const match = line.match(/(?:^|[^\d.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[^\dA-Za-z.-])/u);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

interface ParsedSemver {
  core: [number, number, number];
  pre: Array<number | string>;
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const normalized = extractVersionString(raw);
  if (normalized === undefined) return undefined;
  const dashIdx = normalized.indexOf('-');
  const coreStr = dashIdx >= 0 ? normalized.slice(0, dashIdx) : normalized;
  const preStr = dashIdx >= 0 ? normalized.slice(dashIdx + 1) : '';
  const parts = coreStr.split('.');
  if (parts.length !== 3) return undefined;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return undefined;
  const pre =
    preStr.length === 0
      ? []
      : preStr.split('.').map((token) => (/^\d+$/u.test(token) ? Number(token) : token.toLowerCase()));
  return { core: [nums[0]!, nums[1]!, nums[2]!], pre };
}

/** 比较版本号：返回 -1（a < b）、0（相等）、1（a > b）；任一无法解析返回 undefined */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === undefined || pb === undefined) return undefined;

  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! > pb.core[i]!) return 1;
    if (pa.core[i]! < pb.core[i]!) return -1;
  }

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1;
    if (typeof ai === 'number') return -1;
    if (typeof bi === 'number') return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

export function classifyVersionDrift(
  installed: string | undefined,
  verified: string | undefined,
  dataDirExists: boolean,
): DriftStatus {
  if (installed === undefined && !dataDirExists) return 'not-installed';
  if (installed === undefined || verified === undefined) return 'unknown';
  const cmp = compareVersions(installed, verified);
  if (cmp === undefined) return 'unknown';
  if (cmp === 0) return 'match';
  return cmp > 0 ? 'newer' : 'older';
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

/** 各 harness 的默认本机数据根目录（只读判断是否存在，按平台兼容 macOS/Windows/Linux） */
export function defaultDataDirForAgent(
  agent: AgentId,
  deps: Pick<DoctorProbeDeps, 'platform' | 'homeDir' | 'env' | 'exists'> = createDefaultDeps(),
): string {
  const { platform, homeDir: home, env, exists } = deps;
  const pickExisting = (candidates: string[]): string =>
    candidates.find((dir) => exists(dir)) ?? candidates[0]!;
  const resolveEnv = (raw: string): string => resolvePathFor(platform, home, raw);

  switch (agent) {
    case 'kimi-code': {
      const explicit = firstNonEmpty(env.KIMI_HOME);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.kimi-code');
    }
    case 'claude-code': {
      const explicit = firstNonEmpty(env.CLAUDE_CONFIG_DIR);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.claude');
    }
    case 'claude-desktop': {
      const explicit = firstNonEmpty(env.SESSIONPORT_CLAUDE_DESKTOP_HOME);
      if (explicit) return resolveEnv(explicit);
      const base =
        platform === 'darwin'
          ? joinFor(platform, home, 'Library', 'Application Support')
          : platform === 'win32'
            ? firstNonEmpty(env.APPDATA) ?? joinFor(platform, home, 'AppData', 'Roaming')
            : firstNonEmpty(env.XDG_CONFIG_HOME) ?? joinFor(platform, home, '.config');
      const candidates = [joinFor(platform, base, 'Claude-3p'), joinFor(platform, base, 'Claude')];
      return (
        candidates.find(
          (dir) =>
            exists(joinFor(platform, dir, 'claude-code-sessions')) ||
            exists(joinFor(platform, dir, 'local-agent-mode-sessions')),
        ) ?? pickExisting(candidates)
      );
    }
    case 'command-code': {
      const explicit = firstNonEmpty(env.SESSIONPORT_COMMAND_CODE_HOME);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.commandcode');
    }
    case 'dsh': {
      const explicit = firstNonEmpty(env.DSH_HOME);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.dsh');
    }
    case 'codex': {
      const explicit = firstNonEmpty(env.CODEX_HOME);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.codex');
    }
    case 'opencode': {
      const explicit = firstNonEmpty(env.OPENCODE_DATA_DIR);
      if (explicit) return resolveEnv(explicit);
      const xdg = firstNonEmpty(env.XDG_DATA_HOME);
      if (xdg) return joinFor(platform, resolveEnv(xdg), 'opencode');
      if (platform === 'win32') {
        return pickExisting([
          joinFor(platform, home, '.local', 'share', 'opencode'),
          joinFor(platform, firstNonEmpty(env.LOCALAPPDATA) ?? joinFor(platform, home, 'AppData', 'Local'), 'opencode'),
          joinFor(platform, firstNonEmpty(env.APPDATA) ?? joinFor(platform, home, 'AppData', 'Roaming'), 'opencode'),
        ]);
      }
      return joinFor(platform, home, '.local', 'share', 'opencode');
    }
    case 'cursor': {
      const explicit = firstNonEmpty(env.SESSIONPORT_CURSOR_HOME);
      if (explicit) return resolveEnv(explicit);
      const base =
        platform === 'darwin'
          ? joinFor(platform, home, 'Library', 'Application Support')
          : platform === 'win32'
            ? firstNonEmpty(env.APPDATA) ?? joinFor(platform, home, 'AppData', 'Roaming')
            : firstNonEmpty(env.XDG_CONFIG_HOME) ?? joinFor(platform, home, '.config');
      return joinFor(platform, base, 'Cursor');
    }
    case 'qoder': {
      const explicit = firstNonEmpty(env.SESSIONPORT_QODER_HOME, env.QODER_CONFIG_DIR);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.qoder');
    }
    case 'qoder-cn': {
      const explicit = firstNonEmpty(env.SESSIONPORT_QODER_CN_HOME, env.QODERCN_CONFIG_DIR);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.qoder-cn');
    }
    case 'workbuddy': {
      const explicit = firstNonEmpty(env.SESSIONPORT_WORKBUDDY_HOME);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.workbuddy');
    }
    case 'antigravity': {
      const explicit = firstNonEmpty(env.SESSIONPORT_ANTIGRAVITY_HOME, env.ANTIGRAVITY_HOME);
      if (explicit) return resolveEnv(explicit);
      const appDir = joinFor(platform, home, '.gemini', 'antigravity');
      const cliDir = joinFor(platform, home, '.gemini', 'antigravity-cli');
      return !exists(appDir) && exists(cliDir) ? cliDir : appDir;
    }
    case 'step-code': {
      const explicit = firstNonEmpty(env.SESSIONPORT_STEP_CODE_HOME, env.STEP_CODING_AGENT_DIR, env.STEPCODE_CONFIG_DIR);
      return explicit ? resolveEnv(explicit) : joinFor(platform, home, '.stepcode');
    }
    case 'devin': {
      const explicit = firstNonEmpty(env.SESSIONPORT_DEVIN_HOME);
      if (explicit) {
        const resolved = resolveEnv(explicit);
        const lower = resolved.toLowerCase();
        return lower.endsWith('.db') || lower.endsWith('.sqlite') ? dirnameFor(platform, resolved) : resolved;
      }
      const dbEnv = firstNonEmpty(env.CHISEL_SESSION_DB);
      if (dbEnv) return dirnameFor(platform, resolveEnv(dbEnv));
      const dirEnv = firstNonEmpty(env.DEVIN_SESSIONS_DIR);
      if (dirEnv) return resolveEnv(dirEnv);
      if (platform === 'win32') {
        const appData = firstNonEmpty(env.APPDATA) ?? joinFor(platform, home, 'AppData', 'Roaming');
        const localAppData = firstNonEmpty(env.LOCALAPPDATA) ?? joinFor(platform, home, 'AppData', 'Local');
        const candidates = [
          joinFor(platform, appData, 'devin', 'cli'),
          joinFor(platform, localAppData, 'devin', 'cli'),
          joinFor(platform, home, '.local', 'share', 'devin', 'cli'),
        ];
        return candidates.find((dir) => exists(joinFor(platform, dir, 'sessions.db'))) ?? pickExisting(candidates);
      }
      const xdg = firstNonEmpty(env.XDG_DATA_HOME) ?? joinFor(platform, home, '.local', 'share');
      return joinFor(platform, resolveEnv(xdg), 'devin', 'cli');
    }
  }
}

interface ProbeResult {
  version: string;
  source: string;
}

function probeMacAppBundle(appNames: readonly string[], deps: DoctorProbeDeps): ProbeResult | undefined {
  if (deps.platform !== 'darwin') return undefined;
  const bases = ['/Applications', joinFor(deps.platform, deps.homeDir, 'Applications')];
  for (const base of bases) {
    for (const appName of appNames) {
      const plistPath = joinFor(deps.platform, base, appName, 'Contents', 'Info.plist');
      if (!deps.exists(plistPath)) continue;
      const xml = deps.readText(plistPath);
      if (xml !== undefined) {
        const match = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u);
        const extracted = extractVersionString(match?.[1]);
        if (extracted !== undefined) return { version: extracted, source: 'app:' + appName };
      }
      const fallback = deps.exec('defaults', ['read', plistPath, 'CFBundleShortVersionString']);
      const extracted = fallback.code === 0 ? extractVersionString(fallback.stdout) : undefined;
      if (extracted !== undefined) return { version: extracted, source: 'app:' + appName };
    }
  }
  return undefined;
}

function probePackageJson(candidates: readonly { path: string; label: string }[], deps: DoctorProbeDeps): ProbeResult | undefined {
  for (const item of candidates) {
    if (!deps.exists(item.path)) continue;
    const raw = deps.readText(item.path);
    if (raw === undefined) continue;
    try {
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string') {
        const version = extractVersionString(parsed.version);
        if (version !== undefined) return { version, source: item.label };
      }
    } catch {
      // 忽略坏 package.json
    }
  }
  return undefined;
}

function probeCliCandidates(commands: readonly string[], deps: DoctorProbeDeps, labelName: string): ProbeResult | undefined {
  const seen = new Set<string>();
  for (const cmd of commands) {
    if (!cmd || seen.has(cmd)) continue;
    seen.add(cmd);
    const isBareName = !cmd.includes('/') && !cmd.includes('\\');
    if (!isBareName && !deps.exists(cmd)) continue;
    const res = deps.exec(cmd, ['--version']);
    const version = extractVersionString(res.stdout + '\n' + res.stderr);
    if (version !== undefined) return { version, source: 'cli:' + labelName };
  }
  return undefined;
}

function winProgramPkgCandidates(deps: DoctorProbeDeps, folderNames: readonly string[], subPath: readonly string[] = ['resources', 'app', 'package.json']): Array<{ path: string; label: string }> {
  if (deps.platform !== 'win32') return [];
  const localAppData = firstNonEmpty(deps.env.LOCALAPPDATA) ?? joinFor('win32', deps.homeDir, 'AppData', 'Local');
  const programFiles = firstNonEmpty(deps.env.ProgramFiles) ?? 'C:\\Program Files';
  const out: Array<{ path: string; label: string }> = [];
  for (const name of folderNames) {
    out.push({ path: joinFor('win32', localAppData, 'Programs', name, ...subPath), label: 'app:' + name });
    out.push({ path: joinFor('win32', programFiles, name, ...subPath), label: 'app:' + name });
  }
  return out;
}

function posixAndWinCliPaths(deps: DoctorProbeDeps, binName: string): string[] {
  const out: string[] = [];
  if (deps.platform === 'win32') {
    const appData = firstNonEmpty(deps.env.APPDATA) ?? joinFor('win32', deps.homeDir, 'AppData', 'Roaming');
    const localAppData = firstNonEmpty(deps.env.LOCALAPPDATA) ?? joinFor('win32', deps.homeDir, 'AppData', 'Local');
    out.push(
      joinFor('win32', appData, 'npm', binName + '.cmd'),
      joinFor('win32', deps.homeDir, '.local', 'bin', binName + '.exe'),
      joinFor('win32', localAppData, 'Programs', binName, binName + '.exe'),
      binName,
    );
  } else {
    // 桌面端 GUI 进程 PATH 往往极简，补上常见用户级 bin 目录以免探测漏报
    out.push(
      joinFor(deps.platform, deps.homeDir, '.local', 'bin', binName),
      joinFor(deps.platform, deps.homeDir, '.npm-global', 'bin', binName),
      '/opt/homebrew/bin/' + binName,
      '/usr/local/bin/' + binName,
      binName,
    );
  }
  return out;
}

function probeRawHarness(agent: AgentId, deps: DoctorProbeDeps): ProbeResult | undefined {
  switch (agent) {
    case 'claude-code':
      return probeCliCandidates(posixAndWinCliPaths(deps, 'claude'), deps, 'claude');

    case 'claude-desktop':
      return (
        probeMacAppBundle(['Claude.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['claude', 'AnthropicClaude']), deps)
      );

    case 'codex':
      return (
        probeCliCandidates(posixAndWinCliPaths(deps, 'codex'), deps, 'codex') ??
        probeMacAppBundle(['Codex.app'], deps)
      );

    case 'opencode': {
      const candidates = [
        firstNonEmpty(deps.env.OPENCODE_BIN),
        joinFor(deps.platform, deps.homeDir, '.opencode', 'bin', deps.platform === 'win32' ? 'opencode.exe' : 'opencode'),
        ...(deps.platform === 'darwin' ? ['/Applications/OpenCode.app/Contents/Resources/opencode-cli'] : []),
        ...posixAndWinCliPaths(deps, 'opencode'),
      ].filter((item): item is string => item !== undefined);
      return probeCliCandidates(candidates, deps, 'opencode');
    }

    case 'kimi-code': {
      const candidates = [
        joinFor(deps.platform, deps.homeDir, '.kimi-code', 'bin', deps.platform === 'win32' ? 'kimi.exe' : 'kimi'),
        ...posixAndWinCliPaths(deps, 'kimi'),
      ];
      return probeCliCandidates(candidates, deps, 'kimi');
    }

    case 'command-code': {
      // Command Code.app 自身壳版本（0.1.x）与内置 command-code CLI（1.8x.x）版本体系不同，优先读内置 CLI 包版本
      const macBundledCli =
        deps.platform === 'darwin'
          ? [
              {
                path: '/Applications/Command Code.app/Contents/Resources/app/node_modules/command-code/package.json',
                label: 'app:Command Code.app(cli)',
              },
              {
                path: joinFor('darwin', deps.homeDir, 'Applications', 'Command Code.app', 'Contents', 'Resources', 'app', 'node_modules', 'command-code', 'package.json'),
                label: 'app:Command Code.app(cli)',
              },
            ]
          : [];
      const winBundledCli = winProgramPkgCandidates(
        deps,
        ['Command Code', 'command-code'],
        ['resources', 'app', 'node_modules', 'command-code', 'package.json'],
      );
      const cliBins =
        deps.platform === 'win32'
          ? posixAndWinCliPaths(deps, 'command-code')
          : [
              ...posixAndWinCliPaths(deps, 'cmd'),
              ...posixAndWinCliPaths(deps, 'command-code'),
            ];
      return (
        probeCliCandidates(cliBins, deps, 'cmd') ??
        probePackageJson([...macBundledCli, ...winBundledCli], deps)
      );
    }

    case 'dsh':
      return (
        probeCliCandidates(posixAndWinCliPaths(deps, 'dsh'), deps, 'dsh') ??
        probeMacAppBundle(['DeepSeek Harness.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['DeepSeek Harness', 'deepseek-harness']), deps)
      );

    case 'cursor':
      return (
        probeMacAppBundle(['Cursor.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['cursor', 'Cursor']), deps)
      );

    case 'qoder': {
      const cliBins = [
        joinFor(deps.platform, deps.homeDir, '.qoder', 'entry', deps.platform === 'win32' ? 'qoder.cmd' : 'qoder'),
        ...posixAndWinCliPaths(deps, 'qoder'),
        ...posixAndWinCliPaths(deps, 'qodercli'),
      ];
      return (
        probeCliCandidates(cliBins, deps, 'qoder') ??
        probeMacAppBundle(['Qoder.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['Qoder']), deps)
      );
    }

    case 'qoder-cn': {
      const cliBins = [
        joinFor(deps.platform, deps.homeDir, '.qoder-cn', 'entry', deps.platform === 'win32' ? 'qodercn.cmd' : 'qodercn'),
        ...posixAndWinCliPaths(deps, 'qodercn'),
        ...posixAndWinCliPaths(deps, 'qoder-cn'),
      ];
      return (
        probeCliCandidates(cliBins, deps, 'qodercn') ??
        probeMacAppBundle(['Qoder CN.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['Qoder CN']), deps)
      );
    }

    case 'workbuddy':
      return (
        probeMacAppBundle(['WorkBuddy.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['WorkBuddy']), deps)
      );

    case 'antigravity': {
      const cliBins = [
        joinFor(deps.platform, deps.homeDir, '.gemini', 'bin', deps.platform === 'win32' ? 'agy.cmd' : 'agy'),
        ...posixAndWinCliPaths(deps, 'agy'),
      ];
      return (
        probeMacAppBundle(['Antigravity.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['Antigravity']), deps) ??
        probeCliCandidates(cliBins, deps, 'agy')
      );
    }
    case 'step-code':
      return (
        probeMacAppBundle(['StepCode.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['StepCode', 'step-code']), deps) ??
        probeCliCandidates(posixAndWinCliPaths(deps, 'step'), deps, 'step')
      );

    case 'devin': {
      const localAppData = firstNonEmpty(deps.env.LOCALAPPDATA) ?? joinFor('win32', deps.homeDir, 'AppData', 'Local');
      const cliBins = [
        firstNonEmpty(deps.env.DEVIN_BIN),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin',
              joinFor(deps.platform, deps.homeDir, 'Applications', 'Devin.app', 'Contents', 'Resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin'),
            ]
          : []),
        ...(deps.platform === 'win32'
          ? [
              joinFor('win32', localAppData, 'Programs', 'Devin', 'resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin.exe'),
            ]
          : []),
        ...posixAndWinCliPaths(deps, 'devin'),
      ].filter((item): item is string => item !== undefined);
      return (
        probeCliCandidates(cliBins, deps, 'devin') ??
        probeMacAppBundle(['Devin.app'], deps) ??
        probePackageJson(winProgramPkgCandidates(deps, ['Devin']), deps)
      );
    }
  }
}

export function formatDriftWarning(entry: Pick<HarnessDoctorEntry, 'displayName' | 'installedVersion' | 'verifiedVersion' | 'verifiedLabel' | 'status'>): string | undefined {
  if (entry.installedVersion === undefined) return undefined;
  if (entry.status === 'newer' && entry.verifiedVersion !== undefined) {
    return `${entry.displayName} 已验证至 ${entry.verifiedLabel}，当前本机为 ${entry.installedVersion}（较新），私有格式可能已有变化`;
  }
  if (entry.status === 'older' && entry.verifiedVersion !== undefined) {
    return `${entry.displayName} 已验证基线为 ${entry.verifiedLabel}，当前本机为 ${entry.installedVersion}（较旧），部分字段或行为可能存在差异`;
  }
  return undefined;
}

function selectEffectiveBaselineVersion(
  baseline: HarnessBaseline,
  probed: ProbeResult | undefined,
): string | undefined {
  if (baseline.desktopVerifiedVersion !== undefined && probed !== undefined) {
    if (probed.source.startsWith('app:')) {
      return baseline.desktopVerifiedVersion;
    }
    const parsedInstalled = parseSemver(probed.version);
    const parsedPrimary = baseline.verifiedVersion !== undefined ? parseSemver(baseline.verifiedVersion) : undefined;
    const parsedDesktop = parseSemver(baseline.desktopVerifiedVersion);
    if (
      parsedInstalled !== undefined &&
      parsedPrimary !== undefined &&
      parsedDesktop !== undefined &&
      parsedPrimary.core[0] >= 1000 &&
      parsedDesktop.core[0] < 1000 &&
      parsedInstalled.core[0] < 1000
    ) {
      return baseline.desktopVerifiedVersion;
    }
  }
  return baseline.verifiedVersion;
}

export function probeHarnessVersion(
  agent: AgentId,
  depsOverrides: Partial<DoctorProbeDeps> = {},
): HarnessDoctorEntry {
  const deps = createDefaultDeps(depsOverrides);
  const baseline = HARNESS_BASELINES[agent];
  const dataDir = defaultDataDirForAgent(agent, deps);
  const dataDirExists = deps.exists(dataDir);
  const probed = probeRawHarness(agent, deps);
  const effectiveVerifiedVersion = selectEffectiveBaselineVersion(baseline, probed);
  const status = classifyVersionDrift(probed?.version, effectiveVerifiedVersion, dataDirExists);

  const entry: HarnessDoctorEntry = {
    agent,
    displayName: baseline.displayName,
    dataDir,
    dataDirExists,
    ...(probed !== undefined ? { installedVersion: probed.version, probeSource: probed.source } : {}),
    ...(effectiveVerifiedVersion !== undefined ? { verifiedVersion: effectiveVerifiedVersion } : {}),
    verifiedLabel: baseline.verifiedLabel,
    verifiedAt: baseline.verifiedAt,
    verificationScope: baseline.verificationScope,
    status,
  };
  const warning = formatDriftWarning(entry);
  if (warning !== undefined) entry.warning = warning;
  return entry;
}

export function runDoctor(options: {
  agents?: readonly AgentId[];
  sessionportVersion?: string;
  deps?: Partial<DoctorProbeDeps>;
} = {}): DoctorReport {
  const deps = createDefaultDeps(options.deps);
  const targetAgents = options.agents ?? SESSION_AGENTS;
  const entries = targetAgents.map((agent) => probeHarnessVersion(agent, deps));
  const warnings = entries.map((entry) => entry.warning).filter((item): item is string => item !== undefined);

  return {
    ...(options.sessionportVersion !== undefined ? { sessionportVersion: options.sessionportVersion } : {}),
    nodeVersion: process.version,
    platform: deps.platform,
    arch: process.arch,
    generatedAt: new Date().toISOString(),
    entries,
    warnings,
  };
}

/** 生成用于 GitHub Issue 的脱敏 Markdown 诊断块（绝不包含本机路径、会话 id 或对话正文） */
export function formatDoctorMarkdownReport(report: DoctorReport): string {
  const statusLabel: Record<DriftStatus, string> = {
    match: 'match',
    newer: 'newer (unverified)',
    older: 'older',
    unknown: 'unknown',
    'not-installed': 'not-installed',
  };
  const lines: string[] = [
    '### Environment',
    '- Sessionport: ' + (report.sessionportVersion ?? 'dev'),
    '- Node: ' + report.nodeVersion,
    '- Platform: ' + report.platform + '/' + report.arch,
    '',
    '### Harnesses',
    '| Agent | Data dir | Installed | Verified | Status |',
    '|---|---|---|---|---|',
  ];
  for (const entry of report.entries) {
    lines.push(
      '| ' +
        [
          entry.agent,
          entry.dataDirExists ? 'present' : 'missing',
          entry.installedVersion ?? '-',
          entry.verifiedLabel + ' (' + entry.verifiedAt + ')',
          statusLabel[entry.status],
        ].join(' | ') +
        ' |',
    );
  }
  return lines.join('\n');
}
