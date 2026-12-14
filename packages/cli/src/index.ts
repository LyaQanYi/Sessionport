#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  applyCwdRemapToBundle,
  applyUndo,
  beginBackup,
  beginBatchBackup,
  buildDeltaAndMergedBundles,
  buildSessionArchive,
  bundleEventCount,
  collectOutcomePaths,
  describeBatchManifestFailure,
  describeBatchRegistrationFailure,
  describeDecision,
  describeMergeBackDecision,
  eventFingerprint,
  eventKindCounts,
  findRef,
  formatDoctorMarkdownReport,
  isAuditOnlyBatch,
  isLoopbackUrl,
  isZipBuffer,
  latestUndoableRecord,
  listAllSessions,
  listHistory,
  loadHistoryRecord,
  loadRegistry,
  mutateRegistryRef,
  parseCwdRemapArg,
  parseSessionArchive,
  planMergeBack,
  planSync,
  probeHarnessVersion,
  readFileHead,
  runDoctor,
  sessionportHome,
  SESSION_AGENTS,
  sourceKeyOf,
  tailEventFingerprints,
  validateIrBundle,
  writeFileAtomic,
} from '@sessionport/core';
import type {
  AdapterWriteOutcome,
  AgentAdapter,
  AgentId,
  ArchiveManifest,
  ArchiveWarning,
  BatchBackupHandle,
  CursorUndoInfo,
  CwdRemapConfig,
  CwdRemapRule,
  ExternalRef,
  HistoryAction,
  HistoryRecord,
  ParsedArchiveBundle,
  RegistryDeltaEntry,
  SyncDecision,
} from '@sessionport/core';
import type { IrBundle, IrNotice } from '@sessionport/core';
import { getAdapter, prefixTable, WRITE_TARGETS } from './adapters.ts';
import { openTargetApp, planOfficialImport, officialSupport, verifyOfficialImport, type OfficialTarget } from './official.ts';

const USAGE = [
  'Sessionport — 在 AI 编程 agent 之间搬运会话',
  '',
  '用法:',
  '  sessionport --version | -v                             # 查看版本号',
  '  sessionport [<command>] --help | -h                    # 查看帮助',
  '  sessionport inspect <source> [--json]',
  '  sessionport export <source> [--out session.ir.json|backup.zip] [--json]  # 导出可移植 IR 或 .zip 归档（等同 pull）',
  '  sessionport export --all|--agent <agent> [--cwd <dir>] [--limit <n>] --out <backup.zip|dir>',
  '                        批量导出多条会话为 .zip 压缩包或归档目录（含 manifest.json + *.ir.json）',
  '  sessionport pull <source> [--out ir.json|backup.zip] [--json]',
  '  sessionport push <source|archive.zip|dir> --to <agent> [options]  # 支持任意 harness 源、.ir.json、.zip 或批量目录',
  '  sessionport sync <source|archive.zip|dir> --to <agent> [options]  # 安全重推：不覆盖目标端新增内容（支持 --json）',
  '  sessionport merge-back <source> --from <agent> [options]',
  '                        把目标端续写出来的新轮次增量合并回源会话（默认无损尾部追加）',
  '  sessionport undo [<opId>] [--list] [--dry-run] [--state <dir>]',
  '                        撤销最近一次（或指定 id）写操作，恢复被改写/新建的会话与 registry',
  '  sessionport status [--state <dir>] [--json]',
  '                        查看所有已登记会话的同步状态与建议操作',
  '  sessionport verify --agent <agent> [options]',
  '  sessionport list [--agent <agent>] [--limit <n>] [--json]',
  '  sessionport doctor [--agent <agent>] [--json] [--report]',
  '                        探测本机各 harness 版本、检查与已验证基线的漂移（--report 输出脱敏 Markdown）',
  '  sessionport import --into <zcode|qoder|qoder-cn|codex> <source> [--open] [--verify] [--json]',
  '                        复用目标 app 自带的官方会话导入（准备源 + 引导 + 事后验证）',
  '',
  '<source> 形式:',
  '  kimi:<目录>            Kimi Code 会话目录（kimi export 解包目录或原生会话目录）',
  '  claude:<路径|id>       Claude Code transcript（~/.claude/projects/.../<uuid>.jsonl）',
  '  claude-desktop:<路径|id>  Claude Desktop 会话（Code 读写 / Cowork 只读）',
  '  commandcode:<路径>     Command Code transcript（.jsonl）或会话 id',
  '  dsh:<目录>             DSH 会话目录（含 session.v4.jsonl.zstd）',
  '  codex:<路径|id>        Codex rollout（sessions/**/rollout-*.jsonl）或会话 id',
  '  opencode:<路径|id>     opencode 导出 JSON 或会话 id（ses_…）',
  '  cursor:<id>            Cursor composer id（state.vscdb 内的 composerId）',
  '  qoder:<路径|id>        Qoder 国际版 transcript（~/.qoder/projects/.../<uuid>.jsonl）',
  '  qoder-cn:<路径|id>     Qoder CN 国内版 transcript（~/.qoder-cn/projects/.../<uuid>.jsonl）',
  '  workbuddy:<路径|id>    WorkBuddy transcript（~/.workbuddy/projects/...）',
  '  step-code:<路径|id>    Step Code 会话（~/.stepcode/agent/sessions/--...--/*.jsonl）',
  '  devin:<id|db#id>       Devin CLI / Desktop 会话（~/.local/share/devin/cli/sessions.db）',
  '  antigravity:<路径|id>  Antigravity 对话（~/.gemini/antigravity/brain/...，兼容 agy CLI；读/交接写）',
  '  <ir.json>              已有 IR 文件',
  '  <archive.zip|目录>     Sessionport 批量导出归档（.zip 或包含 manifest.json / *.ir.json 的目录）',
  '  <无前缀目录/文件>      按结构自动识别',
  '',
  '目标 agent（--to）:',
  '  claude-code  |  claude-desktop  |  command-code  |  dsh  |  codex  |  opencode  |  kimi-code  |  cursor  |  qoder  |  qoder-cn  |  workbuddy  |  step-code  |  devin  |  antigravity (上下文交接)',
  '',
  '通用选项:',
  '  --home <dir>           目标数据根目录（claude: ~/.claude；claude-desktop: Desktop 数据目录；codex: ~/.codex；opencode: 数据目录或 .db，默认 ~/.local/share/opencode；kimi-code: ~/.kimi-code；command-code: ~/.commandcode；dsh: DSH_HOME；qoder: ~/.qoder；qoder-cn: ~/.qoder-cn；workbuddy: ~/.workbuddy；step-code: ~/.stepcode；devin: ~/.local/share/devin/cli；antigravity: ~/.gemini/antigravity）',
  '  --cwd <dir>            目标会话的工作目录；批量导入且同时有 --map-cwd 时作为未命中规则的回退目录',
  '  --map-cwd <old=new>    跨机 cwd 前缀重映射（可多次传入，按最长前缀优先，例如 --map-cwd /Users/a=/Users/b）',
  '  --all                  export: 导出全部已检测且可读的根会话（需配合 --out <backup.zip|dir>）',
  '  --on-diverged <mode>   批量导入分歧处理策略：skip（默认跳过）| fork | force',
  '  --id <id>              指定目标会话 id',
  '  --model <name>         目标模型名',
  '  --title <text>         目标会话标题',
  '  --dry-run              只生成不落盘',
  '  --register             写完顺带注册进目标 app：codex 写 session_index.jsonl + state_5.sqlite (threads)，dsh 写 workspace.json，command-code 写 thread-index.db + app-state.json，kimi-code 写 session_index.jsonl + projects.json，workbuddy 写 workbuddy.db，step-code 写 web-workspaces.json，qoder / qoder-cn 写 main.sqlite（workspaces + chat_sessions + chat_session_messages）',
  '  --user-data-dir <dir>  桌面端数据目录覆盖（command-code 默认 ~/Library/Application Support/Command Code；qoder / qoder-cn 默认 com.qoder.app.stable / com.qodercn.app.stable）',
  '  --write-ir <file>      同时把 IR 落盘',
  '  --json                 输出机器可读 JSON',
  '  --force                sync: 目标端有新增时仍然覆盖（会丢目标端新内容）',
  '  --confirm-real         写 Cursor 真实库时必须显式确认（先用 --dry-run 看计划）',
  '  --include-children     子代理会话一并导出（dsh / claude-code / claude-desktop / kimi-code / command-code / qoder / qoder-cn / workbuddy / step-code / devin 支持；其余记入损失清单）',
  '  --synthesize-agent-calls  源端缺触发子代理的调用时，补一对合成的 Agent 调用（claude-code；默认关，会记一条 info 损失）',
  '  --keep-injected        保留源端注入消息（默认在支持的目标上丢弃并记损失）',
  '  --raw-tools            关闭工具语义归一（默认把工具调用改写为目标端原生工具）',
  '  --slim                 dsh 目标精简导入：截断 tool_result/参数、丢弃较早 reasoning（日志也损）',
  '  --compact              dsh 目标压缩导入：保留全部事件日志，写 DSH 原生 compaction（摘要+最近 step）',
  '  --compact-budget-chars <n>  压缩导入时可见上下文（最近 step）的字符预算（默认 200000）',
  '  --compact-keep-steps <n>    强制保留最近 n 个 step（默认按预算自适应）',
  '  --summary-llm <claude|codex>  压缩导入时用已登录的 CLI 生成 LLM 多轮摘要',
  '  --summary-cmd <命令>        自定义摘要命令（prompt 走 stdin，stdout 读摘要）',
  '  --create-conversation  antigravity 目标：显式开启通过本机 CreateConversation API 创建实时对话（默认仅写本地交接文件）',
  '  --handoff-only         antigravity 目标：强制只写本地交接文件（.md + .ir.json），不调 CreateConversation API',
  '  --ls-address <h:p>     antigravity 目标：本机回环 Language Server 地址（覆盖 ANTIGRAVITY_LS_ADDRESS，需配合 --create-conversation）',
  '  --csrf-token <token>   antigravity 目标：CSRF token（覆盖 ANTIGRAVITY_CSRF_TOKEN，需配合 --create-conversation）',
  '  --project-id <id>      antigravity 目标：覆盖 ANTIGRAVITY_PROJECT_ID',
  '  --max-chars <n>        antigravity 目标：交接上下文字符预算（默认 24000）',
  '  --into <app>           import 的目标 app：zcode | qoder | qoder-cn | codex | cursor（cursor 无官方导入）',
  '  --open                 import 时自动打开目标 app',
  '  --fork                 sync: 目标端有新增时另建一个目标会话，保留旧会话',
  '  --merge-back           sync: 目标端有新增时改为把目标新增内容合并回源会话',
  '  --from <agent>         merge-back 的目标端 harness（也可用 --to）',
  '  --target-home <dir>    merge-back 时目标端非默认数据目录（--home 为源端覆盖）',
  '  --append-diverged      merge-back: 双方同步后都推进时仍写入（加 fork 边界）',
  '  --list                 undo: 列出可撤销的操作历史',
  '  --state <dir>          registry 与 history 目录（默认 $SESSIONPORT_HOME 或 ~/.sessionport）',
  '  --limit <n>            list/export/undo: 最多处理/显示多少条（list/export 0 表示不截断）',
  '  --no-version-check     push/sync: 跳过写入前目标端版本漂移检测',
  '  --report               doctor: 输出不含隐私路径的 GitHub Issue 诊断 Markdown 块',
  '',
  'claude-code 专属:',
  '  --config-dir <dir>     --home 的别名；--version <ver>；--keep-thinking（thinking 降级为 text）',
  '',
  'verify 选项:',
  '  --agent <agent>        要校验的目标 agent（支持全部 14 个 agent）',
  '  --file <path>          目标会话文件路径（如 transcript / rollout / sessions.db#id）',
  '  --resume               额外跑一次无头/CLI 冒烟测试（支持 claude-code / command-code / codex / opencode / dsh / kimi-code / step-code / devin）',
].join('\n');

function fail(message: string): never {
  process.stderr.write('错误: ' + message + '\n');
  process.exit(1);
}

interface SourceKind {
  kind: AgentId | 'ir';
  target: string;
}

function detectSource(raw: string): SourceKind {
  for (const [prefix, kind] of prefixTable()) {
    const tag = prefix + ':';
    if (raw.startsWith(tag)) return { kind, target: raw.slice(tag.length) };
  }
  if (raw.endsWith('.json') && existsSync(raw) && !existsSync(join(raw, 'state.json'))) return { kind: 'ir', target: raw };
  if (/sessions\.db#/iu.test(raw)) return { kind: 'devin', target: raw };
  if (existsSync(join(raw, 'state.json'))) return { kind: 'kimi-code', target: raw };
  if (
    existsSync(join(raw, '.system_generated', 'logs', 'transcript_full.jsonl')) ||
    existsSync(join(raw, '.system_generated', 'logs', 'transcript.jsonl')) ||
    existsSync(join(raw, 'transcript_full.jsonl'))
  ) {
    return { kind: 'antigravity', target: raw };
  }
  if (existsSync(join(raw, 'session.v4.jsonl.zstd'))) return { kind: 'dsh', target: raw };
  if (
    existsSync(join(raw, 'agent', 'sessions')) ||
    (existsSync(join(raw, 'sessions')) &&
      (existsSync(join(raw, 'web-workspaces.json')) || raw.includes('.stepcode')))
  ) {
    return { kind: 'step-code', target: raw };
  }
  if (raw.endsWith('.jsonl.zstd')) return { kind: 'dsh', target: raw };
  if (raw.endsWith('.jsonl')) {
    // rollout 与 Command Code / Step Code / Antigravity transcript 都是 .jsonl，按首行、文件名与特征字段区分
    if (basename(raw) === 'transcript_full.jsonl') {
      return { kind: 'antigravity', target: raw };
    }
    try {
      const sample = readFileHead(raw, 16384);
      const first = sample.split('\n', 1)[0] ?? '';
      if (first.includes('"session_meta"')) return { kind: 'codex', target: raw };
      if (first.includes('"session-meta"')) return { kind: 'workbuddy', target: raw };
      if (first.includes('"workspace-directories"')) {
        return { kind: raw.includes('.qoder-cn') || raw.includes('qoder-cn') ? 'qoder-cn' : 'qoder', target: raw };
      }
      if (
        first.includes('"step_index"') &&
        (first.includes('"USER_INPUT"') || first.includes('"PLANNER_RESPONSE"') || first.includes('"SYSTEM_MESSAGE"') || first.includes('"CHECKPOINT"'))
      ) {
        return { kind: 'antigravity', target: raw };
      }
      if (first.includes('"type":"session"') && first.includes('"version":3')) {
        if (
          raw.includes('.stepcode') ||
          /[/\\]--[^/\\]+--[/\\]/.test(raw) ||
          /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}.*\.jsonl$/.test(basename(raw)) ||
          first.includes('"origin":"subagent"') ||
          first.includes('"parentSessionId"') ||
          sample.includes('"role":"toolResult"') ||
          sample.includes('"type":"toolCall"') ||
          sample.includes('"stopReason"') ||
          sample.includes('"thinking_level_change"') ||
          sample.includes('"thinkingSignature"') ||
          sample.includes('"stepcode.session-import"')
        ) {
          return { kind: 'step-code', target: raw };
        }
      }
      if (first.includes('"parentUuid"') || (first.includes('"sessionId"') && first.includes('"cwd"'))) {
        if (raw.includes('local-agent-mode-sessions') || first.includes('"entrypoint":"claude-desktop')) {
          return { kind: 'claude-desktop', target: raw };
        }
        return { kind: 'claude-code', target: raw };
      }
    } catch {
      // 读不到就按后缀兜底
    }
    return { kind: 'command-code', target: raw };
  }
  if (existsSync(raw) && existsSync(join(raw, 'agents'))) return { kind: 'kimi-code', target: raw };
  fail('无法识别的 source: ' + raw + '（可以显式加 devin: / step-code: / antigravity: / kimi: / commandcode: / dsh: 前缀）');
}

async function loadBundle(source: string): Promise<IrBundle> {
  const detected = detectSource(source);
  if (detected.kind === 'ir' && detected.target.endsWith('.json')) {
    // IR 与 opencode 导出都是 .json：先按 IR 校验，失败再当 opencode 导出
    try {
      const parsed = JSON.parse(readFileSync(detected.target, 'utf8')) as { irVersion?: unknown; info?: unknown; messages?: unknown };
      if (parsed.irVersion === undefined && parsed.info !== undefined && Array.isArray(parsed.messages)) {
        const mod = await import('@sessionport/adapter-opencode');
        return mod.exportToBundle(parsed as never);
      }
    } catch {
      // 落到下面的 IR 处理
    }
  }
  if (detected.kind === 'ir') {
    const bundle = JSON.parse(readFileSync(detected.target, 'utf8')) as IrBundle;
    const errors = validateIrBundle(bundle);
    if (errors.length > 0) fail('IR 校验失败:\n  ' + errors.join('\n  '));
    return bundle;
  }
  const adapter = await getAdapter(detected.kind);
  if (!adapter?.read) fail('不支持的源 agent: ' + detected.kind);
  return adapter.read(detected.target);
}

function printNotices(notices: IrNotice[]): void {
  if (notices.length === 0) return;
  process.stdout.write('notices:\n');
  for (const n of notices) {
    process.stdout.write('  [' + n.severity + '] ' + n.code + ' x' + (n.count ?? 1) + ' — ' + n.message + '\n');
  }
}

function summarize(bundle: IrBundle): string {
  const lines: string[] = [];
  lines.push('IR v' + bundle.irVersion + '  sessions=' + (1 + bundle.children.length) + '  events=' + bundleEventCount(bundle));
  lines.push('root ' + bundle.root.id + '  events=' + bundle.root.events.length + '  cwd=' + (bundle.root.meta.cwd ?? '?'));
  lines.push('  title=' + (bundle.root.meta.title ?? '(none)') + '  model=' + (bundle.root.meta.model ?? '?'));
  lines.push('root kinds: ' + JSON.stringify(eventKindCounts(bundle.root)));
  for (const child of bundle.children) {
    const parts = ['child ' + child.session.id, 'events=' + child.session.events.length, 'label=' + (child.label ?? '?')];
    if (child.session.meta.profile !== undefined) parts.push('profile=' + child.session.meta.profile);
    if (child.session.meta.title !== undefined) parts.push('title=' + child.session.meta.title.slice(0, 60));
    if (child.viaToolCallId !== undefined) parts.push('via=' + child.viaToolCallId);
    lines.push(parts.join('  '));
  }
  lines.push('root source: ' + JSON.stringify(bundle.root.source));
  return lines.join('\n');
}

type CliValue = string | boolean | string[] | undefined;
type CliValues = Record<string, CliValue>;

const SUMMARY_PRESETS: Record<string, string> = {
  claude: 'claude -p',
  codex: 'codex exec -',
};

function parseIntOption(
  raw: CliValue,
  flagName: string,
  opts: { min: number; hint?: string },
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') fail(flagName + ' 需要整数参数');
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^-?\d+$/u.test(trimmed)) {
    fail(
      flagName +
        ' 需要' +
        (opts.min > 0 ? '正整数' : '非负整数') +
        (opts.hint ? '（' + opts.hint + '）' : '') +
        '，收到: ' +
        JSON.stringify(raw),
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < opts.min) {
    fail(
      flagName +
        ' 需要 >= ' +
        opts.min +
        ' 的整数' +
        (opts.hint ? '（' + opts.hint + '）' : '') +
        '，收到: ' +
        JSON.stringify(raw),
    );
  }
  return parsed;
}

function resolveSummaryOptions(values: CliValues): { summaryEngine?: 'claude' | 'codex'; summaryCommand?: string } {
  if (typeof values['summary-cmd'] === 'string' && values['summary-cmd'].trim().length > 0) {
    return { summaryCommand: values['summary-cmd'] };
  }
  if (typeof values['summary-llm'] === 'string') {
    const engine = values['summary-llm'].trim().toLowerCase();
    const preset = SUMMARY_PRESETS[engine];
    if (preset === undefined) fail('未知 --summary-llm: ' + values['summary-llm'] + '（可选 claude / codex）');
    return { summaryEngine: engine as 'claude' | 'codex', summaryCommand: preset };
  }
  return {};
}

function resolveLsAddress(raw: CliValue): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) fail('--ls-address 不能为空');
  const normalized = /^https?:\/\//iu.test(trimmed) ? trimmed : 'http://' + trimmed;
  if (!isLoopbackUrl(normalized)) {
    fail('--ls-address 仅允许本机回环地址（localhost / 127.0.0.1 / ::1），收到: ' + JSON.stringify(raw));
  }
  return trimmed;
}

function commonTargetOptions(values: CliValues): Record<string, unknown> {
  const summary = resolveSummaryOptions(values);
  const lsAddress = resolveLsAddress(values['ls-address']);
  const explicitHandoffOnly = values['handoff-only'] === true;
  const createConversation = values['create-conversation'] === true && !explicitHandoffOnly;
  const handoffOnly = explicitHandoffOnly || !createConversation;
  return {
    home: typeof values.home === 'string' ? values.home : typeof values['config-dir'] === 'string' ? values['config-dir'] : undefined,
    cwd: typeof values.cwd === 'string' ? values.cwd : undefined,
    id: typeof values.id === 'string' ? values.id : typeof values['session-id'] === 'string' ? values['session-id'] : undefined,
    model: typeof values.model === 'string' ? values.model : undefined,
    title: typeof values.title === 'string' ? values.title : undefined,
    registerWorkspace: Boolean(values.register),
    register: Boolean(values.register),
    keepInjected: Boolean(values['keep-injected']),
    includeChildren: Boolean(values['include-children']),
    synthesizeAgentCalls: Boolean(values['synthesize-agent-calls']),
    normalizeTools: values['raw-tools'] !== true,
    version: typeof values.version === 'string' ? values.version : undefined,
    keepThinking: Boolean(values['keep-thinking']),
    userDataDir: typeof values['user-data-dir'] === 'string' ? values['user-data-dir'] : undefined,
    dryRun: Boolean(values['dry-run']),
    confirmReal: Boolean(values['confirm-real']),
    slim: Boolean(values.slim),
    compact: Boolean(values.compact),
    compactBudgetChars: parseIntOption(values['compact-budget-chars'], '--compact-budget-chars', { min: 1 }),
    compactKeepRecentSteps: parseIntOption(values['compact-keep-steps'], '--compact-keep-steps', { min: 0 }),
    ...(summary.summaryEngine !== undefined ? { summaryEngine: summary.summaryEngine } : {}),
    summaryCommand: summary.summaryCommand,
    handoffOnly,
    createConversation,
    lsAddress,
    csrfToken: typeof values['csrf-token'] === 'string' ? values['csrf-token'] : undefined,
    projectId: typeof values['project-id'] === 'string' ? values['project-id'] : undefined,
    maxChars: parseIntOption(values['max-chars'], '--max-chars', { min: 1 }),
    ...(values.force === true ? { overwrite: true, allowOverwrite: true } : {}),
  };
}

function printReport(report: {
  target: string;
  sessionId: string;
  paths: string[];
  written?: { events: number; messages: number; toolCalls: number; toolResults: number; reasoning: number };
  losses?: Array<{ severity: string; code: string; count: number; message: string }>;
}): void {
  process.stdout.write('target      ' + report.target + '\n');
  process.stdout.write('session     ' + report.sessionId + '\n');
  for (const p of report.paths) process.stdout.write('path        ' + p + '\n');
  if (report.written) {
    process.stdout.write(
      'written     events=' + report.written.events +
        ' messages=' + report.written.messages +
        ' tool_calls=' + report.written.toolCalls +
        ' tool_results=' + report.written.toolResults +
        ' reasoning=' + report.written.reasoning + '\n',
    );
  }
  const losses = report.losses ?? [];
  process.stdout.write('losses      ' + (losses.length === 0 ? 'none' : '') + '\n');
  for (const loss of losses) process.stdout.write('  [' + loss.severity + '] ' + loss.code + ' x' + loss.count + ' — ' + loss.message + '\n');
}

async function readTargetBundle(
  agent: AgentId,
  targetId: string,
  targetPath?: string,
  targetHome?: string,
): Promise<IrBundle> {
  if (agent === 'cursor') {
    const cursorInput = targetPath ? targetPath + '#' + targetId : targetId;
    const adapter = await getAdapter('cursor');
    if (!adapter?.read) fail('cursor adapter 缺少 read');
    return adapter.read(cursorInput);
  }
  if (agent === 'opencode') {
    if (targetHome !== undefined && targetHome.length > 0) {
      const mod = await import('@sessionport/adapter-opencode');
      const raw = await mod.exportOpencodeSession(targetId, { home: targetHome });
      return mod.exportToBundle(raw);
    }
    const adapter = await getAdapter('opencode');
    if (!adapter?.read) fail('opencode adapter 缺少 read');
    return adapter.read(targetId);
  }
  if (agent === 'devin') {
    const mod = await import('@sessionport/adapter-devin');
    const devinInput = targetPath ? targetPath + '#' + targetId : targetId;
    return mod.readDevinSession(devinInput, targetHome !== undefined ? { home: targetHome } : {});
  }
  const adapter = await getAdapter(agent);
  if (!adapter?.read) fail('不支持读取目标 agent: ' + agent);
  return adapter.read(targetPath ?? targetId);
}

function inferHomeFromPath(agent: AgentId, filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const abs = resolve(filePath);
  if (agent === 'claude-code' || agent === 'command-code' || agent === 'qoder' || agent === 'qoder-cn' || agent === 'workbuddy') {
    // <home>/projects/<slug>/<id>.jsonl
    return dirname(dirname(dirname(abs)));
  }
  if (agent === 'dsh') {
    // <home>/sessions/<id>/session.v4.jsonl.zstd
    return dirname(dirname(dirname(abs)));
  }
  if (agent === 'claude-desktop') {
    const baseProjectsRoot = dirname(dirname(dirname(abs)));
    if (basename(dirname(dirname(abs))) === 'projects' && existsSync(join(baseProjectsRoot, 'claude-code-sessions'))) {
      return baseProjectsRoot;
    }
    let cursor = dirname(abs);
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      if (basename(cursor) === 'claude-code-sessions') return parent;
      cursor = parent;
    }
    return undefined;
  }
  if (agent === 'kimi-code') {
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return undefined;
      if (basename(cursor) === 'sessions') return parent;
      cursor = parent;
    }
  }
  if (agent === 'step-code') {
    // <agentDir>/sessions/--<cwd>--/<file>.jsonl
    return dirname(dirname(dirname(abs)));
  }
  if (agent === 'codex') {
    // <home>/sessions/YYYY/MM/DD/rollout-*.jsonl
    return dirname(dirname(dirname(dirname(dirname(abs)))));
  }
  if (agent === 'devin') {
    return dirname(abs);
  }
  return undefined;
}

function buildBackupCaveats(target: AgentId, opts: Record<string, unknown>): string[] {
  const caveats: string[] = [];
  if (target === 'opencode') {
    caveats.push('opencode 会话写入共享数据库/外部进程，sessionport undo 仅还原 registry 而不回滚 opencode 库内消息');
  }
  if (target === 'devin') {
    caveats.push('Devin 会话写入共用 SQLite 数据库（sessions.db），sessionport undo 仅还原 registry 而不回滚库内记录');
  }
  if (target === 'antigravity') {
    caveats.push('Antigravity 通过 CreateConversation API 创建的新对话位于外部应用进程内，sessionport undo 仅清理本地交接 .md/.ir.json 文件');
  }
  if (opts.register === true || opts.registerWorkspace === true) {
    caveats.push('--register 写入了目标应用索引（如 threads/session_index.jsonl/app-state.json/workspace.json/web-workspaces.json/main.sqlite），undo 不自动删除索引条目');
  }
  return caveats;
}

async function writeWithBackup(input: {
  action: HistoryAction;
  target: AgentId;
  adapter: AgentAdapter & { write: NonNullable<AgentAdapter['write']> };
  bundle: IrBundle;
  opts: Record<string, unknown>;
  sourceKey: string;
  id?: string;
  dryRun: boolean;
  includeRegistry: boolean;
  previewOutcome?: AdapterWriteOutcome;
  afterWrite?: (outcome: AdapterWriteOutcome) => Promise<{ registryDeltas?: RegistryDeltaEntry[] } | void> | { registryDeltas?: RegistryDeltaEntry[] } | void;
}): Promise<{ outcome: AdapterWriteOutcome; backupRecord?: HistoryRecord }> {
  if (input.dryRun) {
    const outcome = await input.adapter.write(input.bundle, { ...input.opts, id: input.id, dryRun: true });
    return { outcome };
  }

  const preview =
    input.previewOutcome ??
    (await input.adapter.write(input.bundle, { ...input.opts, id: input.id, dryRun: true }));
  const lockedId = input.id ?? preview.targetId;
  const lockedOpts: Record<string, unknown> = {
    ...input.opts,
    id: lockedId,
    dryRun: false,
    ...((input.target === 'codex' || input.target === 'step-code') && typeof input.opts.targetPath !== 'string' && preview.paths[0]
      ? { targetPath: preview.paths[0] }
      : {}),
  };

  const plannedPaths =
    input.target === 'cursor' || input.target === 'opencode' || input.target === 'devin'
      ? []
      : collectOutcomePaths(preview);
  const handle = beginBackup({
    stateHome: typeof input.opts.stateHome === 'string' ? input.opts.stateHome : undefined,
    action: input.action,
    sourceKey: input.sourceKey,
    target: input.target,
    targetId: lockedId,
    targetHome: typeof input.opts.home === 'string' ? input.opts.home : undefined,
    plannedPaths,
    includeRegistry: input.includeRegistry,
    caveats: buildBackupCaveats(input.target, lockedOpts),
  });

  if (input.target === 'cursor' && lockedOpts.backupDir === undefined) {
    lockedOpts.backupDir = handle.cursorBackupDir;
  }

  let writtenOutcome: AdapterWriteOutcome | undefined;
  let finalizingManifest = false;
  try {
    const outcome = await input.adapter.write(input.bundle, lockedOpts);
    writtenOutcome = outcome;
    const afterResult = input.afterWrite ? await input.afterWrite(outcome) : undefined;
    const cursor: CursorUndoInfo | undefined =
      input.target === 'cursor'
        ? {
            dbPath: outcome.paths[0] ?? '',
            composerId: outcome.targetId,
            ...(typeof outcome.report.backupPath === 'string' ? { backupPath: outcome.report.backupPath } : {}),
          }
        : undefined;
    finalizingManifest = true;
    const backupRecord = handle.finalize({
      targetId: outcome.targetId,
      actualPaths:
        input.target === 'cursor' || input.target === 'opencode' || input.target === 'devin'
          ? []
          : collectOutcomePaths(outcome),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(afterResult?.registryDeltas !== undefined ? { registryDeltas: afterResult.registryDeltas } : {}),
    });
    return { outcome, backupRecord };
  } catch (error) {
    if (writtenOutcome === undefined) {
      handle.abort();
      throw error;
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    if (finalizingManifest) {
      throw new Error(
        '目标会话已写入且登记已完成，但备份清单 manifest.json 写入失败（无法通过 undo ' +
          handle.id +
          ' 自动撤销；原始快照目录: ' +
          handle.dir +
          '）: ' +
          errMsg,
        { cause: error },
      );
    }
    const cursor: CursorUndoInfo | undefined =
      input.target === 'cursor'
        ? {
            dbPath: writtenOutcome.paths[0] ?? '',
            composerId: writtenOutcome.targetId,
            ...(typeof writtenOutcome.report.backupPath === 'string'
              ? { backupPath: writtenOutcome.report.backupPath }
              : {}),
          }
        : undefined;
    const actualPaths =
      input.target === 'cursor' || input.target === 'opencode' || input.target === 'devin'
        ? []
        : collectOutcomePaths(writtenOutcome);
    const hasAutoUndoPayload = actualPaths.length > 0 || cursor !== undefined;
    let preserved: HistoryRecord;
    try {
      preserved = handle.finalize({
        targetId: writtenOutcome.targetId,
        actualPaths,
        ...(cursor !== undefined ? { cursor } : {}),
        registryDeltas: [],
        caveats: [
          hasAutoUndoPayload
            ? '目标已写入但后续登记失败，已保留备份 ' + handle.id + ' 供 sessionport undo 恢复: ' + errMsg
            : '目标共用数据库已写入但后续登记失败；' +
              input.target +
              ' 无法通过 sessionport undo 自动回滚库内记录，请按需在目标端手动清理会话 ' +
              writtenOutcome.targetId +
              ': ' +
              errMsg,
        ],
      });
    } catch (finalizeErr) {
      const finMsg = finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr);
      throw new Error(
        errMsg +
          '（目标会话已写入，但备份清单 manifest.json 持久化也失败，无法通过 undo ' +
          handle.id +
          ' 自动恢复；原始快照目录: ' +
          handle.dir +
          '；清单错误: ' +
          finMsg +
          '）',
        { cause: error },
      );
    }
    if (!hasAutoUndoPayload) {
      throw new Error(
        errMsg +
          '（目标数据库写入已生效，但后续登记失败；' +
          input.target +
          ' 共用数据库无法通过 undo 自动还原，请按需在目标端手动清理会话 ' +
          writtenOutcome.targetId +
          '；审计记录: ' +
          preserved.id +
          '）',
        { cause: error },
      );
    }
    throw new Error(
      errMsg + '（目标会话已写入，已保留备份 ' + preserved.id + '，可执行 sessionport undo ' + preserved.id + ' 恢复原内容）',
      { cause: error },
    );
  }
}

function readCliVersion(): string | undefined {
  try {
    const pkgPath = join(import.meta.dirname, '..', 'package.json');
    if (!existsSync(pkgPath)) return undefined;
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim().length > 0 ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

function checkTargetVersionDrift(
  target: AgentId,
  values: CliValues,
): { installedVersion?: string; verifiedVersion?: string; status: string; warning?: string } | undefined {
  if (values['no-version-check'] === true) return undefined;
  const entry = probeHarnessVersion(target);
  if ((entry.status !== 'newer' && entry.status !== 'older') || entry.warning === undefined) return undefined;
  if (values.json !== true) {
    process.stderr.write(
      '警告: ' + entry.warning + '（可用 --no-version-check 跳过，或运行 sessionport doctor）\n',
    );
  }
  return {
    ...(entry.installedVersion !== undefined ? { installedVersion: entry.installedVersion } : {}),
    ...(entry.verifiedVersion !== undefined ? { verifiedVersion: entry.verifiedVersion } : {}),
    status: entry.status,
    warning: entry.warning,
  };
}

function extractCwdRemap(values: CliValues): CwdRemapConfig | undefined {
  const rawMap = values['map-cwd'];
  const rawList = Array.isArray(rawMap) ? rawMap : typeof rawMap === 'string' ? [rawMap] : [];
  const rules: CwdRemapRule[] = rawList.map((item) => parseCwdRemapArg(item));
  const overrideCwd = typeof values.cwd === 'string' && values.cwd.trim().length > 0 ? values.cwd.trim() : undefined;
  if (rules.length === 0 && overrideCwd === undefined) return undefined;
  return {
    ...(rules.length > 0 ? { rules } : {}),
    ...(overrideCwd !== undefined ? { overrideCwd } : {}),
    mode: rules.length > 0 ? 'fallback' : 'override-all',
  };
}

async function cmdPush(source: string, values: CliValues): Promise<void> {
  if (isBatchImportSource(source)) {
    await cmdBatchImport(source, values, 'push');
    return;
  }
  const rawTo = typeof values.to === 'string' ? values.to : '';
  if (!rawTo) fail('push 需要 --to <agent>（' + WRITE_TARGETS.join(' / ') + '）');
  const to = resolveAgentAlias(rawTo) ?? rawTo;
  const adapter = await getAdapter(to);
  if (!adapter?.write) fail('不支持的目标 agent: ' + rawTo);
  const versionDrift = checkTargetVersionDrift(to as AgentId, values);
  const rawBundle = await loadBundle(source);
  const remap = extractCwdRemap(values);
  const applied = remap ? applyCwdRemapToBundle(rawBundle, remap) : undefined;
  const bundle = applied ? applied.bundle : rawBundle;
  const totalEvents = bundle.root.events.length + bundle.children.reduce((sum, child) => sum + child.session.events.length, 0);
  if (to === 'dsh' && values.slim !== true && values.compact !== true && totalEvents > 400) {
    process.stderr.write(
      '提示：会话较大（' + totalEvents + ' 事件），全量导入可能超出目标模型上下文。' +
        '建议加 --compact（保留完整日志 + 压缩上下文），高保真可用 --compact --summary-llm claude。\n',
    );
  }

  if (typeof values['write-ir'] === 'string') {
    writeFileSync(values['write-ir'] as string, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  }
  const opts = commonTargetOptions(values);
  if (applied) {
    if (applied.remappedCwd !== undefined) opts.cwd = applied.remappedCwd;
    else delete opts.cwd;
  }
  opts.stateHome = typeof values.state === 'string' ? values.state : undefined;
  const sourceKey = sourceKeyOf(bundle.root.source, bundle.root.id);
  const id = typeof opts.id === 'string' ? opts.id : undefined;
  const dryRun = Boolean(values['dry-run']);
  const { outcome, backupRecord } = await writeWithBackup({
    action: 'push',
    target: to as AgentId,
    adapter: adapter as AgentAdapter & { write: NonNullable<AgentAdapter['write']> },
    bundle,
    opts,
    sourceKey,
    id,
    dryRun,
    includeRegistry: false,
  });

  let openedAntigravity: boolean | undefined;
  if (to === 'antigravity' && values.open === true) {
    openedAntigravity = openTargetApp('antigravity');
    if (values.json) {
      process.stderr.write((openedAntigravity ? 'open        ✅ 已打开 ' : 'open        ⚠️ 无法打开 ') + 'Antigravity\n');
    }
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ...outcome.report,
          ...(openedAntigravity !== undefined ? { opened: openedAntigravity } : {}),
          ...(backupRecord ? { backupId: backupRecord.id } : {}),
          ...(versionDrift ? { versionDrift } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  const report: Parameters<typeof printReport>[0] = {
    ...outcome.report,
    target: outcome.target,
    sessionId: outcome.targetId,
    paths: outcome.paths,
  };
  printReport(report);
  if (to === 'antigravity') {
    const handoff = outcome.report.handoff as
      | { delivery: 'api' | 'handoff-file'; mdPath: string; irPath: string; conversationId?: string }
      | undefined;
    if (handoff) {
      process.stdout.write(
        'delivery    ' +
          (handoff.delivery === 'api'
            ? 'ConversationService/CreateConversation (id=' + (handoff.conversationId ?? outcome.targetId) + ')'
            : 'handoff-file (本地交接文档 + IR 归档)') +
          '\n',
      );
      if (
        handoff.delivery === 'handoff-file' &&
        values['handoff-only'] !== true &&
        values['create-conversation'] !== true &&
        (typeof values['ls-address'] === 'string' || typeof values['csrf-token'] === 'string')
      ) {
        process.stderr.write('提示：已提供 --ls-address/--csrf-token 但未传 --create-conversation，本次仅写本地交接文件；如需调用本机 API 请加 --create-conversation。\n');
      }
    }
    if (openedAntigravity !== undefined) {
      process.stdout.write((openedAntigravity ? 'open        ✅ 已打开 ' : 'open        ⚠️ 无法打开 ') + 'Antigravity\n');
    }
  }
  if (backupRecord) {
    process.stdout.write('backup      ' + backupRecord.id + '  (可用 sessionport undo 回滚)\n');
  }
  printNotices(bundle.root.notices);
  process.stdout.write(
    '\n下一步: ' +
      (to === 'antigravity' && outcome.report.delivery !== 'api'
        ? '打开 Antigravity 新对话并参考交接文档续聊（' + report.paths[0] + '）'
        : '用目标 agent 打开/继续这个会话（' + report.paths[0] + '）') +
      '\n',
  );
}

async function writeTarget(
  target: string,
  bundle: IrBundle,
  opts: Record<string, unknown>,
  id: string | undefined,
  dryRun: boolean,
): Promise<AdapterWriteOutcome> {
  const adapter = await getAdapter(target);
  if (!adapter?.write) fail('不支持的目标 agent: ' + target);
  return adapter.write(bundle, { ...opts, id, dryRun });
}

async function countTarget(
  target: string,
  outcome: AdapterWriteOutcome,
  opts: Record<string, unknown>,
): Promise<{ exists: boolean; units: number }> {
  const adapter = await getAdapter(target);
  if (!adapter?.countTarget) return { exists: false, units: 0 };
  return adapter.countTarget(outcome, opts);
}

async function cmdSync(source: string, values: CliValues): Promise<void> {
  if (isBatchImportSource(source)) {
    await cmdBatchImport(source, values, 'sync');
    return;
  }
  const rawTo = typeof values.to === 'string' ? values.to : '';
  if (!rawTo) fail('sync 需要 --to <agent>（' + WRITE_TARGETS.join(' / ') + '）');
  const to = resolveAgentAlias(rawTo) ?? rawTo;
  if (values['merge-back'] === true) {
    await cmdMergeBack(source, {
      ...values,
      from: to,
      'target-home': values['target-home'] ?? values.home,
      home: undefined,
    });
    return;
  }
  const adapter = await getAdapter(to);
  if (!adapter?.write) fail('不支持的目标 agent: ' + rawTo);
  const versionDrift = checkTargetVersionDrift(to as AgentId, values);
  const detected = detectSource(source);
  const rawBundle = await loadBundle(source);
  const remap = extractCwdRemap(values);
  const applied = remap ? applyCwdRemapToBundle(rawBundle, remap) : undefined;
  const bundle = applied ? applied.bundle : rawBundle;
  const sourceAdapter = await getAdapter(bundle.root.source.agent);
  const canMergeBack = Boolean(sourceAdapter?.write) && sourceAdapter?.supportsInPlaceRewrite !== false;
  const opts = commonTargetOptions(values);
  if (applied) {
    if (applied.remappedCwd !== undefined) opts.cwd = applied.remappedCwd;
    else delete opts.cwd;
  }
  const stateHome = typeof values.state === 'string' ? values.state : undefined;
  opts.stateHome = stateHome;
  const registry = loadRegistry(stateHome);
  const sourceKey = sourceKeyOf(bundle.root.source, bundle.root.id);
  const ref: ExternalRef | undefined = findRef(registry, sourceKey, to as never);
  if (ref !== undefined) opts.targetPath = ref.targetPath;

  // 用 dry-run 先算出「如果现在写，会写到哪、有多少单位」
  const targetIdInput = ref?.targetId ?? (typeof opts.id === 'string' ? opts.id : undefined);
  const preview = await writeTarget(to, bundle, opts, targetIdInput, true);
  const current = await countTarget(to, preview, opts);
  const sourceHeadHash = eventFingerprint(bundle.root.events.at(-1));

  const decision: SyncDecision = planSync({
    ref,
    source: { head: bundle.root.head, headHash: sourceHeadHash, events: bundle.root.events.length },
    target: { exists: current.exists, units: current.units },
  });

  if (values.json !== true) {
    process.stdout.write('source      ' + sourceKey + '  events=' + bundle.root.events.length + '  head=' + (bundle.root.head ?? '-') + '\n');
    process.stdout.write('target      ' + to + (ref ? '  id=' + ref.targetId : '') + '\n');
    process.stdout.write('decision    ' + describeDecision(decision) + '\n');
  }

  const diverged = decision.kind === 'diverged';
  const force = Boolean(values.force);
  const fork = Boolean(values.fork);
  if (diverged && !force && !fork) {
    if (values.json === true) {
      process.stdout.write(
        JSON.stringify(
          {
            sourceKey,
            target: to,
            decision: decision.kind,
            description: describeDecision(decision),
            refused: true,
            written: false,
            ...(ref?.targetId !== undefined ? { targetId: ref.targetId } : {}),
            sourceEvents: bundle.root.events.length,
            sourceHead: bundle.root.head,
            targetUnits: current.units,
            targetExtra: decision.targetExtra,
            canMergeBack,
            ...(versionDrift ? { versionDrift } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stderr.write(
        '\n拒绝写入：目标端在上次同步后新增了 ' + decision.targetExtra + ' 单位。\n' +
        '  --fork        另建目标会话，保留旧会话（推荐）\n' +
        (canMergeBack ? '  --merge-back  把目标端新增对话增量合并回源会话\n' : '') +
        '  --force       直接覆盖（目标端新增内容会丢）\n',
      );
    }
    process.exit(2);
  }
  if (decision.kind === 'up-to-date') {
    if (values.json === true) {
      process.stdout.write(
        JSON.stringify(
          {
            sourceKey,
            target: to,
            decision: decision.kind,
            description: describeDecision(decision),
            written: false,
            ...(ref?.targetId !== undefined ? { targetId: ref.targetId } : {}),
            ...(ref?.targetPath !== undefined ? { targetPath: ref.targetPath } : {}),
            sourceEvents: bundle.root.events.length,
            sourceHead: bundle.root.head,
            targetUnits: current.units,
            ...(versionDrift ? { versionDrift } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stdout.write('没有写入。\n');
    }
    return;
  }

  const useFork = diverged && fork;
  const targetId = useFork ? undefined : targetIdInput;
  if (useFork) {
    if (values.json !== true) {
      process.stdout.write('fork      为当前源快照新建目标会话（旧会话保持不动）\n');
    }
    delete opts.targetPath;
  }

  // 只新增型目标（cursor/qoder/qoder-cn）在 refresh/force 覆盖时需要显式允许；
  // cursor 真实库写保护仍由 --confirm-real 显式控制（严禁静默绕过）
  if (to === 'cursor') {
    opts.allowOverwrite = true;
  }
  if (to === 'qoder' || to === 'qoder-cn' || to === 'devin') opts.overwrite = true;

  const dryRun = Boolean(values['dry-run']);
  let savedRegistryFile = '';
  const targetHome = typeof opts.home === 'string' ? opts.home : undefined;
  const sourcePath = bundle.root.source.nativePath ?? (detected.kind === 'ir' ? undefined : detected.target);
  const { outcome, backupRecord } = await writeWithBackup({
    action: 'sync',
    target: to as AgentId,
    adapter: adapter as AgentAdapter & { write: NonNullable<AgentAdapter['write']> },
    bundle,
    opts,
    sourceKey,
    id: targetId,
    dryRun,
    includeRegistry: true,
    previewOutcome: useFork ? undefined : preview,
    afterWrite: async (written) => {
      let targetIrEvents: number | undefined;
      let targetIrHead: string | null | undefined;
      let targetIrHeadHash: string | null | undefined;
      let targetIrWindowHashes: string[] | undefined;
      const writtenPath = written.paths[0] ? resolve(written.paths[0]) : '';
      if (to !== 'antigravity' || written.report.delivery === 'api') {
        try {
          const readBack = await readTargetBundle(to as AgentId, written.targetId, writtenPath, targetHome);
          targetIrEvents = readBack.root.events.length;
          targetIrHead = readBack.root.head;
          targetIrHeadHash = eventFingerprint(readBack.root.events.at(-1));
          targetIrWindowHashes = tailEventFingerprints(readBack.root.events);
        } catch {
          // 无法回读目标（如 opencode 未安装）时留空，merge-back 自动回退内容指纹定位
        }
      }
      const nextRef: ExternalRef = {
        sourceKey,
        target: to as never,
        targetId: written.targetId,
        targetPath: writtenPath,
        unit: written.unit,
        targetUnits: written.units,
        sourceEvents: bundle.root.events.length,
        sourceHead: bundle.root.head,
        ...(sourceHeadHash !== undefined ? { sourceHeadHash } : {}),
        updatedAt: new Date().toISOString(),
        sourceAgent: bundle.root.source.agent,
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        ...(targetHome !== undefined ? { targetHome } : {}),
        ...(targetIrEvents !== undefined ? { targetIrEvents } : {}),
        ...(targetIrHead !== undefined ? { targetIrHead } : {}),
        ...(targetIrHeadHash !== undefined ? { targetIrHeadHash } : {}),
        ...(targetIrWindowHashes !== undefined ? { targetIrWindowHashes } : {}),
      };
      const mutated = mutateRegistryRef(nextRef, stateHome);
      savedRegistryFile = mutated.path;
      return { registryDeltas: [mutated.delta] };
    },
  });

  if (values.json === true) {
    process.stdout.write(
      JSON.stringify(
        {
          sourceKey,
          target: to,
          decision: decision.kind,
          description: describeDecision(decision),
          forked: useFork,
          dryRun,
          written: !dryRun,
          targetId: outcome.targetId,
          paths: outcome.paths,
          unit: outcome.unit,
          units: outcome.units,
          report: outcome.report,
          notices: bundle.root.notices,
          ...(savedRegistryFile ? { registryFile: savedRegistryFile } : {}),
          ...(backupRecord ? { backupId: backupRecord.id } : {}),
          ...(versionDrift ? { versionDrift } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  printReport(outcome.report as Parameters<typeof printReport>[0]);
  printNotices(bundle.root.notices);
  if (dryRun) {
    process.stdout.write('\n[dry-run] 未实际写入，未更新 registry。\n');
    return;
  }
  const latestRef = findRef(registry, sourceKey, to as never);
  process.stdout.write('\nregistry    ' + savedRegistryFile + '\n');
  if (backupRecord) process.stdout.write('backup      ' + backupRecord.id + '  (可用 sessionport undo 回滚)\n');
  if (latestRef) {
    process.stdout.write('已记录同步状态：sourceHead=' + (latestRef.sourceHead ?? '-') + ' sourceEvents=' + latestRef.sourceEvents + ' targetUnits=' + latestRef.targetUnits + '\n');
  }
}

async function cmdUndo(values: CliValues, positionals: string[]): Promise<void> {
  const stateHome = typeof values.state === 'string' ? values.state : undefined;
  const limit = parseIntOption(values.limit, '--limit', { min: 1 }) ?? 20;
  if (values.list === true) {
    const records = listHistory(stateHome, limit);
    if (values.json) {
      process.stdout.write(JSON.stringify(records, null, 2) + '\n');
      return;
    }
    if (records.length === 0) {
      process.stdout.write('暂无备份历史记录。\n');
      return;
    }
    for (const r of records) {
      const stateTag = r.undoneAt ? 'undone' : isAuditOnlyBatch(r) ? 'audit' : 'active';
      const batchSuffix = r.batch ? '  batch=' + r.batch.succeeded + '/' + r.batch.total : '';
      process.stdout.write(
        r.id + '  [' + stateTag + ']  ' + r.action + '  ' + r.sourceKey + ' -> ' + r.target + ':' + r.targetId +
        '  files=' + r.files.length + batchSuffix + (r.cursor ? '  cursor' : '') + '\n',
      );
    }
    return;
  }

  const targetOpId = positionals[0];
  const record = targetOpId ? loadHistoryRecord(targetOpId, stateHome) : latestUndoableRecord(stateHome);
  if (!record) {
    fail(targetOpId ? '找不到备份记录: ' + targetOpId : '没有可撤销的操作记录');
  }

  const dryRun = Boolean(values['dry-run']);
  const result = await applyUndo(record, {
    stateHome,
    dryRun,
    restoreCursor: async (backupPath) => {
      const mod = await import('@sessionport/adapter-cursor');
      mod.restoreCursorBackup(backupPath);
    },
  });

  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  process.stdout.write('undo        ' + result.opId + (result.dryRun ? '  [dry-run]' : '') + '\n');
  process.stdout.write('restored    ' + result.restoredFiles.length + ' files\n');
  for (const p of result.restoredFiles) process.stdout.write('  ↺ ' + p + '\n');
  process.stdout.write('deleted     ' + result.deletedFiles.length + ' files\n');
  for (const p of result.deletedFiles) process.stdout.write('  ✕ ' + p + '\n');
  if (result.missingFiles.length > 0) {
    process.stdout.write('missing     ' + result.missingFiles.length + ' files（已不存在）\n');
  }
  if (result.registryRestored) process.stdout.write('registry    已还原\n');
  if (result.registryDeleted) process.stdout.write('registry    已删除（操作前不存在）\n');
  if (result.cursorRestored) process.stdout.write('cursor      已事务级还原 composerHeaders 与 cursorDiskKV\n');
  for (const c of result.caveats) process.stdout.write('note        ' + c + '\n');
}

async function cmdMergeBack(source: string, values: CliValues): Promise<void> {
  const rawFrom = typeof values.from === 'string' ? values.from : typeof values.to === 'string' ? values.to : '';
  if (!rawFrom) fail('merge-back 需要 --from <target>（也可用 --to <target>）');
  const from = resolveAgentAlias(rawFrom) ?? rawFrom;

  const detected = detectSource(source);
  if (detected.kind === 'ir') {
    fail('merge-back 需要原生可写源会话，不能直接合并回裸 IR 文件');
  }
  const sourceBundle = await loadBundle(source);
  const sourceAgent = sourceBundle.root.source.agent;
  const sourceAdapter = await getAdapter(sourceAgent);
  const sourceWritable = Boolean(sourceAdapter?.write) && sourceAdapter?.supportsInPlaceRewrite !== false;

  const stateHome = typeof values.state === 'string' ? values.state : undefined;
  const registry = loadRegistry(stateHome);
  const sourceKey = sourceKeyOf(sourceBundle.root.source, sourceBundle.root.id);
  const ref = findRef(registry, sourceKey, from as AgentId);

  if (ref === undefined) {
    const decision = planMergeBack({
      ref: undefined,
      source: sourceBundle.root,
      target: sourceBundle.root,
      sourceWritable,
    });
    if (values.json) process.stdout.write(JSON.stringify({ decision: decision.kind, message: describeMergeBackDecision(decision) }, null, 2) + '\n');
    fail(describeMergeBackDecision(decision));
  }

  const targetHome = typeof values['target-home'] === 'string' ? values['target-home'] : ref.targetHome;
  const targetBundle = await readTargetBundle(from as AgentId, ref.targetId, ref.targetPath, targetHome);
  const decision = planMergeBack({
    ref,
    source: sourceBundle.root,
    target: targetBundle.root,
    sourceWritable,
  });

  if (!values.json) {
    process.stdout.write('source      ' + sourceKey + '  events=' + sourceBundle.root.events.length + '  head=' + (sourceBundle.root.head ?? '-') + '\n');
    process.stdout.write('from        ' + from + ':' + ref.targetId + '  events=' + targetBundle.root.events.length + '\n');
    process.stdout.write('decision    ' + describeMergeBackDecision(decision) + '\n');
  }

  if (decision.kind === 'source-read-only' || decision.kind === 'unanchored') {
    if (values.json) process.stdout.write(JSON.stringify({ decision: decision.kind, message: describeMergeBackDecision(decision) }, null, 2) + '\n');
    fail(describeMergeBackDecision(decision));
  }
  if (decision.kind === 'up-to-date') {
    if (values.json) process.stdout.write(JSON.stringify({ decision: decision.kind, mergedEvents: 0 }, null, 2) + '\n');
    return;
  }

  const appendDiverged = values['append-diverged'] === true;
  if (decision.kind === 'both-changed' && !appendDiverged) {
    const msg = describeMergeBackDecision(decision);
    if (values.json) {
      process.stdout.write(JSON.stringify({ decision: decision.kind, refused: true, deltaEvents: decision.deltaEvents.length, sourceDelta: decision.sourceDelta, message: msg }, null, 2) + '\n');
    } else {
      process.stderr.write('\n拒绝回写：' + msg + '\n');
    }
    process.exit(2);
  }
  if (decision.kind !== 'fast-forward' && decision.kind !== 'both-changed') return;
  const deltaEvents = decision.deltaEvents;
  const decisionKind = decision.kind;

  const built = buildDeltaAndMergedBundles({
    sourceBundle,
    targetAgent: from as AgentId,
    targetId: ref.targetId,
    deltaEvents,
    normalizeTools: values['raw-tools'] !== true,
    includeDivergedBoundary: decisionKind === 'both-changed',
  });

  const sourcePath = sourceBundle.root.source.nativePath ?? ref.sourcePath ?? (existsSync(detected.target) ? resolve(detected.target) : undefined);
  const explicitSourceHome = typeof values.home === 'string' ? values.home : typeof values['config-dir'] === 'string' ? values['config-dir'] : undefined;
  const sourceHome = explicitSourceHome ?? ref.sourceHome ?? inferHomeFromPath(sourceAgent, sourcePath);
  const sourceId = sourceBundle.root.source.nativeSessionId ?? sourceBundle.root.id;
  const canAppend = Boolean(sourceAdapter?.appendDelta && sourcePath && existsSync(sourcePath));
  const strategy = canAppend ? 'appendDelta' : 'rewrite';
  const dryRun = Boolean(values['dry-run']);

  if (dryRun) {
    if (values.json) {
      process.stdout.write(
        JSON.stringify({ dryRun: true, decision: decisionKind, strategy, deltaEvents: deltaEvents.length, losses: built.losses, sourcePath }, null, 2) + '\n',
      );
    } else {
      process.stdout.write('strategy    ' + strategy + ' (dry-run)\n');
      process.stdout.write('delta       ' + deltaEvents.length + ' events -> ' + (sourcePath ?? sourceId) + '\n');
    }
    return;
  }

  let plannedPaths: string[] = [];
  if (sourceAgent !== 'cursor' && sourceAgent !== 'opencode' && sourceAgent !== 'devin') {
    if (strategy === 'appendDelta' && sourcePath) {
      const previewAppend = await sourceAdapter!.appendDelta!(sourcePath, built.deltaBundle, {
        id: sourceId,
        home: sourceHome,
        cwd: sourceBundle.root.meta.cwd,
        model: sourceBundle.root.meta.model,
        normalizeTools: false,
        dryRun: true,
      });
      plannedPaths = collectOutcomePaths(previewAppend);
      if (existsSync(sourcePath) && statSync(sourcePath).isFile() && !plannedPaths.includes(resolve(sourcePath))) {
        plannedPaths.unshift(resolve(sourcePath));
      }
    } else {
      const previewWrite = await sourceAdapter!.write!(built.mergedBundle, {
        id: sourceId,
        home: sourceHome,
        cwd: sourceBundle.root.meta.cwd,
        targetPath: sourcePath,
        includeChildren: sourceBundle.children.length > 0,
        normalizeTools: false,
        dryRun: true,
      });
      plannedPaths = collectOutcomePaths(previewWrite);
      if (sourcePath && !plannedPaths.includes(resolve(sourcePath))) plannedPaths.unshift(resolve(sourcePath));
    }
  }

  const handle = beginBackup({
    stateHome,
    action: 'merge-back',
    sourceKey,
    target: sourceAgent,
    targetId: sourceId,
    targetHome: sourceHome,
    plannedPaths,
    includeRegistry: true,
    caveats: buildBackupCaveats(sourceAgent, {}),
  });

  let writtenOutcome: AdapterWriteOutcome | undefined;
  let finalizingManifest = false;
  try {
    const outcome =
      strategy === 'appendDelta'
        ? await sourceAdapter!.appendDelta!(sourcePath!, built.deltaBundle, {
            id: sourceId,
            home: sourceHome,
            cwd: sourceBundle.root.meta.cwd,
            model: sourceBundle.root.meta.model,
            normalizeTools: false,
            dryRun: false,
          })
        : await sourceAdapter!.write!(built.mergedBundle, {
            id: sourceId,
            home: sourceHome,
            dbPath: sourceAgent === 'cursor' ? sourcePath : undefined,
            targetPath: sourcePath,
            cwd: sourceBundle.root.meta.cwd,
            model: sourceBundle.root.meta.model,
            includeChildren: sourceBundle.children.length > 0,
            allowOverwrite: true,
            overwrite: true,
            confirmReal: Boolean(values['confirm-real']),
            backupDir: handle.cursorBackupDir,
            normalizeTools: false,
            dryRun: false,
          });
    writtenOutcome = outcome;

    const writtenSourcePath = outcome.paths[0] ? resolve(outcome.paths[0]) : sourcePath;
    const updatedSource = await readTargetBundle(sourceAgent, outcome.targetId, writtenSourcePath, sourceHome);
    const updatedSourceHeadHash = eventFingerprint(updatedSource.root.events.at(-1));
    const countedTarget = await countTarget(
      from,
      {
        target: from as AgentId,
        targetId: ref.targetId,
        paths: ref.targetPath ? [ref.targetPath] : [],
        unit: ref.unit,
        units: ref.targetUnits,
        report: {},
      },
      { home: targetHome, targetPath: ref.targetPath },
    );

    const targetWindowHashes = tailEventFingerprints(targetBundle.root.events);
    const nextRef: ExternalRef = {
      ...ref,
      sourceAgent,
      ...(writtenSourcePath !== undefined ? { sourcePath: writtenSourcePath } : {}),
      ...(sourceHome !== undefined ? { sourceHome } : {}),
      ...(targetHome !== undefined ? { targetHome } : {}),
      targetUnits: countedTarget.exists ? countedTarget.units : ref.targetUnits,
      sourceEvents: updatedSource.root.events.length,
      sourceHead: updatedSource.root.head,
      ...(updatedSourceHeadHash !== undefined ? { sourceHeadHash: updatedSourceHeadHash } : {}),
      targetIrEvents: targetBundle.root.events.length,
      targetIrHead: targetBundle.root.head,
      targetIrHeadHash: eventFingerprint(targetBundle.root.events.at(-1)),
      ...(targetWindowHashes !== undefined ? { targetIrWindowHashes: targetWindowHashes } : {}),
      updatedAt: new Date().toISOString(),
    };
    const mutated = mutateRegistryRef(nextRef, stateHome);
    const registryFile = mutated.path;

    const cursor: CursorUndoInfo | undefined =
      sourceAgent === 'cursor'
        ? {
            dbPath: outcome.paths[0] ?? '',
            composerId: outcome.targetId,
            ...(typeof outcome.report.backupPath === 'string' ? { backupPath: outcome.report.backupPath } : {}),
          }
        : undefined;
    finalizingManifest = true;
    const backupRecord = handle.finalize({
      targetId: outcome.targetId,
      actualPaths:
        sourceAgent === 'cursor' || sourceAgent === 'opencode' || sourceAgent === 'devin'
          ? []
          : collectOutcomePaths(outcome),
      ...(cursor !== undefined ? { cursor } : {}),
      registryDeltas: [mutated.delta],
    });

    const allLosses = [...built.losses, ...((outcome.report.losses ?? []) as typeof built.losses)];
    if (values.json) {
      process.stdout.write(
        JSON.stringify(
          {
            decision: decisionKind,
            strategy,
            mergedEvents: deltaEvents.length,
            sourcePath: writtenSourcePath,
            backupId: backupRecord.id,
            losses: allLosses,
            registryFile,
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }

    process.stdout.write('strategy    ' + strategy + '\n');
    process.stdout.write('merged      ' + deltaEvents.length + ' events -> ' + (writtenSourcePath ?? sourceId) + '\n');
    process.stdout.write('registry    ' + registryFile + '\n');
    process.stdout.write('backup      ' + backupRecord.id + '  (可用 sessionport undo 回滚)\n');
  } catch (error) {
    if (writtenOutcome === undefined) {
      handle.abort();
      throw error;
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    if (finalizingManifest) {
      throw new Error(
        '合并已写入源会话且登记已完成，但备份清单 manifest.json 写入失败（无法通过 undo ' +
          handle.id +
          ' 自动撤销；原始快照目录: ' +
          handle.dir +
          '）: ' +
          errMsg,
        { cause: error },
      );
    }
    const cursor: CursorUndoInfo | undefined =
      sourceAgent === 'cursor'
        ? {
            dbPath: writtenOutcome.paths[0] ?? '',
            composerId: writtenOutcome.targetId,
            ...(typeof writtenOutcome.report.backupPath === 'string'
              ? { backupPath: writtenOutcome.report.backupPath }
              : {}),
          }
        : undefined;
    const actualPaths =
      sourceAgent === 'cursor' || sourceAgent === 'opencode' || sourceAgent === 'devin'
        ? []
        : collectOutcomePaths(writtenOutcome);
    const hasAutoUndoPayload = actualPaths.length > 0 || cursor !== undefined;
    let preserved: HistoryRecord;
    try {
      preserved = handle.finalize({
        targetId: writtenOutcome.targetId,
        actualPaths,
        ...(cursor !== undefined ? { cursor } : {}),
        registryDeltas: [],
        caveats: [
          hasAutoUndoPayload
            ? '合并已写入源会话但后续登记失败，已保留备份 ' + handle.id + ' 供 sessionport undo 恢复: ' + errMsg
            : '合并已写入源共用数据库但后续登记失败；' +
              sourceAgent +
              ' 无法通过 sessionport undo 自动回滚库内记录，请按需在源端手动核查会话 ' +
              writtenOutcome.targetId +
              ': ' +
              errMsg,
        ],
      });
    } catch (finalizeErr) {
      const finMsg = finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr);
      throw new Error(
        errMsg +
          '（合并已写入源会话，但备份清单 manifest.json 持久化也失败，无法通过 undo ' +
          handle.id +
          ' 自动恢复；原始快照目录: ' +
          handle.dir +
          '；清单错误: ' +
          finMsg +
          '）',
        { cause: error },
      );
    }
    if (!hasAutoUndoPayload) {
      throw new Error(
        errMsg +
          '（合并已写入源共用数据库，但后续登记失败；' +
          sourceAgent +
          ' 无法通过 undo 自动还原，请按需在源端手动核查会话 ' +
          writtenOutcome.targetId +
          '；审计记录: ' +
          preserved.id +
          '）',
        { cause: error },
      );
    }
    throw new Error(
      errMsg + '（合并已写入源会话，已保留备份 ' + preserved.id + '，可执行 sessionport undo ' + preserved.id + ' 恢复原内容）',
      { cause: error },
    );
  }
}

const AGENT_SOURCE_PREFIX: Record<AgentId, string> = {
  'claude-code': 'claude',
  'claude-desktop': 'claude-desktop',
  'command-code': 'commandcode',
  'kimi-code': 'kimi',
  dsh: 'dsh',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor',
  qoder: 'qoder',
  'qoder-cn': 'qoder-cn',
  workbuddy: 'workbuddy',
  'step-code': 'step-code',
  devin: 'devin',
  antigravity: 'antigravity',
};

interface StatusRow {
  sourceKey: string;
  sourceAgent?: AgentId;
  sourcePath?: string;
  target: AgentId;
  targetId: string;
  targetPath: string;
  state: 'up-to-date' | 'refresh' | 'fresh' | 'diverged' | 'source-missing';
  sourceEvents?: number;
  recordedSourceEvents: number;
  targetExists: boolean;
  targetUnits: number;
  recordedTargetUnits: number;
  targetExtra?: number;
  updatedAt: string;
  description: string;
  hint: string;
}

function inferSourceFromRef(ref: ExternalRef): { sourceAgent?: AgentId; sourceId: string } {
  const colon = ref.sourceKey.indexOf(':');
  const prefix = colon >= 0 ? ref.sourceKey.slice(0, colon) : '';
  const sourceId = colon >= 0 ? ref.sourceKey.slice(colon + 1) : ref.sourceKey;
  const known = SESSION_AGENTS.includes(prefix as AgentId) ? (prefix as AgentId) : undefined;
  return {
    sourceAgent: ref.sourceAgent ?? known,
    sourceId,
  };
}

async function cmdStatus(values: CliValues): Promise<void> {
  const stateHome = typeof values.state === 'string' ? values.state : undefined;
  const registryFile = join(sessionportHome(stateHome), 'registry.json');
  const registry = loadRegistry(stateHome);
  const refs = [...registry.refs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const items: StatusRow[] = [];
  for (const ref of refs) {
    const { sourceAgent, sourceId } = inferSourceFromRef(ref);
    const targetCount = await countTarget(
      ref.target,
      {
        target: ref.target,
        targetId: ref.targetId,
        paths: ref.targetPath ? [ref.targetPath] : [],
        unit: ref.unit,
        units: ref.targetUnits,
        report: {},
      },
      { home: ref.targetHome, targetPath: ref.targetPath },
    ).catch(() => ({ exists: false, units: 0 }));

    const srcAdapter = sourceAgent ? await getAdapter(sourceAgent) : undefined;
    let sourceBundle: IrBundle | undefined;
    if (sourceAgent && srcAdapter?.read) {
      try {
        sourceBundle = await readTargetBundle(sourceAgent, sourceId, ref.sourcePath, ref.sourceHome);
      } catch {
        sourceBundle = undefined;
      }
    }

    if (sourceBundle === undefined) {
      const hint = targetCount.exists
        ? 'sessionport inspect "' + AGENT_SOURCE_PREFIX[ref.target] + ':' + (ref.targetPath || ref.targetId) + '"'
        : '源端与目标端均不可用';
      items.push({
        sourceKey: ref.sourceKey,
        ...(sourceAgent !== undefined ? { sourceAgent } : {}),
        ...(ref.sourcePath !== undefined ? { sourcePath: ref.sourcePath } : {}),
        target: ref.target,
        targetId: ref.targetId,
        targetPath: ref.targetPath,
        state: 'source-missing',
        recordedSourceEvents: ref.sourceEvents,
        targetExists: targetCount.exists,
        targetUnits: targetCount.units,
        recordedTargetUnits: ref.targetUnits,
        updatedAt: ref.updatedAt,
        description: '源会话无法读取（已移动、删除或未记录 sourcePath）',
        hint,
      });
      continue;
    }

    const decision = planSync({
      ref,
      source: {
        head: sourceBundle.root.head,
        headHash: eventFingerprint(sourceBundle.root.events.at(-1)),
        events: sourceBundle.root.events.length,
      },
      target: { exists: targetCount.exists, units: targetCount.units },
    });
    const sourceSpec = AGENT_SOURCE_PREFIX[sourceAgent!] + ':' + (ref.sourcePath || sourceId);
    let hint = '无需操作';
    if (decision.kind === 'refresh' || decision.kind === 'fresh') {
      hint = 'sessionport sync "' + sourceSpec + '" --to ' + ref.target;
    } else if (decision.kind === 'diverged') {
      hint =
        srcAdapter?.write && srcAdapter.supportsInPlaceRewrite !== false
          ? 'sessionport merge-back "' + sourceSpec + '" --from ' + ref.target + '  或  sessionport sync "' + sourceSpec + '" --to ' + ref.target + ' --fork'
          : 'sessionport sync "' + sourceSpec + '" --to ' + ref.target + ' --fork';
    }

    items.push({
      sourceKey: ref.sourceKey,
      ...(sourceAgent !== undefined ? { sourceAgent } : {}),
      ...(ref.sourcePath !== undefined ? { sourcePath: ref.sourcePath } : {}),
      target: ref.target,
      targetId: ref.targetId,
      targetPath: ref.targetPath,
      state: decision.kind,
      sourceEvents: sourceBundle.root.events.length,
      recordedSourceEvents: ref.sourceEvents,
      targetExists: targetCount.exists,
      targetUnits: targetCount.units,
      recordedTargetUnits: ref.targetUnits,
      ...(decision.kind === 'diverged' ? { targetExtra: decision.targetExtra } : {}),
      updatedAt: ref.updatedAt,
      description: describeDecision(decision),
      hint,
    });
  }

  if (values.json) {
    process.stdout.write(JSON.stringify({ registryFile, total: items.length, items }, null, 2) + '\n');
    return;
  }

  if (items.length === 0) {
    process.stdout.write('暂无已登记的同步记录（' + registryFile + '）。\n');
    return;
  }

  process.stdout.write('registry    ' + registryFile + '（共 ' + items.length + ' 条）\n\n');
  for (const item of items) {
    process.stdout.write(
      '[' + item.state + '] ' + item.sourceKey + ' -> ' + item.target + ':' + item.targetId +
        '  (' + formatListTime(item.updatedAt) + ')\n',
    );
    process.stdout.write(
      '  sourceEvents=' + (item.sourceEvents ?? '-') + ' (recorded ' + item.recordedSourceEvents + ')' +
        '  targetUnits=' + item.targetUnits + ' (recorded ' + item.recordedTargetUnits + ')' +
        '  ' + item.description + '\n',
    );
    process.stdout.write('  建议: ' + item.hint + '\n');
  }
}


/** agent 参数别名解析（大小写不敏感） */
const AGENT_ALIASES: Record<string, AgentId> = {
  'kimi-code': 'kimi-code',
  kimi: 'kimi-code',
  'claude-code': 'claude-code',
  claude: 'claude-code',
  'claude-desktop': 'claude-desktop',
  claudedesktop: 'claude-desktop',
  'claude_desktop': 'claude-desktop',
  'command-code': 'command-code',
  commandcode: 'command-code',
  cc: 'command-code',
  dsh: 'dsh',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor',
  qoder: 'qoder',
  'qoder-cn': 'qoder-cn',
  qodercn: 'qoder-cn',
  workbuddy: 'workbuddy',
  wb: 'workbuddy',
  'step-code': 'step-code',
  stepcode: 'step-code',
  step: 'step-code',
  devin: 'devin',
  'devin-cli': 'devin',
  'devin-desktop': 'devin',
  antigravity: 'antigravity',
  agy: 'antigravity',
};

function resolveAgentAlias(raw: string): AgentId | undefined {
  return AGENT_ALIASES[raw.trim().toLowerCase()];
}

function resolveListAgent(raw: string): AgentId {
  const agent = resolveAgentAlias(raw);
  if (agent === undefined) fail('未知 agent: ' + raw + '（可选 ' + SESSION_AGENTS.join(' / ') + '）');
  return agent;
}

function formatListTime(iso: string | undefined): string {
  if (iso === undefined) return '-';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '-';
  const date = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

/** sessionport import：复用目标 app 的官方导入（ZCode/Qoder/Codex 有，Cursor 没有） */
async function cmdOfficialImport(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const into = typeof values.into === 'string' ? values.into : '';
  if (!into) fail('import 需要 --into <zcode|qoder|qoder-cn|codex|cursor>');
  if (!['zcode', 'qoder', 'qoder-cn', 'codex', 'cursor'].includes(into)) {
    fail('未知目标: ' + into + '（可选 zcode / qoder / qoder-cn / codex / cursor）');
  }
  const source = positionals[0] ?? (typeof values.source === 'string' ? values.source : '');
  if (!source) fail('import 需要 <source>（例如 claude:<id> / claude-desktop:<id> / workbuddy:<id> / codex:<id> / cursor:<id>）');
  const bundle = await loadBundle(source);
  const home = typeof values.home === 'string' ? values.home : undefined;
  const target = into as OfficialTarget;
  const support = officialSupport(target);

  if (!support.supported) {
    if (values.json) {
      process.stdout.write(
        JSON.stringify(
          {
            target: support.target,
            appName: support.appName,
            supported: false,
            notes: support.notes,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stdout.write(support.target + ' 没有官方导入路径。官方建议：用 sessionport push --to cursor --confirm-real 直接写入 composer。\n');
      for (const note of support.notes) process.stdout.write('  · ' + note + '\n');
    }
    if (values.verify) process.exitCode = 2;
    return;
  }

  const result = await planOfficialImport({ target, bundle, home });
  let opened: boolean | undefined;
  if (values.open === true) {
    opened = openTargetApp(target);
    const openMsg = (opened ? 'open     ✅ 已打开 ' : 'open     ⚠️ 无法打开 ') + support.appName + '\n';
    if (values.json) {
      process.stderr.write(openMsg);
    } else {
      process.stdout.write(openMsg);
    }
  }

  let verifyResult: Awaited<ReturnType<typeof verifyOfficialImport>> | undefined;
  if (values.verify) {
    verifyResult = await verifyOfficialImport({ target, cwd: result.sourceCwd, title: result.sourceTitle, home });
    if (!verifyResult.ok) process.exitCode = 2;
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ...result,
          ...(opened !== undefined ? { opened } : {}),
          ...(verifyResult !== undefined ? { verify: verifyResult } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  process.stdout.write('official import: ' + support.appName + '（' + support.mechanism + '）\n');
  process.stdout.write('source   ' + result.sourceAgent + (result.sourceTitle ? '  ' + result.sourceTitle : '') + '\n');
  process.stdout.write('prepare  ✅ ' + result.prepared + '\n');
  process.stdout.write('steps    在 ' + support.appName + ' 里操作：\n');
  result.steps.forEach((step, index) => process.stdout.write('  ' + (index + 1) + '. ' + step + '\n'));
  process.stdout.write('notes\n');
  for (const note of support.notes) process.stdout.write('  · ' + note + '\n');

  if (verifyResult !== undefined) {
    process.stdout.write('\n验证官方导入结果…\n');
    for (const line of verifyResult.lines) process.stdout.write(line + '\n');
    process.stdout.write(verifyResult.ok ? 'VERIFY: PASS（目标 app 存储里已找到）\n' : 'VERIFY: 未找到（可能还没在 app 里点导入）\n');
  }
}
async function cmdDoctor(values: CliValues): Promise<void> {
  const agentFilter = typeof values.agent === 'string' ? resolveListAgent(values.agent) : undefined;
  const report = runDoctor({
    ...(agentFilter !== undefined ? { agents: [agentFilter] } : {}),
    sessionportVersion: readCliVersion(),
  });
  if (values.json === true) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  if (values.report === true) {
    process.stdout.write('<!-- 请先检查确认未附带会话正文后，再粘贴到 GitHub Issue -->\n');
    process.stdout.write(formatDoctorMarkdownReport(report) + '\n');
    return;
  }
  process.stdout.write(
    'Sessionport ' + (report.sessionportVersion ?? 'dev') +
      '  ·  Node ' + report.nodeVersion +
      '  ·  ' + report.platform + '/' + report.arch + '\n\n',
  );
  const statusText: Record<string, string> = {
    match: 'match',
    newer: 'newer (unverified)',
    older: 'older',
    unknown: 'unknown',
    'not-installed': 'not-installed',
  };
  process.stdout.write(
    'Agent'.padEnd(15) +
      'Data Dir'.padEnd(10) +
      'Installed'.padEnd(18) +
      'Verified'.padEnd(26) +
      'Status\n',
  );
  process.stdout.write('-'.repeat(85) + '\n');
  for (const entry of report.entries) {
    process.stdout.write(
      entry.agent.padEnd(15) +
        (entry.dataDirExists ? 'present' : 'missing').padEnd(10) +
        (entry.installedVersion ?? '-').padEnd(18) +
        entry.verifiedLabel.padEnd(26) +
        (statusText[entry.status] ?? entry.status) +
        '\n',
    );
  }
  if (report.warnings.length > 0) {
    process.stdout.write('\n漂移告警:\n');
    for (const warning of report.warnings) {
      process.stdout.write('  ! ' + warning + '\n');
    }
  }
  process.stdout.write('\n提示: 提交 bug 时可运行 `sessionport doctor --report` 生成脱敏环境诊断块。\n');
}

async function cmdList(values: CliValues): Promise<void> {
  const agentFilter = typeof values.agent === 'string' ? resolveListAgent(values.agent) : undefined;
  const limit = parseIntOption(values.limit, '--limit', { min: 0, hint: '0 表示不截断' });
  const home = typeof values.home === 'string' ? values.home : undefined;
  if (home !== undefined && agentFilter === undefined) {
    fail('--home 需要配合 --agent 使用（各 agent 的数据根目录规则不同）');
  }
  const homes = home !== undefined && agentFilter !== undefined ? ({ [agentFilter]: home } as Partial<Record<AgentId, string>>) : undefined;
  const result = await listAllSessions({ agents: agentFilter === undefined ? undefined : [agentFilter], homes, limit });
  for (const warning of result.warnings) process.stderr.write('warning: ' + warning + '\n');
  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (result.sessions.length === 0) {
    process.stdout.write('没有找到会话' + (agentFilter === undefined ? '' : '（' + agentFilter + '）') + '\n');
    return;
  }
  for (const session of result.sessions) {
    const title = (session.title ?? '(无标题)').replace(/\s+/gu, ' ').trim();
    process.stdout.write(
      session.agent.padEnd(13) + '  ' + formatListTime(session.updatedAt).padEnd(16) + '  ' + title + '  ' + session.sessionId + '\n',
    );
  }
  process.stdout.write('\n共 ' + result.sessions.length + ' 个会话' + (agentFilter === undefined ? '' : '（' + agentFilter + '）') + '\n');
}

async function cmdVerify(values: CliValues): Promise<void> {
  const rawAgent = typeof values.agent === 'string' ? values.agent.trim() : '';
  if (!rawAgent) fail('verify 需要 --agent（可选 ' + SESSION_AGENTS.join(' / ') + '）');
  const agent = resolveListAgent(rawAgent);
  const opts = commonTargetOptions(values);

  let result: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }> };
  switch (agent) {
    case 'claude-code': {
      const mod = await import('@sessionport/adapter-claude-code');
      const cwd = opts.cwd;
      const id = opts.id;
      if (typeof cwd !== 'string' || typeof id !== 'string') fail('claude-code 校验需要 --cwd 和 --id');
      const report = await mod.verifyClaudeSession({ configDir: opts.home as string | undefined, cwd, sessionId: id });
      result = { ok: report.ok, checks: report.checks };
      process.stdout.write('file: ' + report.filePath + '\nrows: ' + report.rows + '\n');
      break;
    }
    case 'claude-desktop': {
      const mod = await import('@sessionport/adapter-claude-code');
      const target = typeof values.file === 'string' ? values.file : typeof opts.id === 'string' ? opts.id : '';
      if (!target) fail('claude-desktop 校验需要 --file 或 --id');
      const report = await mod.verifyClaudeDesktopSession(target, {
        home: opts.home as string | undefined,
        cwd: typeof opts.cwd === 'string' ? opts.cwd : undefined,
      });
      result = { ok: report.ok, checks: report.checks };
      process.stdout.write('file: ' + report.filePath + '\nrows: ' + report.rows + '\n');
      break;
    }
    case 'kimi-code': {
      const mod = await import('@sessionport/adapter-kimi-code');
      const target = typeof values.file === 'string' ? values.file : typeof opts.id === 'string' ? opts.id : '';
      if (!target) fail('kimi-code 校验需要 --file <目录|state.json> 或 --id <session_…>');
      const report = await mod.verifyKimiSession(target, { home: opts.home as string | undefined });
      result = { ok: report.ok, checks: report.checks };
      process.stdout.write('dir: ' + report.sessionDir + '\nwireLines: ' + report.wireLines + '\n');
      break;
    }
    case 'command-code': {
      const mod = await import('@sessionport/adapter-command-code');
      const file = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!file) fail('command-code 校验需要 --file 或 --id');
      const report = await mod.verifyCommandCodeSession({ filePath: file });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'opencode': {
      const mod = await import('@sessionport/adapter-opencode');
      const file = typeof values.file === 'string' ? values.file : undefined;
      const id = typeof opts.id === 'string' ? opts.id : undefined;
      if (!file && !id) fail('opencode 校验需要 --file <导出 JSON> 或 --id <ses_…>');
      const opencodeHome = typeof values.home === 'string' ? values.home : undefined;
      const report = await mod.verifyOpencodeSession({
        filePath: file,
        sessionId: id,
        ...(opencodeHome !== undefined ? { home: opencodeHome } : {}),
      });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'codex': {
      const mod = await import('@sessionport/adapter-codex');
      const file = typeof values.file === 'string' ? values.file : typeof opts.id === 'string' ? opts.id : undefined;
      if (!file) fail('codex 校验需要 --file <rollout> 或 --id');
      const report = await mod.verifyCodexSession({ filePath: file, home: opts.home as string | undefined });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'cursor': {
      const mod = await import('@sessionport/adapter-cursor');
      const id = typeof opts.id === 'string' ? opts.id : '';
      if (!id) fail('cursor 校验需要 --id <composerId>');
      const report = await mod.verifyCursorSession({ home: opts.home as string | undefined, sessionId: id });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'qoder':
    case 'qoder-cn': {
      const mod = await import('@sessionport/adapter-qoder');
      const file = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!file) fail(agent + ' 校验需要 --file 或 --id');
      const report = await mod.verifyQoderSession(file, {
        variant: agent,
        home: opts.home as string | undefined,
        userDataDir: opts.userDataDir as string | undefined,
      });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'workbuddy': {
      const mod = await import('@sessionport/adapter-workbuddy');
      const file = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!file) fail('workbuddy 校验需要 --file 或 --id');
      const report = await mod.verifyWorkBuddySession(file, { home: opts.home as string | undefined });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'antigravity': {
      const mod = await import('@sessionport/adapter-antigravity');
      const file = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!file) fail('antigravity 校验需要 --file 或 --id');
      const report = await mod.verifyAntigravitySession(file, { home: opts.home as string | undefined });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'step-code': {
      const mod = await import('@sessionport/adapter-step-code');
      const file = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!file) fail('step-code 校验需要 --file 或 --id');
      const report = await mod.verifyStepCodeSession({ filePath: file, home: opts.home as string | undefined });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'devin': {
      const mod = await import('@sessionport/adapter-devin');
      const target = typeof values.file === 'string' ? values.file : String(opts.id ?? '');
      if (!target) fail('devin 校验需要 --file <sessions.db#id> 或 --id <sessionId>');
      const report = await mod.verifyDevinSession(target, {
        home: opts.home as string | undefined,
        expectedCwd: typeof opts.cwd === 'string' ? opts.cwd : undefined,
        expectedTitle: typeof opts.title === 'string' ? opts.title : undefined,
      });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    case 'dsh': {
      const mod = await import('@sessionport/adapter-dsh');
      const id = opts.id;
      if (typeof id !== 'string') fail('dsh 校验需要 --id');
      const report = await mod.verifyDshSession({ home: opts.home as string | undefined, sessionId: id });
      result = { ok: report.ok, checks: report.checks };
      break;
    }
    default: {
      const _exhaustive: never = agent;
      fail('未知 agent: ' + String(_exhaustive) + '（可选 ' + SESSION_AGENTS.join(' / ') + '）');
    }
  }

  for (const check of result.checks) {
    process.stdout.write('  ' + (check.ok ? 'PASS' : 'FAIL') + '  ' + check.name + (check.detail ? '  (' + check.detail + ')' : '') + '\n');
  }
  process.stdout.write(result.ok ? '结构化校验通过\n' : '结构化校验失败\n');

  if (values.resume) {
    switch (agent) {
      case 'claude-code': {
        const mod = await import('@sessionport/adapter-claude-code');
        process.stdout.write('\n无头 resume 冒烟测试…\n');
        const smoke = await mod.resumeSmoke({
          configDir: opts.home as string | undefined,
          cwd: String(opts.cwd),
          sessionId: String(opts.id),
        });
        process.stdout.write('command: ' + smoke.command + '\n');
        process.stdout.write(smoke.ok ? 'RESUME SMOKE: PASS\n' : 'RESUME SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'opencode': {
        const mod = await import('@sessionport/adapter-opencode');
        const id = typeof opts.id === 'string' ? opts.id : undefined;
        if (!id) fail('opencode resume 冒烟需要 --id <ses_…>');
        const opencodeHome = typeof values.home === 'string' ? values.home : undefined;
        process.stdout.write('\n无头 resume 冒烟测试…\n');
        const smoke = await mod.resumeSmokeOpencode({
          sessionId: id,
          cwd: typeof opts.cwd === 'string' ? opts.cwd : undefined,
          model: typeof opts.model === 'string' ? opts.model : undefined,
          ...(opencodeHome !== undefined ? { home: opencodeHome } : {}),
        });
        process.stdout.write('command: ' + smoke.command + '\n');
        process.stdout.write('exit=' + String(smoke.exitCode) + ' timedOut=' + String(smoke.timedOut) + '\n');
        if (smoke.stdout) process.stdout.write('stdout: ' + String(smoke.stdout).slice(-1200) + '\n');
        if (smoke.stderr) process.stdout.write('stderr: ' + String(smoke.stderr).slice(-1200) + '\n');
        process.stdout.write(smoke.ok ? 'RESUME SMOKE: PASS\n' : 'RESUME SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'codex': {
        const mod = await import('@sessionport/adapter-codex');
        const file = typeof values.file === 'string' ? values.file : undefined;
        if (!file) fail('codex resume 冒烟需要 --file <rollout>');
        const home = typeof opts.home === 'string' ? opts.home : (mod.inferCodexHome(file) ?? process.env.CODEX_HOME ?? '');
        if (!home) fail('codex resume 冒烟需要 --home <CODEX_HOME>');
        const sessionId = mod.sessionIdFromRolloutPath(file) ?? basename(file).replace(/\.jsonl$/, '');
        // resume 用进程 cwd，不用 rollout 里的 cwd；默认跟着会话走
        let smokeCwd = typeof opts.cwd === 'string' ? opts.cwd : undefined;
        if (smokeCwd === undefined) {
          try {
            const headerLine = readFileHead(file, 16384).split('\n', 1)[0] ?? '';
            const header = JSON.parse(headerLine) as { payload?: { cwd?: string } };
            smokeCwd = header.payload?.cwd;
          } catch {
            smokeCwd = undefined;
          }
        }
        process.stdout.write('\n无头 resume 冒烟测试…\n');
        const smoke = await mod.resumeSmokeCodex({ home, sessionId, cwd: smokeCwd });
        process.stdout.write('command: ' + smoke.command + '\n');
        if (smoke.stdout) process.stdout.write('stdout: ' + String(smoke.stdout).slice(-1200) + '\n');
        if (smoke.stderr) process.stdout.write('stderr: ' + String(smoke.stderr).slice(-1200) + '\n');
        process.stdout.write(smoke.ok ? 'RESUME SMOKE: PASS\n' : 'RESUME SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'command-code': {
        const mod = await import('@sessionport/adapter-command-code');
        if (typeof mod.resumeSmokeCommandCode !== 'function') fail('该 adapter 还没有提供 resumeSmokeCommandCode');
        process.stdout.write('\n无头 resume 冒烟测试…\n');
        const smoke = await mod.resumeSmokeCommandCode({ filePath: typeof values.file === 'string' ? values.file : undefined });
        process.stdout.write('command: ' + smoke.command + '\n');
        if (smoke.stdout) process.stdout.write('stdout: ' + String(smoke.stdout).slice(-1200) + '\n');
        if (smoke.stderr) process.stdout.write('stderr: ' + String(smoke.stderr).slice(-1200) + '\n');
        process.stdout.write(smoke.ok ? 'RESUME SMOKE: PASS\n' : 'RESUME SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'kimi-code': {
        const mod = await import('@sessionport/adapter-kimi-code');
        const target = typeof values.file === 'string' ? values.file : typeof opts.id === 'string' ? opts.id : '';
        if (!target) fail('kimi-code --resume 冒烟需要 --file 或 --id');
        const homeOpt = typeof opts.home === 'string' ? opts.home : undefined;
        const bundle = await mod.readKimiBundle(target, { home: homeOpt });
        const sid = bundle.root.source.nativeSessionId ?? String(opts.id ?? '');
        const cwd = (typeof opts.cwd === 'string' ? opts.cwd : bundle.root.meta.cwd) ?? process.cwd();
        const inferredHome = homeOpt ?? mod.inferKimiHomeFromPath(bundle.root.source.nativePath ?? target);
        process.stdout.write('\nKimi CLI 离线冒烟测试（session list / fork / export）…\n');
        const smoke = await mod.kimiCliSmoke(sid, cwd, { home: inferredHome });
        for (const c of smoke.checks) {
          process.stdout.write('  ' + (c.ok ? 'PASS' : 'FAIL') + '  ' + c.name + (c.detail ? '  (' + c.detail + ')' : '') + '\n');
        }
        process.stdout.write(smoke.ok ? 'KIMI SMOKE: PASS\n' : 'KIMI SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'step-code': {
        const mod = await import('@sessionport/adapter-step-code');
        const file = typeof values.file === 'string' ? values.file : undefined;
        if (!file) fail('step-code --resume 冒烟需要 --file <jsonl>');
        process.stdout.write('\nStep Code 原生 --export 加载验收…\n');
        const smoke = await mod.exportSmokeStepCode({ filePath: file });
        process.stdout.write('command: ' + smoke.command + '\n');
        if (smoke.stdout) process.stdout.write('stdout: ' + String(smoke.stdout).slice(-1200) + '\n');
        if (smoke.stderr) process.stdout.write('stderr: ' + String(smoke.stderr).slice(-1200) + '\n');
        process.stdout.write(smoke.ok ? 'EXPORT SMOKE: PASS\n' : 'EXPORT SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'devin': {
        const mod = await import('@sessionport/adapter-devin');
        const rawRef = typeof values.file === 'string' ? values.file : typeof opts.id === 'string' ? opts.id : '';
        if (!rawRef) fail('devin --resume 冒烟需要 --id <sessionId> 或 --file <sessions.db#id>');
        const parsedRef = mod.parseDevinInput(rawRef, opts.home as string | undefined);
        let smokeCwd = typeof opts.cwd === 'string' ? opts.cwd : undefined;
        if (smokeCwd === undefined) {
          try {
            const bundle = await mod.readDevinSession(rawRef, { home: opts.home as string | undefined });
            smokeCwd = bundle.root.meta.cwd;
          } catch {
            smokeCwd = undefined;
          }
        }
        process.stdout.write('\nDevin ACP session/load 冒烟验收…\n');
        const smoke = await mod.verifyDevinAcpSmoke(parsedRef.sessionId, {
          cwd: smokeCwd ?? process.cwd(),
          home: parsedRef.dbPath,
        });
        process.stdout.write('command: ' + smoke.command + '\n');
        process.stdout.write('listed=' + String(smoke.listed) + ' loaded=' + String(smoke.loaded) + ' updates=' + smoke.updates.length + '\n');
        if (smoke.error) process.stdout.write('error: ' + smoke.error + '\n');
        process.stdout.write(smoke.ok ? 'ACP SMOKE: PASS\n' : 'ACP SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      case 'dsh': {
        const mod = await import('@sessionport/adapter-dsh');
        process.stdout.write('\nDSH headless resume 冒烟测试…\n');
        const home = mod.dshHome(typeof opts.home === 'string' ? opts.home : undefined);
        // 会话记录在源 cwd 下；headless CLI 会校验 cwd，必须跟着会话走
        let sessionCwd = typeof opts.cwd === 'string' ? opts.cwd : undefined;
        if (sessionCwd === undefined) {
          try {
            const bundle = await mod.readDshSession(String(opts.id), { home });
            sessionCwd = bundle.root.meta.cwd;
          } catch {
            sessionCwd = undefined;
          }
        }
        const smoke = await mod.resumeSmokeDsh({ home, sessionId: String(opts.id), cwd: sessionCwd });
        process.stdout.write('command: ' + smoke.command + '\n');
        process.stdout.write('loaded=' + String((smoke as { loaded?: boolean }).loaded) +
          ' turnStarted=' + String((smoke as { turnStarted?: boolean }).turnStarted) +
          ' missingCredential=' + String((smoke as { missingCredential?: boolean }).missingCredential) + '\n');
        if (smoke.stdout) process.stdout.write('stdout: ' + String(smoke.stdout).slice(-1500) + '\n');
        if (smoke.stderr) process.stdout.write('stderr: ' + String(smoke.stderr).slice(-1500) + '\n');
        process.stdout.write(smoke.ok ? 'RESUME SMOKE: PASS\n' : 'RESUME SMOKE: FAIL\n');
        if (!smoke.ok) process.exit(2);
        break;
      }
      default: {
        fail(
          agent +
            ' 不支持 --resume 冒烟测试（支持: claude-code / command-code / codex / opencode / dsh / kimi-code / step-code / devin）',
        );
      }
    }
  }
  if (!result.ok) process.exit(2);
}

function normalizeFilterPath(raw: string): string {
  const slash = raw.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  return /^[A-Za-z]:/u.test(slash) || raw.includes('\\') ? slash.toLowerCase() : slash;
}

function matchesCwdPrefix(sessionCwd: string | undefined, filterCwd: string): boolean {
  if (!sessionCwd) return false;
  const hay = normalizeFilterPath(sessionCwd);
  const needle = normalizeFilterPath(filterCwd);
  if (needle.length === 0) return true;
  if (needle === '/') return hay.startsWith('/');
  return hay === needle || hay.startsWith(needle + '/');
}

function hasPrefixSpec(raw: string): boolean {
  for (const [prefix] of prefixTable()) {
    if (raw.startsWith(prefix + ':')) return true;
  }
  return false;
}

function isBatchImportSource(raw: string): boolean {
  if (hasPrefixSpec(raw) || !existsSync(raw)) return false;
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(raw);
  } catch {
    return false;
  }
  if (st.isFile()) {
    if (raw.toLowerCase().endsWith('.zip')) return true;
    try {
      const head = Buffer.from(readFileHead(raw, 32), 'utf8');
      return isZipBuffer(head);
    } catch {
      return false;
    }
  }
  if (st.isDirectory()) {
    if (
      existsSync(join(raw, 'state.json')) ||
      existsSync(join(raw, 'agents')) ||
      existsSync(join(raw, 'session.v4.jsonl.zstd')) ||
      existsSync(join(raw, '.system_generated')) ||
      existsSync(join(raw, 'transcript_full.jsonl')) ||
      existsSync(join(raw, 'agent', 'sessions')) ||
      existsSync(join(raw, 'web-workspaces.json')) ||
      (existsSync(join(raw, 'sessions')) && raw.includes('.stepcode'))
    ) {
      return false;
    }
    if (existsSync(join(raw, 'manifest.json'))) {
      try {
        const parsed = JSON.parse(readFileSync(join(raw, 'manifest.json'), 'utf8')) as { format?: unknown };
        if (parsed.format === ARCHIVE_FORMAT) return true;
      } catch {
        // ignore invalid manifest
      }
    }
    const checkDirHasIr = (dir: string): boolean => {
      if (!existsSync(dir)) return false;
      try {
        return readdirSync(dir).some((name) => name.endsWith('.ir.json'));
      } catch {
        return false;
      }
    };
    return checkDirHasIr(raw) || checkDirHasIr(join(raw, 'sessions'));
  }
  return false;
}

function loadBatchImportDirectory(dirPath: string): { manifest: ArchiveManifest; bundles: ParsedArchiveBundle[] } {
  const absDir = resolve(dirPath);
  const manifestFile = join(absDir, 'manifest.json');
  const parseBundleFile = (absFile: string, relLabel: string): IrBundle => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(absFile, 'utf8'));
    } catch (err) {
      throw new Error('无法解析 IR 文件（' + relLabel + '）: ' + (err as Error).message);
    }
    const errors = validateIrBundle(parsed);
    if (errors.length > 0) {
      throw new Error('IR 校验失败（' + relLabel + '）: ' + errors.slice(0, 3).join('; '));
    }
    return parsed as IrBundle;
  };

  if (existsSync(manifestFile)) {
    const raw = JSON.parse(readFileSync(manifestFile, 'utf8')) as Partial<ArchiveManifest>;
    if (raw.format !== ARCHIVE_FORMAT || raw.archiveVersion !== ARCHIVE_VERSION || !Array.isArray(raw.sessions)) {
      throw new Error('目录中的 manifest.json 不是合法的 Sessionport 批量归档');
    }
    const bundles: ParsedArchiveBundle[] = [];
    for (const item of raw.sessions) {
      if (!item || typeof item.path !== 'string') throw new Error('manifest.json 包含无效条目');
      const resolvedFile = resolve(absDir, item.path);
      if (resolvedFile !== absDir && !resolvedFile.startsWith(absDir + '/') && !resolvedFile.startsWith(absDir + '\\')) {
        throw new Error('检测到越界归档路径: ' + item.path);
      }
      if (!existsSync(resolvedFile)) throw new Error('归档缺少文件: ' + item.path);
      const bundle = parseBundleFile(resolvedFile, item.path);
      bundles.push({ entry: item, bundle });
    }
    return { manifest: raw as ArchiveManifest, bundles };
  }

  const candidatePaths: Array<{ rel: string; abs: string }> = [];
  const collectDir = (dir: string, prefix: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.ir.json') || name.startsWith('._')) continue;
      candidatePaths.push({ rel: prefix ? prefix + '/' + name : name, abs: join(dir, name) });
    }
  };
  collectDir(absDir, '');
  collectDir(join(absDir, 'sessions'), 'sessions');
  if (candidatePaths.length === 0) {
    throw new Error('目录中没有可识别的 *.ir.json 会话文件: ' + absDir);
  }
  const bundles: ParsedArchiveBundle[] = candidatePaths.map(({ rel, abs }) => {
    const bundle = parseBundleFile(abs, rel);
    return {
      entry: {
        id: rel,
        path: rel,
        sourceAgent: bundle.root.source.agent,
        sessionId: bundle.root.source.nativeSessionId ?? bundle.root.id,
        ...(bundle.root.meta.title !== undefined ? { title: bundle.root.meta.title } : {}),
        ...(bundle.root.meta.cwd !== undefined ? { cwd: bundle.root.meta.cwd } : {}),
        events: bundle.root.events.length,
        totalEvents: bundleEventCount(bundle),
        children: bundle.children.length,
      },
      bundle,
    };
  });
  return {
    manifest: {
      format: ARCHIVE_FORMAT,
      archiveVersion: ARCHIVE_VERSION,
      createdAt: new Date().toISOString(),
      exportedCount: bundles.length,
      sessions: bundles.map((b) => b.entry),
    },
    bundles,
  };
}

function loadBatchImportSource(source: string): { manifest: ArchiveManifest; bundles: ParsedArchiveBundle[] } {
  const abs = resolve(source);
  const st = statSync(abs);
  if (st.isDirectory()) return loadBatchImportDirectory(abs);
  return parseSessionArchive(readFileSync(abs));
}

async function cmdBatchExport(positionals: string[], values: CliValues): Promise<void> {
  const outRaw = typeof values.out === 'string' ? values.out.trim() : '';
  if (!outRaw) fail('批量导出需要 --out <backup.zip|目录>');

  const bundles: IrBundle[] = [];
  const warnings: ArchiveWarning[] = [];

  if (positionals.length > 0) {
    for (const spec of positionals) {
      try {
        bundles.push(await loadBundle(spec));
      } catch (err) {
        warnings.push({ reason: spec + ': ' + (err as Error).message });
      }
    }
  } else {
    const agentFilter = typeof values.agent === 'string' ? resolveListAgent(values.agent) : undefined;
    const home = typeof values.home === 'string' ? values.home : undefined;
    if (home !== undefined && agentFilter === undefined) {
      fail('--home 需要配合 --agent 使用（各 agent 的数据根目录规则不同）');
    }
    const limit = parseIntOption(values.limit, '--limit', { min: 0, hint: '0 表示不截断' }) ?? 0;
    const homes = home !== undefined && agentFilter !== undefined ? ({ [agentFilter]: home } as Partial<Record<AgentId, string>>) : undefined;
    const listRes = await listAllSessions({
      agents: agentFilter === undefined ? undefined : [agentFilter],
      homes,
      limit,
    });
    for (const w of listRes.warnings) warnings.push({ reason: w });

    const cwdFilter = typeof values.cwd === 'string' && values.cwd.trim().length > 0 ? values.cwd.trim() : undefined;
    const targets = listRes.sessions.filter(
      (s) => !s.parentSessionId && (cwdFilter === undefined || matchesCwdPrefix(s.cwd, cwdFilter)),
    );
    for (const row of targets) {
      const srcAdapter = await getAdapter(row.agent);
      if (!srcAdapter?.read) {
        warnings.push({
          agent: row.agent,
          sessionId: row.sessionId,
          ...(row.title !== undefined ? { title: row.title } : {}),
          reason: row.agent + ' 暂不支持读取，已跳过',
        });
        continue;
      }
      try {
        const bundle = await readTargetBundle(row.agent, row.sessionId, row.nativePath, home);
        bundles.push(bundle);
      } catch (err) {
        warnings.push({
          agent: row.agent,
          sessionId: row.sessionId,
          ...(row.title !== undefined ? { title: row.title } : {}),
          ...(row.nativePath !== undefined ? { nativePath: row.nativePath } : {}),
          reason: (err as Error).message,
        });
      }
    }
  }

  if (bundles.length === 0) {
    fail('没有可批量导出的会话' + (warnings.length > 0 ? '（' + warnings.map((w) => w.reason).slice(0, 3).join('; ') + '）' : ''));
  }

  const outAbs = resolve(outRaw);
  const { buffer, manifest, files } = buildSessionArchive(bundles, { warnings });
  const isZipOut = outAbs.toLowerCase().endsWith('.zip');
  if (isZipOut) {
    writeFileAtomic(outAbs, buffer);
  } else {
    mkdirSync(outAbs, { recursive: true });
    writeFileAtomic(join(outAbs, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    for (const file of files) {
      writeFileAtomic(join(outAbs, file.path), file.json);
    }
  }

  if (values.json === true) {
    process.stdout.write(
      JSON.stringify(
        {
          outPath: outAbs,
          format: isZipOut ? 'zip' : 'dir',
          exportedCount: manifest.exportedCount,
          failedCount: warnings.length,
          warnings,
          sessions: manifest.sessions,
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  process.stdout.write(
    '已批量导出 ' + manifest.exportedCount + ' 个会话到 ' + outAbs + (isZipOut ? '（.zip 归档）' : '（目录）') + '\n',
  );
  if (warnings.length > 0) {
    process.stderr.write('警告（' + warnings.length + ' 条跳过/失败）:\n');
    for (const w of warnings) process.stderr.write('  ! ' + (w.agent ? w.agent + ':' : '') + (w.sessionId ?? '') + ' ' + w.reason + '\n');
  }
}

async function cmdBatchImport(source: string, values: CliValues, _commandName: 'push' | 'sync'): Promise<void> {
  const rawTo = typeof values.to === 'string' ? values.to : '';
  if (!rawTo) fail('批量导入需要 --to <agent>（' + WRITE_TARGETS.join(' / ') + '）');
  const to = resolveAgentAlias(rawTo) ?? rawTo;
  const adapter = await getAdapter(to);
  if (!adapter?.write) fail('不支持的目标 agent: ' + rawTo);
  const target = to as AgentId;

  const rawDiverged = typeof values['on-diverged'] === 'string' ? values['on-diverged'].trim().toLowerCase() : undefined;
  let divergedPolicy: 'skip' | 'fork' | 'force';
  if (rawDiverged !== undefined) {
    if (rawDiverged === 'skip' || rawDiverged === 'auto') divergedPolicy = 'skip';
    else if (rawDiverged === 'fork' || rawDiverged === 'force') divergedPolicy = rawDiverged;
    else fail('未知 --on-diverged 策略: ' + rawDiverged + '（可选 skip / fork / force）');
  } else if (values.fork === true) {
    divergedPolicy = 'fork';
  } else if (values.force === true) {
    divergedPolicy = 'force';
  } else {
    divergedPolicy = 'skip';
  }

  const versionDrift = checkTargetVersionDrift(target, values);
  const loaded = loadBatchImportSource(source);
  if (loaded.bundles.length === 0) fail('归档内没有任何会话可导入');

  const remap = extractCwdRemap(values);
  const optsBase = commonTargetOptions(values);
  const stateHome = typeof values.state === 'string' ? values.state : undefined;
  const targetHome = typeof optsBase.home === 'string' ? optsBase.home : undefined;
  const dryRun = Boolean(values['dry-run']);
  const registry = loadRegistry(stateHome);

  const batchHandle: BatchBackupHandle | undefined = dryRun
    ? undefined
    : beginBatchBackup({
        stateHome,
        target,
        targetHome,
        includeRegistry: true,
        explicitRegistryDeltas: true,
        caveats: buildBackupCaveats(target, optsBase),
        archivePath: resolve(source),
      });

  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  let anyDiskWritten = false;
  const results: Array<{
    entryId: string;
    sourceAgent: AgentId;
    sourceSessionId: string;
    title?: string;
    originalCwd?: string;
    remappedCwd?: string;
    status: 'written' | 'dry-run' | 'skipped-up-to-date' | 'skipped-diverged' | 'failed';
    decision: string;
    targetId?: string;
    paths?: string[];
    error?: string;
  }> = [];

  for (const { entry, bundle: rawBundle } of loaded.bundles) {
    const applied = remap ? applyCwdRemapToBundle(rawBundle, remap) : undefined;
    const effectiveBundle = applied ? applied.bundle : rawBundle;
    const itemOpts: Record<string, unknown> = { ...optsBase, stateHome };
    if (applied) {
      if (applied.remappedCwd !== undefined) itemOpts.cwd = applied.remappedCwd;
      else delete itemOpts.cwd;
    } else if (typeof itemOpts.cwd !== 'string' && effectiveBundle.root.meta.cwd !== undefined) {
      itemOpts.cwd = effectiveBundle.root.meta.cwd;
    }
    const remappedCwd = typeof itemOpts.cwd === 'string' ? itemOpts.cwd : effectiveBundle.root.meta.cwd;

    const sourceKey = sourceKeyOf(effectiveBundle.root.source, effectiveBundle.root.id);
    const extRef = findRef(registry, sourceKey, target);
    if (extRef !== undefined) itemOpts.targetPath = extRef.targetPath;
    let writtenTargetId: string | undefined;

    try {
      const targetIdInput = extRef?.targetId ?? (typeof itemOpts.id === 'string' ? itemOpts.id : undefined);
      const preview = await writeTarget(target, effectiveBundle, itemOpts, targetIdInput, true);
      const current = await countTarget(target, preview, itemOpts);
      const sourceHeadHash = eventFingerprint(effectiveBundle.root.events.at(-1));
      const decision: SyncDecision = planSync({
        ref: extRef,
        source: { head: effectiveBundle.root.head, headHash: sourceHeadHash, events: effectiveBundle.root.events.length },
        target: { exists: current.exists, units: current.units },
      });

      if (decision.kind === 'up-to-date') {
        skipped += 1;
        results.push({
          entryId: entry.id,
          sourceAgent: entry.sourceAgent,
          sourceSessionId: entry.sessionId,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          ...(entry.cwd !== undefined ? { originalCwd: entry.cwd } : {}),
          ...(remappedCwd !== undefined ? { remappedCwd } : {}),
          status: 'skipped-up-to-date',
          decision: decision.kind,
          ...(extRef?.targetId !== undefined ? { targetId: extRef.targetId } : {}),
        });
        continue;
      }

      const diverged = decision.kind === 'diverged';
      if (diverged && divergedPolicy === 'skip') {
        skipped += 1;
        results.push({
          entryId: entry.id,
          sourceAgent: entry.sourceAgent,
          sourceSessionId: entry.sessionId,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          ...(entry.cwd !== undefined ? { originalCwd: entry.cwd } : {}),
          ...(remappedCwd !== undefined ? { remappedCwd } : {}),
          status: 'skipped-diverged',
          decision: decision.kind,
          ...(extRef?.targetId !== undefined ? { targetId: extRef.targetId } : {}),
        });
        continue;
      }

      if (dryRun) {
        succeeded += 1;
        results.push({
          entryId: entry.id,
          sourceAgent: entry.sourceAgent,
          sourceSessionId: entry.sessionId,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          ...(entry.cwd !== undefined ? { originalCwd: entry.cwd } : {}),
          ...(remappedCwd !== undefined ? { remappedCwd } : {}),
          status: 'dry-run',
          decision: decision.kind,
          targetId: preview.targetId,
          paths: preview.paths,
        });
        continue;
      }

      const useFork = diverged && divergedPolicy === 'fork';
      const lockedId = useFork ? undefined : targetIdInput;
      const lockedOpts: Record<string, unknown> = { ...itemOpts };
      if (useFork) {
        delete lockedOpts.targetPath;
        delete lockedOpts.id;
      }
      const lockedPreview = useFork
        ? await writeTarget(target, effectiveBundle, lockedOpts, undefined, true)
        : preview;
      const finalId = useFork ? lockedPreview.targetId : (lockedId ?? lockedPreview.targetId);
      lockedOpts.id = finalId;
      lockedOpts.dryRun = false;
      if ((target === 'codex' || target === 'step-code') && typeof lockedOpts.targetPath !== 'string' && lockedPreview.paths[0]) {
        lockedOpts.targetPath = lockedPreview.paths[0];
      }
      if (target === 'cursor') {
        lockedOpts.confirmReal = Boolean(values['confirm-real']);
        if (!useFork && extRef !== undefined) lockedOpts.allowOverwrite = true;
        if (lockedOpts.backupDir === undefined) lockedOpts.backupDir = batchHandle!.cursorBackupDir;
      }
      if ((target === 'qoder' || target === 'qoder-cn' || target === 'devin') && !useFork && extRef !== undefined) {
        lockedOpts.overwrite = true;
      }

      const plannedPaths =
        target === 'cursor' || target === 'opencode' || target === 'devin' ? [] : collectOutcomePaths(lockedPreview);
      batchHandle!.snapshotPaths(plannedPaths);

      const outcome = await adapter.write(effectiveBundle, lockedOpts);
      anyDiskWritten = true;
      writtenTargetId = outcome.targetId;
      const writtenPath = outcome.paths[0] ? resolve(outcome.paths[0]) : '';
      let targetIrEvents: number | undefined;
      let targetIrHead: string | null | undefined;
      let targetIrHeadHash: string | null | undefined;
      let targetIrWindowHashes: string[] | undefined;
      if (target !== 'antigravity' || outcome.report.delivery === 'api') {
        try {
          const readBack = await readTargetBundle(target, outcome.targetId, writtenPath, targetHome);
          targetIrEvents = readBack.root.events.length;
          targetIrHead = readBack.root.head;
          targetIrHeadHash = eventFingerprint(readBack.root.events.at(-1));
          targetIrWindowHashes = tailEventFingerprints(readBack.root.events);
        } catch {
          // ignore
        }
      }

      const cursorInfo: CursorUndoInfo | undefined =
        target === 'cursor'
          ? {
              dbPath: outcome.paths[0] ?? '',
              composerId: outcome.targetId,
              ...(typeof outcome.report.backupPath === 'string' ? { backupPath: outcome.report.backupPath } : {}),
            }
          : undefined;
      const actualPaths =
        target === 'cursor' || target === 'opencode' || target === 'devin' ? [] : collectOutcomePaths(outcome);

      let mutated: ReturnType<typeof mutateRegistryRef>;
      try {
        mutated = mutateRegistryRef(
          {
            sourceKey,
            target,
            targetId: outcome.targetId,
            targetPath: writtenPath,
            unit: outcome.unit,
            targetUnits: outcome.units,
            sourceEvents: effectiveBundle.root.events.length,
            sourceHead: effectiveBundle.root.head,
            ...(sourceHeadHash !== undefined ? { sourceHeadHash } : {}),
            updatedAt: new Date().toISOString(),
            sourceAgent: effectiveBundle.root.source.agent,
            ...(effectiveBundle.root.source.nativePath !== undefined ? { sourcePath: effectiveBundle.root.source.nativePath } : {}),
            ...(targetHome !== undefined ? { targetHome } : {}),
            ...(targetIrEvents !== undefined ? { targetIrEvents } : {}),
            ...(targetIrHead !== undefined ? { targetIrHead } : {}),
            ...(targetIrHeadHash !== undefined ? { targetIrHeadHash } : {}),
            ...(targetIrWindowHashes !== undefined ? { targetIrWindowHashes } : {}),
          },
          stateHome,
        );
      } catch (regErr) {
        const message = describeBatchRegistrationFailure(target, outcome.targetId, regErr);
        batchHandle!.recordItem({
          sourceKey,
          sourceAgent: effectiveBundle.root.source.agent,
          ...(effectiveBundle.root.meta.title !== undefined ? { title: effectiveBundle.root.meta.title } : {}),
          targetId: outcome.targetId,
          actualPaths,
          ...(cursorInfo !== undefined ? { cursor: cursorInfo } : {}),
          registryMutationFailed: true,
          caveats: [...buildBackupCaveats(target, lockedOpts), message],
        });
        throw new Error(message, { cause: regErr });
      }
      registry.refs = mutated.registry.refs;

      batchHandle!.recordItem({
        sourceKey,
        sourceAgent: effectiveBundle.root.source.agent,
        ...(effectiveBundle.root.meta.title !== undefined ? { title: effectiveBundle.root.meta.title } : {}),
        targetId: outcome.targetId,
        actualPaths,
        ...(cursorInfo !== undefined ? { cursor: cursorInfo } : {}),
        caveats: buildBackupCaveats(target, lockedOpts),
        registryDelta: mutated.delta,
      });

      succeeded += 1;
      results.push({
        entryId: entry.id,
        sourceAgent: entry.sourceAgent,
        sourceSessionId: entry.sessionId,
        ...(entry.title !== undefined ? { title: entry.title } : {}),
        ...(entry.cwd !== undefined ? { originalCwd: entry.cwd } : {}),
        ...(remappedCwd !== undefined ? { remappedCwd } : {}),
        status: 'written',
        decision: decision.kind,
        targetId: outcome.targetId,
        paths: outcome.paths,
      });
    } catch (err) {
      failed += 1;
      results.push({
        entryId: entry.id,
        sourceAgent: entry.sourceAgent,
        sourceSessionId: entry.sessionId,
        ...(entry.title !== undefined ? { title: entry.title } : {}),
        ...(entry.cwd !== undefined ? { originalCwd: entry.cwd } : {}),
        ...(remappedCwd !== undefined ? { remappedCwd } : {}),
        status: 'failed',
        decision: 'error',
        ...(writtenTargetId !== undefined ? { targetId: writtenTargetId } : {}),
        error: (err as Error).message,
      });
    }
  }

  let backupRecord: HistoryRecord | undefined;
  let manifestError: string | undefined;
  if (batchHandle) {
    if (
      anyDiskWritten ||
      batchHandle.record.files.length > 0 ||
      (batchHandle.record.cursorBackups?.length ?? 0) > 0 ||
      batchHandle.record.cursor !== undefined
    ) {
      try {
        backupRecord = batchHandle.finalize({
          total: loaded.bundles.length,
          succeeded,
          skipped,
          failed,
        });
      } catch (finalizeErr) {
        // 仍需输出逐项结果，尤其是已经写入共享数据库的目标 ID。
        manifestError = describeBatchManifestFailure(target, batchHandle.dir, finalizeErr);
      }
    } else {
      batchHandle.abort();
    }
  }

  if (manifestError !== undefined || (failed > 0 && succeeded === 0)) process.exitCode = 1;

  if (values.json === true) {
    process.stdout.write(
      JSON.stringify(
        {
          target,
          dryRun,
          total: loaded.bundles.length,
          succeeded,
          skipped,
          failed,
          ...(backupRecord !== undefined ? { backupId: backupRecord.id } : {}),
          ...(manifestError !== undefined ? { manifestError } : {}),
          ...(versionDrift !== undefined ? { versionDrift } : {}),
          items: results,
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  process.stdout.write(
    '批量导入 -> ' +
      target +
      (dryRun ? '  [dry-run]' : '') +
      '：总数=' + loaded.bundles.length +
      '，成功=' + succeeded +
      '，跳过=' + skipped +
      '，失败=' + failed +
      '\n',
  );
  for (const item of results) {
    const label = item.title ?? item.sourceSessionId;
    const cwdNote =
      item.originalCwd && item.remappedCwd && item.originalCwd !== item.remappedCwd
        ? '  cwd: ' + item.originalCwd + ' -> ' + item.remappedCwd
        : '';
    process.stdout.write(
      '  [' + item.status + '] ' + item.sourceAgent + '  ' + label + (item.targetId ? ' -> ' + item.targetId : '') + cwdNote + (item.error ? '  error=' + item.error : '') + '\n',
    );
  }
  if (manifestError !== undefined) {
    process.stderr.write('错误: ' + manifestError + '\n');
  } else if (backupRecord && isAuditOnlyBatch(backupRecord)) {
    process.stdout.write('\naudit       ' + backupRecord.id + '  (仅保留审计记录，数据库内容需手动处理)\n');
  } else if (backupRecord) {
    const note = target === 'devin' || target === 'opencode'
      ? '数据库内容需手动处理，sessionport undo 仅能回滚成功的登记'
      : '可用 sessionport undo 一键撤销整批';
    process.stdout.write('\nbackup      ' + backupRecord.id + '  (' + note + ')\n');
  }
}

const KNOWN_COMMANDS = new Set([
  'inspect',
  'export',
  'pull',
  'push',
  'sync',
  'merge-back',
  'undo',
  'status',
  'verify',
  'import',
  'list',
  'doctor',
]);

function hasHelpFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write((readCliVersion() ?? '0.0.0') + '\n');
    return;
  }
  const rest = argv.slice(1);
  if (KNOWN_COMMANDS.has(command) && hasHelpFlag(rest)) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  const parsed = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      all: { type: 'boolean' },
      'map-cwd': { type: 'string', multiple: true },
      'on-diverged': { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      agent: { type: 'string' },
      file: { type: 'string' },
      home: { type: 'string' },
      'config-dir': { type: 'string' },
      cwd: { type: 'string' },
      id: { type: 'string' },
      'session-id': { type: 'string' },
      model: { type: 'string' },
      title: { type: 'string' },
      version: { type: 'string' },
      'keep-thinking': { type: 'boolean' },
      'keep-injected': { type: 'boolean' },
      'raw-tools': { type: 'boolean' },
      'include-children': { type: 'boolean' },
      'synthesize-agent-calls': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      register: { type: 'boolean' },
      'user-data-dir': { type: 'string' },
      'write-ir': { type: 'string' },
      'confirm-real': { type: 'boolean' },
      slim: { type: 'boolean' },
      compact: { type: 'boolean' },
      'compact-budget-chars': { type: 'string' },
      'compact-keep-steps': { type: 'string' },
      'summary-llm': { type: 'string' },
      'summary-cmd': { type: 'string' },
      into: { type: 'string' },
      'create-conversation': { type: 'boolean' },
      'handoff-only': { type: 'boolean' },
      'ls-address': { type: 'string' },
      'csrf-token': { type: 'string' },
      'project-id': { type: 'string' },
      'max-chars': { type: 'string' },
      source: { type: 'string' },
      open: { type: 'boolean' },
      verify: { type: 'boolean' },
      resume: { type: 'boolean' },
      force: { type: 'boolean' },
      fork: { type: 'boolean' },
      'merge-back': { type: 'boolean' },
      from: { type: 'string' },
      'target-home': { type: 'string' },
      'append-diverged': { type: 'boolean' },
      list: { type: 'boolean' },
      state: { type: 'string' },
      limit: { type: 'string' },
      json: { type: 'boolean' },
      report: { type: 'boolean' },
      'no-version-check': { type: 'boolean' },
    },
  });
  const values = parsed.values as CliValues;
  const positionals = parsed.positionals;

  if (command === 'inspect') {
    const source = positionals[0];
    if (!source) fail('inspect 需要 <source>');
    const bundle = await loadBundle(source);
    if (values.json === true) {
      process.stdout.write(
        JSON.stringify(
          {
            irVersion: bundle.irVersion,
            sessions: 1 + bundle.children.length,
            totalEvents: bundleEventCount(bundle),
            root: {
              id: bundle.root.id,
              source: bundle.root.source,
              meta: bundle.root.meta,
              head: bundle.root.head,
              events: bundle.root.events.length,
              kinds: eventKindCounts(bundle.root),
              notices: bundle.root.notices,
            },
            children: bundle.children.map((child) => ({
              id: child.session.id,
              ...(child.label !== undefined ? { label: child.label } : {}),
              ...(child.viaToolCallId !== undefined ? { viaToolCallId: child.viaToolCallId } : {}),
              source: child.session.source,
              meta: child.session.meta,
              head: child.session.head,
              events: child.session.events.length,
              kinds: eventKindCounts(child.session),
              notices: child.session.notices,
            })),
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }
    process.stdout.write(summarize(bundle) + '\n');
    printNotices(bundle.root.notices);
    for (const child of bundle.children) printNotices(child.session.notices);
    return;
  }
  if (command === 'pull' || command === 'export') {
    const isBatch =
      values.all === true ||
      (positionals.length === 0 && typeof values.agent === 'string') ||
      positionals.length > 1;
    if (isBatch) {
      await cmdBatchExport(positionals, values);
      return;
    }
    const source = positionals[0];
    if (!source) fail(command + ' 需要 <source>（或传 --all / --agent <agent> 进行批量导出）');
    const bundle = await loadBundle(source);
    if (typeof values.out === 'string') {
      const outRaw = values.out.trim();
      if (!outRaw) fail('--out 不能为空');
      const outAbs = resolve(outRaw);
      if (outAbs.toLowerCase().endsWith('.zip')) {
        const { buffer, manifest } = buildSessionArchive([bundle]);
        writeFileAtomic(outAbs, buffer);
        if (values.json === true) {
          process.stdout.write(
            JSON.stringify(
              {
                outPath: outAbs,
                format: 'zip',
                exportedCount: manifest.exportedCount,
                events: bundleEventCount(bundle),
                sessions: manifest.sessions,
              },
              null,
              2,
            ) + '\n',
          );
        } else {
          process.stdout.write(
            'IR 归档已写入 ' + outAbs + '（' + manifest.exportedCount + ' 个会话，' + bundleEventCount(bundle) + ' 事件，.zip 归档）\n',
          );
        }
        return;
      }
      const body = JSON.stringify(bundle, null, 2);
      writeFileAtomic(outAbs, body + '\n');
      if (values.json === true) {
        process.stdout.write(
          JSON.stringify(
            {
              outPath: outAbs,
              format: 'ir-json',
              events: bundleEventCount(bundle),
            },
            null,
            2,
          ) + '\n',
        );
      } else {
        process.stdout.write('IR 已写入 ' + outAbs + '（' + bundleEventCount(bundle) + ' 事件）\n');
      }
    } else {
      const body = JSON.stringify(bundle, null, 2);
      process.stdout.write(body + '\n');
    }
    return;
  }
  if (command === 'push') {
    const source = positionals[0];
    if (!source) fail('push 需要 <source>');
    await cmdPush(source, values);
    return;
  }
  if (command === 'sync') {
    const source = positionals[0];
    if (!source) fail('sync 需要 <source>');
    await cmdSync(source, values);
    return;
  }
  if (command === 'merge-back') {
    const source = positionals[0];
    if (!source) fail('merge-back 需要 <source>');
    await cmdMergeBack(source, values);
    return;
  }
  if (command === 'undo') {
    await cmdUndo(values, positionals);
    return;
  }
  if (command === 'status') {
    await cmdStatus(values);
    return;
  }
  if (command === 'verify') {
    await cmdVerify(values);
    return;
  }
  if (command === 'import') {
    await cmdOfficialImport(values, positionals);
    return;
  }
  if (command === 'list') {
    await cmdList(values);
    return;
  }
  if (command === 'doctor') {
    await cmdDoctor(values);
    return;
  }
  process.stdout.write(USAGE + '\n');
  fail('未知命令: ' + command);
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(entry));
    return selfPath === entryPath;
  } catch {
    try {
      return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
    } catch {
      return false;
    }
  }
}

if (isDirectExecution()) {
  main().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error));
  });
}
