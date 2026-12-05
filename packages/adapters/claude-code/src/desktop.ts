/**
 * Claude Desktop 会话读写与元数据聚合。
 *
 * 数据来源（实测 macOS ~/Library/Application Support/Claude-3p 与 Claude）：
 * 1. Claude Desktop（Code 模式）：
 *    - 对话 JSONL 写在 <CLAUDE_CONFIG_DIR>/projects/<slug>/<cliSessionId>.jsonl，
 *      且行内 entrypoint 为 "claude-desktop-3p" / "claude-desktop"；
 *    - 标题 / 归档 / worktree / lastActivityAt 等桌面端元数据写在
 *      <ClaudeDesktopDir>/claude-code-sessions/<orgId>/<profileId>/local_*.json。
 * 2. Claude Desktop（Cowork / local-agent 模式，只读）：
 *    - 元数据写在 <ClaudeDesktopDir>/local-agent-mode-sessions/<orgId>/<profileId>/local_<uuid>.json；
 *    - 对话 JSONL 独立存放在 <orgId>/<profileId>/<shortId>/.claude/projects/session/<cliSessionId>.jsonl。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { finalizeSessionList, randomUuid } from '@sessionport/core';
import type {
  AdapterWriteOptions,
  AdapterWriteOutcome,
  AgentAdapter,
  ExportCaps,
  IrBundle,
  ListSessionsOptions,
  SessionSummary,
} from '@sessionport/core';

import { readClaudeFileSummary } from './list.ts';
import { claudeConfigDir, projectsDir, sessionFilePath } from './paths.ts';
import { readClaudeSession } from './read.ts';
import type { ReadClaudeOptions } from './read.ts';
import { verifyClaudeSession } from './verify.ts';
import type { VerifyCheck, VerifyReport } from './verify.ts';
import { CLAUDE_CAPS, appendClaudeDelta, writeClaudeSession } from './write.ts';
import type { AppendClaudeDeltaResult, WriteClaudeOptions, WriteClaudeResult } from './write.ts';

export const CLAUDE_DESKTOP_AGENT_ID = 'claude-desktop' as const;
export const CLAUDE_DESKTOP_DIR_ENV = 'CLAUDE_DESKTOP_DIR';

export const CLAUDE_DESKTOP_CAPS: ExportCaps = {
  ...CLAUDE_CAPS,
  agent: CLAUDE_DESKTOP_AGENT_ID,
};

export interface ClaudeDesktopSessionMeta {
  desktopSessionId: string;
  cliSessionId: string;
  mode: 'code' | 'cowork';
  metaPath?: string;
  title?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
  transcriptPath?: string;
}

function expandPath(raw: string): string {
  const expanded = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

/** 平台默认 Claude Desktop 数据目录列表（按优先级从高到低） */
export function defaultClaudeDesktopDirs(): string[] {
  switch (process.platform) {
    case 'darwin':
      return [
        join(homedir(), 'Library', 'Application Support', 'Claude-3p'),
        join(homedir(), 'Library', 'Application Support', 'Claude'),
      ];
    case 'win32': {
      const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
      return [join(appData, 'Claude-3p'), join(appData, 'Claude')];
    }
    default: {
      const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
      return [join(xdg, 'Claude-3p'), join(xdg, 'Claude')];
    }
  }
}

export function claudeDesktopDirs(explicit?: string): string[] {
  if (explicit !== undefined && explicit.length > 0) return [expandPath(explicit)];
  const fromEnv = process.env[CLAUDE_DESKTOP_DIR_ENV];
  if (fromEnv !== undefined && fromEnv.length > 0) return [expandPath(fromEnv)];
  return defaultClaudeDesktopDirs();
}

/** 给设置页与路径探测用：优先返回含桌面端会话目录的数据根 */
export function detectClaudeDesktopDir(): string {
  const dirs = defaultClaudeDesktopDirs();
  const withSessions = dirs.find(
    (dir) =>
      existsSync(join(dir, 'claude-code-sessions')) ||
      existsSync(join(dir, 'local-agent-mode-sessions')),
  );
  if (withSessions !== undefined) return withSessions;
  const existing = dirs.find((dir) => existsSync(dir));
  return existing ?? dirs[dirs.length - 1]!;
}

export function isClaudeDesktopEntrypoint(entrypoint: string | undefined): boolean {
  if (typeof entrypoint !== 'string') return false;
  return entrypoint.trim().toLowerCase().startsWith('claude-desktop');
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function msToIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readdirDirentsSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkLocalMetaJsons(rootDir: string, maxDepth = 4): string[] {
  if (!existsSync(rootDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const entry of readdirDirentsSafe(dir)) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // 不进入 .claude / outputs 内部
        if (entry.name === '.claude' || entry.name === 'outputs' || entry.name === 'skills-plugin') continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.startsWith('local_') && entry.name.endsWith('.json')) {
        out.push(full);
      }
    }
  };
  walk(rootDir, 0);
  return out;
}

function findCoworkTranscriptPath(metaJsonPath: string, desktopSessionId: string, cliSessionId: string): string | undefined {
  const profileDir = join(metaJsonPath, '..');
  const shortId = desktopSessionId.replace(/^local_/, '').split('-')[0];
  if (shortId === undefined || shortId.length === 0) return undefined;
  const sessionRoot = join(profileDir, shortId, '.claude', 'projects');
  if (!existsSync(sessionRoot)) return undefined;

  const preferred = join(sessionRoot, 'session', cliSessionId + '.jsonl');
  if (existsSync(preferred)) return preferred;

  try {
    for (const dirEntry of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const candidate = join(sessionRoot, dirEntry.name, cliSessionId + '.jsonl');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/** 扫描 Claude Desktop Code 模式下的会话元数据（按 cliSessionId 建立索引） */
export function scanClaudeDesktopCodeMetadata(desktopDirs: string[]): Map<string, ClaudeDesktopSessionMeta> {
  const byCliId = new Map<string, ClaudeDesktopSessionMeta>();
  for (const baseDir of desktopDirs) {
    const sessionsDir = join(baseDir, 'claude-code-sessions');
    for (const jsonPath of walkLocalMetaJsons(sessionsDir)) {
      const record = readJsonRecordSafe(jsonPath);
      if (record === undefined) continue;
      const cliSessionId = textOf(record.cliSessionId);
      const desktopSessionId = textOf(record.sessionId) ?? basename(jsonPath, '.json');
      if (cliSessionId === undefined) continue;
      const title = textOf(record.title);
      const cwd = textOf(record.originCwd) ?? textOf(record.cwd);
      const createdAt = msToIso(record.createdAt);
      const updatedAt = msToIso(record.lastActivityAt);
      const archived = record.isArchived === true;
      const prev = byCliId.get(cliSessionId);
      if (prev !== undefined && (prev.updatedAt ?? '') >= (updatedAt ?? '')) continue;
      byCliId.set(cliSessionId, {
        desktopSessionId,
        cliSessionId,
        mode: 'code',
        metaPath: jsonPath,
        ...(title !== undefined ? { title } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(archived ? { archived: true } : {}),
      });
    }
  }
  return byCliId;
}

/** 扫描 Claude Desktop Cowork（local-agent-mode-sessions）会话及其独立 JSONL 路径 */
export function scanClaudeDesktopCoworkSessions(desktopDirs: string[]): ClaudeDesktopSessionMeta[] {
  const byCliId = new Map<string, ClaudeDesktopSessionMeta>();
  for (const baseDir of desktopDirs) {
    const lamDir = join(baseDir, 'local-agent-mode-sessions');
    for (const jsonPath of walkLocalMetaJsons(lamDir)) {
      const record = readJsonRecordSafe(jsonPath);
      if (record === undefined) continue;
      const cliSessionId = textOf(record.cliSessionId);
      const desktopSessionId = textOf(record.sessionId) ?? basename(jsonPath, '.json');
      if (cliSessionId === undefined) continue;
      const transcriptPath = findCoworkTranscriptPath(jsonPath, desktopSessionId, cliSessionId);
      if (transcriptPath === undefined) continue;
      const selectedFolder = Array.isArray(record.userSelectedFolders)
        ? textOf(record.userSelectedFolders[0])
        : undefined;
      const cwd = selectedFolder ?? textOf(record.cwd);
      const title = textOf(record.title);
      const createdAt = msToIso(record.createdAt);
      const updatedAt = msToIso(record.lastActivityAt);
      const archived = record.isArchived === true;
      const prev = byCliId.get(cliSessionId);
      if (prev !== undefined && (prev.updatedAt ?? '') >= (updatedAt ?? '')) continue;
      byCliId.set(cliSessionId, {
        desktopSessionId,
        cliSessionId,
        mode: 'cowork',
        transcriptPath,
        ...(title !== undefined ? { title } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(archived ? { archived: true } : {}),
      });
    }
  }
  return [...byCliId.values()];
}

function resolveClaudeConfigDirForDesktop(options: { home?: string; claudeConfigDir?: string }): string {
  if (options.claudeConfigDir !== undefined && options.claudeConfigDir.length > 0) {
    return expandPath(options.claudeConfigDir);
  }
  if (options.home !== undefined && existsSync(join(expandPath(options.home), 'projects'))) {
    return expandPath(options.home);
  }
  return claudeConfigDir();
}

export interface ListClaudeDesktopOptions extends ListSessionsOptions {
  /** 测试隔离时显式覆盖 ~/.claude 目录（默认读 $CLAUDE_CONFIG_DIR / ~/.claude） */
  claudeConfigDir?: string;
}

function laterIso(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export async function listClaudeDesktopSessions(options: ListClaudeDesktopOptions = {}): Promise<SessionSummary[]> {
  const desktopDirs = claudeDesktopDirs(options.home);
  const codeMetaByCliId = scanClaudeDesktopCodeMetadata(desktopDirs);
  const coworkSessions = scanClaudeDesktopCoworkSessions(desktopDirs);
  const configDir = resolveClaudeConfigDirForDesktop(options);
  const root = projectsDir(configDir);

  const summaries: SessionSummary[] = [];
  const seenIds = new Set<string>();

  if (existsSync(root)) {
    for (const project of readdirDirentsSafe(root)) {
      if (!project.isDirectory()) continue;
      const projectPath = join(root, project.name);
      for (const file of readdirDirentsSafe(projectPath)) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        const filePath = join(projectPath, file.name);
        const inspected = await readClaudeFileSummary(filePath, project.name, { agent: CLAUDE_DESKTOP_AGENT_ID });
        if (inspected === undefined) continue;
        const desktopMeta = codeMetaByCliId.get(inspected.summary.sessionId);
        if (!isClaudeDesktopEntrypoint(inspected.entrypoint) && desktopMeta === undefined) continue;

        const summary = inspected.summary;
        if (desktopMeta !== undefined) {
          summary.title =
            inspected.customTitle ??
            desktopMeta.title ??
            inspected.aiTitle ??
            inspected.summaryTitle ??
            summary.title;
          if (summary.cwd === undefined && desktopMeta.cwd !== undefined) summary.cwd = desktopMeta.cwd;
          if (desktopMeta.archived === true) summary.archived = true;
          summary.createdAt = summary.createdAt ?? desktopMeta.createdAt;
          summary.updatedAt = laterIso(summary.updatedAt, desktopMeta.updatedAt);
        }
        seenIds.add(summary.sessionId);
        summaries.push(summary);
      }
    }
  }

  for (const meta of coworkSessions) {
    if (seenIds.has(meta.cliSessionId) || meta.transcriptPath === undefined) continue;
    const inspected = await readClaudeFileSummary(meta.transcriptPath, 'session', { agent: CLAUDE_DESKTOP_AGENT_ID });
    if (inspected === undefined) continue;
    const summary: SessionSummary = {
      agent: CLAUDE_DESKTOP_AGENT_ID,
      sessionId: meta.cliSessionId,
      nativePath: meta.transcriptPath,
    };
    const title = inspected.customTitle ?? meta.title ?? inspected.aiTitle ?? inspected.summaryTitle ?? inspected.summary.title;
    if (title !== undefined) summary.title = title;
    const cwd = meta.cwd ?? inspected.summary.cwd;
    if (cwd !== undefined) summary.cwd = cwd;
    const createdAt = meta.createdAt ?? inspected.summary.createdAt;
    if (createdAt !== undefined) summary.createdAt = createdAt;
    const updatedAt = laterIso(inspected.summary.updatedAt, meta.updatedAt);
    if (updatedAt !== undefined) summary.updatedAt = updatedAt;
    if (meta.archived === true) summary.archived = true;
    seenIds.add(meta.cliSessionId);
    summaries.push(summary);
  }

  return finalizeSessionList(summaries, options.limit);
}

export interface ReadClaudeDesktopOptions extends ReadClaudeOptions {
  desktopHome?: string;
  claudeConfigDir?: string;
}

function findDesktopCodeJsonl(projectsRoot: string, idOrPrefix: string): string | undefined {
  if (!existsSync(projectsRoot)) return undefined;
  const exactName = idOrPrefix + '.jsonl';
  const candidates: string[] = [];
  for (const dir of readdirDirentsSafe(projectsRoot)) {
    if (!dir.isDirectory()) continue;
    const projectPath = join(projectsRoot, dir.name);
    const exactPath = join(projectPath, exactName);
    if (existsSync(exactPath)) return exactPath;
    for (const file of readdirDirentsSafe(projectPath)) {
      if (file.isFile() && file.name.endsWith('.jsonl') && file.name.startsWith(idOrPrefix)) {
        candidates.push(join(projectPath, file.name));
      }
    }
  }
  return candidates[0];
}

function rebrandBundleAsClaudeDesktop(bundle: IrBundle, metaOverride?: ClaudeDesktopSessionMeta): IrBundle {
  const oldRootId = bundle.root.id;
  const nativeId = bundle.root.source.nativeSessionId ?? oldRootId.replace(/^claude-code:/, '');
  const newRootId = 'claude-desktop:' + nativeId;

  bundle.root.id = newRootId;
  bundle.root.source.agent = CLAUDE_DESKTOP_AGENT_ID;
  if (metaOverride !== undefined) {
    if (bundle.root.meta.title === undefined && metaOverride.title !== undefined) {
      bundle.root.meta.title = metaOverride.title;
    } else if (metaOverride.title !== undefined && bundle.root.meta.title !== undefined && metaOverride.mode === 'cowork') {
      bundle.root.meta.title = metaOverride.title;
    }
    if (bundle.root.meta.cwd === undefined && metaOverride.cwd !== undefined) bundle.root.meta.cwd = metaOverride.cwd;
    if (metaOverride.archived === true) bundle.root.meta.archived = true;
  }

  const oldPrefix = oldRootId + ':';
  for (const child of bundle.children) {
    child.session.source.agent = CLAUDE_DESKTOP_AGENT_ID;
    child.parentSessionId = newRootId;
    if (child.session.id.startsWith(oldPrefix)) {
      child.session.id = newRootId + ':' + child.session.id.slice(oldPrefix.length);
    }
  }
  return bundle;
}

/** 读取 Claude Desktop 会话（支持直接传 .jsonl 路径、cliSessionId、local_<id> 或 'last'） */
export async function readClaudeDesktopSession(input: string, options: ReadClaudeDesktopOptions = {}): Promise<IrBundle> {
  const trimmed = input.trim();
  let inferredRoot: string | undefined;
  if (trimmed.endsWith('.jsonl') && existsSync(trimmed)) {
    const abs = resolve(trimmed);
    const maybeProjects = dirname(dirname(abs));
    if (basename(maybeProjects) === 'projects') {
      const parentRoot = dirname(maybeProjects);
      if (existsSync(join(parentRoot, 'claude-code-sessions'))) {
        inferredRoot = parentRoot;
      }
    }
  }
  const desktopDirs = claudeDesktopDirs(options.desktopHome ?? options.home ?? inferredRoot);
  const codeMetaByCliId = scanClaudeDesktopCodeMetadata(desktopDirs);
  const coworkSessions = scanClaudeDesktopCoworkSessions(desktopDirs);
  const configDir = resolveClaudeConfigDirForDesktop({
    home: options.home ?? options.configDir ?? inferredRoot,
    claudeConfigDir: options.claudeConfigDir,
  });

  const readAndRebrand = async (filePath: string, metaOverride?: ClaudeDesktopSessionMeta): Promise<IrBundle> => {
    let resolvedTitle = options.title;
    if (resolvedTitle === undefined && metaOverride?.title !== undefined) {
      const inspected = await readClaudeFileSummary(filePath, 'session', { agent: CLAUDE_DESKTOP_AGENT_ID });
      resolvedTitle = inspected?.customTitle ?? metaOverride.title;
    }
    const bundle = await readClaudeSession(filePath, {
      ...options,
      configDir,
      ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    });
    return rebrandBundleAsClaudeDesktop(bundle, metaOverride);
  };

  if (trimmed.endsWith('.jsonl') && existsSync(trimmed)) {
    const cliId = basename(trimmed, '.jsonl');
    const matchedMeta =
      codeMetaByCliId.get(cliId) ?? coworkSessions.find((item) => item.cliSessionId === cliId || item.transcriptPath === trimmed);
    return readAndRebrand(trimmed, matchedMeta);
  }

  if (trimmed === 'last') {
    const latest = (await listClaudeDesktopSessions({
      home: options.desktopHome,
      claudeConfigDir: configDir,
      limit: 1,
    }))[0];
    if (latest === undefined) throw new Error('找不到任何 Claude Desktop 会话');
    return readClaudeDesktopSession(latest.nativePath, options);
  }

  const normalizedId = trimmed.startsWith('local_') ? trimmed : 'local_' + trimmed;
  const coworkMatch = coworkSessions.find(
    (item) =>
      item.cliSessionId === trimmed ||
      item.desktopSessionId === trimmed ||
      item.desktopSessionId === normalizedId ||
      item.cliSessionId.startsWith(trimmed) ||
      item.desktopSessionId.startsWith(trimmed),
  );
  if (coworkMatch?.transcriptPath !== undefined) {
    return readAndRebrand(coworkMatch.transcriptPath, coworkMatch);
  }

  // 把桌面端的 local_<uuid> 映射回对应 cliSessionId
  let codeMetaMatch = codeMetaByCliId.get(trimmed);
  if (codeMetaMatch === undefined) {
    for (const meta of codeMetaByCliId.values()) {
      if (
        meta.desktopSessionId === trimmed ||
        meta.desktopSessionId === normalizedId ||
        meta.cliSessionId.startsWith(trimmed) ||
        meta.desktopSessionId.startsWith(trimmed)
      ) {
        codeMetaMatch = meta;
        break;
      }
    }
  }
  const targetCliId = codeMetaMatch?.cliSessionId ?? trimmed;
  const jsonlPath = findDesktopCodeJsonl(projectsDir(configDir), targetCliId);
  if (jsonlPath !== undefined) {
    return readAndRebrand(jsonlPath, codeMetaMatch ?? codeMetaByCliId.get(basename(jsonlPath, '.jsonl')));
  }

  throw new Error('找不到 Claude Desktop 会话: ' + input);
}

export interface WriteClaudeDesktopOptions extends Omit<WriteClaudeOptions, 'configDir' | 'sessionId'> {
  home?: string;
  desktopHome?: string;
  claudeConfigDir?: string;
  sessionId?: string;
  desktopSessionId?: string;
  id?: string;
  title?: string;
}

export interface WriteClaudeDesktopResult extends Omit<WriteClaudeResult, 'target'> {
  target: typeof CLAUDE_DESKTOP_AGENT_ID;
  cliSessionId: string;
  desktopSessionId: string;
  metaPath: string;
  desktopDir: string;
  configDir: string;
}

export interface AppendClaudeDesktopDeltaResult extends Omit<AppendClaudeDeltaResult, 'target'> {
  target: typeof CLAUDE_DESKTOP_AGENT_ID;
  cliSessionId: string;
  desktopSessionId?: string;
  metaPath?: string;
}

export interface VerifyClaudeDesktopOptions {
  home?: string;
  desktopHome?: string;
  claudeConfigDir?: string;
  cwd?: string;
}

export interface VerifyClaudeDesktopReport extends VerifyReport {
  cliSessionId: string;
  desktopSessionId?: string;
  metaPath?: string;
}

function parseIsoMs(iso: unknown, fallbackMs: number): number {
  if (typeof iso !== 'string') return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function desktopEntrypointForDir(desktopDir: string): string {
  return basename(desktopDir).toLowerCase().endsWith('-3p') ? 'claude-desktop-3p' : 'claude-desktop';
}

function resolveDesktopWriteLocations(options: {
  home?: string;
  desktopHome?: string;
  claudeConfigDir?: string;
}): { desktopDir: string; configDir: string } {
  const defaultDirs = defaultClaudeDesktopDirs().map(expandPath);
  const explicit = options.desktopHome ?? options.home;
  if (explicit !== undefined && explicit.length > 0) {
    const desktopDir = expandPath(explicit);
    const configDir =
      options.claudeConfigDir !== undefined && options.claudeConfigDir.length > 0
        ? expandPath(options.claudeConfigDir)
        : defaultDirs.includes(desktopDir)
          ? claudeConfigDir()
          : desktopDir;
    return { desktopDir, configDir };
  }
  const desktopDir = detectClaudeDesktopDir();
  const configDir =
    options.claudeConfigDir !== undefined && options.claudeConfigDir.length > 0
      ? expandPath(options.claudeConfigDir)
      : claudeConfigDir();
  return { desktopDir, configDir };
}

function pickOrgAndProfileDir(desktopDir: string): string {
  const sessionsRoot = join(desktopDir, 'claude-code-sessions');
  let bestDir: string | undefined;
  let bestScore = -1;
  if (existsSync(sessionsRoot)) {
    for (const org of readdirDirentsSafe(sessionsRoot)) {
      if (!org.isDirectory() || org.name.startsWith('.')) continue;
      const orgDir = join(sessionsRoot, org.name);
      for (const profile of readdirDirentsSafe(orgDir)) {
        if (!profile.isDirectory() || profile.name.startsWith('.')) continue;
        const profDir = join(orgDir, profile.name);
        const entries = readdirDirentsSafe(profDir);
        const hasLocal = entries.some((e) => e.isFile() && e.name.startsWith('local_') && e.name.endsWith('.json'));
        let mtime = 0;
        try {
          mtime = statSync(profDir).mtimeMs;
        } catch {
          mtime = 0;
        }
        const score = (hasLocal ? 1e15 : 0) + mtime;
        if (score > bestScore) {
          bestScore = score;
          bestDir = profDir;
        }
      }
    }
  }
  return (
    bestDir ??
    join(sessionsRoot, '00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000001')
  );
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = filePath + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

function countUserTurns(rows: WriteClaudeResult['rows']): number {
  return rows.filter((row) => {
    if (row.type !== 'user' || row.isMeta === true) return false;
    const content = row.message?.content;
    if (!Array.isArray(content) || content.length === 0) return false;
    return content.some((block) => (block as { type?: unknown })?.type !== 'tool_result');
  }).length;
}

/**
 * 把 IR Bundle 写成 Claude Desktop（Code 模式）会话：
 * 1. `<configDir>/projects/<slug>/<cliSessionId>.jsonl`（带 `entrypoint: "claude-desktop"` / `"claude-desktop-3p"`）
 * 2. `<desktopDir>/claude-code-sessions/<org>/<profile>/local_<uuid>.json`
 */
export async function writeClaudeDesktopSession(
  bundle: IrBundle,
  options: WriteClaudeDesktopOptions = {},
): Promise<WriteClaudeDesktopResult> {
  const { desktopDir, configDir } = resolveDesktopWriteLocations(options);
  const rawId = textOf(options.sessionId ?? options.id);
  let cliSessionId: string;
  let desktopSessionId: string;
  if (rawId !== undefined && rawId.startsWith('local_')) {
    desktopSessionId = rawId;
    cliSessionId = textOf(rawId.slice('local_'.length)) ?? randomUuid();
  } else {
    cliSessionId = rawId ?? randomUuid();
    const existingMeta = scanClaudeDesktopCodeMetadata([desktopDir]).get(cliSessionId);
    desktopSessionId = textOf(options.desktopSessionId) ?? existingMeta?.desktopSessionId ?? 'local_' + randomUuid();
  }

  const entrypoint = options.entrypoint ?? desktopEntrypointForDir(desktopDir);
  const claudeResult = await writeClaudeSession(bundle, {
    ...options,
    configDir,
    sessionId: cliSessionId,
    entrypoint,
  });

  const losses =
    bundle.root.source.agent === CLAUDE_DESKTOP_AGENT_ID
      ? claudeResult.losses.filter((l) => l.code !== 'claude.cross-agent-import')
      : claudeResult.losses;

  const existingMeta = scanClaudeDesktopCodeMetadata([desktopDir]).get(cliSessionId);
  const profileDir = existingMeta?.metaPath !== undefined ? dirname(existingMeta.metaPath) : pickOrgAndProfileDir(desktopDir);
  const metaPath = existingMeta?.metaPath ?? join(profileDir, desktopSessionId + '.json');

  const nowMs = Date.now();
  const createdMs = parseIsoMs(bundle.root.meta.createdAt ?? bundle.root.events[0]?.at, nowMs);
  const updatedMs = parseIsoMs(bundle.root.meta.updatedAt ?? bundle.root.events.at(-1)?.at, nowMs);
  const title = textOf(options.title) ?? textOf(bundle.root.meta.title);
  const assistantRows = claudeResult.rows.filter((r) => r.type === 'assistant');
  const userTurnCount = countUserTurns(claudeResult.rows);
  const lastAssistantUuid = assistantRows.at(-1)?.uuid;
  const completedTurns = Math.max(assistantRows.length > 0 ? 1 : 0, userTurnCount);

  const metaRecord: Record<string, unknown> = {
    sessionId: desktopSessionId,
    cliSessionId,
    cwd: claudeResult.cwd,
    originCwd: claudeResult.cwd,
    folderPlace: { cwd: claudeResult.cwd, realPath: claudeResult.cwd },
    lastFocusedAt: updatedMs,
    createdAt: createdMs,
    lastActivityAt: updatedMs,
    lastTurnEdgeAt: updatedMs,
    indexedAt: nowMs,
    model: options.model ?? bundle.root.meta.model ?? 'claude-sonnet-5',
    isArchived: bundle.root.meta.archived === true,
    ...(title !== undefined ? { title, titleSource: 'user' } : {}),
    completedTurns,
    ...(lastAssistantUuid !== undefined
      ? { lastAssistantUuid, lastAssistantCliSessionId: cliSessionId }
      : {}),
    enabledMcpTools: {},
    remoteMcpServersConfig: [],
  };

  if (options.dryRun !== true) {
    await writeFileAtomic(metaPath, JSON.stringify(metaRecord, null, 2) + '\n');
  }

  return {
    ...claudeResult,
    target: CLAUDE_DESKTOP_AGENT_ID,
    caps: CLAUDE_DESKTOP_CAPS,
    losses,
    cliSessionId,
    desktopSessionId,
    metaPath,
    desktopDir,
    configDir,
    paths: [claudeResult.filePath, metaPath, ...claudeResult.paths.slice(1)],
  };
}

function inferRootFromDesktopJsonl(jsonlPath: string): string | undefined {
  const abs = resolve(jsonlPath);
  const maybeProjects = dirname(dirname(abs));
  if (basename(maybeProjects) !== 'projects') return undefined;
  const root = dirname(maybeProjects);
  if (existsSync(join(root, 'claude-code-sessions'))) return root;
  return undefined;
}

function inferDesktopRootFromMetaPath(metaPath: string): string | undefined {
  let cursor = dirname(resolve(metaPath));
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    if (basename(cursor) === 'claude-code-sessions') return parent;
    cursor = parent;
  }
}

async function resolveDesktopCodePaths(
  target: string,
  options: { home?: string; desktopHome?: string; claudeConfigDir?: string },
): Promise<{ jsonlPath: string; cliSessionId: string; inferredRoot?: string; desktopDirs: string[]; configDir: string }> {
  const normalizedTarget = target.trim();
  const absTarget = resolve(normalizedTarget);
  if (absTarget.replace(/\\/gu, '/').includes('/local-agent-mode-sessions/')) {
    throw new Error('Claude Desktop Cowork 模式会话暂不支持增量回写或 Code 校验: ' + target);
  }

  let jsonlPath: string | undefined;
  let inferredRoot: string | undefined;

  if (normalizedTarget.endsWith('.json') && existsSync(absTarget)) {
    inferredRoot = inferDesktopRootFromMetaPath(absTarget);
    const meta = readJsonRecordSafe(absTarget);
    const cliId = meta ? textOf(meta.cliSessionId) : undefined;
    const cwd = meta ? textOf(meta.originCwd) ?? textOf(meta.cwd) : undefined;
    const configDir = resolveDesktopWriteLocations({
      home: options.home ?? inferredRoot,
      desktopHome: options.desktopHome,
      claudeConfigDir: options.claudeConfigDir,
    }).configDir;
    if (cliId !== undefined) {
      if (cwd !== undefined && existsSync(sessionFilePath(configDir, cwd, cliId))) {
        jsonlPath = sessionFilePath(configDir, cwd, cliId);
      } else {
        jsonlPath = findDesktopCodeJsonl(projectsDir(configDir), cliId);
      }
    }
  } else if (normalizedTarget.endsWith('.jsonl') && existsSync(absTarget)) {
    jsonlPath = absTarget;
    inferredRoot = inferRootFromDesktopJsonl(absTarget);
  }

  const desktopDirs = [
    ...(inferredRoot !== undefined ? [inferredRoot] : []),
    ...claudeDesktopDirs(options.desktopHome ?? options.home),
  ];
  const { configDir } = resolveDesktopWriteLocations({
    home: options.home ?? inferredRoot,
    desktopHome: options.desktopHome,
    claudeConfigDir: options.claudeConfigDir,
  });

  if (jsonlPath === undefined) {
    const codeMeta = scanClaudeDesktopCodeMetadata(desktopDirs);
    const matched =
      codeMeta.get(normalizedTarget) ??
      [...codeMeta.values()].find(
        (m) =>
          m.desktopSessionId === normalizedTarget ||
          m.desktopSessionId === 'local_' + normalizedTarget ||
          m.cliSessionId.startsWith(normalizedTarget),
      );
    const targetCliId = matched?.cliSessionId ?? normalizedTarget;
    jsonlPath = findDesktopCodeJsonl(projectsDir(configDir), targetCliId);
  }

  if (jsonlPath === undefined || !existsSync(jsonlPath)) {
    throw new Error('找不到 Claude Desktop Code 模式会话文件: ' + target);
  }
  return {
    jsonlPath,
    cliSessionId: basename(jsonlPath, '.jsonl'),
    inferredRoot,
    desktopDirs: [...new Set(desktopDirs)],
    configDir,
  };
}

/** 仅向已有 Claude Desktop Code 会话尾部追加增量行，并同步刷新 local_<uuid>.json 活跃时间戳 */
export async function appendClaudeDesktopDelta(
  targetPath: string,
  deltaBundle: IrBundle,
  options: WriteClaudeDesktopOptions = {},
): Promise<AppendClaudeDesktopDeltaResult> {
  const { jsonlPath, cliSessionId, desktopDirs, configDir } = await resolveDesktopCodePaths(targetPath, options);
  const codeMeta = scanClaudeDesktopCodeMetadata(desktopDirs).get(cliSessionId);

  const existingRaw = await readFile(jsonlPath, 'utf8');
  let detectedEntrypoint: string | undefined;
  for (const line of existingRaw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { entrypoint?: unknown };
      if (typeof parsed.entrypoint === 'string' && parsed.entrypoint.length > 0) {
        detectedEntrypoint = parsed.entrypoint;
        break;
      }
    } catch {
      // ignore bad line
    }
  }
  const entrypoint =
    options.entrypoint ?? detectedEntrypoint ?? desktopEntrypointForDir(desktopDirs[0] ?? detectClaudeDesktopDir());

  const appendRes = await appendClaudeDelta(jsonlPath, deltaBundle, {
    ...options,
    configDir,
    entrypoint,
    dryRun: options.dryRun === true,
  });

  const metaPath = codeMeta?.metaPath;
  if (options.dryRun !== true && metaPath !== undefined && existsSync(metaPath)) {
    const record = readJsonRecordSafe(metaPath);
    if (record !== undefined) {
      const nowMs = Date.now();
      const updatedMs = parseIsoMs(deltaBundle.root.meta.updatedAt ?? deltaBundle.root.events.at(-1)?.at, nowMs);
      record.lastActivityAt = Math.max(typeof record.lastActivityAt === 'number' ? record.lastActivityAt : 0, updatedMs);
      record.lastTurnEdgeAt = Math.max(typeof record.lastTurnEdgeAt === 'number' ? record.lastTurnEdgeAt : 0, updatedMs);
      record.lastFocusedAt = Math.max(typeof record.lastFocusedAt === 'number' ? record.lastFocusedAt : 0, updatedMs);
      const prevTurns = typeof record.completedTurns === 'number' ? record.completedTurns : 0;
      const addedUserTurns = countUserTurns(appendRes.rows);
      const lastAssistantUuid = appendRes.rows.filter((r) => r.type === 'assistant').at(-1)?.uuid;
      if (addedUserTurns > 0 || lastAssistantUuid !== undefined) {
        record.completedTurns = prevTurns + Math.max(1, addedUserTurns);
      }
      if (lastAssistantUuid !== undefined) {
        record.lastAssistantUuid = lastAssistantUuid;
        record.lastAssistantCliSessionId = cliSessionId;
      }
      await writeFileAtomic(metaPath, JSON.stringify(record, null, 2) + '\n');
    }
  }

  return {
    ...appendRes,
    target: CLAUDE_DESKTOP_AGENT_ID,
    caps: CLAUDE_DESKTOP_CAPS,
    cliSessionId,
    desktopSessionId: codeMeta?.desktopSessionId,
    metaPath,
    paths: metaPath !== undefined ? [jsonlPath, metaPath] : [jsonlPath],
  };
}

export async function verifyClaudeDesktopSession(
  target: string,
  options: VerifyClaudeDesktopOptions = {},
): Promise<VerifyClaudeDesktopReport> {
  const { jsonlPath, cliSessionId, desktopDirs, configDir } = await resolveDesktopCodePaths(target, options);
  const raw = await readFile(jsonlPath, 'utf8');
  let cwd = options.cwd;
  let hasDesktopEntrypoint = false;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { cwd?: unknown; entrypoint?: unknown };
      if (cwd === undefined && typeof parsed.cwd === 'string' && parsed.cwd.length > 0) cwd = parsed.cwd;
      if (typeof parsed.entrypoint === 'string' && isClaudeDesktopEntrypoint(parsed.entrypoint)) {
        hasDesktopEntrypoint = true;
      }
    } catch {
      // ignore
    }
  }

  const base = await verifyClaudeSession({
    configDir,
    cwd: cwd ?? process.cwd(),
    sessionId: cliSessionId,
  });

  const codeMeta = scanClaudeDesktopCodeMetadata(desktopDirs).get(cliSessionId);
  const metaExists = codeMeta?.metaPath !== undefined && existsSync(codeMeta.metaPath);
  const extraChecks: VerifyCheck[] = [
    {
      name: 'entrypoint-is-claude-desktop',
      ok: hasDesktopEntrypoint,
      detail: hasDesktopEntrypoint ? 'claude-desktop*' : '缺少 claude-desktop* entrypoint',
    },
    {
      name: 'desktop-metadata-exists',
      ok: metaExists,
      detail: codeMeta?.metaPath ?? '缺少 local_<uuid>.json 元数据',
    },
  ];
  const checks = [...base.checks, ...extraChecks];
  return {
    ...base,
    ok: checks.every((c) => c.ok),
    cliSessionId,
    desktopSessionId: codeMeta?.desktopSessionId,
    metaPath: codeMeta?.metaPath,
    checks,
  };
}

export async function countClaudeDesktopTarget(
  outcome: AdapterWriteOutcome,
): Promise<{ exists: boolean; units: number }> {
  try {
    const jsonl = outcome.paths.find((p) => p.endsWith('.jsonl')) ?? outcome.paths[0];
    if (!jsonl) return { exists: false, units: 0 };
    const text = readFileSync(jsonl, 'utf8');
    return { exists: true, units: text.split('\n').filter((line) => line.trim().length > 0).length };
  } catch {
    return { exists: false, units: 0 };
  }
}

export const claudeDesktopAdapter: AgentAdapter = {
  id: CLAUDE_DESKTOP_AGENT_ID,
  displayName: 'Claude Desktop',
  sourcePrefixes: ['claude-desktop', 'claudedesktop'],
  read(input: string) {
    return readClaudeDesktopSession(input);
  },
  async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await writeClaudeDesktopSession(bundle, {
      ...(opts as object),
      home: typeof opts.home === 'string' ? opts.home : undefined,
      id: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: CLAUDE_DESKTOP_AGENT_ID,
      targetId: report.cliSessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.rows.length,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async appendDelta(targetPath, deltaBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await appendClaudeDesktopDelta(targetPath, deltaBundle, {
      ...(opts as object),
      home: typeof opts.home === 'string' ? opts.home : undefined,
      id: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: CLAUDE_DESKTOP_AGENT_ID,
      targetId: report.cliSessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.totalRows,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  countTarget(outcome) {
    return countClaudeDesktopTarget(outcome);
  },
};
