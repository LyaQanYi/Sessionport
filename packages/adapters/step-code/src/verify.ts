import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { validateIrBundle } from '@sessionport/core';

import { listStepCodeSessions } from './list.ts';
import { readStepCodeSession } from './read.ts';
import { isPlainObject, isStepEntry, isStepHeader, isoToMs, parseJsonl } from './wire.ts';
import type { StepBlock, StepEntry, StepMessageEntry } from './wire.ts';

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifyReport {
  ok: boolean;
  filePath: string;
  rows: number;
  conversationRows: number;
  checks: VerifyCheck[];
}

export interface VerifyStepCodeOptions {
  /** transcript 路径；也允许传会话 id */
  filePath?: string;
  sessionId?: string;
  /** 按 id 解析时的数据根目录 */
  home?: string;
}

const ALLOWED_BLOCK_TYPES = new Set(['text', 'thinking', 'toolCall', 'tool_use', 'image']);

export async function verifyStepCodeSession(options: VerifyStepCodeOptions | string): Promise<VerifyReport> {
  const opts: VerifyStepCodeOptions = typeof options === 'string' ? { filePath: options } : options;
  const ref = (opts.filePath ?? opts.sessionId ?? '').trim();
  let filePath = ref.length > 0 ? resolve(ref) : '';
  const checks: VerifyCheck[] = [];

  if (ref.length === 0) {
    checks.push({ name: 'file-exists', ok: false, detail: '缺少文件路径或会话 id' });
    return { ok: false, filePath: '', rows: 0, conversationRows: 0, checks };
  }

  if (!existsSync(filePath) && !ref.includes('/') && !ref.includes('\\')) {
    try {
      const sessions = await listStepCodeSessions({ home: opts.home, includeChildren: true });
      const exact = sessions.filter((s) => s.sessionId === ref);
      const matches = exact.length > 0 ? exact : sessions.filter((s) => s.sessionId.startsWith(ref));
      if (matches.length === 1) filePath = matches[0]!.nativePath;
      else if (matches.length > 1) {
        checks.push({ name: 'session-id-ambiguous', ok: false, detail: matches.map((m) => m.sessionId).join(', ') });
      }
    } catch {
      // 交由 file-exists 报错
    }
  }

  const exists = existsSync(filePath);
  checks.push({ name: 'file-exists', ok: exists, detail: filePath });
  if (!exists) return { ok: false, filePath, rows: 0, conversationRows: 0, checks };

  const raw = await readFile(filePath, 'utf8');
  const parsed = parseJsonl(raw);
  checks.push({ name: 'jsonl-parses', ok: parsed.badLines === 0, detail: '无法解析 ' + parsed.badLines + ' 行' });
  checks.push({ name: 'has-content', ok: parsed.lines.length > 0, detail: parsed.lines.length + ' 行' });

  const header = parsed.records[0];
  const headerOk = header !== undefined && isStepHeader(header);
  checks.push({
    name: 'header-valid',
    ok: headerOk,
    detail: headerOk ? 'v' + String((header as { version: number }).version) : '首行不是合法 Step Code v3 header',
  });

  const entries: StepEntry[] = [];
  let invalidEntries = 0;
  for (const record of parsed.records.slice(1)) {
    if (isStepEntry(record)) entries.push(record);
    else invalidEntries += 1;
  }
  checks.push({
    name: 'entries-valid',
    ok: invalidEntries === 0,
    detail: invalidEntries === 0 ? entries.length + ' entries' : invalidEntries + ' 条非合法 v3 entry',
  });

  const conversationRows = entries.filter((e) => e.type === 'message').length;
  checks.push({
    name: 'has-conversation-rows',
    ok: conversationRows > 0,
    detail: conversationRows + ' 条 message entry',
  });

  const ids = entries.map((e) => e.id);
  const uniqueIds = new Set(ids);
  checks.push({
    name: 'ids-unique',
    ok: uniqueIds.size === ids.length,
    detail: uniqueIds.size + '/' + ids.length,
  });

  let chainBroken = 0;
  let branchedParents = 0;
  const seenIds = new Set<string>();
  let previous: StepEntry | undefined;
  for (const entry of entries) {
    const expected = previous === undefined ? null : previous.id;
    if (entry.parentId !== expected) {
      if (entry.parentId === null || !seenIds.has(entry.parentId)) chainBroken += 1;
      else branchedParents += 1;
    }
    seenIds.add(entry.id);
    previous = entry;
  }
  checks.push({
    name: 'parent-chain',
    ok: chainBroken === 0,
    detail: chainBroken + ' 处断链' + (branchedParents > 0 ? '，' + branchedParents + ' 处分叉' : ''),
  });

  const badTimestamps = entries.filter((e) => isoToMs(e.timestamp) === undefined);
  checks.push({
    name: 'timestamps-parseable',
    ok: badTimestamps.length === 0,
    detail: badTimestamps.length + ' 行时间戳非法',
  });

  const badMessages = entries.filter((e) => {
    if (e.type !== 'message') return false;
    const msg = (e as StepMessageEntry).message;
    if (!msg || !['user', 'assistant', 'toolResult'].includes(msg.role)) return true;
    if (msg.role === 'toolResult' && typeof msg.toolCallId !== 'string') return true;
    return false;
  });
  checks.push({
    name: 'message-shape',
    ok: badMessages.length === 0,
    detail: badMessages.length + ' 条 message 结构非法',
  });

  const oddBlocks: string[] = [];
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as StepBlock[]) {
      if (!isPlainObject(block) || !ALLOWED_BLOCK_TYPES.has(String(block.type))) {
        oddBlocks.push(String((block as { type?: unknown }).type ?? 'invalid'));
      }
    }
  }
  checks.push({
    name: 'content-block-types',
    ok: oddBlocks.length === 0,
    detail: oddBlocks.length === 0 ? 'ok' : oddBlocks.join(','),
  });

  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'assistant' && Array.isArray(entry.message.content)) {
      for (const rawBlock of entry.message.content as unknown[]) {
        if (isPlainObject(rawBlock) && (rawBlock.type === 'toolCall' || rawBlock.type === 'tool_use') && typeof rawBlock.id === 'string') {
          callIds.add(rawBlock.id);
        }
      }
    } else if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
      resultIds.add(entry.message.toolCallId);
    }
  }
  const missingResults = [...callIds].filter((id) => !resultIds.has(id));
  const orphanResults = [...resultIds].filter((id) => !callIds.has(id));
  checks.push({
    name: 'tool-pairing',
    ok: missingResults.length === 0 && orphanResults.length === 0,
    detail: 'toolCall 缺结果 ' + missingResults.length + '，孤立 toolResult ' + orphanResults.length,
  });

  let roundtripOk = false;
  let roundtripDetail = '';
  try {
    const bundle = await readStepCodeSession(filePath, { includeChildren: false });
    const errors = validateIrBundle(bundle);
    roundtripOk = errors.length === 0;
    roundtripDetail = roundtripOk ? bundle.root.events.length + ' events' : errors.join('; ');
  } catch (error) {
    roundtripOk = false;
    roundtripDetail = error instanceof Error ? error.message : String(error);
  }
  checks.push({ name: 'ir-roundtrip', ok: roundtripOk, detail: roundtripDetail });

  return {
    ok: checks.every((check) => check.ok),
    filePath,
    rows: parsed.records.length,
    conversationRows,
    checks,
  };
}

/** 同步用：统计目标 jsonl 行数（含 header）。不存在时 units=0。 */
export async function countStepCodeTarget(filePath: string): Promise<{ exists: boolean; units: number }> {
  try {
    const text = await readFile(filePath, 'utf8');
    const units = text.split(/\r?\n/u).filter((line) => line.trim().length > 0).length;
    return { exists: true, units };
  } catch {
    return { exists: false, units: 0 };
  }
}

export const DEFAULT_STEP_CODE_CLI =
  '/Applications/StepCode.app/Contents/Resources/server/node_modules/@step-harness/web/dist/bundle/step.js';

export function stepCodeCliPath(explicit?: string): string | undefined {
  if (explicit && explicit.length > 0) return explicit;
  const fromEnv = process.env.STEP_CODE_CLI;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  if (existsSync(DEFAULT_STEP_CODE_CLI)) return DEFAULT_STEP_CODE_CLI;
  return undefined;
}

export interface StepCodeExportSmokeResult {
  ok: boolean;
  command: string;
  exitCode: number | null;
  entriesCount?: number;
  headerId?: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cliPath?: string;
}

/**
 * 离线原生加载验收：调 StepCode 内置 `step.js --export <jsonl> <tmp.html>`，
 * 使用隔离的 STEP_CODING_AGENT_DIR，不调用 LLM 也不接触用户真实 ~/.stepcode。
 */
export async function exportSmokeStepCode(options: {
  filePath: string;
  cliPath?: string;
  timeoutMs?: number;
}): Promise<StepCodeExportSmokeResult> {
  const cliPath = stepCodeCliPath(options.cliPath);
  if (!cliPath) {
    return {
      ok: false,
      command: '(step.js not found)',
      exitCode: null,
      stdout: '',
      stderr: '未找到 Step Code CLI：可安装 StepCode.app 或设置 STEP_CODE_CLI',
      timedOut: false,
      cliPath: undefined,
    };
  }
  const filePath = resolve(options.filePath);
  const scratch = mkdtempSync(join(tmpdir(), 'sessionport-step-export-'));
  const outHtml = join(scratch, 'export.html');
  const agentDir = join(scratch, 'agent');
  const args = [cliPath, '--export', filePath, outHtml];
  const command = 'node ' + args.map((a) => JSON.stringify(a)).join(' ');

  try {
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
      (resolvePromise) => {
        const child = spawn(process.execPath, args, {
          env: { ...process.env, STEP_CODING_AGENT_DIR: agentDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, options.timeoutMs ?? 20000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolvePromise({ code, stdout, stderr, timedOut });
        });
      },
    );

    let entriesCount: number | undefined;
    let headerId: string | undefined;
    let payloadOk = false;
    if (res.code === 0 && !res.timedOut && existsSync(outHtml)) {
      const html = await readFile(outHtml, 'utf8');
      const match = html.match(/id="session-data"[^>]*>([^<]+)</u);
      if (match?.[1] !== undefined) {
        try {
          const decoded = JSON.parse(Buffer.from(match[1].trim(), 'base64').toString('utf8')) as {
            header?: { id?: unknown };
            entries?: unknown[];
          };
          if (typeof decoded.header?.id === 'string') headerId = decoded.header.id;
          if (Array.isArray(decoded.entries)) entriesCount = decoded.entries.length;
          payloadOk = Boolean(headerId && (entriesCount ?? 0) > 0);
        } catch {
          payloadOk = false;
        }
      }
    }

    return {
      ok: res.code === 0 && !res.timedOut && payloadOk,
      command,
      exitCode: res.code,
      ...(entriesCount !== undefined ? { entriesCount } : {}),
      ...(headerId !== undefined ? { headerId } : {}),
      stdout: res.stdout.slice(-2000),
      stderr: res.stderr.slice(-2000),
      timedOut: res.timedOut,
      cliPath,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
