import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { StatusPill } from './components/StatusPill';
import { useConnection } from './hooks/useConnection';
import { useWork } from './hooks/useWork';
import { useTheme } from './hooks/useTheme';
import { approvalOf, providerLabel, sessionRows } from './components/status';
import { api, NO_ANSWER, onPhone, signedInWithSso, UNAUTHORIZED, type SignInMethod } from './api/client';
import { SignIn } from './components/SignIn';
import type { UasId } from './api/types';
import { StatusView } from './views/StatusView';
import { AgentsView } from './views/AgentsView';
import { ModelsView } from './views/ModelsView';
import { RoutingView } from './views/RoutingCard';
import { BenchmarksCard } from './views/BenchmarksCard';
import { HarnessCard } from './views/HarnessCard';
import { SchedulesView } from './views/SchedulesView';
import { SessionsView } from './views/SessionsView';
import { SessionPanel } from './views/SessionPanel';
import { ProjectView } from './views/ProjectView';
import { WorkflowsView } from './views/WorkflowsView';
import { MemoryView } from './views/MemoryView';
import { MonitorView } from './views/MonitorView';
import { PermissionsView } from './views/PermissionsView';
import { OrgView } from './views/OrgView';
import { StoreView, autoLine } from './views/StoreView';
import { ChatView, type AppCommand } from './views/ChatView';
import { CommandBar, type Command } from './components/CommandBar';
import { Shortcuts } from './components/Shortcuts';
import { Tip, type Term } from './components/Tip';
import { GUIDES } from './components/guides';
import { UPDATED } from './components/UpdateCard';
import { inDesktop, tellDesktop, tellNotch } from './desktop';
import { ApiView } from './views/ApiView';
import { ResourcesCard } from './views/ResourcesCard';
import { GeneralView } from './views/GeneralView';
import { ProvidersView } from './views/ProvidersView';
import { footerMode, type FooterMode } from './footerMode';
import { LanguagePicker, useT, type MessageKey } from './i18n';
import { Sidebar } from './components/shell/Sidebar';
import {
  Activity,
  CircleHelp,
  Cpu,
  MessagesSquare,
  Moon,
  Package,
  PanelLeft,
  Settings2,
  Sun,
  Users,
} from 'lucide-react';
import { Button } from './components/ui/button';
import type { ChatSummary } from '../../src/control/chat/contract';

type ViewKey =
  | 'status'
  | 'resources'
  | 'agents'
  | 'models'
  | 'routing'
  | 'tuning'
  | 'sessions'
  | 'project'
  | 'workflows'
  | 'schedules'
  | 'memory'
  | 'monitor'
  | 'permissions'
  | 'org'
  | 'chat'
  | 'marketplace'
  | 'api'
  | 'general'
  | 'providers';

interface NavEntry {
  readonly icon: typeof Users;
  readonly label: MessageKey;
  /** Its pages; the first opens on click. More than one shows a tab row under the header. */
  readonly tabs: readonly [ViewKey, ...ViewKey[]];
  /** Pages for experts: behind an "Advanced" button at the end of the tab row. */
  readonly more?: readonly ViewKey[];
}

/** Chat first. The other pages are tabs of five more entries. */
const CHAT_ENTRY: NavEntry = { icon: MessagesSquare, label: 'chat.title', tabs: ['chat'] };
const NAV: readonly NavEntry[] = [
  CHAT_ENTRY,
  { icon: Package, label: 'store.title', tabs: ['marketplace'] },
  { icon: Users, label: 'nav.agents', tabs: ['agents', 'schedules', 'workflows'] },
  { icon: Cpu, label: 'nav.models', tabs: ['models'], more: ['routing', 'tuning'] },
  {
    icon: Settings2,
    label: 'nav.settings',
    tabs: ['general', 'providers', 'permissions'],
    more: ['org', 'memory', 'project', 'api'],
  },
  { icon: Activity, label: 'nav.status', tabs: ['status', 'resources', 'sessions', 'monitor'] },
];

const pagesOf = (n: NavEntry): readonly ViewKey[] => [...n.tabs, ...(n.more ?? [])];

/** The hard word of a page, explained beside its name. */
const TERM: Partial<Record<ViewKey, Term>> = {
  agents: 'agent',
  workflows: 'workflow',
  models: 'model',
  providers: 'provider',
  permissions: 'policy',
  org: 'audit',
  memory: 'memory',
  project: 'worktree',
  api: 'key',
  sessions: 'session',
  monitor: 'trace',
  status: 'service',
};

/** A tab's name. */
const TAB_LABEL: Record<ViewKey, MessageKey> = {
  chat: 'chat.title',
  status: 'nav.status',
  resources: 'resourcesCard.title',
  agents: 'nav.agents',
  models: 'nav.models',
  routing: 'routingCard.title',
  tuning: 'nav.tuning',
  sessions: 'nav.sessions',
  project: 'nav.project',
  workflows: 'nav.workflows',
  schedules: 'nav.schedules',
  memory: 'nav.memory',
  monitor: 'nav.monitor',
  permissions: 'settings.safety',
  org: 'nav.org',
  marketplace: 'store.title',
  api: 'nav.api',
  general: 'settings.basics',
  providers: 'nav.providers',
};

const MODE: Record<FooterMode, MessageKey> = {
  'local-only': 'mode.local-only',
  hybrid: 'mode.hybrid',
  disconnected: 'mode.disconnected',
};

/** How long a toast stays (2.4 s). */
const TOAST_MS = 2400;

/** HH:MM:SS (24 h, local time), the clock and stale-time format. */
function clockText(d: Date): string {
  return d.toTimeString().slice(0, 8);
}

/** `#chat=<id>` in the address: open that chat. */
function chatInLink(): string | undefined {
  const id = new URLSearchParams(window.location.hash.slice(1)).get('chat');
  if (id === null) return undefined;
  history.replaceState(null, '', window.location.pathname + window.location.search);
  return id;
}

/** The time, once a second; — while the data is not live. Its own component, so only it renders again. */
function Clock({ live }: { live: boolean }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!live) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return <div className="clock">{live ? clockText(now) : '—'}</div>;
}

/** Shared navigation and live connection for all dashboard pages. */
export function App() {
  const { theme, toggle } = useTheme();
  const [view, setView] = useState<ViewKey>(() => (sessionStorage.getItem(UPDATED) === null ? 'chat' : 'general'));
  /** False for a company user: chats read and change files of the server's owner. */
  const [chatting, setChatting] = useState(true);
  const [chatId, setChatId] = useState<string | undefined>(() => chatInLink());
  const [drawer, setDrawer] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [showList, setShowList] = useState(false);
  const [recent, setRecent] = useState<readonly ChatSummary[]>([]);
  const [newChat, setNewChat] = useState(false);
  /** What to look up when the Store opens from a chat (`/add x`). */
  const [storeInput, setStoreInput] = useState('');
  /** The entry whose expert pages are open. */
  const [advanced, setAdvanced] = useState<MessageKey | null>(null);
  const [overlay, setOverlay] = useState<'' | 'commands' | 'keys'>('');
  const [found, setFound] = useState<readonly Command[]>([]);
  const t = useT();
  const { state, refresh, lastOk } = useConnection();
  /** The open page got no answer when it opened. It opens again when UAS is back, or its error would stay. */
  const opened = useRef({ at: 0, missed: false });
  const [openings, setOpenings] = useState(0);
  useEffect(() => {
    // Only a page that just opened: in an older one the user may have typed something.
    const missed = (): void => {
      if (Date.now() - opened.current.at < 2000) opened.current.missed = true;
      void refresh();
    };
    window.addEventListener(NO_ANSWER, missed);
    return () => window.removeEventListener(NO_ANSWER, missed);
  }, [refresh]);
  useLayoutEffect(() => {
    opened.current = { at: Date.now(), missed: false };
  }, [view, openings]);
  useEffect(() => {
    if (state === 'connected' && opened.current.missed) setOpenings((n) => n + 1);
  }, [state]);
  const [remote, setRemote] = useState<readonly UasId[]>([]);
  const [providerCount, setProviderCount] = useState<number>();
  const [needsKey, setNeedsKey] = useState(false);
  const [signIn, setSignIn] = useState<readonly SignInMethod[]>([]);

  // The server refuses this tab's key: offer its company sign-in, when it has one.
  useEffect(() => {
    let asked = false;
    const ask = (): void => {
      if (asked) return;
      asked = true;
      api
        .signInMethods()
        .then((r) => {
          setSignIn(r.methods);
          setNeedsKey(!r.methods.length);
        })
        .catch(() => (asked = false));
    };
    window.addEventListener(UNAUTHORIZED, ask);
    return () => window.removeEventListener(UNAUTHORIZED, ask);
  }, []);

  const signOut = (): void => {
    // After an error too (the login may have ended already): the reload shows the sign-in page.
    void api
      .signOut()
      .catch(() => {})
      .then(() => window.location.reload());
  };

  useEffect(() => {
    if (state !== 'connected') return;
    api
      .providers()
      .then((p) => {
        setRemote(p.remote);
        setProviderCount(p.providers.length);
      })
      .catch(() => {});
    // Settings turns providers on and off.
  }, [state, view]);

  // The desktop app learns from this page if the notch is on.
  useEffect(() => {
    if (state === 'connected' && inDesktop())
      api.settings().then(
        (s) => tellNotch(s.notch),
        () => {}
      );
  }, [state]);

  const mode = footerMode(state, remote);
  const live = state === 'connected';
  const work = useWork(live);
  // The selected session: a row key, or the task id it had before its session was known.
  const [selected, setSelected] = useState<string | null>(null);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const rows =
    work.sessions === null && work.tasks === null
      ? null
      : sessionRows(work.sessions ?? [], work.tasks ?? [], work.approvals);
  const selectedRow = rows?.find((r) => r.key === selected || r.taskId === selected);
  const blocked = work.approvals.length;
  const gate = work.approvals.find((a) => view !== 'chat' || chatId === undefined || a.taskId !== chatId);
  const gateRow = gate !== undefined ? rows?.find((r) => approvalOf(r, [gate]) !== undefined) : undefined;

  const say = (message: string): void => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), TOAST_MS);
    work.refresh();
  };

  // Esc closes the session panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // While the API is unreachable, mark the document so the page dims, the
  // session side panel locks and live actions lock.
  useEffect(() => {
    document.body.classList.toggle('disconnected', !live);
  }, [live]);

  const signingIn = signIn.length > 0;
  // Cmd+K (Ctrl+K) opens the command bar, `?` the list of keys.
  const openCommands = useCallback((): void => {
    setDrawer(false);
    setOverlay('commands');
    api.chats().then(
      (r) =>
        setFound(
          r.chats
            .filter((c) => c.title !== '')
            .map((c) => ({
              id: `chat ${c.id}`,
              label: c.title,
              hint: c.cwd,
              run: () => {
                setChatId(c.id);
                setView('chat');
              },
            }))
        ),
      () => setFound([])
    );
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const typing = e.target instanceof HTMLElement && /^(?:INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openCommands();
      } else if (e.key === '?' && !typing) setOverlay('keys');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openCommands]);
  // A link from the notch or another window: `#chat=<id>`.
  useEffect(() => {
    const onHash = (): void => {
      const id = chatInLink();
      if (id === undefined) return;
      setChatId(id);
      setView('chat');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const onForbidden = useCallback((): void => {
    setChatting(false);
    setView((v) => (v === 'chat' ? 'status' : v));
  }, []);
  const onChatCommand = useCallback((name: AppCommand, args: string): void => {
    if (name === 'models') return setView('models');
    if (name === 'help') return setOverlay('keys');
    if (name === 'settings') return setView(args.startsWith('/settings/prov') ? 'providers' : 'general');
    setStoreInput(name === 'add' ? args : '');
    setView('marketplace');
  }, []);
  useEffect(() => {
    if (!live || !chatting || signingIn) return;
    const stop = new AbortController();
    void api.eventsFollow((event) => {
      if (event.type === 'store.auto' && event.store !== undefined) return say(autoLine(event.store, t));
      if (event.type !== 'chat.status' || !event.chatId || (event.chatId === chatId && view === 'chat')) return;
      api.chats().then(
        ({ chats }) => {
          if (!stop.signal.aborted) setRecent(chats);
        },
        () => {}
      );
    }, stop.signal);
    return () => stop.abort();
  }, [live, chatting, signingIn, chatId, view, t]);
  useEffect(() => {
    if (!drawer) return;
    const close = () => {
      if (window.innerWidth >= 900) setDrawer(false);
    };
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [drawer]);
  const themeButton = (
    <button
      onClick={toggle}
      aria-label={t(theme === 'dark' ? 'app.themeDark' : 'app.themeLight')}
      title={t(theme === 'dark' ? 'app.themeToLight' : 'app.themeToDark')}
    >
      {theme === 'dark' ? <Moon /> : <Sun />}
      <span>{t(theme === 'dark' ? 'app.themeDark' : 'app.themeLight')}</span>
    </button>
  );
  if (signingIn)
    return (
      <main className="setup" id="main">
        <div className="setup-box">
          <div className="setup-head">
            {themeButton}
            <LanguagePicker />
          </div>
          <SignIn methods={signIn} />
        </div>
      </main>
    );
  const nav = chatting ? NAV : NAV.filter((n) => n !== CHAT_ENTRY);
  const entry = nav.find((n) => pagesOf(n).includes(view)) ?? nav.at(-1)!;
  const more = entry.more ?? [];
  const showMore = advanced === entry.label || more.includes(view);
  const tabs = [...entry.tabs, ...(showMore ? more : [])];
  const term = TERM[view];
  // The time goes in a mono span: split the translated sentence around it.
  const [lostBefore = '', lostAfter = ''] = t('app.connectionLost', { time: '\u0000' }).split('\u0000');

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        {t('app.skipToMain')}
      </a>
      <Sidebar
        dark={theme === 'dark'}
        drawer={drawer}
        setDrawer={setDrawer}
        returnFocus={() => menuButton.current?.focus()}
        live={live}
        chats={chatting ? recent : undefined}
        active={view === 'chat' ? chatId : undefined}
        open={(id) => {
          setChatId(id);
          setView('chat');
          setShowList(false);
        }}
        create={() => {
          setNewChat(true);
          setView('chat');
          setShowList(false);
        }}
        search={openCommands}
        all={() => {
          setView('chat');
          setShowList(true);
        }}
        menu={
          <nav className="nav" aria-label={t('nav.primary')}>
            {nav.map((n) => (
              <button
                key={n.label}
                title={t(n.label)}
                aria-label={
                  n.label === 'nav.status' && blocked > 0
                    ? t(n.label) + ' ' + t('app.blockedCount', { count: blocked })
                    : t(n.label)
                }
                aria-current={n === entry ? 'page' : undefined}
                onClick={() => setView(n.tabs[0])}
              >
                <n.icon />
                <span>{t(n.label)}</span>
                {n.label === 'nav.status' && blocked > 0 && (
                  <span className="count" aria-hidden="true">
                    {blocked}
                  </span>
                )}
              </button>
            ))}
          </nav>
        }
        footer={
          <div className="side-foot">
            {/* Not before sign-in: the runtime mode is not known yet. */}
            <div className="connection">
              <span className={mode === 'disconnected' ? 'glyph-off' : 'glyph-on'} aria-hidden="true">
                {mode === 'disconnected' ? '◌' : '●'}
              </span>{' '}
              {t(MODE[mode])}
              {mode === 'hybrid' && ` · ${[...new Set(remote.map(providerLabel))].join(', ')}`}
            </div>
            <div className="host">{window.location.host}</div>
            <div className="tools">
              <Clock live={live} />
              {themeButton}
              <button title={t('help.guides')} aria-label={'? ' + t('help.guides')} onClick={() => setOverlay('keys')}>
                <CircleHelp />
                <span>{t('help.guides')}</span>
              </button>
              {signedInWithSso && (
                <button className="btn" onClick={signOut}>
                  {t('app.signOut')}
                </button>
              )}
            </div>
          </div>
        }
      />
      <div className="page">
        <header className="topbar">
          <button ref={menuButton} className="open-menu" aria-label={t('nav.primary')} onClick={() => setDrawer(true)}>
            <PanelLeft />
          </button>
          <h1>{t(entry.label)}</h1>
          {pagesOf(entry).length === 1 && term !== undefined && <Tip term={term} />}
          {pagesOf(entry).length > 1 && (
            <div className="tab-group" role="group" aria-label={t(entry.label)}>
              <div className="page-tabs">
                {(tabs.length > 1 ? tabs : []).map((k) => (
                  <button key={k} aria-current={view === k ? 'page' : undefined} onClick={() => setView(k)}>
                    {t(TAB_LABEL[k])}
                  </button>
                ))}
                {more.length > 0 && !more.includes(view) && (
                  <button aria-expanded={showMore} onClick={() => setAdvanced(showMore ? null : entry.label)}>
                    {t('app.advanced')} <span aria-hidden="true">{showMore ? '◂' : '▸'}</span>
                  </button>
                )}
              </div>
              {term !== undefined && <Tip key={view} term={term} />}
            </div>
          )}
          <div id="page-actions" />
          <StatusPill state={state} />
        </header>

        {needsKey && onPhone && (
          <div className="banner" role="alert">
            {t('phone.gone')}
          </div>
        )}
        {needsKey && !onPhone && (
          <form
            className="banner"
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get('key');
              if (typeof value === 'string' && value.trim()) {
                sessionStorage.setItem('uas.apiKey', value.trim());
                window.location.reload();
              }
            }}
          >
            <label>
              UAS key <input name="key" type="password" required autoComplete="off" />
            </label>
            <button type="submit">Connect</button>
          </form>
        )}
        {state === 'disconnected' && (
          <div className="banner" role="alert">
            <span aria-hidden="true">◌</span>
            <span>
              {lostBefore}
              <span className="mono">{lastOk !== null ? clockText(lastOk) : t('app.connectionLostBefore')}</span>
              {lostAfter}
            </span>
            <button
              className="link"
              onClick={() => {
                tellDesktop('reconnect'); // the desktop app starts UAS again when it is gone
                void refresh();
              }}
            >
              {t('app.reconnect')}
            </button>
          </div>
        )}

        {state === 'connected' && providerCount === 0 && (
          <div className="banner" role="status">
            <span>{t('providersView.noProvider')}</span>
            <button className="link-btn acc" onClick={() => setView('providers')}>
              {t('providersView.openSettings')}
            </button>
          </div>
        )}

        {/* An open chat shows its own question: do not say it twice. */}
        {gate !== undefined && gateRow !== undefined && (
          <div className="gate-banner" role="region" aria-label={t('approvalsCard.aria')}>
            <span className="gate-chip">{t('chat.waiting')}</span>
            <span className="gate-text" dir="ltr">
              {gate.kind} {gate.action ?? ''}: {gate.target}
            </span>
            <Button size="sm" onClick={() => setSelected(gateRow.key)}>
              {t('gate.review')}
            </Button>
          </div>
        )}

        <main className={view === 'chat' ? 'content chat-content' : 'content'} id="main" tabIndex={-1}>
          {view === 'chat' && chatting && (
            <ChatView
              connection={state}
              openId={chatId}
              onRecent={setRecent}
              listOpen={showList}
              onList={setShowList}
              newChat={newChat}
              onNewChat={setNewChat}
              onOpen={setChatId}
              onCommand={onChatCommand}
              onForbidden={onForbidden}
            />
          )}
          <div
            key={openings}
            className={entry.label === 'nav.settings' ? 'view settings' : 'view'}
            data-page={view}
            hidden={view === 'chat'}
          >
            {view === 'status' && (
              <StatusView connection={state} tasks={work.tasks} onGo={setView} onOpen={setSelected} />
            )}
            {view === 'resources' && <ResourcesCard live={state === 'connected'} />}
            {view === 'agents' && <AgentsView connection={state} tasks={work.tasks} onDone={say} onGo={setView} />}
            {view === 'models' && <ModelsView connection={state} onDone={say} onGo={() => setView('providers')} />}
            {view === 'routing' && <RoutingView connection={state} />}
            {view === 'tuning' && (
              <div className="status">
                <BenchmarksCard />
                <HarnessCard />
              </div>
            )}
            {view === 'sessions' && (
              <SessionsView
                rows={rows}
                live={live}
                selected={selectedRow?.key ?? null}
                onOpen={setSelected}
                onChat={() => setView('chat')}
              />
            )}
            {view === 'project' && <ProjectView connection={state} />}
            {view === 'schedules' && (
              <SchedulesView
                connection={state}
                onOpen={(id) => {
                  setChatId(id);
                  setView('chat');
                }}
              />
            )}
            {view === 'workflows' && (
              <WorkflowsView
                connection={state}
                onGo={() => setView('marketplace')}
                onChat={
                  chatting
                    ? (id) => {
                        setChatId(id);
                        setView('chat');
                      }
                    : undefined
                }
              />
            )}
            {view === 'memory' && <MemoryView connection={state} />}
            {view === 'monitor' && <MonitorView onGo={() => setView('chat')} />}
            {view === 'permissions' && <PermissionsView />}
            {view === 'org' && <OrgView />}
            {view === 'marketplace' && <StoreView connection={state} input={storeInput} />}
            {view === 'api' && <ApiView connection={state} />}
            {view === 'general' && <GeneralView theme={theme} onTheme={toggle} disabled={!live} />}
            {view === 'providers' && <ProvidersView disabled={!live} />}
          </div>
        </main>
      </div>

      {selectedRow !== undefined && (
        <SessionPanel
          row={selectedRow}
          approval={approvalOf(selectedRow, work.approvals)}
          connection={state}
          onClose={() => setSelected(null)}
          onDone={say}
        />
      )}

      {overlay === 'commands' && (
        <CommandBar
          onClose={() => setOverlay('')}
          commands={[
            ...nav.flatMap((n) =>
              pagesOf(n).map((k) => ({
                id: `page ${k}`,
                label: t(TAB_LABEL[k]),
                hint: pagesOf(n).length > 1 ? t(n.label) : undefined,
                run: () => setView(k),
              }))
            ),
            { id: 'keys', label: t('chat.shortcuts'), run: () => setOverlay('keys') },
            ...GUIDES.map((g) => ({
              id: g.url,
              label: t(g.label),
              hint: t('help.guides'),
              run: () => void window.open(g.url, '_blank', 'noreferrer'),
            })),
            ...found,
          ]}
        />
      )}
      {overlay === 'keys' && <Shortcuts onClose={() => setOverlay('')} />}

      {toast !== '' && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
