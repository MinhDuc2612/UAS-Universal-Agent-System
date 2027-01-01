import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { CostInfo, DoctorCheck, ModelCapabilities, ModelInfo, ProviderDetail, TaskInfo } from '../api/types';
import { ST, modelProvider, providerLabel, shortId, shownState } from '../components/status';
import type { ConnectionState } from '../hooks/useConnection';
import { errText, usePoll } from '../hooks/usePoll';
import { ctxLabel } from './ModelsView';
import { isMessageKey, useI18n, useT } from '../i18n';
import { explain } from '../i18n/explain';
import { Tip } from '../components/Tip';
import { WorkItemsCard } from './StatusCards';

type Cell = 'sessions' | 'models' | 'cost' | 'checks';

/** One row of a summary cell's detail table (columns: 150px · 112px · text · 170px). */
interface DetailRow {
  a: string;
  cls: string;
  b: string;
  t: string;
  r: string;
  go?: () => void;
}

const DASH = '—';
const usd = (n: number): string => `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
const ctx = (tokens: number | undefined): string => (tokens === undefined ? DASH : ctxLabel(tokens));
/** Detected capabilities as the design's short words. */
const CAPS: Array<[keyof ModelCapabilities, string]> = [
  ['toolCalling', 'tools'],
  ['streaming', 'streaming'],
  ['multimodal', 'vision'],
  ['structuredOutput', 'json'],
];

/**
 * Status page: one plain line, each problem with its fix, and the
 * active sessions. The numbers sit under "Details" (CC-021): a summary strip (sessions, models,
 * cost, checks) whose cells open a detail table, the active sessions,
 * `uas doctor`, and the machine's resources. Real API data only: `—` when unknown.
 * The tasks come from App (`useWork`); a session row opens the side panel (CC-022).
 */
export function StatusView({
  connection,
  tasks,
  onGo,
  onOpen,
}: {
  connection: ConnectionState;
  tasks: readonly TaskInfo[] | null;
  onGo: (view: 'sessions' | 'providers' | 'chat') => void;
  /** Open a session in the side panel: its session id, or the task id while the session is not known. */
  onOpen: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const live = connection === 'connected';
  const [cost, setCost] = useState<CostInfo | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[] | null>(null);
  const [providers, setProviders] = useState<readonly ProviderDetail[]>([]);
  const [checks, setChecks] = useState<readonly DoctorCheck[] | null>(null);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [open, setOpen] = useState<Cell | null>(null);

  const [fixing, setFixing] = useState(false);
  const [note, setNote] = useState('');
  const [trouble, setTrouble] = useState('');
  /** The fast checks first. Then the same with the MCP servers, which take some seconds to start. */
  const look = useCallback(async (): Promise<void> => {
    try {
      setChecks((await api.doctor()).checks);
      setDoctorError(null);
      setChecks((await api.doctor(true)).checks);
    } catch (e) {
      setDoctorError(errText(e));
    }
  }, []);
  const fix = (what: string): void => {
    setFixing(true);
    setNote('');
    setTrouble('');
    api
      .doctorFix(what)
      .then(() => setNote(t('status.fixed')))
      .catch((e: unknown) =>
        setTrouble(e instanceof ApiError && e.short !== '' ? e.short : explain(e, 'doctor', locale).text)
      )
      .then(look)
      .finally(() => setFixing(false));
  };

  // Cost changes while you look; the rest is read once per connection.
  usePoll(
    () => {
      api
        .cost()
        .then(setCost)
        .catch(() => {});
    },
    3000,
    live
  );
  useEffect(() => {
    if (!live) return;
    api
      .models()
      .then((r) => setModels(r.models))
      .catch(() => {});
    api
      .providers()
      .then((r) => setProviders(r.details))
      .catch(() => {});
    void look();
  }, [live, look]);

  const count = (state: TaskInfo['state']): number => tasks?.filter((x) => x.state === state).length ?? 0;
  const keyOf = (x: TaskInfo): string => x.sessionId ?? x.id;
  const stale = new Set(providers.filter((p) => p.reachable === false).map((p) => p.id));
  const fails = checks?.filter((c) => !c.ok).length ?? 0;
  const limit = (value: number | undefined, show: (n: number) => string): string =>
    value !== undefined ? t('costCard.limit', { value: show(value) }) : t('costCard.noLimit');

  const cells: Array<{ key: Cell; label: string; value: string; cls: string; sub: string }> = [
    {
      key: 'sessions',
      label: t('statusView.sessions'),
      value: tasks === null ? DASH : t('statusView.running', { count: count('running') }),
      cls: 'acc',
      sub: tasks === null ? '' : t('statusView.blockedFailed', { blocked: count('blocked'), failed: count('failed') }),
    },
    {
      key: 'models',
      label: t('nav.models'),
      value:
        models === null
          ? DASH
          : `${models.filter((m) => !stale.has(modelProvider(m, providers) ?? '')).length}/${models.length}`,
      cls: '',
      sub:
        models === null || models.length === 0
          ? ''
          : stale.size > 0
            ? t('statusView.stale', { names: [...stale].map(providerLabel).join(', ') })
            : t('statusView.allReachable'),
    },
    {
      key: 'cost',
      label: t('costCard.title'),
      value: cost === null ? DASH : usd(cost.used.costUsd),
      cls: '',
      sub: cost === null ? '' : `${limit(cost.limits.maxCostUsd, usd)} · ${t('statusView.sinceStart')}`,
    },
    {
      key: 'checks',
      label: t('doctorCard.checks'),
      value: checks === null ? DASH : `${checks.length - fails}/${checks.length}`,
      cls: fails > 0 ? 'warn' : '',
      sub: checks === null ? '' : fails > 0 ? t('statusView.warnCount', { count: fails }) : t('statusView.allPass'),
    },
  ];

  const detailRows = (cell: Cell): DetailRow[] => {
    switch (cell) {
      case 'sessions':
        return (tasks ?? []).map((x) => {
          const s = ST[shownState(x.state, live)];
          return {
            a: `${s.glyph} ${t(s.label)}`,
            cls: s.cls,
            b: shortId(keyOf(x)),
            t: x.task,
            r: t('statusView.agentIter', { agent: x.agent ?? DASH, iteration: x.iteration }),
            go: () => onOpen(keyOf(x)),
          };
        });
      case 'models':
        return (models ?? []).map((m) => {
          const p = modelProvider(m, providers) ?? '';
          const up = live && !stale.has(p);
          const remote = providers.find((d) => d.id === p)?.remote;
          const caps = CAPS.filter(([k]) => m.capabilities[k]).map(([, c]) => c);
          return {
            a: `${up ? '●' : '◌'} ${providerLabel(p)}`,
            cls: up ? 'acc' : 'faint',
            b: remote === undefined ? '' : t(remote ? 'statusView.hosted' : 'statusView.local'),
            t: [m.id.slice(p.length + 1), ...caps].join('  '),
            r: ctx(m.maxContextTokens),
          };
        });
      case 'cost': {
        if (cost === null) return [];
        const { used, limits } = cost;
        return [
          { a: t('costCard.spentSinceStart'), cls: '', b: usd(used.costUsd), t: '', r: limit(limits.maxCostUsd, usd) },
          { a: t('costCard.modelCalls'), cls: '', b: String(used.calls), t: '', r: limit(limits.maxCalls, String) },
          {
            a: t('costCard.tokens'),
            cls: '',
            b: used.totalTokens.toLocaleString(),
            t: t('costCard.tokenBreakdown', {
              input: used.inputTokens.toLocaleString(),
              output: used.outputTokens.toLocaleString(),
            }),
            r: limit(limits.maxTotalTokens, (n) => n.toLocaleString()),
          },
        ];
      }
      case 'checks':
        return (checks ?? []).map((c) => ({
          a: `${c.ok ? '✓' : '!'} ${c.name}`,
          cls: c.ok ? 'dim' : 'warn',
          b: t(c.ok ? 'statusView.pass' : 'statusView.warn'),
          t: c.detail,
          r: '',
        }));
    }
  };

  const openCell = cells.find((c) => c.key === open);
  const rows = open !== null ? detailRows(open) : [];
  const active = (tasks ?? []).filter((x) => x.state === 'running' || x.state === 'blocked');

  const problems = checks?.filter((c) => !c.ok) ?? [];

  return (
    <div className="status">
      <section className="sec health" aria-label={t('nav.status')}>
        <div className="sec-head">
          <h2 className={checks === null ? '' : problems.length === 0 ? 'ok' : 'warn'} aria-live="polite">
            {checks === null
              ? doctorError === null
                ? t('doctorCard.running')
                : t('doctorCard.failed', { error: doctorError })
              : problems.length === 0
                ? `✓ ${t('status.ok')}`
                : t('status.problems', { count: problems.length })}
          </h2>
        </div>
        {note !== '' && (
          <p className="line ok" role="status">
            {note}
          </p>
        )}
        {trouble !== '' && (
          <p className="line error" role="alert">
            {trouble}
          </p>
        )}
        {problems.map((c) => (
          <Problem key={c.name + (c.key ?? '')} check={c} busy={fixing} onGo={onGo} onFix={fix} />
        ))}
      </section>

      <section className="sec" aria-label={t('statusView.activeSessions')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('statusView.activeSessions')}</h2>
          <span className="count">{active.length}</span>
          <button className="link-btn acc" onClick={() => onGo('sessions')}>
            {t('statusView.allSessions')}
          </button>
        </div>
        {active.length === 0 && (
          <p className="line empty">
            {t('statusView.noActive')}{' '}
            <button className="link-btn acc" onClick={() => onGo('chat')}>
              {t('chat.new')}
            </button>
          </p>
        )}
        {active.map((x) => {
          const s = ST[shownState(x.state, live)];
          return (
            <button key={x.id} className="line active-row" onClick={() => onOpen(keyOf(x))}>
              <span className={`nowrap ${s.cls}`}>
                {s.glyph} {t(s.label)}
              </span>
              <span className="ellipsis" title={x.task} dir="auto">
                {x.task}
              </span>
              <span className="mono faint">{shortId(keyOf(x))}</span>
            </button>
          );
        })}
      </section>

      <details className="adv">
        <summary>{t('setup.details')}</summary>
        <div className="strip" role="group" aria-label={t('statusView.summary')}>
          {cells.map((c) => (
            <button
              key={c.key}
              className="cell"
              aria-expanded={open === c.key}
              onClick={() => setOpen(open === c.key ? null : c.key)}
            >
              <span className="cell-key">{c.label}</span>
              <span className={`cell-value ${c.cls}`} dir={c.key === 'sessions' ? undefined : 'ltr'}>
                {c.value}
              </span>
              <span className="cell-sub" title={c.sub}>
                {c.sub}
              </span>
              <span className="caret" aria-hidden="true">
                {open === c.key ? '▲' : '▼'}
              </span>
            </button>
          ))}
        </div>

        {openCell !== undefined && (
          <section className="sec detail">
            <div className="sec-head">
              <h2 className="sec-title">{t('statusView.detail', { name: openCell.label })}</h2>
              {open === 'cost' && <Tip term="token" />}
              <button className="link-btn" onClick={() => setOpen(null)}>
                {t('statusView.close')}
              </button>
            </div>
            {rows.length === 0 && <p className="line empty">{t('statusView.nothing')}</p>}
            {rows.map((d, i) => {
              const cols = (
                <>
                  <span className={`nowrap ${d.cls}`}>{d.a}</span>
                  <span className="mono faint">{d.b}</span>
                  <span className="mono ink2 wrap" dir="auto">
                    {d.t}
                  </span>
                  <span className="mono dim end">{d.r}</span>
                </>
              );
              return d.go !== undefined ? (
                <button key={i} className="line detail-row" onClick={d.go}>
                  {cols}
                </button>
              ) : (
                <div key={i} className="line detail-row">
                  {cols}
                </div>
              );
            })}
          </section>
        )}

        <section className="sec">
          <div className="sec-head">
            <h2 className="sec-title">uas doctor</h2>
            {checks !== null && (
              <span className="mono faint">
                {t('statusView.passWarn', { pass: checks.length - fails, warn: fails })}
              </span>
            )}
          </div>
          {doctorError !== null ? (
            <p className="line empty error">{t('doctorCard.failed', { error: doctorError })}</p>
          ) : checks === null ? (
            <p className="line empty">{t('doctorCard.running')}</p>
          ) : (
            checks.map((c) => (
              <div key={c.name} className="line doctor-row">
                <span className={`mono ${c.ok ? 'dim' : 'warn'}`}>{c.ok ? '✓' : '!'}</span>
                <span className="ink2" dir="auto">
                  {c.name}
                </span>
                <span className="mono dim wrap" dir="auto">
                  {c.detail}
                </span>
              </div>
            ))
          )}
        </section>

        <WorkItemsCard />
      </details>
    </div>
  );
}

/** One problem: what is wrong in plain words, and the one thing to do about it. */
function Problem({
  check,
  busy,
  onGo,
  onFix,
}: {
  check: DoctorCheck;
  busy: boolean;
  onGo: (view: 'providers') => void;
  onFix: (fix: string) => void;
}) {
  const t = useT();
  const [sure, setSure] = useState(false);
  const { action, key, values, detail, name } = check;
  const label = isMessageKey(action?.label) ? t(action.label) : t('status.fix');
  return (
    <div className="problem">
      <span className="warn" aria-hidden="true">
        !
      </span>
      <div>
        <p>{isMessageKey(key) ? t(key, values) : `${name}: ${detail}`}</p>
        {sure && action?.fix !== undefined && (
          <p>
            {t('status.sure')}{' '}
            <button className="btn primary" disabled={busy} autoFocus onClick={() => onFix(action.fix!)}>
              {t('chat.yes')}
            </button>{' '}
            <button className="btn" disabled={busy} onClick={() => setSure(false)}>
              {t('store.cancel')}
            </button>
          </p>
        )}
      </div>
      {action?.fix !== undefined && !sure && (
        <button className="btn" disabled={busy} onClick={() => setSure(true)}>
          {label}
        </button>
      )}
      {action?.fix === undefined && action?.route !== undefined && (
        <button className="btn" onClick={() => onGo('providers')}>
          {label}
        </button>
      )}
    </div>
  );
}
