import { PageActions } from '@/components/shell/PageActions';
import { BookOpen, Code, Database, File, Globe, ListChecks, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type {
  AddPlan,
  AutoChange,
  CatalogItem,
  CatalogList,
  InstalledItem,
  PluginChoice,
  ServerHit,
} from '../../../src/ecosystem/store/contract';
import { api, ApiError } from '../api/client';
import { AddCard, type AddChoice } from '../components/AddCard';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { useI18n, type MessageKey } from '../i18n';
import { explain } from '../i18n/explain';
import { MarketplaceView } from './MarketplaceView';

/** One line for what the auto Store did. */
export function autoLine(
  change: AutoChange,
  t: (key: MessageKey, values?: Record<string, string | number>) => string
): string {
  if (change.kind === 'removed') return t('store.autoRemoved', { name: change.name });
  return t(change.off === true ? 'store.autoAddedOff' : 'store.autoAdded', { name: change.name, why: change.why });
}

type Tab = 'discover' | 'installed' | 'add';
const TABS: readonly (readonly [Tab, MessageKey])[] = [
  ['discover', 'store.discover'],
  ['installed', 'store.installed'],
  ['add', 'store.addFrom'],
];
const CATEGORY: Record<string, MessageKey> = {
  coding: 'store.cat.coding',
  research: 'store.cat.research',
  files: 'store.cat.files',
  productivity: 'store.cat.productivity',
  web: 'store.cat.web',
  data: 'store.cat.data',
};
const ICON: Partial<Record<MessageKey, LucideIcon>> = {
  'store.cat.coding': Code,
  'store.cat.research': BookOpen,
  'store.cat.files': File,
  'store.cat.productivity': ListChecks,
  'store.cat.web': Globe,
  'store.cat.data': Database,
};
/** Logos in the app itself, by catalog id. The page draws them in one colour. */
const LOGOS = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../assets/store/*.{svg,png}', { eager: true, query: '?url', import: 'default' })
  ).map(([path, url]) => [path.replace(/^.*\/|\.\w+$/g, ''), url])
);
/** Logos that UAS gets from the web, kept while the app is open. */
const webLogos = new Map<string, Promise<string | undefined>>();
/** A browser opens only 6 connections to UAS, and a slow website must not hold them all. */
const FREE = 3;
let asking = 0;
const waiting: (() => void)[] = [];
function webLogo(input: string): Promise<string | undefined> {
  const old = webLogos.get(input);
  if (old !== undefined) return old;
  const work = (async () => {
    if (asking >= FREE) await new Promise<void>((go) => waiting.push(go));
    else asking++;
    try {
      const logo = await api.storeLogo(input);
      return logo.size > 0 ? URL.createObjectURL(logo) : undefined;
    } catch {
      return undefined;
    } finally {
      const next = waiting.shift();
      if (next === undefined) asking--;
      else next();
    }
  })();
  webLogos.set(input, work);
  return work;
}
/** The logo of an entry, or its first letter. */
function Tile({ input, name }: { input: string; name: string }) {
  // Not by id: a public server (`mcp:…`) could have the id of a known brand.
  const logo = LOGOS[input];
  const [found, setFound] = useState<string>();
  useEffect(() => {
    if (logo !== undefined) return;
    let shown = true;
    void webLogo(input).then((url) => shown && setFound(url));
    return () => {
      shown = false;
    };
  }, [input, logo]);
  return (
    <span className="store-tile" data-web={found !== undefined || undefined} aria-hidden="true">
      {logo !== undefined ? (
        <i style={{ maskImage: `url("${logo}")` }} />
      ) : found !== undefined ? (
        <img src={found} alt="" onError={() => setFound(undefined)} />
      ) : (
        [...name][0]
      )}
    </span>
  );
}
/** The name of a category, with its icon. */
function Category({ label }: { label: MessageKey }) {
  const { t } = useI18n();
  const Icon = ICON[label];
  return (
    <>
      {Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" />}
      {t(label)}
    </>
  );
}
/** What an entry brings, in words that say something to most people. */
const KINDS: readonly (readonly [string, MessageKey])[] = [
  ['skill', 'store.kind.skills'],
  ['agent', 'nav.agents'],
  ['mcp', 'store.kind.server'],
];
const kindsText = (kinds: readonly string[], t: (key: MessageKey) => string): string =>
  KINDS.filter(([kind]) => kinds.includes(kind))
    .map(([, label]) => t(label))
    .join(', ');
interface CardItem {
  id: string;
  /** What the safety card is asked for. */
  input: string;
  name: string;
  description: string;
  sub: ReactNode;
  more?: ReactNode;
}
interface Problem {
  text: string;
  details?: string | undefined;
}

/**
 * The Store: find something, read its safety card, add it. Then
 * switch, update or remove it. The tools for people who make sources (sign,
 * approve, roll back) are in the fold at the end.
 */
export function StoreView({ connection, input: asked = '' }: { connection: ConnectionState; input?: string }) {
  const { t, locale } = useI18n();
  const locked = lockedProps(connection, t);
  const [tab, setTab] = useState<Tab>(asked === '' ? 'discover' : 'add');
  const [catalog, setCatalog] = useState<CatalogList>();
  const [items, setItems] = useState<readonly InstalledItem[]>();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [input, setInput] = useState(asked);
  const [plan, setPlan] = useState<AddPlan>();
  const [choose, setChoose] = useState<PluginChoice['choose']>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState<Problem>();
  const [removing, setRemoving] = useState('');
  const [servers, setServers] = useState<readonly ServerHit[] | undefined>([]);

  const fail = (e: unknown): void => {
    if (e instanceof ApiError && e.short !== '') setProblem({ text: e.short, details: e.details });
    else {
      const known = explain(e, 'store', locale);
      setProblem({ text: known.text, details: known.details });
    }
  };
  /** One action at a time, with its result or its problem on top of the page. */
  async function act(work: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setNotice('');
    setProblem(undefined);
    try {
      setNotice((await work()) ?? '');
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  const load = async (): Promise<void> => setItems((await api.storeInstalled()).items);
  useEffect(() => {
    if (connection !== 'connected') return;
    api.storeCatalog().then(setCatalog).catch(fail);
    load().catch(fail);
  }, [connection]);

  // The public MCP list, after a short pause in typing. It needs 3 letters.
  useEffect(() => {
    const q = query.trim();
    if (tab !== 'discover' || connection !== 'connected' || [...q].length < 3) return setServers([]);
    setServers(undefined);
    let live = true;
    const timer = setTimeout(() => {
      api
        .storeServers(q)
        .then((r) => {
          if (live) setServers(r.servers);
        })
        .catch((error: unknown) => {
          if (live) fail(error);
        });
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, tab, connection]);

  const check = (what: string): Promise<void> =>
    act(async () => {
      setChoose(undefined);
      const { plan: found } = await api.storePlan(what);
      if ('choose' in found) setChoose(found.choose);
      else setPlan(found);
      return undefined;
    });
  const add = (choice: AddChoice): Promise<void> =>
    act(async () => {
      const { item } = await api.storeAdd({ token: plan!.token, ...choice });
      setPlan(undefined);
      setInput('');
      await load();
      return t('store.done', { name: item.name });
    });
  const change = (work: () => Promise<unknown>, done = ''): Promise<void> =>
    act(async () => {
      await work();
      await load();
      return done;
    });

  // `/add x` in a chat: show the card at once.
  useEffect(() => {
    if (asked !== '' && connection === 'connected') void check(asked);
  }, [asked, connection]);

  const loading =
    connection === 'connected' &&
    problem === undefined &&
    ((tab === 'discover' && catalog === undefined) || (tab === 'installed' && items === undefined));
  const have = new Set(items?.map((i) => i.id));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (catalog?.entries ?? [])
    .filter((e) => category === '' || e.category === category)
    .filter((e) => {
      const text = [e.name, e.description, ...e.tags, ...e.kinds].join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => Number(b.popular ?? false) - Number(a.popular ?? false));
  const inCategory = (c: string): CatalogItem[] => shown.filter((e) => e.category === c);
  const categories = Object.keys(CATEGORY).filter((c) => catalog?.entries.some((e) => e.category === c));
  // Popular ones first, then the others by category, the biggest one first. A search or a category is one list.
  const groups = (
    words.length > 0
      ? [['store.discover', shown] as const]
      : category !== ''
        ? [[CATEGORY[category]!, shown] as const]
        : [
            ['store.popular', shown.filter((e) => e.popular === true)] as const,
            ...categories
              .map((c) => [CATEGORY[c]!, inCategory(c).filter((e) => e.popular !== true)] as const)
              .sort((a, b) => b[1].length - a[1].length),
          ]
  ).filter(([, entries]) => entries.length > 0);

  /** One thing to add. Its button covers it all. */
  const card = (e: CardItem): ReactNode => (
    <article key={e.input} className="store-item">
      <Tile input={e.input} name={e.name} />
      <div>
        <h3 dir="auto">{e.name}</h3>
        <p dir="auto" title={e.description}>
          {e.description}
        </p>
        <p className="sub">{e.sub}</p>
      </div>
      <button
        className="btn"
        {...locked}
        disabled={locked.disabled || busy || have.has(e.id)}
        aria-label={`${t(have.has(e.id) ? 'store.added' : 'store.add')}: ${e.name}`}
        onClick={() => void check(e.input)}
      >
        {t(have.has(e.id) ? 'store.added' : 'store.add')}
      </button>
      {e.more}
    </article>
  );
  const serverCard = (s: ServerHit): ReactNode =>
    card({
      ...s,
      sub: (
        <>
          <bdi>{s.from}</bdi>
          {s.keys > 0 && (
            <>
              {' · '}
              <span>{t('store.keys', { n: s.keys })}</span>
            </>
          )}
        </>
      ),
      more: s.others !== undefined && s.others.length > 0 && (
        <Others label={t('store.others', { n: s.others.length })}>{() => s.others?.map(serverCard)}</Others>
      ),
    });

  const messages = (
    <>
      {problem !== undefined && (
        <div role="alert" className="lead err">
          {problem.text}
          {problem.details !== undefined && (
            <details>
              <summary>{t('setup.details')}</summary>
              <span className="mono small">{problem.details}</span>
            </details>
          )}
        </div>
      )}
      <p className="lead" role="status">
        {busy ? t('store.reading') : notice || (loading && t('marketplaceView.loading'))}
      </p>
    </>
  );
  return (
    <div className="stack">
      <PageActions>
        {' '}
        <div className="filters" role="group" aria-label={t('store.title')}>
          {TABS.map(([key, label]) => (
            <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
              {t(label)}
            </button>
          ))}
        </div>
      </PageActions>
      {plan ? (
        <AddCard
          key={plan.token}
          messages={messages}
          dismissible={!busy}
          plan={plan}
          was={items?.find((i) => i.id === plan.id)}
          busy={busy || locked.disabled}
          onAdd={(choice) => void add(choice)}
          onCancel={() => setPlan(undefined)}
        />
      ) : (
        messages
      )}

      {tab === 'discover' && (
        <div className="store">
          <input
            type="search"
            aria-label={t('store.search')}
            placeholder={t('store.search')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setProblem(undefined);
            }}
          />
          <div className="store-cats" role="group" aria-label={t('store.discover')}>
            {['', ...categories].map((c) => (
              <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)}>
                <Category label={c === '' ? 'store.all' : CATEGORY[c]!} />
              </button>
            ))}
          </div>
          {catalog !== undefined && shown.length === 0 && servers?.length === 0 && (
            <p>
              {t('store.none')}{' '}
              <button className="link-btn acc" onClick={() => setTab('add')}>
                {t('store.addFrom')}
              </button>
            </p>
          )}
          {groups.map(([title, entries]) => (
            <section
              key={title}
              className={title === 'store.popular' ? 'store-top' : 'store-group'}
              aria-label={t(title)}
            >
              <h2>
                <Category label={title} />
              </h2>
              <div className="store-grid">
                {entries.map((e) => card({ ...e, input: e.id, sub: kindsText(e.kinds, t) }))}
              </div>
            </section>
          ))}
          {servers !== undefined && servers.length > 0 && (
            <section className="store-group" aria-label={t('store.servers')}>
              <div>
                <h2>
                  {t('store.servers')} <span className="count">{servers.length}</span>
                </h2>
                <p className="store-note">{t('store.unchecked')}</p>
              </div>
              <div className="store-grid">{servers.map(serverCard)}</div>
            </section>
          )}
        </div>
      )}

      {tab === 'add' && (
        <section className="sec" aria-label={t('store.addFrom')}>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && input.trim() !== '') void check(input.trim());
            }}
          >
            <label className="field grow-field">
              {t('store.paste')}
              <input
                className="mono"
                dir="ltr"
                placeholder="github.com/owner/repo"
                value={input}
                onChange={(e) => setInput(e.target.value)}
              />
            </label>
            <button className="btn primary" type="submit" disabled={locked.disabled || busy || input.trim() === ''}>
              {t('store.check')}
            </button>
            <button
              className="btn"
              type="button"
              disabled={locked.disabled || busy}
              onClick={() =>
                void act(async () => {
                  const { path } = await api.storePickFolder();
                  if (path !== null) setInput(path);
                  return undefined;
                })
              }
            >
              {t('store.folder')}
            </button>
          </form>
          {choose !== undefined && (
            <>
              <h3 className="sec-title">{t('store.choose')}</h3>
              <ul className="store-parts">
                {choose.map((c) => (
                  <li key={c.input}>
                    <button
                      className="link-btn acc"
                      disabled={locked.disabled || busy}
                      onClick={() => void check(c.input)}
                    >
                      {c.name}
                    </button>
                    <span className="sub" dir="auto">
                      {c.description}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {tab === 'installed' && (
        <section className="sec" aria-label={t('store.installed')}>
          {items?.length === 0 && (
            <p className="line empty">
              {t('store.empty')}{' '}
              <button className="link-btn acc" onClick={() => setTab('discover')}>
                {t('store.discover')}
              </button>
            </p>
          )}
          {items?.map((i) => (
            <article key={i.id} className="store-row">
              <label className="store-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={i.on}
                  disabled={locked.disabled || busy}
                  aria-label={`${t('store.on')}: ${i.name}`}
                  onChange={() => void change(() => api.storeSwitch(i.id, !i.on))}
                />
                <Tile input={i.logo ?? i.from} name={i.name} />
                <span>
                  <strong dir="auto">{i.name}</strong>
                  {i.auto !== undefined && (
                    <span className="store-auto" title={i.auto.why}>
                      {t('store.byUas')}
                    </span>
                  )}
                  <span className="sub" dir="auto">
                    {i.description !== '' ? i.description : i.from}
                  </span>
                </span>
              </label>
              {i.blocked !== undefined && <p className="warn">{i.blocked}</p>}
              <details>
                <summary>{t('setup.details')}</summary>
                <p className="mono small">
                  {t('store.from')}: <bdi>{i.from}</bdi> · {t('store.version')}: {i.version}
                </p>
                {i.auto !== undefined && <p className="small">{i.auto.why}</p>}
                {i.parts.map((p) => (
                  <label key={p.id} className="store-switch">
                    {p.risky || p.kind === 'mcp' ? (
                      <input
                        type="checkbox"
                        role="switch"
                        checked={p.on}
                        disabled={locked.disabled || busy}
                        aria-label={`${t('store.on')}: ${p.name}`}
                        onChange={() => void change(() => api.storeSwitch(i.id, !p.on, p.id))}
                      />
                    ) : null}
                    <span>
                      {p.kind} · {p.name}
                      {p.risky && <span className="sub">{t('store.canRun')}</span>}
                    </span>
                  </label>
                ))}
              </details>
              <div className="row-actions">
                {i.manual !== true && (
                  <button
                    className="row-btn"
                    disabled={locked.disabled || busy}
                    onClick={() =>
                      void act(async () => {
                        const { plan: next } = await api.storeUpdate(i.id);
                        if (next === undefined) return `${i.name}: ${t('store.latest')}`;
                        setPlan(next);
                        return undefined;
                      })
                    }
                  >
                    {t('store.update')}
                  </button>
                )}
                {removing === i.id ? (
                  <>
                    <span>{t('store.confirmRemove')}</span>
                    <button
                      className="row-btn"
                      disabled={locked.disabled || busy}
                      onClick={() => {
                        setRemoving('');
                        void change(() => api.storeRemove(i.id), t('store.removed', { name: i.name }));
                      }}
                    >
                      {t('store.remove')}
                    </button>
                    <button className="link-btn" onClick={() => setRemoving('')}>
                      {t('store.cancel')}
                    </button>
                  </>
                ) : (
                  <button
                    className="link-btn"
                    disabled={locked.disabled || busy}
                    aria-label={`${t('store.remove')}: ${i.name}`}
                    onClick={() => setRemoving(i.id)}
                  >
                    {t('store.remove')}
                  </button>
                )}
              </div>
            </article>
          ))}
        </section>
      )}

      <MoreTools connection={connection} />
    </div>
  );
}

/** The cards are made when it opens, so their logos are not asked for before. */
function Others({ label, children }: { label: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="store-others" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{label}</summary>
      {open && children()}
    </details>
  );
}

/** Loaded only when opened: most people never need it. */
function MoreTools({ connection }: { connection: ConnectionState }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="adv" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t('setup.more')}</summary>
      {open && <MarketplaceView connection={connection} />}
    </details>
  );
}
