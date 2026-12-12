import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { bundleEventCount, validateIrBundle } from './ir.ts';
import type { AgentId, IrBundle } from './ir.ts';

export const ARCHIVE_FORMAT = 'sessionport-archive' as const;
export const ARCHIVE_VERSION = '1' as const;

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// 零依赖 ZIP32 编解码（仅使用 node:zlib deflateRawSync / inflateRawSync）
// ---------------------------------------------------------------------------

export interface ZipInputEntry {
  name: string;
  data: Buffer | string;
  mtime?: Date;
}

export interface ReadZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

function validateWriteEntryName(name: string): string {
  const normalized = name.replace(/\\/gu, '/');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    /^[A-Za-z]:/u.test(normalized)
  ) {
    throw new Error('非法的 ZIP 条目路径: ' + name);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error('ZIP 条目路径不允许包含 . 或 ..: ' + name);
  }
  return normalized;
}

function validateReadEntryName(name: string): string {
  if (
    name.length === 0 ||
    name.startsWith('/') ||
    name.startsWith('\\') ||
    name.includes('\0') ||
    /^[A-Za-z]:/u.test(name)
  ) {
    throw new Error('检测到不安全的 ZIP 路径（Zip-Slip 防护）: ' + name);
  }
  const normalized = name.replace(/\\/gu, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error('检测到不安全的 ZIP 路径穿越（Zip-Slip 防护）: ' + name);
  }
  return normalized;
}

function toDosDateTime(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

export function isZipBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 22 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06))
  );
}

export function createZipBuffer(entries: readonly ZipInputEntry[]): Buffer {
  if (entries.length >= 0xffff) {
    throw new Error('ZIP 条目数超出 ZIP32 上限（最多 65534 条）');
  }
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  const seenNames = new Set<string>();
  let localOffset = 0;

  for (const item of entries) {
    const cleanName = validateWriteEntryName(item.name);
    if (seenNames.has(cleanName)) {
      throw new Error('重复的 ZIP 条目名: ' + cleanName);
    }
    seenNames.add(cleanName);

    const nameBytes = Buffer.from(cleanName, 'utf8');
    if (nameBytes.length >= 0xffff) {
      throw new Error('ZIP 条目名长度超出 ZIP32 上限: ' + cleanName.slice(0, 64));
    }
    const raw = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : item.data;
    if (raw.length > 0xffffffff) {
      throw new Error('ZIP 条目超过 ZIP32 4GiB 上限: ' + cleanName);
    }
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const { dosTime, dosDate } = toDosDateTime(item.mtime);

    const localHeader = Buffer.allocUnsafe(30 + nameBytes.length);
    localHeader.writeUInt32LE(ZIP_LOCAL_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    const cdHeader = Buffer.allocUnsafe(46 + nameBytes.length);
    cdHeader.writeUInt32LE(ZIP_CD_SIG, 0);
    cdHeader.writeUInt16LE((3 << 8) | 20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(dosTime, 12);
    cdHeader.writeUInt16LE(dosDate, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBytes.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(localOffset, 42);
    nameBytes.copy(cdHeader, 46);

    localChunks.push(localHeader, payload);
    cdChunks.push(cdHeader);
    localOffset += localHeader.length + payload.length;
    if (localOffset > 0xffffffff) {
      throw new Error('ZIP 文件总大小超过 ZIP32 4GiB 上限');
    }
  }

  const cdBuffer = Buffer.concat(cdChunks);
  if (cdBuffer.length > 0xffffffff) {
    throw new Error('ZIP 中央目录大小超过 ZIP32 4GiB 上限');
  }
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(seenNames.size, 8);
  eocd.writeUInt16LE(seenNames.size, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuffer, eocd]);
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let pos = buffer.length - 22; pos >= minOffset; pos--) {
    if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        return pos;
      }
    }
  }
  return -1;
}

export function readZipEntries(buffer: Buffer, options: ReadZipOptions = {}): Map<string, Buffer> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  if (buffer.length < 22) {
    throw new Error('无效的 ZIP 文件：体积过小');
  }
  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error('无效的 ZIP 文件：找不到中央目录结尾标识');
  }

  const diskNo = buffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNo !== 0 || cdDisk !== 0) {
    throw new Error('不支持分卷 ZIP 归档');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 超大归档');
  }
  if (totalEntries > maxEntries) {
    throw new Error('ZIP 条目数超出限制（' + totalEntries + ' > ' + maxEntries + '）');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('无效的 ZIP 文件：中央目录越界');
  }

  const out = new Map<string, Buffer>();
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd) {
      throw new Error('无效的 ZIP 中央目录条目');
    }
    if (buffer.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error('无效的 ZIP 中央目录签名');
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    if ((flags & 0x01) !== 0) {
      throw new Error('不支持加密 ZIP 归档');
    }

    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error('无效的 ZIP 中央目录变长字段');
    }
    const rawName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    const safeName = validateReadEntryName(rawName);
    if (safeName.endsWith('/')) continue;
    if (out.has(safeName)) {
      throw new Error('检测到重复的 ZIP 条目名: ' + safeName);
    }

    if (uncompSize > maxEntryBytes) {
      throw new Error('ZIP 单条目体积超出限制（' + safeName + '）');
    }
    if (totalUncompressed + uncompSize > maxTotalBytes) {
      throw new Error('ZIP 解压总体积超出安全限制');
    }

    if (localOffset + 30 > cdOffset) {
      throw new Error('无效的 ZIP 本地文件头偏移: ' + safeName);
    }
    if (buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG) {
      throw new Error('无效的 ZIP 本地文件头签名: ' + safeName);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error('ZIP 条目数据越界: ' + safeName);
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } catch (err) {
        throw new Error('ZIP 解压失败（' + safeName + '）: ' + (err as Error).message);
      }
    } else {
      throw new Error('不支持的 ZIP 压缩算法 (' + method + '): ' + safeName);
    }

    if (data.length !== uncompSize) {
      throw new Error('ZIP 条目长度校验失败: ' + safeName);
    }
    if (crc32(data) !== expectedCrc >>> 0) {
      throw new Error('ZIP CRC-32 校验失败: ' + safeName);
    }
    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error('ZIP 解压总体积超出安全限制');
    }

    out.set(safeName, data);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Sessionport 批量归档 (.zip)
// ---------------------------------------------------------------------------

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
  format: typeof ARCHIVE_FORMAT;
  archiveVersion: typeof ARCHIVE_VERSION;
  createdAt: string;
  exportedCount: number;
  sessions: ArchiveSessionEntry[];
  warnings?: ArchiveWarning[];
}

export interface BuildArchiveOptions {
  createdAt?: string;
  warnings?: ArchiveWarning[];
}

export interface ParsedArchiveBundle {
  entry: ArchiveSessionEntry;
  bundle: IrBundle;
}

function slugPart(raw: string, fallback: string, maxLen = 40): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return (cleaned.length > 0 ? cleaned : fallback).slice(0, maxLen);
}

export function archiveEntryFromBundle(bundle: IrBundle, archivePath: string, entryId: string = archivePath): ArchiveSessionEntry {
  const sessionId = bundle.root.source.nativeSessionId ?? bundle.root.id;
  return {
    id: entryId,
    path: archivePath,
    sourceAgent: bundle.root.source.agent,
    sessionId,
    ...(bundle.root.meta.title !== undefined ? { title: bundle.root.meta.title } : {}),
    ...(bundle.root.meta.cwd !== undefined ? { cwd: bundle.root.meta.cwd } : {}),
    ...(bundle.root.meta.createdAt !== undefined ? { createdAt: bundle.root.meta.createdAt } : {}),
    ...(bundle.root.meta.updatedAt !== undefined ? { updatedAt: bundle.root.meta.updatedAt } : {}),
    events: bundle.root.events.length,
    totalEvents: bundleEventCount(bundle),
    children: bundle.children.length,
  };
}

export function buildSessionArchive(
  bundles: readonly IrBundle[],
  options: BuildArchiveOptions = {},
): { buffer: Buffer; manifest: ArchiveManifest; files: Array<{ path: string; json: string }> } {
  const files: Array<{ path: string; json: string }> = [];
  const sessions: ArchiveSessionEntry[] = [];
  const zipEntries: ZipInputEntry[] = [];
  const mtime = options.createdAt ? new Date(options.createdAt) : new Date();

  bundles.forEach((bundle, index) => {
    const errors = validateIrBundle(bundle);
    if (errors.length > 0) {
      throw new Error('IR bundle[' + index + '] 校验失败: ' + errors.slice(0, 3).join('; '));
    }
    const seq = String(index + 1).padStart(4, '0');
    const agentSlug = slugPart(bundle.root.source.agent, 'session', 24);
    const idSlug = slugPart(bundle.root.source.nativeSessionId ?? bundle.root.id, 'item', 48);
    const entryPath = `sessions/${seq}-${agentSlug}-${idSlug}.ir.json`;
    const json = JSON.stringify(bundle, null, 2) + '\n';
    const entry = archiveEntryFromBundle(bundle, entryPath, entryPath);

    sessions.push(entry);
    files.push({ path: entryPath, json });
    zipEntries.push({ name: entryPath, data: json, mtime });
  });

  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    archiveVersion: ARCHIVE_VERSION,
    createdAt: options.createdAt ?? new Date().toISOString(),
    exportedCount: sessions.length,
    sessions,
    ...(options.warnings && options.warnings.length > 0 ? { warnings: options.warnings } : {}),
  };

  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  const buffer = createZipBuffer([
    { name: 'manifest.json', data: manifestJson, mtime },
    ...zipEntries,
  ]);

  return { buffer, manifest, files };
}

function parseJsonIrBundle(rawBuffer: Buffer, label: string): IrBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBuffer.toString('utf8'));
  } catch (err) {
    throw new Error('无法解析归档内 IR JSON（' + label + '）: ' + (err as Error).message);
  }
  const errors = validateIrBundle(parsed);
  if (errors.length > 0) {
    throw new Error('归档内 IR 文件不合法（' + label + '）: ' + errors.slice(0, 3).join('; '));
  }
  return parsed as IrBundle;
}

function shouldSkipFallbackZipName(name: string): boolean {
  if (name.startsWith('__MACOSX/')) return true;
  const base = name.split('/').at(-1) ?? name;
  if (base.startsWith('.') || base.startsWith('._')) return true;
  return !(name.endsWith('.ir.json') || name.endsWith('.json'));
}

export function parseSessionArchive(
  buffer: Buffer,
  options: ReadZipOptions = {},
): { manifest: ArchiveManifest; bundles: ParsedArchiveBundle[] } {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const entries = readZipEntries(buffer, options);
  const manifestBuf = entries.get('manifest.json');

  if (manifestBuf !== undefined) {
    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(manifestBuf.toString('utf8'));
    } catch (err) {
      throw new Error('无效的归档 manifest.json: ' + (err as Error).message);
    }
    const raw = parsedManifest as Partial<ArchiveManifest> | null;
    if (
      !raw ||
      typeof raw !== 'object' ||
      raw.format !== ARCHIVE_FORMAT ||
      raw.archiveVersion !== ARCHIVE_VERSION ||
      !Array.isArray(raw.sessions)
    ) {
      throw new Error('不是合法的 Sessionport 批量归档 manifest.json');
    }
    if (raw.sessions.length > maxEntries) {
      throw new Error('归档 manifest.json 会话条目数超出限制（' + raw.sessions.length + ' > ' + maxEntries + '）');
    }

    const bundles: ParsedArchiveBundle[] = [];
    const normalizedEntries: ArchiveSessionEntry[] = [];
    const seenPaths = new Set<string>();
    let cumulativeParsedBytes = manifestBuf.length;
    if (cumulativeParsedBytes > maxTotalBytes) {
      throw new Error('归档解析累计体积超出安全限制');
    }

    for (const item of raw.sessions) {
      if (!item || typeof item !== 'object' || typeof item.path !== 'string') {
        throw new Error('归档 manifest.json 包含非法会话条目');
      }
      const normalizedPath = validateReadEntryName(item.path);
      if (seenPaths.has(normalizedPath)) {
        throw new Error('归档 manifest.json 包含重复会话路径: ' + normalizedPath);
      }
      seenPaths.add(normalizedPath);

      const member = entries.get(normalizedPath);
      if (!member) {
        throw new Error('归档缺少会话文件: ' + item.path);
      }
      cumulativeParsedBytes += member.length;
      if (cumulativeParsedBytes > maxTotalBytes) {
        throw new Error('归档解析累计体积超出安全限制');
      }
      const bundle = parseJsonIrBundle(member, normalizedPath);
      const entry = archiveEntryFromBundle(
        bundle,
        normalizedPath,
        typeof item.id === 'string' && item.id.length > 0 ? item.id : normalizedPath,
      );
      normalizedEntries.push(entry);
      bundles.push({ entry, bundle });
    }

    const manifest: ArchiveManifest = {
      format: ARCHIVE_FORMAT,
      archiveVersion: ARCHIVE_VERSION,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      exportedCount: normalizedEntries.length,
      sessions: normalizedEntries,
      ...(Array.isArray(raw.warnings) && raw.warnings.length > 0 ? { warnings: raw.warnings } : {}),
    };
    return { manifest, bundles };
  }

  // Fallback：用户自己把多个 .ir.json 文件手动打包成的 zip（无 manifest.json）
  const candidates = [...entries.keys()].filter((name) => !shouldSkipFallbackZipName(name)).sort();
  if (candidates.length === 0) {
    throw new Error('ZIP 中既没有 manifest.json，也没有可识别的 .ir.json 会话文件');
  }
  if (candidates.length > maxEntries) {
    throw new Error('归档会话条目数超出限制（' + candidates.length + ' > ' + maxEntries + '）');
  }
  const bundles: ParsedArchiveBundle[] = [];
  const sessions: ArchiveSessionEntry[] = [];
  let cumulativeParsedBytes = 0;
  for (const filePath of candidates) {
    const rawBuf = entries.get(filePath)!;
    cumulativeParsedBytes += rawBuf.length;
    if (cumulativeParsedBytes > maxTotalBytes) {
      throw new Error('归档解析累计体积超出安全限制');
    }
    const bundle = parseJsonIrBundle(rawBuf, filePath);
    const entry = archiveEntryFromBundle(bundle, filePath, filePath);
    sessions.push(entry);
    bundles.push({ entry, bundle });
  }
  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    archiveVersion: ARCHIVE_VERSION,
    createdAt: new Date().toISOString(),
    exportedCount: sessions.length,
    sessions,
  };
  return { manifest, bundles };
}

export function inspectSessionArchiveBuffer(buffer: Buffer, options: ReadZipOptions = {}): ArchiveManifest {
  return parseSessionArchive(buffer, options).manifest;
}

// ---------------------------------------------------------------------------
// 跨机器 cwd 路径重映射
// ---------------------------------------------------------------------------

export interface CwdRemapRule {
  from: string;
  to: string;
}

export interface CwdRemapConfig {
  rules?: CwdRemapRule[];
  overrideCwd?: string;
  mode?: 'fallback' | 'override-all';
}

export function parseCwdRemapArg(raw: string): CwdRemapRule {
  const eq = raw.indexOf('=');
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error('--map-cwd 需要 <旧路径前缀>=<新路径前缀> 格式，收到: ' + raw);
  }
  const from = raw.slice(0, eq).trim();
  const to = raw.slice(eq + 1).trim();
  if (from.length === 0 || to.length === 0) {
    throw new Error('--map-cwd 的旧路径或新路径不能为空: ' + raw);
  }
  return { from, to };
}

function looksWindowsPath(value: string): boolean {
  return /^[A-Za-z]:(?:[/\\]|$)/u.test(value) || value.startsWith('\\\\');
}

function normalizePathPrefix(raw: string): { normalized: string; isWindows: boolean } {
  const isWindows = looksWindowsPath(raw);
  let normalized = raw.trim().replace(/\\/gu, '/');
  if (normalized === '/' || /^[A-Za-z]:\/$/u.test(normalized)) {
    return { normalized, isWindows };
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/u, '');
  }
  return { normalized, isWindows };
}

function joinWithSeparator(base: string, remainder: string, useBackslash: boolean): string {
  const sep = useBackslash ? '\\' : '/';
  const trimmedBase = base.trim();
  const normalizedBase = trimmedBase.replace(/[/\\]+$/u, '');
  const cleanRem = remainder.replace(/^[/\\]+/u, '').replace(/[/\\]+/gu, sep);
  // 根路径本身（如 "/" 或 "C:\"）不要丢掉根斜杠
  if (trimmedBase === '/' || trimmedBase === '\\') {
    return sep + cleanRem;
  }
  if (/^[A-Za-z]:[/\\]?$/u.test(trimmedBase)) {
    const drive = trimmedBase.slice(0, 2);
    return cleanRem.length > 0 ? drive + sep + cleanRem : drive + sep;
  }
  // Windows UNC 路径（如 \\nas\share\proj）：保留前导双分隔符
  if (trimmedBase.startsWith('\\\\') || (useBackslash && trimmedBase.startsWith('//'))) {
    const uncBody = normalizedBase.replace(/^[/\\]+/u, '').replace(/[/\\]+/gu, sep);
    const prefix = sep + sep + uncBody;
    return cleanRem.length > 0 ? prefix + sep + cleanRem : prefix;
  }
  const formattedBase = normalizedBase.replace(/[/\\]+/gu, sep);
  return cleanRem.length > 0 ? formattedBase + sep + cleanRem : formattedBase;
}

export function remapCwdPath(originalCwd: string | undefined, config?: CwdRemapConfig): string | undefined {
  if (!config) return originalCwd;

  const overrideTrimmed = config.overrideCwd?.trim();
  const hasOverride = overrideTrimmed !== undefined && overrideTrimmed.length > 0;
  if (config.mode === 'override-all' && hasOverride) {
    return overrideTrimmed;
  }

  const validRules = (config.rules ?? [])
    .map((r) => ({ from: r.from.trim(), to: r.to.trim() }))
    .filter((r) => r.from.length > 0 && r.to.length > 0)
    .map((r) => ({ ...r, ...normalizePathPrefix(r.from) }))
    .sort((a, b) => b.normalized.length - a.normalized.length);

  if (originalCwd !== undefined && originalCwd.trim().length > 0) {
    const orig = normalizePathPrefix(originalCwd);
    for (const rule of validRules) {
      const caseInsensitive = rule.isWindows || orig.isWindows;
      const hay = caseInsensitive ? orig.normalized.toLowerCase() : orig.normalized;
      const needle = caseInsensitive ? rule.normalized.toLowerCase() : rule.normalized;

      const rootLike = needle === '/' || /^[a-z]:\/$/u.test(needle);
      let matched = false;
      let remainder = '';
      if (rootLike) {
        if (hay.startsWith(needle)) {
          matched = true;
          remainder = orig.normalized.slice(rule.normalized.length);
        }
      } else if (hay === needle) {
        matched = true;
        remainder = '';
      } else if (hay.startsWith(needle + '/')) {
        matched = true;
        remainder = orig.normalized.slice(rule.normalized.length);
      }

      if (matched) {
        const useBackslash = looksWindowsPath(rule.to) || rule.to.includes('\\');
        return joinWithSeparator(rule.to, remainder, useBackslash);
      }
    }
    return hasOverride ? overrideTrimmed : originalCwd;
  }

  return hasOverride ? overrideTrimmed : originalCwd;
}

export function applyCwdRemapToBundle(
  bundle: IrBundle,
  config?: CwdRemapConfig,
): { bundle: IrBundle; originalCwd?: string; remappedCwd?: string; changed: boolean } {
  const originalCwd = bundle.root.meta.cwd;
  const remappedRoot = remapCwdPath(originalCwd, config);
  let anyChanged = remappedRoot !== originalCwd;

  const nextChildren = bundle.children.map((child) => {
    const childOrig = child.session.meta.cwd;
    const childRemapped = remapCwdPath(childOrig, config);
    if (childRemapped === childOrig) return child;
    anyChanged = true;
    const nextMeta = { ...child.session.meta };
    if (childRemapped !== undefined) nextMeta.cwd = childRemapped;
    else delete nextMeta.cwd;
    return {
      ...child,
      session: {
        ...child.session,
        meta: nextMeta,
      },
    };
  });

  if (!anyChanged) {
    return {
      bundle,
      ...(originalCwd !== undefined ? { originalCwd } : {}),
      ...(remappedRoot !== undefined ? { remappedCwd: remappedRoot } : {}),
      changed: false,
    };
  }

  const nextRootMeta = { ...bundle.root.meta };
  if (remappedRoot !== undefined) nextRootMeta.cwd = remappedRoot;
  else delete nextRootMeta.cwd;

  return {
    bundle: {
      ...bundle,
      root: {
        ...bundle.root,
        meta: nextRootMeta,
      },
      children: nextChildren,
    },
    ...(originalCwd !== undefined ? { originalCwd } : {}),
    ...(remappedRoot !== undefined ? { remappedCwd: remappedRoot } : {}),
    changed: true,
  };
}
