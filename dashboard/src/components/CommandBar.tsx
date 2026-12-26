import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import { composing } from '../lib/utils';

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly run: () => void;
}

/** Cmd+K: one box that finds every page, chat, command and action. */
export function CommandBar({ commands, onClose }: { commands: readonly Command[]; onClose: () => void }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    // jsdom has no modal dialogs.
    if (typeof el.showModal === 'function') el.showModal();
    else el.setAttribute('open', '');
  }, []);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = commands
    .filter((c) => words.every((w) => `${c.label} ${c.hint ?? ''}`.toLowerCase().includes(w)))
    .sort(
      (a, b) =>
        Number(b.label.toLowerCase().startsWith(words[0] ?? '')) -
        Number(a.label.toLowerCase().startsWith(words[0] ?? ''))
    )
    .slice(0, 50);
  const run = (c: Command | undefined): void => {
    if (c === undefined) return;
    onClose();
    c.run();
  };
  return (
    <dialog
      ref={dialog}
      className="cmdk"
      aria-label={t('chat.everything')}
      onClose={onClose}
      onClick={(e) => e.target === dialog.current && onClose()}
    >
      <input
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-controls="cmdk-list"
        aria-activedescendant={shown[index] !== undefined ? `cmdk-${index}` : undefined}
        aria-label={t('chat.everything')}
        placeholder={t('chat.everything')}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (composing(e)) return; // an input method uses these keys itself
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setIndex((i) => (shown.length === 0 ? 0 : (i + step + shown.length) % shown.length));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            run(shown[index]);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <ul id="cmdk-list" role="listbox" aria-label={t('chat.everything')}>
        {shown.length === 0 && <li className="line empty">{t('store.none')}</li>}
        {shown.map((c, i) => (
          <li
            key={c.id}
            id={`cmdk-${i}`}
            role="option"
            aria-selected={i === index}
            onMouseMove={() => setIndex(i)}
            onClick={() => run(c)}
          >
            <span dir="auto">{c.label}</span>
            {c.hint !== undefined && (
              <span className="sub" dir="auto">
                {c.hint}
              </span>
            )}
          </li>
        ))}
      </ul>
    </dialog>
  );
}
