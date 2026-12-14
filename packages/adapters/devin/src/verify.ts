/**
 * Devin 会话结构化自检 + 可选真实 `devin acp` 加载冒烟验证。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { openSqliteSafe } from '@sessionport/core';

import {
  devinDbPath,
  findDevinCliBinary,
  hasSqliteTable,
  isPlainObject,
  parseDevinInput,
} from './wire.ts';
import type {
  DevinChatMessage,
  DevinMessageNodeRow,
  DevinSessionRow,
  DevinSubagentHeadRow,
} from './wire.ts';

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifyDevinReport {
  ok: boolean;
  dbPath: string;
  sessionId: string;
  nodeCount: number;
  subagentCount: number;
  checks: VerifyCheck[];
  errors: string[];
  warnings: string[];
}

export interface VerifyDevinOptions {
  home?: string;
  expectedCwd?: string;
  expectedTitle?: string;
}

export async function verifyDevinSession(
  input: string,
  options: VerifyDevinOptions = {},
): Promise<VerifyDevinReport> {
  const parsed = parseDevinInput(input, options.home);
  const checks: VerifyCheck[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const failReport = (): VerifyDevinReport => ({
    ok: false,
    dbPath: parsed.dbPath,
    sessionId: parsed.sessionId,
    nodeCount: 0,
    subagentCount: 0,
    checks,
    errors,
    warnings,
  });

  const dbExists = existsSync(parsed.dbPath);
  checks.push({ name: 'db-exists', ok: dbExists, detail: parsed.dbPath });
  if (!dbExists) {
    errors.push('Devin sessions.db 不存在: ' + parsed.dbPath);
    return failReport();
  }

  const db = openSqliteSafe(parsed.dbPath, { readonly: true });
  try {
    const hasSessions = hasSqliteTable(db, 'sessions') && hasSqliteTable(db, 'message_nodes');
    checks.push({ name: 'schema-tables', ok: hasSessions });
    if (!hasSessions) {
      errors.push('缺少 sessions / message_nodes 表');
      return failReport();
    }

    const session = db
      .prepare('SELECT id, working_directory, title, main_chain_id FROM sessions WHERE id = ?')
      .get(parsed.sessionId) as unknown as DevinSessionRow | undefined;
    checks.push({
      name: 'session-row',
      ok: session !== undefined,
      detail: session !== undefined ? session.id : '找不到会话 ' + parsed.sessionId,
    });
    if (session === undefined) {
      errors.push('sessions 表中找不到 ' + parsed.sessionId);
      return failReport();
    }

    if (options.expectedCwd !== undefined) {
      const cwdOk = session.working_directory === options.expectedCwd;
      checks.push({ name: 'cwd-match', ok: cwdOk, detail: session.working_directory });
      if (!cwdOk) errors.push('working_directory 不一致: ' + session.working_directory);
    }
    if (options.expectedTitle !== undefined) {
      const titleOk = session.title === options.expectedTitle;
      checks.push({ name: 'title-match', ok: titleOk, detail: session.title ?? '' });
      if (!titleOk) errors.push('title 不一致: ' + String(session.title));
    }

    const nodeRows = db
      .prepare('SELECT node_id, parent_node_id, chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC')
      .all(session.id) as unknown as DevinMessageNodeRow[];
    const byId = new Map<number, DevinMessageNodeRow>(nodeRows.map((r) => [r.node_id, r]));

    // 1. 沿 main_chain_id 检查无环可达
    let cycleDetected = false;
    const mainChain: DevinMessageNodeRow[] = [];
    const seen = new Set<number>();
    let cur = session.main_chain_id;
    while (cur !== null && cur !== undefined && byId.has(cur)) {
      if (seen.has(cur)) {
        cycleDetected = true;
        break;
      }
      seen.add(cur);
      const node = byId.get(cur)!;
      mainChain.push(node);
      cur = node.parent_node_id;
    }
    mainChain.reverse();
    const headValid = session.main_chain_id === null ? nodeRows.length === 0 : byId.has(session.main_chain_id);
    checks.push({
      name: 'main-chain-acyclic',
      ok: !cycleDetected && headValid && cur === null,
      detail: mainChain.length + ' nodes on main chain',
    });
    if (cycleDetected) errors.push('main_chain_id 链表出现环');
    if (!headValid) errors.push('main_chain_id 指向不存在的 node_id: ' + String(session.main_chain_id));
    if (cur !== null && cur !== undefined) errors.push('main chain parent_node_id 断链于: ' + cur);

    // 2. JSON 合法性 + thinking.signature 非 null + tool_call/result 配对
    let badJson = 0;
    let badThinking = 0;
    const seenCalls = new Set<string>();
    const orphanResults: string[] = [];
    for (const node of nodeRows) {
      let msg: DevinChatMessage;
      try {
        msg = JSON.parse(node.chat_message) as DevinChatMessage;
      } catch {
        badJson += 1;
        continue;
      }
      if (msg.thinking !== undefined && msg.thinking !== null) {
        if (!isPlainObject(msg.thinking) || typeof msg.thinking.signature !== 'string') {
          badThinking += 1;
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (isPlainObject(tc) && typeof tc.id === 'string' && tc.id.length > 0) seenCalls.add(tc.id);
        }
      }
      if (msg.role === 'tool' && typeof msg.tool_call_id === 'string') {
        if (!seenCalls.has(msg.tool_call_id)) orphanResults.push(msg.tool_call_id);
      }
    }
    checks.push({ name: 'node-json-valid', ok: badJson === 0, detail: badJson + ' bad' });
    checks.push({
      name: 'thinking-signature-nonnull',
      ok: badThinking === 0,
      detail: badThinking === 0 ? 'ok' : badThinking + ' 节点缺少字符串 signature',
    });
    if (badJson > 0) errors.push(badJson + ' 条 message_nodes JSON 无效');
    if (badThinking > 0) errors.push(badThinking + ' 条 thinking 缺少 string signature（会触发 devin acp 报错）');
    if (orphanResults.length > 0) {
      warnings.push(orphanResults.length + ' 条 role=tool 未先见对应 tool_call_id');
    }

    // 3. subagent_heads 校验
    let subagentCount = 0;
    if (hasSqliteTable(db, 'subagent_heads')) {
      const subRows = db
        .prepare('SELECT agent_id, chain_node_id FROM subagent_heads WHERE session_id = ?')
        .all(session.id) as unknown as DevinSubagentHeadRow[];
      subagentCount = subRows.length;
      const missingHeads = subRows.filter((s) => !byId.has(s.chain_node_id));
      checks.push({
        name: 'subagent-heads-valid',
        ok: missingHeads.length === 0,
        detail: subagentCount + ' subagents',
      });
      if (missingHeads.length > 0) {
        errors.push('subagent_heads 指向不存在节点: ' + missingHeads.map((s) => s.agent_id).join(', '));
      }
    }

    const ok = checks.every((c) => c.ok) && errors.length === 0;
    return {
      ok,
      dbPath: parsed.dbPath,
      sessionId: session.id,
      nodeCount: nodeRows.length,
      subagentCount,
      checks,
      errors,
      warnings,
    };
  } finally {
    db.close();
  }
}

export async function countDevinTarget(
  sessionId: string,
  dbOrHome?: string,
): Promise<{ exists: boolean; units: number }> {
  const dbPath = devinDbPath(dbOrHome);
  if (!existsSync(dbPath)) return { exists: false, units: 0 };
  let db: DatabaseSync;
  try {
    db = openSqliteSafe(dbPath, { readonly: true });
  } catch {
    return { exists: false, units: 0 };
  }
  try {
    if (!hasSqliteTable(db, 'sessions')) return { exists: false, units: 0 };
    const sess = db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as { id?: string } | undefined;
    if (sess === undefined) return { exists: false, units: 0 };
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM message_nodes WHERE session_id = ?').get(sessionId) as { cnt: number };
    return { exists: true, units: Number(row.cnt) };
  } finally {
    db.close();
  }
}

export interface DevinAcpSmokeResult {
  ok: boolean;
  command: string;
  listed: boolean;
  loaded: boolean;
  updates: string[];
  error?: string;
}

/** 启动 `devin acp --process-model in-process` 做 session/list + session/load 无头验收 */
export async function verifyDevinAcpSmoke(
  sessionId: string,
  options: { cwd: string; home?: string; binary?: string; timeoutMs?: number },
): Promise<DevinAcpSmokeResult> {
  const binary = options.binary ?? findDevinCliBinary();
  if (binary === undefined) {
    return {
      ok: false,
      command: 'devin acp --process-model in-process',
      listed: false,
      loaded: false,
      updates: [],
      error: '未找到 devin CLI 可执行文件',
    };
  }
  const dbPath = devinDbPath(options.home);
  const args = ['acp', '--process-model', 'in-process'];
  const command = binary + ' ' + args.join(' ');
  const timeoutMs = options.timeoutMs ?? 8000;

  return new Promise<DevinAcpSmokeResult>((resolvePromise) => {
    let settled = false;
    let listed = false;
    let loaded = false;
    const updates: string[] = [];
    let stdoutBuf = '';
    let stderrText = '';

    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        CHISEL_SESSION_DB: dbPath,
        DEVIN_SESSIONS_DIR: dirname(dbPath),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });

    const finish = (ok: boolean, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // 忽略已退出进程
      }
      resolvePromise({ ok, command, listed, loaded, updates, ...(error !== undefined ? { error } : {}) });
    };

    const timer = setTimeout(() => {
      finish(false, 'timeout waiting for devin acp' + (stderrText ? ': ' + stderrText.slice(-400) : ''));
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString();
    });

    child.on('error', (err) => finish(false, err.message));
    child.on('exit', (code) => {
      if (!settled) {
        finish(loaded, loaded ? undefined : 'devin acp exited with code ' + String(code));
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.length === 0) continue;
        let msg: { id?: number; method?: string; result?: unknown; error?: { message?: string }; params?: { update?: { sessionUpdate?: string } } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error !== undefined) {
            finish(false, 'initialize error: ' + JSON.stringify(msg.error));
            return;
          }
          child.stdin?.write(
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/list', params: { cwd: options.cwd } }) + '\n',
          );
        } else if (msg.id === 2) {
          const res = msg.result as { sessions?: Array<{ sessionId?: string }> } | undefined;
          listed = Array.isArray(res?.sessions) && res.sessions.some((s) => s.sessionId === sessionId);
          child.stdin?.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/load',
              params: { sessionId, cwd: options.cwd, mcpServers: [] },
            }) + '\n',
          );
        } else if (msg.id === 3) {
          if (msg.error !== undefined) {
            finish(false, 'session/load error: ' + JSON.stringify(msg.error));
            return;
          }
          loaded = msg.result !== undefined;
          finish(listed && loaded);
        } else if (msg.id === undefined && msg.method !== undefined) {
          updates.push(msg.method + ':' + (msg.params?.update?.sessionUpdate ?? ''));
        }
      }
    });

    child.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + '\n',
    );
  });
}
