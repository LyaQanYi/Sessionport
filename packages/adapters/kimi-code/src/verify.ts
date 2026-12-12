/**
 * Kimi Code 目标会话结构校验 + 离线 CLI 烟雾校验。
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { isSafePathSegment, validateIrBundle } from '@sessionport/core';
import type { AdapterWriteOutcome } from '@sessionport/core';

import { readKimiBundle } from './read.ts';
import { inferKimiHomeFromPath, parseWireJsonl, resolveKimiSessionDir } from './wire.ts';
import type { KimiState } from './wire.ts';

const execFileAsync = promisify(execFile);

export interface VerifyKimiCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifyKimiReport {
  ok: boolean;
  sessionDir: string;
  sessionId: string;
  wireLines: number;
  checks: VerifyKimiCheck[];
}

export interface VerifyKimiOptions {
  home?: string;
}

export async function verifyKimiSession(
  target: string,
  options: VerifyKimiOptions = {},
): Promise<VerifyKimiReport> {
  const checks: VerifyKimiCheck[] = [];
  const sessionDir = await resolveKimiSessionDir(target, options.home);
  const statePath = join(sessionDir, 'state.json');

  const stateRaw = await readFile(statePath, 'utf8');
  const state = JSON.parse(stateRaw) as KimiState;
  const hasStateBasics = typeof state.id === 'string' && state.id.length > 0 && state.version === 2;
  checks.push({
    name: 'state-json',
    ok: hasStateBasics,
    detail: 'id=' + String(state.id ?? '?') + ' version=' + String(state.version ?? '?'),
  });

  const agents = state.agents ?? {};
  const mainId = Object.keys(agents).find((id) => agents[id]?.type === 'main') ?? 'main';
  const mainIdSafe = isSafePathSegment(mainId);
  const mainWirePath = mainIdSafe ? join(sessionDir, 'agents', mainId, 'wire.jsonl') : '';
  const wireExists = mainIdSafe && existsSync(mainWirePath);
  checks.push({
    name: 'main-wire-exists',
    ok: wireExists,
    detail: mainIdSafe ? mainWirePath : '不安全的 agentId: ' + JSON.stringify(mainId),
  });

  let wireLines = 0;
  if (wireExists) {
    const rawWire = await readFile(mainWirePath, 'utf8');
    const parsed = parseWireJsonl(rawWire);
    wireLines = parsed.lines.length;
    checks.push({
      name: 'wire-jsonl-valid',
      ok: parsed.badLines === 0 && parsed.lines.length > 0,
      detail: 'lines=' + parsed.lines.length + ' bad=' + parsed.badLines,
    });
    const first = parsed.lines[0];
    checks.push({
      name: 'wire-metadata-header',
      ok: first?.type === 'metadata' && typeof first.protocol_version === 'string',
      detail: String(first?.type ?? '?') + ' v' + String(first?.protocol_version ?? '?'),
    });
  }

  for (const [agentId, info] of Object.entries(agents)) {
    if (agentId === mainId || info?.type !== 'sub') continue;
    if (!isSafePathSegment(agentId)) {
      checks.push({ name: 'subagent-wire-' + agentId, ok: false, detail: '不安全的 agentId: ' + JSON.stringify(agentId) });
      continue;
    }
    const subWire = join(sessionDir, 'agents', agentId, 'wire.jsonl');
    const subOk = existsSync(subWire);
    checks.push({ name: 'subagent-wire-' + agentId, ok: subOk, detail: subWire });
  }

  const readHome = options.home ?? inferKimiHomeFromPath(sessionDir);
  try {
    const bundle = await readKimiBundle(sessionDir, { home: readHome });
    const errors = validateIrBundle(bundle);
    checks.push({
      name: 'read-roundtrip-ir',
      ok: errors.length === 0,
      detail: errors.length === 0 ? 'events=' + bundle.root.events.length : errors.join('; '),
    });
  } catch (err) {
    checks.push({
      name: 'read-roundtrip-ir',
      ok: false,
      detail: (err as Error).message,
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    sessionDir,
    sessionId: state.id,
    wireLines,
    checks,
  };
}

export async function countKimiTarget(
  outcome: AdapterWriteOutcome,
  opts: Record<string, unknown> = {},
): Promise<{ exists: boolean; units: number }> {
  try {
    const candidate =
      outcome.paths.find((p) => p.replace(/\\/gu, '/').endsWith('/agents/main/wire.jsonl')) ??
      outcome.paths[0] ??
      outcome.targetId;
    const sessionDir = await resolveKimiSessionDir(
      candidate,
      typeof opts.home === 'string' ? opts.home : undefined,
    );
    const state = JSON.parse(await readFile(join(sessionDir, 'state.json'), 'utf8')) as KimiState;
    const agents = state.agents ?? {};
    const mainId = Object.keys(agents).find((id) => agents[id]?.type === 'main') ?? 'main';
    if (!isSafePathSegment(mainId)) return { exists: false, units: 0 };
    const raw = await readFile(join(sessionDir, 'agents', mainId, 'wire.jsonl'), 'utf8');
    return { exists: true, units: parseWireJsonl(raw).lines.length };
  } catch {
    return { exists: false, units: 0 };
  }
}

export interface KimiCliSmokeOptions {
  /** Kimi home 根目录（如 <tmp>/.kimi-code；CLI 会把 dirname(home) 作为 HOME） */
  home?: string;
  kimiBin?: string;
}

export interface KimiCliSmokeReport {
  ok: boolean;
  listed: boolean;
  forked: boolean;
  exported: boolean;
  forkedSessionId?: string;
  exportZipPath?: string;
  checks: VerifyKimiCheck[];
}

export function findKimiBinary(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env.KIMI_BIN,
    join(homedir(), '.kimi-code', 'bin', 'kimi'),
    '/opt/homebrew/bin/kimi',
    '/usr/local/bin/kimi',
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 离线运行 kimi CLI 三件套校验：
 * 1) `kimi session list --cwd <cwd>`
 * 2) `kimi fork <sessionId> --cwd <cwd>`（验证 CLI 能解析并克隆 wire + state）
 * 3) `kimi export <sessionId> --cwd <cwd> -o <tmp.zip>`（验证完整导出打包）
 */
export async function kimiCliSmoke(
  sessionId: string,
  cwd: string,
  options: KimiCliSmokeOptions = {},
): Promise<KimiCliSmokeReport> {
  const checks: VerifyKimiCheck[] = [];
  const kimiBin = findKimiBinary(options.kimiBin);
  if (!kimiBin) {
    return {
      ok: false,
      listed: false,
      forked: false,
      exported: false,
      checks: [{ name: 'kimi-binary', ok: false, detail: 'kimi CLI binary not found' }],
    };
  }

  const tmpOut = await mkdtemp(join(tmpdir(), 'sessionport-kimi-smoke-'));
  let homeParent = homedir();
  if (options.home !== undefined) {
    const resolvedHome = resolve(options.home);
    if (basename(resolvedHome) === '.kimi-code') {
      homeParent = dirname(resolvedHome);
    } else {
      const virtualHome = join(tmpOut, 'home');
      await mkdir(virtualHome, { recursive: true });
      await symlink(resolvedHome, join(virtualHome, '.kimi-code'));
      homeParent = virtualHome;
    }
  }
  const env = { ...process.env, HOME: homeParent };
  let listed = false;
  let forked = false;
  let exported = false;
  let forkedSessionId: string | undefined;
  let exportZipPath: string | undefined;

  try {
    await mkdir(cwd, { recursive: true });
    try {
      const { stdout } = await execFileAsync(kimiBin, ['session', 'list', '--cwd', cwd], { env, timeout: 60000 });
      listed = stdout.includes(sessionId);
      checks.push({ name: 'cli-session-list', ok: listed, detail: stdout.trim().slice(0, 160) });
    } catch (err) {
      const e = err as Error & { stderr?: string; signal?: string };
      checks.push({
        name: 'cli-session-list',
        ok: false,
        detail: [e.message, e.signal, e.stderr?.trim()].filter(Boolean).join(' | ').slice(0, 240),
      });
    }

    try {
      const { stdout } = await execFileAsync(kimiBin, ['fork', sessionId, '--cwd', cwd], { env, timeout: 60000 });
      const match = stdout.match(/Forked to (session_[^\s]+)/u);
      forkedSessionId = match?.[1];
      forked = forkedSessionId !== undefined;
      checks.push({ name: 'cli-fork', ok: forked, detail: stdout.trim().slice(0, 160) });
    } catch (err) {
      const e = err as Error & { stderr?: string; signal?: string };
      checks.push({
        name: 'cli-fork',
        ok: false,
        detail: [e.message, e.signal, e.stderr?.trim()].filter(Boolean).join(' | ').slice(0, 240),
      });
    }

    const zipTarget = join(tmpOut, 'export.zip');
    try {
      await execFileAsync(
        kimiBin,
        ['export', sessionId, '-o', zipTarget, '--no-include-global-log', '-y'],
        { cwd, env, timeout: 60000 },
      );
      exported = existsSync(zipTarget);
      if (exported) exportZipPath = zipTarget;
      checks.push({ name: 'cli-export', ok: exported, detail: zipTarget });
    } catch (err) {
      const e = err as Error & { stderr?: string; signal?: string };
      checks.push({
        name: 'cli-export',
        ok: false,
        detail: [e.message, e.signal, e.stderr?.trim()].filter(Boolean).join(' | ').slice(0, 240),
      });
    }
  } finally {
    await rm(tmpOut, { recursive: true, force: true });
  }

  return {
    ok: checks.every((c) => c.ok),
    listed,
    forked,
    exported,
    forkedSessionId,
    exportZipPath,
    checks,
  };
}
