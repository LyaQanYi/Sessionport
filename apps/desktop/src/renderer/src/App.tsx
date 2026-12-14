import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeftRight, Blocks, ChevronLeft, MessagesSquare, Monitor, Moon, RotateCcw, Search, Settings2, Sun } from 'lucide-react';

import { api } from './api.ts';
import type { SessionRow } from './api.ts';
import { AgentGlyph, agentLabel } from './agents.tsx';
import { CommandPalette } from './CommandPalette.tsx';
import { nextTheme } from './commandPalette.ts';
import { filterSessionsByEnabled, HOME_TO_AGENT, useAgentPreferences } from './preferences.ts';
import { countRootSessionsByAgent, filterRootSessions } from './sessionTree.ts';
import { useAppUpdater } from './updatePreferences.ts';
import { useT } from './i18n/I18nProvider.tsx';
import { Button, Kbd, WindowChromeProvider, cn } from './ui.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { ReaderPage } from './pages/ReaderPage.tsx';
import { MigratePage } from './pages/MigratePage.tsx';
import { AgentsPage } from './pages/AgentsPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';

export type View = 'sessions' | 'agents' | 'reader' | 'migrate' | 'settings';
export type ThemeMode = 'system' | 'light' | 'dark';

interface ErrorBoundaryProps {
  resetKey: string;
  onReset: () => void;
  title: string;
  hint: string;
  actionLabel: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Sessionport] Renderer view crashed:', error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
          <AlertTriangle className="h-6 w-6 text-warning" />
          <div className="text-section text-fg-1">{this.props.title}</div>
          <div className="max-w-md text-caption leading-relaxed text-fg-2">{this.props.hint}</div>
          <pre className="max-h-32 max-w-lg overflow-auto rounded-control border border-border bg-subtle px-3 py-2 text-left font-mono text-3xs text-fg-2">
            {this.state.error.message}
          </pre>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              this.setState({ error: null });
              this.props.onReset();
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {this.props.actionLabel}
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

function useTheme(): [ThemeMode, (mode: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(() => {
    const fromEnv = window.sessionport?.initialTheme;
    if (fromEnv === 'light' || fromEnv === 'dark' || fromEnv === 'system') return fromEnv;
    return (localStorage.getItem('sessionport.theme') as ThemeMode | null) ?? 'system';
  });
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => {
      const dark = mode === 'dark' || (mode === 'system' && media.matches);
      document.documentElement.classList.toggle('dark', dark);
    };
    apply();
    if (mode !== 'system') return;
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [mode]);
  const update = (next: ThemeMode): void => {
    localStorage.setItem('sessionport.theme', next);
    setMode(next);
  };
  return [mode, update];
}

function AppInner() {
  const { t, locale } = useT();
  const [view, setView] = useState<View>('sessions');
  const [active, setActive] = useState<SessionRow | null>(null);
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const [migrateIntent, setMigrateIntent] = useState<{ mode: 'local' | 'file'; seq: number } | undefined>(undefined);
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const isMac = window.sessionport?.platform === 'darwin';
  const queryClient = useQueryClient();

  const pathsQuery = useQuery({ queryKey: ['paths'], queryFn: api.paths });
  const sessionsQuery = useQuery({ queryKey: ['sessions'], queryFn: api.listSessions });

  // ⌘K / Ctrl+K 打开命令面板（再按一次关闭）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const detected = useMemo(() => {
    const homes = pathsQuery.data?.homes ?? {};
    return Object.entries(homes)
      .filter(([, info]) => info.exists)
      .map(([key]) => HOME_TO_AGENT[key])
      .filter((agent): agent is string => Boolean(agent));
  }, [pathsQuery.data]);

  const prefs = useAgentPreferences(detected);
  const updater = useAppUpdater(locale);
  const prefsReady = prefs.customized || !pathsQuery.isLoading;
  const enabledAgents = prefs.enabled;
  const allSessions = sessionsQuery.data?.sessions ?? [];
  const rootSessions = useMemo(() => filterRootSessions(allSessions), [allSessions]);
  const paletteSessions = useMemo(
    () => filterSessionsByEnabled(rootSessions, enabledAgents, prefsReady),
    [rootSessions, enabledAgents, prefsReady],
  );
  const counts = useMemo(() => countRootSessionsByAgent(allSessions), [allSessions]);

  useEffect(() => {
    if (prefsReady && agentFilter !== null && !enabledAgents.includes(agentFilter)) {
      setAgentFilter(null);
    }
  }, [prefsReady, agentFilter, enabledAgents]);

  const themeIcon = useMemo(() => {
    if (theme === 'light') return <Sun className="h-3.5 w-3.5" />;
    if (theme === 'dark') return <Moon className="h-3.5 w-3.5" />;
    return <Monitor className="h-3.5 w-3.5" />;
  }, [theme]);

  const cycleTheme = (): void => setTheme(nextTheme(theme));
  const navigate = (target: View): void => {
    if (target === 'sessions') setAgentFilter(null);
    setView(target);
  };
  const themeLabel = theme === 'system' ? t('theme.system') : theme === 'light' ? t('theme.light') : t('theme.dark');

  const navBack = (): void => setView('sessions');

  const globalNav = [
    { view: 'sessions' as View, label: t('nav.sessions'), icon: MessagesSquare },
    { view: 'agents' as View, label: t('nav.agents'), icon: Blocks },
    { view: 'migrate' as View, label: t('nav.migrate'), icon: ArrowLeftRight },
  ];

  const rowClass = (selected: boolean): string =>
    cn(
      'group relative flex h-8 w-full items-center gap-2 rounded-control px-2.5 text-body transition-colors app-no-drag',
      selected ? 'bg-sidebar-selected font-medium text-sidebar-foreground' : 'text-sidebar-muted hover:bg-sidebar-row hover:text-sidebar-foreground',
    );

  const sidebarActive = active && (!prefsReady || enabledAgents.includes(active.agent)) ? active : null;

  return (
    <WindowChromeProvider isMac={isMac} sidebarCollapsed={collapsed} onExpandSidebar={() => setCollapsed(false)}>
      <div
        className="flex h-full overflow-hidden bg-background text-foreground"
        data-app-ready={String(!pathsQuery.isLoading && !sessionsQuery.isLoading)}
      >
        <aside className={cn('flex h-full min-h-0 w-sidebar shrink-0 flex-col border-r border-sidebar-border bg-sidebar', collapsed && 'hidden')}>
          <div className={cn('shrink-0', isMac ? 'app-drag h-10' : 'h-3')} />
          <div className="app-drag mb-2 flex shrink-0 items-center gap-2 px-4">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control bg-primary text-primary-foreground">
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-title leading-tight">Sessionport</div>
              <div className="truncate text-caption text-sidebar-muted">{t('app.tagline')}</div>
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="app-no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-sidebar-muted transition-colors hover:bg-sidebar-row hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t('app.collapseSidebar')}
              aria-label={t('app.collapseSidebar')}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* ⌘K 命令面板入口（快捷键的可见提示） */}
          <div className="shrink-0 px-2 pb-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className={cn(rowClass(false), 'justify-start')}
              title={t('palette.openHint', { shortcut: isMac ? '⌘K' : 'Ctrl+K' })}
            >
              <Search className="h-4 w-4 shrink-0 opacity-80" />
              <span className="truncate">{t('palette.open')}</span>
              <span className="ml-auto">
                <Kbd>{isMac ? '⌘K' : 'Ctrl K'}</Kbd>
              </span>
            </button>
          </div>

          {/* 中部可独立滚动：防止 10 个 harness 在 600px 高度下挤掉底部设置/主题栏 */}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
            <div>
              <div className="flex items-center justify-between px-2 pb-1">
                <span className="text-3xs font-medium uppercase tracking-wider text-sidebar-muted">Harness</span>
                <button
                  type="button"
                  onClick={() => setView('settings')}
                  className="app-no-drag text-3xs text-sidebar-muted transition-colors hover:text-sidebar-foreground"
                  title={t('app.manageHarnessHint')}
                >
                  {t('app.manageHarness')}
                </button>
              </div>
              <div className="flex flex-col gap-0.5">
                {enabledAgents.length === 0 ? (
                  <button type="button" onClick={() => setView('settings')} className={cn(rowClass(false), 'justify-start')}>
                    {t('app.noHarness')}
                  </button>
                ) : (
                  enabledAgents.map((agent) => {
                    const selected = view === 'sessions' && agentFilter === agent;
                    const count = counts.get(agent) ?? 0;
                    return (
                      <button
                        key={agent}
                        type="button"
                        data-nav={'agent:' + agent}
                        onClick={() => {
                          setAgentFilter(agent);
                          setView('sessions');
                        }}
                        className={rowClass(selected)}
                        title={agentLabel(agent)}
                      >
                        {selected ? <span className="absolute left-0 top-1.5 h-5 w-0.5 rounded-full bg-ring" /> : null}
                        <AgentGlyph agent={agent} size="sm" />
                        <span className="truncate">{agentLabel(agent)}</span>
                        {count > 0 ? (
                          <span className="ml-auto rounded-full bg-sidebar-row px-1.5 text-3xs tabular-nums text-sidebar-muted">{count}</span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div className="mx-2 my-3 h-px bg-sidebar-border" />

            <nav className="flex flex-col gap-0.5">
              {globalNav.map((item) => {
                const Icon = item.icon;
                const selected =
                  item.view === 'sessions'
                    ? (view === 'sessions' && agentFilter === null) || view === 'reader'
                    : view === item.view;
                return (
                  <button
                    key={item.view}
                    type="button"
                    data-nav={item.view}
                    onClick={() => {
                      if (item.view === 'sessions') setAgentFilter(null);
                      setView(item.view);
                    }}
                    className={rowClass(selected)}
                  >
                    {selected ? <span className="absolute left-0 top-1.5 h-5 w-0.5 rounded-full bg-ring" /> : null}
                    <Icon className="h-4 w-4 shrink-0 opacity-80" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>

            {sidebarActive ? (
              <button
                type="button"
                onClick={() => setView('reader')}
                className="app-no-drag mt-3 flex w-full items-center gap-2 rounded-control border border-sidebar-border/70 bg-sidebar-row/40 px-2.5 py-2 text-left transition-colors hover:bg-sidebar-row"
                title={sidebarActive.nativePath}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ring" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-caption text-sidebar-foreground">{sidebarActive.title ?? sidebarActive.sessionId}</span>
                  <span className="block truncate text-3xs text-sidebar-muted">{agentLabel(sidebarActive.agent)}</span>
                </span>
              </button>
            ) : null}
          </div>

          <div className="mt-auto flex shrink-0 flex-col gap-1.5 border-t border-sidebar-border/60 px-2 pb-2 pt-2">
            <button
              type="button"
              data-nav="settings"
              onClick={() => setView('settings')}
              className={rowClass(view === 'settings')}
            >
              {view === 'settings' ? <span className="absolute left-0 top-1.5 h-5 w-0.5 rounded-full bg-ring" /> : null}
              <Settings2 className="h-4 w-4 shrink-0 opacity-80" />
              <span className="truncate">{t('app.settings')}</span>
              {updater.result?.updateAvailable ? (
                <span className="ml-auto rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary">
                  v{updater.result.latestVersion}
                </span>
              ) : null}
            </button>
            <div className="flex items-center justify-between rounded-control px-1.5">
              <span className="text-3xs text-sidebar-muted">v{pathsQuery.data?.version ?? '—'} · alpha</span>
              <button
                type="button"
                onClick={cycleTheme}
                className="app-no-drag flex h-6 items-center gap-1 rounded px-1.5 text-3xs text-sidebar-muted transition-colors hover:bg-sidebar-row hover:text-sidebar-foreground"
                title={t('theme.title', { mode: themeLabel })}
              >
                {themeIcon}
                <span>{themeLabel}</span>
              </button>
            </div>
          </div>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <AppErrorBoundary
            resetKey={`${view}:${active?.agent ?? ''}:${active?.sessionId ?? ''}:${active?.nativePath ?? ''}`}
            onReset={() => {
              setActive(null);
              setView('sessions');
            }}
            title={t('app.crashTitle')}
            hint={t('app.crashHint')}
            actionLabel={t('app.crashReset')}
          >
            {view === 'sessions' ? (
              <SessionsPage
                enabledAgents={enabledAgents}
                prefsReady={prefsReady}
                agentFilter={agentFilter}
                onAgentFilterChange={setAgentFilter}
                onOpen={(session) => {
                  setActive(session);
                  setView('reader');
                }}
                onMigrate={(session) => {
                  setActive(session);
                  setMigrateIntent((prev) => ({ mode: 'local', seq: (prev?.seq ?? 0) + 1 }));
                  setView('migrate');
                }}
                onImportFile={() => {
                  setMigrateIntent((prev) => ({ mode: 'file', seq: (prev?.seq ?? 0) + 1 }));
                  setView('migrate');
                }}
              />
            ) : null}
            {view === 'agents' ? (
              <AgentsPage
                prefs={prefs}
                onOpenAgent={(agent) => {
                  setAgentFilter(agent);
                  setView('sessions');
                }}
              />
            ) : null}
            {view === 'reader' && active ? (
              <ReaderPage
                session={active}
                onBack={navBack}
                onMigrate={() => {
                  setMigrateIntent((prev) => ({ mode: 'local', seq: (prev?.seq ?? 0) + 1 }));
                  setView('migrate');
                }}
              />
            ) : null}
            {view === 'migrate' ? (
              <MigratePage
                initial={active}
                enabledAgents={enabledAgents}
                prefsReady={prefsReady}
                sourceIntent={migrateIntent}
              />
            ) : null}
            {view === 'settings' ? <SettingsPage theme={theme} onThemeChange={setTheme} prefs={prefs} updater={updater} /> : null}
          </AppErrorBoundary>
        </main>

        {paletteOpen ? (
          <CommandPalette
            sessions={paletteSessions}
            loading={sessionsQuery.isLoading}
            theme={theme}
            onClose={() => setPaletteOpen(false)}
            onOpenSession={(session) => {
              setActive(session);
              setView('reader');
            }}
            onNavigate={navigate}
            onRefreshSessions={() => {
              void queryClient.invalidateQueries({ queryKey: ['sessions'] });
            }}
            onThemeChange={setTheme}
          />
        ) : null}
      </div>
    </WindowChromeProvider>
  );
}

export function App() {
  const { t } = useT();
  const [rootResetSeq, setRootResetSeq] = useState(0);
  return (
    <AppErrorBoundary
      resetKey={`root:${rootResetSeq}`}
      onReset={() => setRootResetSeq((n) => n + 1)}
      title={t('app.crashTitle')}
      hint={t('app.crashHint')}
      actionLabel={t('app.crashReset')}
    >
      <AppInner key={rootResetSeq} />
    </AppErrorBoundary>
  );
}
