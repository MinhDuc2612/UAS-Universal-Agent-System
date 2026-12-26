import { useEffect, useRef } from 'react';
import { useT, type MessageKey } from '../i18n';
import { GUIDES } from './guides';

export const mac = /mac|iphone|ipad/i.test(navigator.userAgent);
const KEYS: readonly (readonly [string, MessageKey])[] = [
  [mac ? '⌘ K' : 'Ctrl K', 'chat.everything'],
  ['Enter', 'chat.key.send'],
  ['Shift Enter', 'chat.key.newline'],
  ['/ @ Tab', 'chat.key.complete'],
  ['Esc', 'chat.key.stop'],
  ['?', 'chat.shortcuts'],
];

export function Shortcuts({ onClose }: { onClose: () => void }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    if (typeof el.showModal === 'function') el.showModal();
    else el.setAttribute('open', '');
  }, []);
  return (
    <dialog ref={dialog} className="cmdk keys" aria-label={t('chat.shortcuts')} onClose={onClose}>
      <h2 className="sec-title">{t('help.guides')}</h2>
      <ul className="guides">
        {GUIDES.map((g) => (
          <li key={g.url}>
            <a href={g.url} target="_blank" rel="noreferrer">
              {t(g.label)}
            </a>
          </li>
        ))}
      </ul>
      <h2 className="sec-title">{t('chat.shortcuts')}</h2>
      <dl>
        {KEYS.map(([key, text]) => (
          <div key={key}>
            <dt>
              <kbd>{key}</kbd>
            </dt>
            <dd>{t(text)}</dd>
          </div>
        ))}
      </dl>
      <button className="btn" autoFocus onClick={onClose}>
        {t('store.cancel')}
      </button>
    </dialog>
  );
}
