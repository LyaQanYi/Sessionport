import { useCallback, useEffect, useRef, useState } from 'react';

import {
  api,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdateInstallResult,
  type UpdateProgressEvent,
} from './api.ts';

export const UPDATE_PREFS_STORAGE_KEY = 'sessionport.updatePrefs';
export const AUTO_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface StoredUpdatePrefs {
  channel: UpdateChannel;
  autoCheck: boolean;
  lastCheckedAt?: number;
}

export const DEFAULT_UPDATE_PREFS: StoredUpdatePrefs = {
  channel: 'stable',
  autoCheck: false,
};

/** 从 localStorage 原始字符串安全恢复更新偏好；自动检查默认关闭（opt-in） */
export function parseStoredUpdatePrefs(raw: string | null | undefined): StoredUpdatePrefs {
  if (!raw) return { ...DEFAULT_UPDATE_PREFS };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_UPDATE_PREFS };
    }
    const record = parsed as Record<string, unknown>;
    const channel: UpdateChannel = record.channel === 'beta' ? 'beta' : 'stable';
    const autoCheck = record.autoCheck === true;
    const rawLast = record.lastCheckedAt;
    const lastCheckedAt =
      typeof rawLast === 'number' && Number.isFinite(rawLast) && rawLast > 0 ? rawLast : undefined;
    return lastCheckedAt === undefined
      ? { channel, autoCheck }
      : { channel, autoCheck, lastCheckedAt };
  } catch {
    return { ...DEFAULT_UPDATE_PREFS };
  }
}

/** 仅当开启自动检查、非冒烟模式、且距离上次检查不少于 12 小时时允许启动自动检查 */
export function shouldAutoCheckUpdate(
  prefs: StoredUpdatePrefs,
  options: { now?: number; isSmoke?: boolean } = {},
): boolean {
  if (options.isSmoke) return false;
  if (!prefs.autoCheck) return false;
  if (prefs.lastCheckedAt === undefined) return true;
  const now = options.now ?? Date.now();
  return now - prefs.lastCheckedAt >= AUTO_CHECK_INTERVAL_MS;
}

function loadStoredUpdatePrefs(): StoredUpdatePrefs {
  try {
    return parseStoredUpdatePrefs(localStorage.getItem(UPDATE_PREFS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_UPDATE_PREFS };
  }
}

function saveStoredUpdatePrefs(prefs: StoredUpdatePrefs): void {
  try {
    localStorage.setItem(UPDATE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式或只读环境忽略持久化失败
  }
}

export interface AppUpdaterState {
  prefs: StoredUpdatePrefs;
  checking: boolean;
  installing: boolean;
  result: UpdateCheckResult | null;
  installResult: UpdateInstallResult | null;
  progress: UpdateProgressEvent | null;
  error: unknown;
  setChannel: (channel: UpdateChannel) => void;
  setAutoCheck: (enabled: boolean) => void;
  checkNow: (overrideChannel?: UpdateChannel) => Promise<void>;
  installUpdate: () => Promise<void>;
  openReleasePage: (url?: string) => Promise<void>;
}

/** 管理桌面端更新偏好、可选 12 小时自动检查以及下载/校验/安装状态 */
export function useAppUpdater(locale: 'zh-CN' | 'en-US'): AppUpdaterState {
  const [prefs, setPrefs] = useState<StoredUpdatePrefs>(loadStoredUpdatePrefs);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [installResult, setInstallResult] = useState<UpdateInstallResult | null>(null);
  const [progress, setProgress] = useState<UpdateProgressEvent | null>(null);
  const [error, setError] = useState<unknown>(null);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const autoCheckTriggeredRef = useRef(false);

  useEffect(() => {
    return api.onUpdateProgress((event) => {
      setProgress(event);
    });
  }, []);

  const updatePrefs = useCallback((updater: (prev: StoredUpdatePrefs) => StoredUpdatePrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      prefsRef.current = next;
      saveStoredUpdatePrefs(next);
      return next;
    });
  }, []);

  const setChannel = useCallback(
    (channel: UpdateChannel) => {
      updatePrefs((prev) => ({ ...prev, channel }));
      setError(null);
      setInstallResult(null);
      setResult((prev) => (prev && prev.channel !== channel ? null : prev));
    },
    [updatePrefs],
  );

  const setAutoCheck = useCallback(
    (enabled: boolean) => {
      updatePrefs((prev) => ({ ...prev, autoCheck: enabled }));
    },
    [updatePrefs],
  );

  const checkNow = useCallback(
    async (overrideChannel?: UpdateChannel) => {
      const targetChannel = overrideChannel ?? prefsRef.current.channel;
      setChecking(true);
      setError(null);
      setInstallResult(null);
      try {
        const res = await api.checkForUpdates(targetChannel, locale);
        setResult(res);
        updatePrefs((prev) => ({ ...prev, lastCheckedAt: Date.now() }));
      } catch (err) {
        setError(err);
      } finally {
        setChecking(false);
      }
    },
    [locale, updatePrefs],
  );

  const installUpdate = useCallback(async () => {
    if (!result || !result.updateAvailable || installing) return;
    setInstalling(true);
    setError(null);
    setInstallResult(null);
    setProgress({ phase: 'fetching', assetName: result.primaryAsset?.name });
    try {
      const outcome = await api.downloadAndInstallUpdate({
        version: result.latestVersion,
        tag: result.latestTag,
        releaseUrl: result.releaseUrl,
        primaryAsset: result.primaryAsset,
        fallbackAsset: result.fallbackAsset,
        checksumAsset: result.checksumAsset,
      });
      setInstallResult(outcome);
      setProgress(null);
    } catch (err) {
      setError(err);
      setProgress(null);
    } finally {
      setInstalling(false);
    }
  }, [installing, result]);

  const openReleasePage = useCallback(
    async (url?: string) => {
      await api.openReleasePage(url ?? result?.releaseUrl);
    },
    [result],
  );

  useEffect(() => {
    if (autoCheckTriggeredRef.current) return;
    autoCheckTriggeredRef.current = true;
    const isSmoke = typeof window !== 'undefined' && Boolean(window.sessionport?.isSmoke);
    if (!shouldAutoCheckUpdate(prefsRef.current, { isSmoke })) return;

    void (async () => {
      setChecking(true);
      try {
        const res = await api.checkForUpdates(prefsRef.current.channel, locale);
        setResult(res);
        updatePrefs((prev) => ({ ...prev, lastCheckedAt: Date.now() }));
      } catch {
        // 后台自动检查失败时静默忽略，保留手动点击检查的错误反馈
      } finally {
        setChecking(false);
      }
    })();
  }, [locale, updatePrefs]);

  return {
    prefs,
    checking,
    installing,
    result,
    installResult,
    progress,
    error,
    setChannel,
    setAutoCheck,
    checkNow,
    installUpdate,
    openReleasePage,
  };
}
