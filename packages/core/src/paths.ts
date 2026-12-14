import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(p) || p.startsWith('\\\\');
}

export function pathBaseName(p: string): string {
  const trimmed = p.replace(/[/\\]+$/, '');
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] ?? trimmed;
}

export function toAbsolute(p: string, base: string = process.cwd()): string {
  const expanded = expandHome(p);
  return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}

/**
 * Claude Code 的项目目录名规则（本机 129 个项目目录实测）：
 * 路径里所有非字母数字字符替换成 '-'
 *   /Users/x/Documents/Coding/0neko-kook -> -Users-x-Documents-Coding-0neko-kook
 */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * 跨平台解析 `file://` URI 为本地文件系统路径。
 * Windows 下 `fileURLToPath('file:///tmp/repo')` 会因缺少盘符抛错，此时回退提取 POSIX 路径。
 */
export function fileUriToPath(uri: string): string | undefined {
  if (!uri.startsWith('file:')) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === 'file:' && parsed.hostname === '' && parsed.pathname.startsWith('/')) {
        const decoded = decodeURIComponent(parsed.pathname);
        if (process.platform === 'win32' && /^\/[a-zA-Z]:(?:\/|$)/.test(decoded)) {
          return decoded.slice(1).replace(/\//g, '\\');
        }
        return decoded;
      }
    } catch {
      // 忽略无效 URI
    }
    return undefined;
  }
}

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const UNSAFE_SEGMENT_CHARS_RE = /[/\\:\x00-\x1f\x7f]/;

/**
 * 判断单个路径段（如原生 sessionId / agentId / 文件名片段）是否安全：
 * 拒绝空串、`.`、`..`、`/`、`\`、`:`、`\0`、ASCII 控制字符以及 Windows 保留设备名。
 */
export function isSafePathSegment(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value === '.' || value === '..') return false;
  if (UNSAFE_SEGMENT_CHARS_RE.test(value)) return false;
  if (WINDOWS_RESERVED_SEGMENT_RE.test(value)) return false;
  return true;
}

/** 校验路径段安全性，非法时抛出明确错误 */
export function assertSafePathSegment(value: string, label: string = 'path segment'): string {
  if (!isSafePathSegment(value)) {
    throw new Error(`不安全的 ${label}（拒绝路径穿越或非法文件名）: ${JSON.stringify(value)}`);
  }
  return value;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * 严格校验 URL 是否指向本机回环地址（防 SSRF / 凭证外泄）：
 * 仅允许 http: / https: 协议、无内嵌用户名密码，且 hostname 为 localhost / 127.0.0.1 / ::1 / [::1]。
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

