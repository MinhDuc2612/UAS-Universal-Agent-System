import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { TraceFilter, TraceTotals } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT, type MessageKey } from '../i18n';

const POLL_MS = 5000;
const STATES: Array<[string | undefined, MessageKey]> = [
  [undefined, 'sessionsView.filterAll'],
  ['completed', 'run.done'],
  ['failed', 'run.failed'],
  ['running', 'run.running'],
];
const pct = (r: number): string => `${Math.round(r * 100)}%`;
const usd = (n: number): string => `$${n.toFixed(4)}`;
const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])].sort();

/**
 * EV-004: totals over the traced runs: the failure rate per tool and per
 * model, and the cost per agent, filtered by model, agent and state.
 */
export function TraceTotalsCard() {
  const t = useT();
  const [filter, setFilter] = useState<TraceFilter>({});
  const [totals, setTotals] = useState<TraceTotals | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Every model and agent seen, so a filter can change to another one.
  const [seen, setSeen] = useState<{ models: string[]; agents: string[] }>({ models: [], agents: [] });

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .observability(filter)
        .then((r) => {
          if (!alive || r.totals === undefined) return;
          const got = r.totals;
          setTotals(got);
          setError(null);
          setSeen((s) => ({
            models: union(
              s.models,
              got.models.map((m) => m.model)
            ),
            agents: union(
              s.agents,
              got.agents.map((a) => a.agent)
            ),
          }));
        })
        .catch((e: unknown) => alive && setError(errText(e)));
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [filter]);

  const pick = (key: keyof TraceFilter, value: string | undefined) => {
    const next = { ...filter };
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
    setFilter(next);
  };
  const select = (key: 'model' | 'agent', label: MessageKey, options: readonly string[]) => (
    <div className="field">
      <label htmlFor={`tt-${key}`}>{t(label)}</label>
      <select id={`tt-${key}`} value={filter[key] ?? ''} onChange={(e) => pick(key, e.target.value)}>
        <option value="">{t('sessionsView.filterAll')}</option>
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </div>
  );

  if (totals === null && error === null) return null;
  return (
    <section className="sec" aria-label={t('traceTotals.title')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('traceTotals.title')}</h2>
        {totals !== null && (
          <span className="dim">
            {t('traceTotals.summary', { runs: totals.runs, failed: totals.failed, cost: usd(totals.costUsd) })}
          </span>
        )}
      </div>
      <div className="filters" role="group" aria-label={t('monitorView.colState')}>
        {STATES.map(([state, label]) => (
          <button key={label} aria-pressed={filter.state === state} onClick={() => pick('state', state)}>
            {t(label)}
          </button>
        ))}
      </div>
      {select('model', 'benchmarks.model', seen.models)}
      {select('agent', 'agentsView.colAgent', seen.agents)}
      {error !== null && <p className="line error">{error}</p>}
      {totals !== null &&
        (totals.runs === 0 ? (
          <p className="line empty">{t('traceTotals.empty')}</p>
        ) : (
          <>
            {totals.tools.length > 0 && (
              <table className="md-table" aria-label={t('traceTotals.tool')}>
                <thead>
                  <tr>
                    <th>{t('traceTotals.tool')}</th>
                    <th>{t('traceTotals.calls')}</th>
                    <th>{t('run.failed')}</th>
                    <th>{t('traceTotals.failureRate')}</th>
                  </tr>
                </thead>
                <tbody>
                  {totals.tools.map((r) => (
                    <tr key={r.tool}>
                      <td className="mono">{r.tool}</td>
                      <td>{r.calls.toLocaleString()}</td>
                      <td>{r.failures.toLocaleString()}</td>
                      <td>{pct(r.failureRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <table className="md-table" aria-label={t('benchmarks.model')}>
              <thead>
                <tr>
                  <th>{t('benchmarks.model')}</th>
                  <th>{t('traceTotals.runs')}</th>
                  <th>{t('run.failed')}</th>
                  <th>{t('traceTotals.failureRate')}</th>
                  <th>{t('benchmarks.cost')}</th>
                </tr>
              </thead>
              <tbody>
                {totals.models.map((r) => (
                  <tr key={r.model}>
                    <td className="mono">{r.model}</td>
                    <td>{r.runs.toLocaleString()}</td>
                    <td>{r.failed.toLocaleString()}</td>
                    <td>{pct(r.failureRate)}</td>
                    <td>{usd(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="md-table" aria-label={t('agentsView.colAgent')}>
              <thead>
                <tr>
                  <th>{t('agentsView.colAgent')}</th>
                  <th>{t('traceTotals.runs')}</th>
                  <th>{t('benchmarks.tokens')}</th>
                  <th>{t('benchmarks.cost')}</th>
                </tr>
              </thead>
              <tbody>
                {totals.agents.map((r) => (
                  <tr key={r.agent}>
                    <td className="mono">{r.agent}</td>
                    <td>{r.runs.toLocaleString()}</td>
                    <td>{r.tokens.toLocaleString()}</td>
                    <td>{usd(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ))}
    </section>
  );
}
