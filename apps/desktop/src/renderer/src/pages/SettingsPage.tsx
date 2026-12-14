import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  Info,
  Monitor,
  Moon,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sun,
} from 'lucide-react';

import { api, type UpdateChannel, type UpdateCheckResult, type UpdateProgressEvent } from '../api.ts';
import type { ThemeMode } from '../App.tsx';
import { AgentGlyph, agentLabel } from '../agents.tsx';
import { useT } from '../i18n/I18nProvider.tsx';
import type { MessageKey } from '../i18n/messages.ts';
import { AGENT_TO_HOME, ALL_AGENTS, type AgentPreferences } from '../preferences.ts';
import type { AppUpdaterState } from '../updatePreferences.ts';
import {
  Badge,
  Button,
  SegmentedControl,
  Select,
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  Spinner,
  Switch,
  Topbar,
  cn,
} from '../ui.tsx';

function formatBytes(bytes?: number): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function progressLabel(progress: UpdateProgressEvent, t: (key: MessageKey, params?: Record<string, string>) => string): string {
  const file = progress.assetName ?? 'Sessionport';
  switch (progress.phase) {
    case 'fetching':
      return t('settings.about.progressFetching');
    case 'downloading':
      return t('settings.about.progressDownloading', { file });
    case 'verifying':
      return t('settings.about.progressVerifying', { file });
    case 'extracting':
      return t('settings.about.progressExtracting', { file });
    case 'installing':
      return t('settings.about.progressInstalling');
    case 'launching':
      return t('settings.about.progressLaunching');
  }
}

function fallbackHintKey(result: UpdateCheckResult): MessageKey | null {
  if (result.canSelfInstall) return null;
  switch (result.selfInstallReason) {
    case 'missing-checksum':
      return 'settings.about.fallback.missingChecksum';
    case 'unpackaged':
      return result.primaryAsset ? 'settings.about.fallback.unpackaged' : null;
    case 'readonly-volume':
      return 'settings.about.fallback.readonlyVolume';
    case 'app-translocation':
      return 'settings.about.fallback.appTranslocation';
    case 'unwritable-destination':
      return 'settings.about.fallback.unwritableDestination';
    case 'bundle-not-found':
      return 'settings.about.fallback.bundleNotFound';
    default:
      return null;
  }
}

export function SettingsPage(props: {
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  prefs: AgentPreferences;
  updater: AppUpdaterState;
}) {
  const { t, tError, formatTime, locale, preference, setPreference } = useT();
  const [semanticsOpen, setSemanticsOpen] = useState(false);
  const pathsQuery = useQuery({ queryKey: ['paths'], queryFn: api.paths });
  const paths = pathsQuery.data;
  const { updater } = props;
  const isMac = window.sessionport?.platform === 'darwin';
  const result = updater.result;
  const localizedNotes = result
    ? locale === 'zh-CN'
      ? (result.releaseNotesZh ?? result.releaseNotes)
      : (result.releaseNotesEn ?? result.releaseNotes)
    : undefined;
  const fallbackKey = result ? fallbackHintKey(result) : null;
  const hasDownloadAsset = Boolean(
    result && result.strategy !== 'manual' && result.checksumAsset && (result.primaryAsset || result.fallbackAsset),
  );

  return (
    <div className="flex h-full flex-col">
      <Topbar icon={<Settings2 className="h-4 w-4" />} title={t('settings.title')} subtitle={t('settings.subtitle')} />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-3xl space-y-6 px-5 py-6">
          <SettingsBlock title={t('settings.appearance')} description={t('settings.appearance.desc')}>
            <SettingsCard>
              <SettingsRow label={t('settings.theme')} description={t('settings.theme.desc')}>
                <SegmentedControl
                  value={props.theme}
                  onChange={props.onThemeChange}
                  options={[
                    { value: 'system', label: <span className="flex items-center gap-1"><Monitor className="h-3 w-3" />{t('theme.system')}</span> },
                    { value: 'light', label: <span className="flex items-center gap-1"><Sun className="h-3 w-3" />{t('theme.light')}</span> },
                    { value: 'dark', label: <span className="flex items-center gap-1"><Moon className="h-3 w-3" />{t('theme.dark')}</span> },
                  ]}
                />
              </SettingsRow>
            </SettingsCard>
          </SettingsBlock>

          <SettingsBlock title={t('settings.language')} description={t('settings.language.desc')}>
            <SettingsCard>
              <SettingsRow label={t('settings.language.row')} description={t('settings.language.desc')}>
                <SegmentedControl
                  value={preference}
                  onChange={setPreference}
                  options={[
                    { value: 'system' as const, label: t('settings.language.system') },
                    { value: 'zh-CN' as const, label: t('settings.language.zh') },
                    { value: 'en-US' as const, label: t('settings.language.en') },
                  ]}
                />
              </SettingsRow>
            </SettingsCard>
          </SettingsBlock>

          <SettingsBlock
            title={t('settings.harness')}
            description={t('settings.harness.desc')}
            actions={
              <Button
                variant="ghost"
                size="sm"
                disabled={pathsQuery.isFetching}
                onClick={() => void pathsQuery.refetch()}
              >
                <RefreshCw className={cn('h-3.5 w-3.5', pathsQuery.isFetching && 'animate-spin')} />
                {t('common.redetect')}
              </Button>
            }
          >
            <SettingsCard>
              {ALL_AGENTS.map((agent) => {
                const homeKey = AGENT_TO_HOME[agent];
                const home = homeKey ? paths?.homes?.[homeKey] : undefined;
                const loadingHome = pathsQuery.isLoading && !home;
                const detected = home ? home.exists : props.prefs.detected.includes(agent);
                const enabled = props.prefs.enabled.includes(agent);
                return (
                  <SettingsRow
                    key={agent}
                    label={
                      <span className="flex items-center gap-2">
                        <AgentGlyph agent={agent} />
                        {agentLabel(agent)}
                      </span>
                    }
                    description={
                      loadingHome ? (
                        <span className="inline-flex items-center gap-1.5 text-fg-3">
                          <Spinner className="h-3 w-3" />
                          {t('common.detecting')}
                        </span>
                      ) : home ? (
                        <span className="block truncate font-mono text-3xs" title={home.path}>
                          {home.path}
                        </span>
                      ) : detected ? (
                        t('settings.harness.detected')
                      ) : (
                        t('settings.harness.notDetected')
                      )
                    }
                  >
                    {loadingHome ? null : detected ? (
                      <Badge variant="success">{t('settings.paths.detected')}</Badge>
                    ) : (
                      <Badge variant="outline">{t('settings.harness.notDetectedBadge')}</Badge>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!homeKey || !home?.exists}
                      title={home?.path}
                      onClick={() => {
                        if (homeKey) void api.openPath(homeKey).catch(() => undefined);
                      }}
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {t('settings.paths.open')}
                    </Button>
                    <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
                    <Switch
                      checked={enabled}
                      onChange={() => props.prefs.toggle(agent)}
                      label={agentLabel(agent)}
                      title={enabled ? t('settings.harness.showInSidebar') : t('settings.harness.hide')}
                    />
                  </SettingsRow>
                );
              })}
              <SettingsRow
                label={t('settings.harness.policy')}
                description={props.prefs.customized ? t('settings.harness.customized') : t('settings.harness.followDetected')}
              >
                <Button variant="outline" size="sm" disabled={!props.prefs.customized} onClick={props.prefs.resetToDetected}>
                  {t('settings.harness.reset')}
                </Button>
              </SettingsRow>
            </SettingsCard>
          </SettingsBlock>

          <SettingsBlock title={t('settings.sync')} description={t('settings.sync.desc')}>
            <SettingsCard>
              <SettingsRow label="registry" description={<span className="font-mono text-3xs">{paths?.registryFile ?? '—'}</span>}>
                <Button variant="outline" size="sm" onClick={() => void api.openPath('registry').catch(() => undefined)}>
                  <FolderOpen className="h-3.5 w-3.5" />
                  {t('settings.paths.open')}
                </Button>
              </SettingsRow>
              <SettingsRow label={t('settings.sync.stateDir')} description={<span className="font-mono text-3xs">{paths?.registryDir ?? '—'}</span>}>
                <Badge variant="outline">registry.json</Badge>
              </SettingsRow>
            </SettingsCard>
          </SettingsBlock>

          <SettingsBlock title={t('settings.about')}>
            <SettingsCard>
              <SettingsRow
                label={
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-fg-1">Sessionport Desktop</span>
                    <button
                      type="button"
                      onClick={() => void updater.openReleasePage('repo')}
                      title={t('settings.about.openGithub')}
                      aria-label={t('settings.about.openGithub')}
                      className="inline-flex h-5 w-5 items-center justify-center rounded text-fg-3 transition-colors hover:bg-muted hover:text-fg-1"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </button>
                    <Badge variant="secondary" className="rounded-full px-2 font-mono">
                      v{paths?.version ?? '0.0.0'}
                    </Badge>
                  </div>
                }
                description={t('settings.about.desc')}
              >
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-full"
                  disabled={updater.checking || updater.installing}
                  onClick={() => void updater.checkNow()}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', updater.checking && 'animate-spin')} />
                  <span>{updater.checking ? t('settings.about.checking') : t('settings.about.checkUpdates')}</span>
                </Button>
              </SettingsRow>

              {updater.checking && !result && !updater.installing ? (
                <div className="flex items-center gap-2 bg-subtle/40 px-4 py-2.5 text-caption text-fg-2">
                  <Spinner className="h-3.5 w-3.5" />
                  <span>{t('settings.about.checkingDesc')}</span>
                </div>
              ) : null}

              {updater.installing && updater.progress ? (
                <div className="space-y-2 bg-subtle/50 px-4 py-3">
                  <div className="flex items-center justify-between gap-3 text-caption text-fg-1">
                    <div className="flex items-center gap-2">
                      <Spinner className="h-3.5 w-3.5" />
                      <span>{progressLabel(updater.progress, t)}</span>
                    </div>
                    <span className="font-mono text-fg-2">
                      {updater.progress.percent !== undefined ? `${updater.progress.percent}%` : ''}
                      {(() => {
                        const got = formatBytes(updater.progress.receivedBytes);
                        const total = formatBytes(updater.progress.totalBytes);
                        if (got && total) return ` (${got} / ${total})`;
                        if (got) return ` (${got})`;
                        return '';
                      })()}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        'h-full rounded-full bg-primary transition-all',
                        updater.progress.percent === undefined && 'animate-pulse',
                      )}
                      style={{ width: `${updater.progress.percent ?? 35}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {updater.error ? (
                <div className="flex flex-wrap items-center justify-between gap-3 bg-destructive/8 px-4 py-3 text-caption">
                  <span className="text-destructive">{tError(updater.error)}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void updater.openReleasePage(result?.releaseUrl)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>{t('settings.about.viewReleasePage')}</span>
                  </Button>
                </div>
              ) : null}

              {updater.installResult ? (
                <div className="space-y-2 bg-subtle/60 px-4 py-3 text-caption">
                  <div className="flex flex-wrap items-center gap-2 text-fg-1">
                    <CheckCircle2 className="h-4 w-4 text-success" />
                    <span>
                      {updater.installResult.mode === 'replaced-and-relaunching'
                        ? t('settings.about.relaunching')
                        : updater.installResult.mode === 'opened-installer'
                          ? t('settings.about.openedInstaller', { file: updater.installResult.assetName ?? '' })
                          : t('settings.about.openedReleasePage')}
                    </span>
                    {updater.installResult.mode !== 'opened-release-page' ? (
                      <Badge variant={updater.installResult.verifiedSha256 ? 'success' : 'warning'}>
                        <ShieldCheck className="h-3 w-3" />
                        <span>
                          {updater.installResult.verifiedSha256
                            ? t('settings.about.shaVerifiedBadge')
                            : t('settings.about.shaUnverifiedBadge')}
                        </span>
                      </Badge>
                    ) : null}
                  </div>
                  {updater.installResult.mode === 'opened-installer' ? (
                    <p className="text-fg-2">
                      {isMac ? t('settings.about.openedInstallerHintMac') : t('settings.about.openedInstallerHintWin')}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {result && !updater.installing && !updater.installResult && !updater.error ? (
                result.updateAvailable ? (
                  <div className="space-y-3 bg-subtle/60 px-4 py-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-body font-medium text-fg-1">
                          {t('settings.about.updateAvailable', { version: result.latestVersion })}
                        </span>
                        <Badge variant="default" className="font-mono">
                          v{result.latestVersion}
                        </Badge>
                        {result.prerelease ? (
                          <Badge variant="warning">{t('settings.about.prereleaseTag')}</Badge>
                        ) : null}
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void updater.openReleasePage(result.releaseUrl)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>{t('settings.about.viewReleasePage')}</span>
                      </Button>
                    </div>

                    {localizedNotes ? (
                      <pre className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-control border border-border bg-background/70 px-3 py-2 font-sans text-caption leading-relaxed text-fg-2">
                        {localizedNotes}
                      </pre>
                    ) : null}

                    {fallbackKey ? (
                      <p className="rounded-control border border-warning/30 bg-warning/8 px-3 py-2 text-caption text-fg-2">
                        {t(fallbackKey)}
                      </p>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="text-caption text-fg-3">
                        {result.canSelfInstall
                          ? t('settings.about.verifiedHint')
                          : t('settings.about.lastChecked', { time: formatTime(result.checkedAt) })}
                      </span>
                      {hasDownloadAsset ? (
                        <Button size="sm" onClick={() => void updater.installUpdate()}>
                          <ArrowDownToLine className="h-3.5 w-3.5" />
                          <span>
                            {result.canSelfInstall
                              ? t('settings.about.installAndRelaunch')
                              : t('settings.about.downloadInstaller')}
                          </span>
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => void updater.openReleasePage(result.releaseUrl)}>
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>{t('settings.about.openReleases')}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-subtle/40 px-4 py-2.5 text-caption">
                    <div className="flex items-center gap-2 text-fg-2">
                      <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                      <span>{t('settings.about.upToDate', { version: result.currentVersion })}</span>
                      <span className="text-fg-3">
                        {t('settings.about.lastChecked', { time: formatTime(result.checkedAt) })}
                      </span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void updater.openReleasePage(result.releaseUrl)}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>{t('settings.about.viewReleasePage')}</span>
                    </Button>
                  </div>
                )
              ) : null}

              <SettingsRow label={t('settings.about.channel')} description={t('settings.about.channelDesc')}>
                <Select
                  aria-label={t('settings.about.channel')}
                  value={updater.prefs.channel}
                  disabled={updater.checking || updater.installing}
                  onChange={(event) => updater.setChannel(event.target.value as UpdateChannel)}
                  className="w-40"
                >
                  <option value="stable">{t('settings.about.channelStable')}</option>
                  <option value="beta">{t('settings.about.channelBeta')}</option>
                </Select>
              </SettingsRow>

              <SettingsRow label={t('settings.about.autoCheck')} description={t('settings.about.autoCheckDesc')}>
                <Switch
                  label={t('settings.about.autoCheck')}
                  checked={updater.prefs.autoCheck}
                  onChange={updater.setAutoCheck}
                />
              </SettingsRow>

              <SettingsRow label={t('settings.about.runtime')} description={'Electron ' + (paths?.electron ?? '—') + ' · ' + (window.sessionport?.platform ?? '—')}>
                <Info className="h-3.5 w-3.5 text-fg-3" />
              </SettingsRow>
              <SettingsRow label={t('settings.about.semantics')} description={t('settings.about.semanticsDesc')}>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={semanticsOpen}
                  onClick={() => setSemanticsOpen((open) => !open)}
                >
                  <span>{semanticsOpen ? t('common.collapse') : t('settings.about.semanticsView')}</span>
                  <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', semanticsOpen && 'rotate-180')} />
                </Button>
              </SettingsRow>
              {semanticsOpen ? (
                <div className="space-y-2 bg-subtle/60 px-4 py-3 text-caption text-fg-2">
                  <div className="flex items-start gap-2">
                    <Badge variant="default">fresh</Badge>
                    <span>{t('settings.about.semanticsFresh')}</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Badge variant="success">up-to-date</Badge>
                    <span>{t('settings.about.semanticsUpToDate')}</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Badge variant="default">refresh</Badge>
                    <span>{t('settings.about.semanticsRefresh')}</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Badge variant="warning">diverged</Badge>
                    <span>{t('settings.about.semanticsDiverged')}</span>
                  </div>
                </div>
              ) : null}
            </SettingsCard>
          </SettingsBlock>
        </div>
      </div>
    </div>
  );
}
