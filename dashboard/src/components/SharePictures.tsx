import { useState } from 'react';
import type { PicturesChange } from '../api/client';
import type { SettingsInfo } from '../api/types';
import { copyText } from '../copy';
import { useT } from '../i18n';

/** Settings › Pictures: this computer makes them for another one, or another one makes them for this one. */
export function SharePictures({
  pictures: { on, folder, share, code },
  onSave,
}: {
  pictures: NonNullable<SettingsInfo['pictures']>;
  onSave: (change: PicturesChange) => void;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(share === true);
  return (
    <details className="picture-share" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t('share.title')}</summary>
      {(share === true || (on && folder !== null)) && (
        <label>
          <input type="checkbox" checked={share === true} onChange={(e) => onSave({ share: e.target.checked })} />{' '}
          {t('share.on')}
        </label>
      )}
      {share === true ? (
        code == null ? (
          <p className="faint small">{t('share.wait')}</p>
        ) : (
          <>
            <p>
              <span className="mono small" dir="ltr">
                {code}
              </span>{' '}
              <button
                type="button"
                className="link-btn acc"
                onClick={() =>
                  void copyText(code).then(
                    () => setCopied(true),
                    () => undefined
                  )
                }
              >
                {t(copied ? 'providersView.copied' : 'chat.copy')}
              </button>
            </p>
            <p className="faint small">{t(code.startsWith('https:') ? 'share.hintWeb' : 'share.hint')}</p>
          </>
        )
      ) : (
        <p className="picture-code">
          <input
            aria-label={t('share.use')}
            placeholder={t('share.use')}
            dir="ltr"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <button
            type="button"
            disabled={typed.trim() === ''}
            onClick={() => onSave({ there: typed.trim(), on: true })}
          >
            {t('share.add')}
          </button>
        </p>
      )}
    </details>
  );
}
