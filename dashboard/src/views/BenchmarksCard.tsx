import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { BenchRun } from '../api/types';
import { useT } from '../i18n';

/**
 * EV-002: the newest benchmark, one row per model, best first. A benchmark
 * spends money on the models it names, so it starts from the CLI or the API
 * (admin), never from a click here.
 */
export function BenchmarksCard() {
  const t = useT();
  // undefined = still loading; null = none yet.
  const [run, setRun] = useState<BenchRun | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    api
      .benchmarks()
      .then((r) => alive && setRun(r.runs?.[0] ?? null))
      .catch(() => alive && setRun(null));
    return () => {
      alive = false;
    };
  }, []);

  if (run === undefined) return null;
  return (
    <section className="sec" aria-label={t('benchmarks.title')}>
      <div className="sec-head prov-head">
        <b className="prov-name">{t('benchmarks.title')}</b>
        {run !== null && (
          <span className="dim small">
            {run.status === 'running'
              ? t('benchmarks.running', { done: run.rows.length, total: run.models.length })
              : t('benchmarks.scenarios', { count: run.scenarios.length })}
          </span>
        )}
      </div>
      {run === null ? (
        <p className="line empty">
          {t('benchmarks.empty')} <code dir="ltr">uas eval bench model-a,model-b</code>
        </p>
      ) : (
        <div className="md-table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>{t('benchmarks.model')}</th>
                <th>{t('benchmarks.passed')}</th>
                <th>{t('benchmarks.avgTime')}</th>
                <th>{t('benchmarks.tokens')}</th>
                <th>{t('benchmarks.cost')}</th>
                <th>{t('benchmarks.errors')}</th>
              </tr>
            </thead>
            <tbody>
              {run.rows.map((r) => (
                <tr key={r.model}>
                  <td className="mono" dir="ltr">
                    {r.model}
                  </td>
                  <td>{`${r.passed}/${r.scored}`}</td>
                  <td>{r.errors === r.calls ? '-' : `${(r.avgMs / 1000).toFixed(1)} s`}</td>
                  <td>{(r.inputTokens + r.outputTokens).toLocaleString()}</td>
                  <td>{`$${r.costUsd.toFixed(4)}`}</td>
                  <td>{r.errors > 0 ? `${r.errors} (${r.firstError ?? ''})` : '0'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
