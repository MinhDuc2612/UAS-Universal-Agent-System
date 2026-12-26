import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { errText } from '../hooks/usePoll';
import type { HarnessProposal } from '../api/types';
import { useT, type MessageKey } from '../i18n';

type Action = 'test' | 'approve' | 'reject' | 'rollback';

const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
const STATUS: Record<HarnessProposal['status'], MessageKey> = {
  proposed: 'harness.proposed',
  tested: 'harness.tested',
  'failed-test': 'harness.failedTest',
  applied: 'harness.applied',
  rejected: 'harness.rejected',
  'rolled-back': 'harness.rolledBack',
};

/**
 * EV-003: Harness² suggestions. Each one changes settings only; it is tested
 * on the evals before Approve shows, and one that failed its test never gets
 * an Approve button. Nothing here runs by itself: a person starts each step,
 * and the server lets only an admin write.
 */
export function HarnessCard() {
  const t = useT();
  const [list, setList] = useState<readonly HarnessProposal[] | undefined>(undefined);
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(
    () =>
      api
        .harnessProposals()
        .then((r) => setList(r.proposals ?? []))
        .catch(() => setList((l) => l ?? [])),
    []
  );
  useEffect(() => void load(), [load]);

  // A test, or the check after an apply, runs on the server: look again until it is done.
  const running = (list ?? []).some(
    (p) => p.testing === true || (p.status === 'applied' && p.verify === undefined && p.error === undefined)
  );
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [running, load]);

  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await work();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      void load();
    }
  };
  const suggest = () => run(async () => setNote((await api.harnessPropose(model.trim() || undefined)).note ?? ''));

  if (list === undefined) return null;
  const button = (p: HarnessProposal, action: Action, label: string) => (
    <button className="row-btn" disabled={busy} onClick={() => void run(() => api.harnessAct(p.id, action))}>
      {label}
    </button>
  );
  const result = (p: HarnessProposal): string | null => {
    if (p.testing === true) return t('harness.testing');
    if (p.test === undefined) return null;
    if (p.status === 'failed-test')
      return p.test.regressions.length > 0
        ? t('harness.failed', { scenarios: p.test.regressions.join(', ') })
        : t('harness.failedNone');
    return t('harness.evals', {
      now: p.test.before.passed,
      nowTotal: p.test.before.total,
      after: p.test.after.passed,
      afterTotal: p.test.after.total,
    });
  };

  return (
    <section className="sec" aria-label={t('harness.title')}>
      <div className="sec-head prov-head">
        <b className="prov-name">{t('harness.title')}</b>
      </div>
      <div className="filters">
        <div className="field">
          <label htmlFor="harness-model">{t('harness.model')}</label>
          <input
            id="harness-model"
            dir="ltr"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={busy}
          />
        </div>
        <button className="row-btn" disabled={busy} onClick={() => void suggest()}>
          {t('harness.suggest')}
        </button>
      </div>
      {error !== '' && (
        <p role="alert" className="err">
          {error}
        </p>
      )}
      {note !== '' && <p className="line dim">{note}</p>}
      {list.length === 0 && <p className="line empty">{t('harness.empty')}</p>}
      {list.map((p) => (
        <article key={p.id} className="line" aria-label={p.id}>
          <p>
            <b>{t(STATUS[p.status])}</b> <span className="dim small">{p.reason}</span>
          </p>
          <div className="md-table" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>{t('harness.setting')}</th>
                  <th>{t('harness.now')}</th>
                  <th>{t('harness.new')}</th>
                </tr>
              </thead>
              <tbody>
                {p.changes.map((c) => (
                  <tr key={c.setting}>
                    <td className="mono" dir="ltr">
                      {c.setting}
                    </td>
                    <td className="mono" dir="ltr">
                      {c.from === null ? t('harness.notSet') : show(c.from)}
                    </td>
                    <td className="mono" dir="ltr">
                      {show(c.to)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result(p) !== null && <p className="dim small">{result(p)}</p>}
          {p.backup && (
            <p className="dim small break-all">
              {t('harness.backup')} <code dir="ltr">{p.backup}</code>
            </p>
          )}
          {p.verify !== undefined && (
            <p className="dim small">{t('harness.verified', { passed: p.verify.passed, total: p.verify.total })}</p>
          )}
          {p.error !== undefined && <p className="dim small">{p.error}</p>}
          <span className="row-actions">
            {p.status === 'proposed' && p.testing !== true && button(p, 'test', t('harness.test'))}
            {p.status === 'tested' && button(p, 'approve', t('harness.approve'))}
            {['proposed', 'tested', 'failed-test'].includes(p.status) &&
              p.testing !== true &&
              button(p, 'reject', t('harness.reject'))}
            {p.status === 'applied' && button(p, 'rollback', t('harness.rollback'))}
          </span>
        </article>
      ))}
    </section>
  );
}
