import { useRef, useState } from 'react';
import { api, type PicturesChange } from '../api/client';
import type { ModelInfo, SettingsInfo } from '../api/types';
import { usePoll, errText } from '../hooks/usePoll';
import type { Theme } from '../hooks/useTheme';
import { LanguagePicker, useT, type MessageKey } from '../i18n';
import { saveFox } from '../components/Fox';
import { NotchSettings } from '../components/NotchSettings';
import { PhoneAccess } from '../components/PhoneAccess';
import { SharePictures } from '../components/SharePictures';
import { Tip } from '../components/Tip';
import { UpdateCard } from '../components/UpdateCard';

/** Settings › General: default model, per-task spending, language and theme. */
interface Props {
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly disabled?: boolean;
}

export function GeneralView({ theme, onTheme, disabled }: Props) {
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  /** What is typed; null: the saved limit. The page reads the settings again and again, and must not take it away. */
  const [typed, setTyped] = useState<string | null>(null);
  const limit = typed ?? info?.spendingLimit.perTaskUsd?.toString() ?? '';
  const limitBox = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const t = useT();
  usePoll(() => {
    api
      .settings()
      .then(setInfo)
      .catch((e: unknown) => {
        if (info === null) setError(errText(e)); // later, the top of the page says it
      });
    api
      .models()
      .then((result) => setModels(result.models))
      .catch(() => {});
  }, 30_000);

  async function saveDefault(id: string): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ defaultModel: id === '' ? null : id });
      setMessage(t('general.saved'));
      setInfo((old) => (old === null ? old : { ...old, defaultModel: id === '' ? null : id }));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function saveMode(mode: string): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ defaultMode: mode });
      setMessage(t('general.saved'));
      setInfo((old) => (old === null ? old : { ...old, defaultMode: mode }));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function saveBehavior(
    change: Partial<
      Pick<SettingsInfo, 'absolute' | 'checks' | 'compare' | 'escalateModel' | 'autoAdd' | 'autoUse' | 'autoOn'>
    >
  ) {
    setError('');
    try {
      await api.saveSettings(change);
      setMessage(t('general.saved'));
      setInfo((old) => (old === null ? old : { ...old, ...change }));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function toggleFox(fox: boolean): Promise<void> {
    setError('');
    try {
      await saveFox(fox);
      setInfo((old) => (old === null ? old : { ...old, fox }));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function savePictures(change: PicturesChange): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ pictures: change });
      setMessage(t('general.saved'));
      setInfo(await api.settings()); // the service makes the code
    } catch (e) {
      setError(errText(e));
    }
  }

  async function savePhone(phone: boolean): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ phone });
      setInfo(await api.settings()); // the service makes the link
    } catch (e) {
      setError(errText(e));
    }
  }

  async function saveLimit(): Promise<void> {
    setError('');
    setMessage('');
    // Text that is no number must not remove the limit.
    if (limitBox.current?.validity.valid === false) return setError(t('msg.invalid'));
    try {
      const perTaskUsd = limit.trim() === '' ? undefined : Number(limit.replace(',', '.'));
      await api.saveSettings({ spendingLimit: perTaskUsd ?? null });
      setInfo((old) =>
        old === null ? old : { ...old, spendingLimit: perTaskUsd === undefined ? {} : { perTaskUsd } }
      );
      setTyped(null);
      setMessage(t('general.saved'));
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <div className="basics">
      <section className="sec" aria-label={t('general.defaultModel')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.defaultModel')}</h2>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="general-model" className="sr-only">
              {t('general.defaultModel')}
            </label>
            <select
              id="general-model"
              disabled={disabled}
              value={info?.defaultModel ?? ''}
              onChange={(e) => void saveDefault(e.target.value)}
            >
              <option value="">{t('general.noDefault')}</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {info !== null && info.modes.length > 0 && (
        <section className="sec" aria-label={t('general.defaultMode')}>
          <div className="sec-head">
            <h2 className="sec-title">{t('general.defaultMode')}</h2>
            <Tip term="mode" />
            <span className="faint small">{t(`setup.hint.${info.defaultMode}` as MessageKey)}</span>
          </div>
          <div className="form">
            <div className="field grow-field">
              <label htmlFor="general-mode" className="sr-only">
                {t('general.defaultMode')}
              </label>
              <select
                id="general-mode"
                disabled={disabled}
                value={info.defaultMode}
                onChange={(e) => void saveMode(e.target.value)}
              >
                {info.modes.map((m) => (
                  <option key={m} value={m}>
                    {t(`setup.${m}` as MessageKey)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>
      )}

      {info !== null && (
        <section className="sec" aria-label={t('general.behavior')}>
          <div className="sec-head">
            <h2 className="sec-title">{t('general.behavior')}</h2>
          </div>
          <fieldset className="behavior-set" disabled={disabled}>
            <label>
              <input
                type="checkbox"
                checked={info.absolute}
                onChange={(e) => void saveBehavior({ absolute: e.target.checked })}
              />{' '}
              {t('general.absolute')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={info.checks}
                onChange={(e) => void saveBehavior({ checks: e.target.checked })}
              />{' '}
              {t('general.checks')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={info.compare}
                onChange={(e) => void saveBehavior({ compare: e.target.checked })}
              />{' '}
              {t('general.compare')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={info.autoAdd}
                onChange={(e) => void saveBehavior({ autoAdd: e.target.checked })}
              />{' '}
              {t('general.autoAdd')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={info.autoUse}
                onChange={(e) => void saveBehavior({ autoUse: e.target.checked })}
              />{' '}
              {t('general.autoUse')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={info.autoOn}
                onChange={(e) => void saveBehavior({ autoOn: e.target.checked })}
              />{' '}
              {t('general.autoOn')}
            </label>
            {info.checks && (
              <label>
                {t('general.escalate')}{' '}
                <select
                  value={info.escalateModel ?? ''}
                  onChange={(e) => void saveBehavior({ escalateModel: e.target.value === '' ? null : e.target.value })}
                >
                  <option value="">{t('general.escalateNone')}</option>
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
        </section>
      )}

      {info?.pictures !== undefined && (
        <section className="sec" aria-label={t('pic.title')}>
          <div className="sec-head">
            <h2 className="sec-title">{t('pic.title')}</h2>
          </div>
          <fieldset className="behavior-set" disabled={disabled}>
            <label>
              <input
                type="checkbox"
                checked={info.pictures.on}
                onChange={(e) => void savePictures({ on: e.target.checked })}
              />{' '}
              {t('pic.on')}
            </label>
            {info.pictures.there != null ? (
              <span className="picture-folder">
                {t('share.using', { name: info.pictures.there })}{' '}
                <button
                  type="button"
                  className="link-btn acc"
                  onClick={() => void savePictures({ there: null, on: false })}
                >
                  {t('store.remove')}
                </button>
              </span>
            ) : (
              <span className="picture-folder">
                {t('pic.folder')}:{' '}
                <span className="mono small" dir="ltr">
                  {info.pictures.folder ?? '—'}
                </span>{' '}
                <button
                  type="button"
                  className="link-btn acc"
                  onClick={() =>
                    void api.storePickFolder().then(
                      ({ path }) => (path === null ? undefined : savePictures({ folder: path, on: true })),
                      (e: unknown) => setError(errText(e))
                    )
                  }
                >
                  {t('pic.choose')}
                </button>
              </span>
            )}
            {info.pictures.there === null && (
              <SharePictures pictures={info.pictures} onSave={(change) => void savePictures(change)} />
            )}
          </fieldset>
        </section>
      )}

      {info?.phone !== undefined && (
        <PhoneAccess phone={info.phone} disabled={disabled === true} onSave={(on) => void savePhone(on)} />
      )}

      <section className="sec" aria-label={t('general.spendingLimit')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.spendingLimit')}</h2>
          <Tip term="budget" />
          <span className="faint small">{t('general.spendingHelp')}</span>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="general-limit" className="sr-only">
              {t('general.spendingLimit')}
            </label>
            <input
              id="general-limit"
              ref={limitBox}
              inputMode="decimal"
              // Not type="number": it can drop a comma as you type, and 0,50 became 050. "1,000" is not clear: refused.
              pattern="\s*(\d+\.?|\d*\.\d+|\d+,\d{1,2})\s*"
              dir="ltr"
              value={limit}
              placeholder={t('general.noLimit')}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
          <button className="btn" disabled={disabled} onClick={() => void saveLimit()}>
            {t('general.save')}
          </button>
        </div>
        {message !== '' && <p className="line ok">{message}</p>}
        {error !== '' && <p className="line error">{error}</p>}
      </section>

      {info?.notch !== undefined && (
        <NotchSettings
          notch={info.notch}
          disabled={disabled ?? false}
          onChange={(notch) => setInfo((old) => (old === null ? old : { ...old, notch }))}
        />
      )}

      <section className="sec" aria-label={t('general.theme')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.theme')}</h2>
        </div>
        <div className="line">
          <div className="theme-switch" role="radiogroup" aria-label={t('general.theme')}>
            {(['light', 'dark'] as const).map((value) => (
              <label key={value}>
                <input type="radio" name="theme" className="sr-only" checked={theme === value} onChange={onTheme} />
                <span>{t(value === 'light' ? 'app.themeLight' : 'app.themeDark')}</span>
              </label>
            ))}
          </div>
        </div>
        {info !== null && (
          <label className="fox-switch">
            <input
              type="checkbox"
              disabled={disabled}
              checked={info.fox === true}
              onChange={(e) => void toggleFox(e.target.checked)}
            />{' '}
            {t('general.fox')}
          </label>
        )}
      </section>

      <section className="sec" aria-label={t('app.language')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('app.language')}</h2>
        </div>
        <div className="line">
          <LanguagePicker />
        </div>
      </section>

      <UpdateCard disabled={disabled ?? false} />
    </div>
  );
}
