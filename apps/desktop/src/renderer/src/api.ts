/** renderer 侧的类型化 API（与主进程 services.ts 的 DTO 对齐） */
export type AgentId = 'claude-code' | 'claude-desktop' | 'command-code' | 'dsh' | 'codex' | 'opencode' | 'kimi-code' | 'cursor' | 'qoder' | 'qoder-cn' | 'workbuddy' | 'antigravity' | 'step-code' | 'devin';

export interface SessionRow {
  agent: AgentId;
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  nativePath: string;
  readable: boolean;
  resumeHint?: string;
  parentSessionId?: string;
}

export interface ListResult {
  sessions: SessionRow[];
  warnings: string[];
}

export interface SessionEventRow {
  id: string;
  kind: string;
  at: string;
  role?: 'user' | 'assistant';
  text?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  synthetic?: boolean;
}

export interface ChildSessionSummary {
  id: string;
  nativeSessionId?: string;
  label?: string;
  title?: string;
  profile?: string;
  events: number;
  viaToolCallId?: string;
}

export interface ReadResult {
  agent: AgentId;
  sessionId: string;
  title?: string;
  cwd?: string;
  events: SessionEventRow[];
  notices: Array<{ code: string; message: string; count?: number; severity: string }>;
  truncated: boolean;
  offset?: number;
  totalEvents: number;
  /** 当前是子代理会话时，父会话 IR id */
  parentSessionId?: string;
  isChild?: boolean;
  /** 根会话才有：可下钻的子代理摘要 */
  children: ChildSessionSummary[];
}

export interface LossEntry {
  code: string;
  message: string;
  count: number;
  severity: 'info' | 'warning';
}

export interface SyncInfo {
  sourceKey: string;
  decision: 'fresh' | 'up-to-date' | 'refresh' | 'diverged';
  description: string;
  sourceEvents: number;
  targetUnits: number;
  targetExtra?: number;
  targetId?: string;
  targetPath?: string;
  stateFile: string;
}

export type DriftStatus = 'match' | 'newer' | 'older' | 'unknown' | 'not-installed';

export interface VersionDriftInfo {
  installedVersion?: string;
  verifiedVersion?: string;
  verifiedLabel: string;
  status: DriftStatus;
  warning?: string;
}

export interface HarnessDoctorEntry {
  agent: AgentId;
  displayName: string;
  dataDir: string;
  dataDirExists: boolean;
  installedVersion?: string;
  probeSource?: string;
  verifiedVersion?: string;
  verifiedLabel: string;
  verifiedAt: string;
  verificationScope: 'resume' | 'structural' | 'handoff' | 'read-only';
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

export interface MigrationPreview {
  source: { agent: AgentId; sessionId: string; title?: string; events: number };
  target: AgentId;
  losses: LossEntry[];
  caps: Record<string, unknown>;
  warnings: string[];
  sync: SyncInfo;
  versionDrift?: VersionDriftInfo;
}

export interface AntigravityHandoffInfo {
  delivery: 'api' | 'handoff-file';
  mdPath: string;
  irPath: string;
  promptText: string;
  conversationId?: string;
  projectId?: string;
}

export interface MigrationResult {
  target: AgentId;
  sessionId: string;
  paths: string[];
  losses: LossEntry[];
  imported: boolean;
  sync: SyncInfo;
  backupId?: string;
  handoff?: AntigravityHandoffInfo;
  /** code/params 是后加的结构化信息；reason 保留给旧调用方 / 未知 code 回退 */
  refused?: { reason: string; code?: string; params?: Record<string, unknown> };
}

export interface BatchHistoryItem {
  sourceKey: string;
  sourceAgent?: AgentId;
  title?: string;
  targetId: string;
  paths: string[];
}

export interface BatchHistorySummary {
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  archivePath?: string;
  items: BatchHistoryItem[];
}

export interface HistoryRecordSummary {
  version: 1;
  id: string;
  createdAt: string;
  action: 'push' | 'sync' | 'merge-back' | 'desktop-migrate' | 'batch-import';
  sourceKey: string;
  target: AgentId;
  targetId: string;
  undoneAt?: string;
  caveats: string[];
  files: Array<{ path: string; existed: boolean; bytes?: number }>;
  cursor?: { dbPath: string; composerId: string; backupPath?: string };
  cursorBackups?: Array<{ dbPath: string; composerId: string; backupPath?: string }>;
  batch?: BatchHistorySummary;
}

export interface UndoResult {
  opId: string;
  dryRun: boolean;
  restoredFiles: string[];
  deletedFiles: string[];
  missingFiles: string[];
  registryRestored: boolean;
  registryDeleted: boolean;
  cursorRestored: boolean;
  caveats: string[];
}

export interface MergeBackOptions {
  home?: string;
  targetHome?: string;
  normalizeTools?: boolean;
  appendDiverged?: boolean;
}

export interface MergeBackPreview {
  source: { agent: AgentId; sessionId: string; title?: string; events: number };
  target: { agent: AgentId; sessionId?: string; events?: number };
  decision: 'no-ref' | 'source-read-only' | 'unanchored' | 'up-to-date' | 'fast-forward' | 'both-changed';
  description: string;
  deltaEvents: number;
  sourceDelta: number;
  strategy?: 'appendDelta' | 'rewrite';
  losses: LossEntry[];
  targetPath?: string;
  sourcePath?: string;
}

export interface MergeBackResult {
  decision: 'no-ref' | 'source-read-only' | 'unanchored' | 'up-to-date' | 'fast-forward' | 'both-changed';
  mergedEvents: number;
  strategy?: 'appendDelta' | 'rewrite';
  sourcePath?: string;
  backupId?: string;
  losses: LossEntry[];
  refused?: { reason: string; code?: string; params?: Record<string, unknown> };
}

export type DivergedMode = 'auto' | 'force' | 'fork';

export interface CwdRemapRule {
  from: string;
  to: string;
}

export interface CwdRemapConfig {
  rules?: CwdRemapRule[];
  overrideCwd?: string;
  mode?: 'fallback' | 'override-all';
}

export interface MigrationOptions {
  register?: boolean;
  includeChildren?: boolean;
  home?: string;
  cwd?: string;
  cwdRemap?: CwdRemapConfig;
  model?: string;
  onDiverged?: DivergedMode;
  /** dsh：精简导入（日志也损） */
  slim?: boolean;
  /** dsh：压缩导入（保留完整日志 + compaction） */
  compact?: boolean;
  compactBudgetChars?: number;
  compactKeepRecentSteps?: number;
  /** dsh：受控 LLM 摘要引擎（由主进程映射到固定 CLI） */
  summaryEngine?: 'claude' | 'codex';
  /** 是否把跨源工具调用归一化为目标端原生工具（默认 true） */
  normalizeTools?: boolean;
  handoffOnly?: boolean;
  createConversation?: boolean;
  lsAddress?: string;
  csrfToken?: string;
  projectId?: string;
  maxChars?: number;
}

export interface Capabilities {
  readable: AgentId[];
  writable: AgentId[];
  homes: Record<string, boolean>;
  antigravityApiAvailable?: boolean;
}

export interface HomeInfo {
  label: string;
  path: string;
  exists: boolean;
}

export type OfficialTarget = 'zcode' | 'qoder' | 'qoder-cn' | 'codex' | 'cursor' | 'antigravity';

export interface OfficialSupportRow {
  target: OfficialTarget;
  appName: string;
  supported: boolean;
  mechanism: string;
  sources: string[];
  store: string;
  steps: string[];
  notes: string[];
}

export interface OfficialVerifyRow {
  target: OfficialTarget;
  store: string;
  ok: boolean;
  checked: number;
  matches: Array<{ id: string; title?: string; workspace?: string; at?: string }>;
  lines: string[];
}

export interface PathsInfo {
  homes: Record<string, HomeInfo>;
  registryDir: string;
  registryFile: string;
  version: string;
  electron: string;
}

type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string; params?: Record<string, unknown> };

/** 主进程返回的结构化错误；renderer 的 i18n 层按 code 映射文案 */
export class IpcError extends Error {
  readonly code?: string;
  readonly params?: Record<string, unknown>;

  constructor(message: string, code?: string, params?: Record<string, unknown>) {
    super(message);
    this.name = 'IpcError';
    if (code !== undefined) this.code = code;
    if (params !== undefined) this.params = params;
  }
}

interface SessionportBridge {
  invoke: (channel: string, payload?: unknown) => Promise<unknown>;
  onUpdateProgress?: (listener: (progress: UpdateProgressEvent) => void) => () => void;
  platform: string;
  isSmoke?: boolean;
  initialTheme?: string | null;
  initialTarget?: string | null;
}

export type UpdateChannel = 'stable' | 'beta';
export type UpdateInstallStrategy = 'mac-zip-replace' | 'mac-dmg' | 'win-nsis' | 'manual';
export type UpdateProgressPhase = 'fetching' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'launching';

export interface UpdateAssetInfo {
  name: string;
  url: string;
  size: number;
}

export interface UpdateProgressEvent {
  phase: UpdateProgressPhase;
  receivedBytes?: number;
  totalBytes?: number;
  percent?: number;
  assetName?: string;
}

export type SelfInstallDisableReason =
  | 'unpackaged'
  | 'unsupported-platform'
  | 'readonly-volume'
  | 'app-translocation'
  | 'bundle-not-found'
  | 'unwritable-destination'
  | 'missing-checksum';

export interface UpdateCheckResult {
  currentVersion: string;
  channel: UpdateChannel;
  updateAvailable: boolean;
  latestVersion: string;
  latestTag: string;
  prerelease: boolean;
  publishedAt?: string;
  releaseUrl: string;
  releaseNotes?: string;
  releaseNotesZh?: string;
  releaseNotesEn?: string;
  strategy: UpdateInstallStrategy;
  canSelfInstall: boolean;
  selfInstallReason?: SelfInstallDisableReason;
  primaryAsset?: UpdateAssetInfo;
  fallbackAsset?: UpdateAssetInfo;
  checksumAsset?: UpdateAssetInfo;
  checkedAt: string;
}

export interface UpdateInstallRequest {
  tag?: string;
  version?: string;
}

export interface UpdateInstallResult {
  mode: 'replaced-and-relaunching' | 'opened-installer' | 'opened-release-page';
  assetName?: string;
  verifiedSha256: boolean;
  verifiedCodesign?: boolean;
  fallbackReason?: string;
  path?: string;
}

declare global {
  interface Window {
    sessionport: SessionportBridge;
  }
}

async function invoke<T>(channel: string, payload?: unknown): Promise<T> {
  const result = (await window.sessionport.invoke(channel, payload)) as IpcResult<T>;
  if (!result || typeof result !== 'object') throw new IpcError('IPC 返回格式异常', 'ipc.badResponse');
  if (result.ok !== true) throw new IpcError(result.error, result.code, result.params);
  return result.data;
}

export interface SessionRef {
  nativePath?: string;
  sessionId?: string;
}

export function sessionRefOf(row: SessionRow): SessionRef {
  return { nativePath: row.nativePath, sessionId: row.sessionId };
}

export interface ExportFileResult {
  canceled: boolean;
  filePath?: string;
  sourceAgent?: AgentId;
  sessionId?: string;
  title?: string;
  events?: number;
  children?: number;
}

export interface PickIrFileResult {
  canceled: boolean;
  filePath?: string;
}

export interface PickDirectoryResult {
  canceled: boolean;
  dirPath?: string;
}

export interface ImportedFileInfo {
  filePath: string;
  irVersion: string;
  sourceAgent: AgentId;
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  events: number;
  totalEvents: number;
  children: number;
}

export interface ArchiveWarning {
  agent?: AgentId;
  sessionId?: string;
  title?: string;
  nativePath?: string;
  reason: string;
}

export interface ArchiveSessionEntry {
  id: string;
  path: string;
  sourceAgent: AgentId;
  sessionId: string;
  title?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  events: number;
  totalEvents: number;
  children: number;
}

export interface ArchiveManifest {
  format: 'sessionport-archive';
  archiveVersion: '1';
  createdAt: string;
  exportedCount: number;
  sessions: ArchiveSessionEntry[];
  warnings?: ArchiveWarning[];
}

export interface BatchExportItem {
  agent: AgentId;
  nativePath?: string;
  sessionId?: string;
  title?: string;
}

export interface BatchExportResult {
  canceled: boolean;
  filePath?: string;
  exportedCount?: number;
  failedCount?: number;
  warnings?: ArchiveWarning[];
  sessions?: ArchiveSessionEntry[];
}

export interface ImportedArchiveInfo {
  filePath: string;
  manifest: ArchiveManifest;
  uniqueCwds: string[];
}

export interface BatchImportPreviewItem {
  entryId: string;
  sourceAgent: AgentId;
  sessionId: string;
  title?: string;
  originalCwd?: string;
  remappedCwd?: string;
  events: number;
  children: number;
  decision: 'fresh' | 'up-to-date' | 'refresh' | 'diverged' | 'error';
  targetExtra?: number;
  targetId?: string;
  targetPath?: string;
  error?: string;
}

export interface BatchImportPreview {
  filePath: string;
  target: AgentId;
  total: number;
  willWriteCount: number;
  upToDateCount: number;
  divergedCount: number;
  errorCount: number;
  losses: LossEntry[];
  caps: Record<string, unknown>;
  versionDrift: VersionDriftInfo;
  items: BatchImportPreviewItem[];
}

export interface BatchImportItemResult {
  entryId: string;
  sourceAgent: AgentId;
  sessionId: string;
  title?: string;
  originalCwd?: string;
  remappedCwd?: string;
  status: 'written' | 'skipped-up-to-date' | 'skipped-diverged' | 'failed';
  decision?: 'fresh' | 'up-to-date' | 'refresh' | 'diverged';
  targetId?: string;
  paths: string[];
  error?: string;
}

export interface BatchImportResult {
  filePath: string;
  target: AgentId;
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  backupId?: string;
  losses: LossEntry[];
  items: BatchImportItemResult[];
}

export const api = {
  listSessions: () => invoke<ListResult>('sessions:list'),
  readSession: (agent: AgentId, ref: SessionRef, limit?: number, childId?: string, offset?: number) =>
    invoke<ReadResult>('sessions:read', {
      agent,
      ...ref,
      ...(limit !== undefined ? { limit } : {}),
      ...(childId !== undefined ? { childId } : {}),
      ...(offset !== undefined ? { offset } : {}),
    }),
  pickIrFile: () => invoke<PickIrFileResult>('dialog:pickIrFile'),
  pickDirectory: () => invoke<PickDirectoryResult>('dialog:pickDirectory'),
  exportSessionFile: (payload: { agent: AgentId; nativePath?: string; sessionId?: string; defaultFileName?: string }) =>
    invoke<ExportFileResult>('sessions:exportFile', payload),
  exportSessionsArchive: (payload: { items: BatchExportItem[]; defaultFileName?: string }) =>
    invoke<BatchExportResult>('sessions:exportArchive', payload),
  inspectIrFile: (filePath: string) => invoke<ImportedFileInfo>('sessions:inspectFile', { filePath }),
  inspectImportArchive: (filePath: string) => invoke<ImportedArchiveInfo>('sessions:inspectArchive', { filePath }),
  previewMigration: (agent: AgentId, ref: SessionRef, target: AgentId, options: MigrationOptions = {}) =>
    invoke<MigrationPreview>('migrate:preview', { agent, ...ref, target, ...options }),
  runMigration: (payload: { agent: AgentId; ref: SessionRef; target: AgentId } & MigrationOptions) => {
    const { ref, ...rest } = payload;
    return invoke<MigrationResult>('migrate:run', { ...rest, ...ref });
  },
  previewImportFile: (filePath: string, target: AgentId, options: MigrationOptions = {}) =>
    invoke<MigrationPreview>('migrate:previewFile', { filePath, target, ...options }),
  runImportFile: (payload: { filePath: string; target: AgentId } & MigrationOptions) =>
    invoke<MigrationResult>('migrate:runFile', payload),
  previewImportArchive: (filePath: string, target: AgentId, options: MigrationOptions & { entryIds?: string[] } = {}) =>
    invoke<BatchImportPreview>('migrate:previewArchive', { filePath, target, ...options }),
  runImportArchive: (payload: { filePath: string; target: AgentId; entryIds?: string[] } & MigrationOptions) =>
    invoke<BatchImportResult>('migrate:runArchive', payload),
  previewMergeBack: (agent: AgentId, ref: SessionRef, target: AgentId, options: MergeBackOptions = {}) =>
    invoke<MergeBackPreview>('migrate:mergeBackPreview', { agent, ...ref, target, ...options }),
  runMergeBack: (payload: { agent: AgentId; ref: SessionRef; target: AgentId } & MergeBackOptions) => {
    const { ref, ...rest } = payload;
    return invoke<MergeBackResult>('migrate:mergeBackRun', { ...rest, ...ref });
  },
  listBackups: (options: { limit?: number } = {}) => invoke<HistoryRecordSummary[]>('history:list', options),
  undoBackup: (opId?: string, options: { dryRun?: boolean } = {}) =>
    invoke<UndoResult>('history:undo', { ...(opId !== undefined ? { opId } : {}), ...options }),
  capabilities: () => invoke<Capabilities>('app:capabilities'),
  paths: () => invoke<PathsInfo>('app:paths'),
  doctor: (refresh?: boolean) => invoke<DoctorReport>('app:doctor', refresh ? { refresh: true } : {}),
  openPath: (key: string) => invoke<{ opened: string }>('app:openPath', { key }),
  officialList: () => invoke<OfficialSupportRow[]>('official:list'),
  officialVerify: (target: OfficialTarget, options: { cwd?: string; title?: string } = {}) =>
    invoke<OfficialVerifyRow>('official:verify', { target, ...options }),
  officialOpen: (target: OfficialTarget) => invoke<{ opened: boolean }>('official:open', { target }),
  checkForUpdates: (channel: UpdateChannel, locale?: 'zh-CN' | 'en-US') =>
    invoke<UpdateCheckResult>('updater:check', { channel, ...(locale ? { locale } : {}) }),
  downloadAndInstallUpdate: (request: UpdateInstallRequest) =>
    invoke<UpdateInstallResult>('updater:downloadAndInstall', request),
  openReleasePage: (url?: string) => invoke<{ opened: string }>('updater:openRelease', url ? { url } : {}),
  onUpdateProgress: (listener: (progress: UpdateProgressEvent) => void): (() => void) =>
    window.sessionport?.onUpdateProgress?.(listener) ?? (() => {}),
};

export function formatTime(iso?: string, locale: string = 'zh-CN'): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  return date.toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}