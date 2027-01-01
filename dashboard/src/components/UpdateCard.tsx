import { useEffect, useRef, useState } from 'react';
import type { UpdateState } from '../../../src/control/chat/contract';
import { api } from '../api/client';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';

/** Set just before the page of the new UAS loads: that page opens here again. */
export const UPDATED = 'uas.updated';

/** Settings › Basics: look for a new UAS, and install it. */
export function UpdateCard({ disabled }: { readonly disabled: boolean }) {
  const t = useT();
  const [state, setState] = useState<UpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pid = useRef<number>(undefined);
  const [updated] = useState(() => sessionStorage.getItem(UPDATED) !== null);
  const box = useRef<HTMLElement>(null);
  const working = state !== null && state.phase !== 'idle';

  function show(next: UpdateState): void {
    pid.current ??= next.pid;
    // Another UAS answers: the new one. Its page is new too.
    if (next.pid !== pid.current && working) {
      sessionStorage.setItem(UPDATED, '1');
      return window.location.reload();
    }
    setState(next);
  }
  // While UAS starts again nobody answers: ask again.
  usePoll(() => void api.update().then(show, () => {}), working ? 2000 : 60_000);

  async function act(what: () => Promise<UpdateState>): Promise<void> {
    setBusy(true);
    setError('');
    await what().then(show, (e: unknown) => setError(errText(e)));
    setBusy(false);
  }

  const shown = state !== null;
  useEffect(() => {
    if (shown && updated) box.current?.scrollIntoView({ block: 'center' });
    if (shown) sessionStorage.removeItem(UPDATED);
  }, [shown, updated]);

  if (state === null || state.kind === 'none') return null;
  const { found, phase } = state;
  const newest = found === undefined ? updated && state.error === undefined : found.changes === 0;
  return (
    <section className="sec" aria-label={t('update.title')} ref={box}>
      <div className="sec-head">
        <h2 className="sec-title">{t('update.title')}</h2>
        <span className="faint small" dir="ltr">
          UAS {state.version}
        </span>
      </div>
      <div className="update-box">
        <div role="status">
          {phase !== 'idle' && <p>{t(phase === 'working' ? 'update.working' : 'update.waiting')}</p>}
          {phase === 'idle' && newest && <p>{t('update.none')}</p>}
          {phase === 'idle' && found !== undefined && found.changes > 0 && (
            <>
              {state.kind === 'git' && <p>{t('update.found', { n: found.changes })}</p>}
              <ul className="faint small" dir="ltr">
                {found.notes?.map((note, i) => (
                  <li key={i}>{note}</li>
                ))}
              </ul>
            </>
          )}
          {found?.blocked !== undefined && <p>{t(found.blocked)}</p>}
          {found?.url?.endsWith('.dmg') === true && <p>{t('update.drag')}</p>}
        </div>
        {phase === 'idle' &&
          (found?.url !== undefined ? (
            <a className="btn primary" href={found.url} target="_blank" rel="noreferrer">
              {t('update.download')}
            </a>
          ) : found !== undefined && found.changes > 0 && found.blocked === undefined ? (
            <button className="btn primary" disabled={disabled || busy} onClick={() => void act(api.updateStart)}>
              {t('update.now')}
            </button>
          ) : (
            <button className="btn" disabled={disabled || busy} onClick={() => void act(api.updateCheck)}>
              {t(busy ? 'update.checking' : 'update.check')}
            </button>
          ))}
        {state.error !== undefined && (
          <details className="error">
            <summary>{t(state.error.key)}</summary>
            <pre className="small" dir="ltr">
              {state.error.details}
            </pre>
          </details>
        )}
        {error !== '' && <p className="error">{error}</p>}
      </div>
    </section>
  );
}
