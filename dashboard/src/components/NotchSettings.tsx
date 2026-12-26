import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { NotchMetric, NotchSettings as Settings } from '../api/types';
import { inDesktop, tellDesktop, tellNotch } from '../desktop';
import { useI18n, type MessageKey } from '../i18n';
import { explain } from '../i18n/explain';

const ITEMS: readonly (readonly [string, MessageKey])[] = [
  ['status', 'notch.status'],
  ['approvals', 'notch.approvals'],
  ['quickAsk', 'notch.quickAsk'],
  ['alerts', 'notch.alerts'],
  ['limits', 'notch.limits'],
  ['resources', 'notch.resources'],
  ['modeSwitch', 'notch.modeSwitch'],
];
/** The numbers the closed bar can show, in the order they are listed. */
const METRICS: readonly (readonly [NotchMetric, MessageKey])[] = [
  ['cpu', 'resourcesCard.cpu'],
  ['gpu', 'resourcesCard.gpu'],
  ['ram', 'resourcesCard.ram'],
  ['disk', 'resourcesCard.disk'],
  ['temp', 'resourcesCard.heat'],
  ['net', 'resourcesCard.net'],
];
const KEYS = ['CmdOrCtrl+Shift+Space', 'CmdOrCtrl+Shift+U', 'Alt+Space', ''];
const mac = /mac/i.test(navigator.userAgent);
const keyText = (keys: string): string =>
  keys === '' ? '—' : keys.replace('CmdOrCtrl', mac ? 'Cmd' : 'Ctrl').replace('Alt', mac ? 'Option' : 'Alt');

/** Settings › Basics: the bar on top of the screen while the desktop app is hidden. */
export function NotchSettings({
  notch,
  onChange,
  disabled,
}: {
  notch: Settings;
  onChange: (next: Settings) => void;
  disabled?: boolean;
}) {
  const { t, locale } = useI18n();
  const [problem, setProblem] = useState('');
  useEffect(() => {
    const taken = (): void => setProblem(t('notch.keysTaken'));
    window.addEventListener('uas-keys-taken', taken);
    return () => window.removeEventListener('uas-keys-taken', taken);
  }, [t]);
  const save = async (change: Partial<Settings>): Promise<void> => {
    setProblem('');
    const next = { ...notch, ...change };
    onChange(next); // at once; it goes back when the save fails
    try {
      await api.saveSettings({ notch: change });
      tellNotch(next);
    } catch (e) {
      onChange(notch);
      setProblem(explain(e, 'notch', locale).text);
    }
  };
  return (
    <section className="sec" aria-label={t('notch.title')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('notch.title')}</h2>
      </div>
      <div className="notch-set">
        <p className="dim">{t(inDesktop() ? 'notch.hint' : 'notch.desktopOnly')}</p>
        <label>
          <input
            type="checkbox"
            disabled={disabled}
            checked={notch.enabled}
            onChange={(e) => void save({ enabled: e.target.checked })}
          />{' '}
          {t('notch.show')}
        </label>
        {notch.enabled && (
          <>
            <fieldset disabled={disabled}>
              <legend>{t('notch.what')}</legend>
              {ITEMS.map(([id, label]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={notch.show.includes(id)}
                    onChange={(e) =>
                      void save({ show: e.target.checked ? [...notch.show, id] : notch.show.filter((x) => x !== id) })
                    }
                  />{' '}
                  {t(label)}
                </label>
              ))}
            </fieldset>
            <fieldset className="form" disabled={disabled}>
              <label className="field">
                {t('notch.hotkey')}
                <select value={notch.hotkey} onChange={(e) => void save({ hotkey: e.target.value })}>
                  {[...new Set([...KEYS, notch.hotkey])].map((k) => (
                    <option key={k} value={k}>
                      {keyText(k)}
                    </option>
                  ))}
                </select>
              </label>
              <p className="faint">
                {t('notch.move')}{' '}
                {notch.at !== null && (
                  <button
                    className="link-btn acc"
                    onClick={() => void save({ at: null }).then(() => tellDesktop('place', { at: '' }))}
                  >
                    {t('notch.toTop')}
                  </button>
                )}
              </p>
              <label className="field">
                {t('notch.bar')}
                <select value={notch.bar} onChange={(e) => void save({ bar: e.target.value as Settings['bar'] })}>
                  <option value="both">{t('notch.barBoth')}</option>
                  <option value="resources">{t('notch.resources')}</option>
                  <option value="limits">{t('notch.limits')}</option>
                  <option value="session">{t('notch.barSession')}</option>
                </select>
              </label>
              {(notch.bar === 'both' || notch.bar === 'resources') && (
                <fieldset>
                  <legend>{t('notch.metrics')}</legend>
                  {METRICS.map(([id, label]) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={notch.metrics.includes(id)}
                        onChange={(e) =>
                          void save({
                            metrics: e.target.checked
                              ? METRICS.map(([m]) => m).filter((m) => m === id || notch.metrics.includes(m))
                              : notch.metrics.filter((m) => m !== id),
                          })
                        }
                      />{' '}
                      {t(label)}
                    </label>
                  ))}
                </fieldset>
              )}
              <label className="field">
                {t('notch.screen')}
                <select
                  value={notch.screen}
                  onChange={(e) => void save({ screen: e.target.value === 'cursor' ? 'cursor' : 'primary' })}
                >
                  <option value="primary">{t('notch.primary')}</option>
                  <option value="cursor">{t('notch.cursor')}</option>
                </select>
              </label>
            </fieldset>
          </>
        )}
        {problem !== '' && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {inDesktop() && notch.enabled && (
          <button className="btn" onClick={() => tellDesktop('quit')}>
            {t('notch.quit')}
          </button>
        )}
      </div>
    </section>
  );
}
