import { useEffect, useState } from 'react';
import type { Picture as Data } from '../../../src/control/chat/contract';
import { api, type PictureRequest } from '../api/client';
import { useT } from '../i18n';
import { Dialog, DialogContent, DialogTitle } from './ui/dialog';

export interface PictureActions {
  /** The chat it is in. */
  chatId: string;
  /** Something runs in this chat, or UAS is not connected. */
  busy: boolean;
  onMake: (request: PictureRequest) => void;
  onStop: () => void;
  onSave: (picture: string) => void;
}

/** The file needs the key of this tab, so an `<img>` cannot load it by its address. */
export function usePicture(chatId: string, { id, state }: Data): { url?: string; gone: boolean } {
  const [file, setFile] = useState<{ url?: string; gone: boolean }>({ gone: false });
  useEffect(() => {
    if (state !== 'done') return;
    let url: string | undefined;
    let shown = true;
    api.chatPicture(chatId, id).then(
      (blob) => {
        if (!shown) return;
        url = URL.createObjectURL(blob);
        setFile({ url, gone: false });
      },
      () => shown && setFile({ gone: true })
    );
    return () => {
      shown = false;
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [chatId, id, state]);
  return file;
}

/** A picture in the chat: an empty frame while it is made, then the picture and what can be done with it. */
export function Picture({ picture, actions }: { picture: Data; actions: PictureActions }) {
  const t = useT();
  const { chatId, busy, onMake, onStop, onSave } = actions;
  const { state, prompt, shape, seed, step = 0, steps } = picture;
  const { url, gone } = usePicture(chatId, picture);
  const [big, setBig] = useState(false);
  const [change, setChange] = useState<string>();
  const same = { prompt, shape, ...(picture.from !== undefined ? { from: picture.from } : {}) };

  const { cannot } = picture;
  // UAS tested the model. If the user knows better, it gets one last try.
  const last = cannot !== undefined && (
    <button
      className="link-btn"
      disabled={busy}
      onClick={() => onMake({ ...same, own: true, text: t('pic.try', { model: cannot }) })}
    >
      {t('pic.try', { model: cannot })}
    </button>
  );

  if (state === 'stopped') return null; // the turn says it
  // The problem ends with a question. The user types the answer.
  if (picture.refused === true)
    return (
      <div role="alert" className="err">
        {picture.problem}
      </div>
    );
  if (state === 'failed')
    return (
      <div role="alert" className="err">
        {picture.problem}{' '}
        <button
          className="link-btn acc"
          disabled={busy}
          onClick={() =>
            onMake({
              ...same,
              seed,
              text: t(picture.memory === true ? 'pic.anyway' : 'pic.again'),
              ...(picture.big === true ? { big: true } : {}),
              // It was this computer's turn, so do not ask the online model again.
              ...(picture.memory === true ? { confirm: true, local: true } : {}),
            })
          }
        >
          {t(picture.memory === true ? 'pic.anyway' : 'pic.again')}
        </button>{' '}
        {last}
      </div>
    );
  return (
    <figure className="picture" data-shape={picture.from === undefined ? shape : undefined}>
      {url !== undefined ? (
        <button className="picture-frame" aria-label={`${t('pic.open')}: ${prompt}`} onClick={() => setBig(true)}>
          <img src={url} alt="" />
        </button>
      ) : (
        <div className="picture-frame empty" role={state === 'making' ? 'status' : undefined}>
          {state === 'making' ? (
            <>
              <span>{t(steps === undefined && picture.by === undefined ? 'pic.loading' : 'pic.making')}</span>
              {steps !== undefined && <progress aria-label={t('pic.making')} value={step} max={steps} />}
              <button className="link-btn" onClick={onStop}>
                {t('chat.stop')}
              </button>
            </>
          ) : (
            gone && <span>{t('pic.gone')}</span>
          )}
        </div>
      )}
      {url !== undefined && (
        <p className="picture-by" dir="auto">
          {picture.note !== undefined && `${picture.note} `}
          {picture.by !== undefined
            ? t('pic.by', { name: picture.by })
            : t(picture.there === true ? 'share.by' : 'pic.byLocal')}
        </p>
      )}
      {url !== undefined && change === undefined && (
        <figcaption className="chat-turn-tools">
          <button className="link-btn" disabled={busy} onClick={() => onMake({ ...same, text: t('pic.again') })}>
            {t('pic.again')}
          </button>
          {picture.from === undefined && picture.big !== true && picture.by === undefined && (
            <button
              className="link-btn"
              disabled={busy}
              onClick={() => onMake({ ...same, seed, big: true, text: t('pic.better') })}
            >
              {t('pic.better')}
            </button>
          )}
          <button className="link-btn" disabled={busy} onClick={() => setChange('')}>
            {t('pic.change')}
          </button>
          <button className="link-btn" onClick={() => onSave(picture.id)}>
            {t('general.save')}
          </button>
          {last}
        </figcaption>
      )}
      {change !== undefined && (
        <form
          className="picture-change"
          onSubmit={(e) => {
            e.preventDefault();
            const words = change.trim();
            if (words === '' || busy) return;
            setChange(undefined);
            onMake({ prompt: words, text: words, from: picture.id });
          }}
        >
          <label htmlFor={`change-${picture.id}`}>{t('pic.changeHint')}</label>
          <input
            id={`change-${picture.id}`}
            autoFocus
            dir="auto"
            maxLength={4000}
            value={change}
            onChange={(e) => setChange(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setChange(undefined)}
          />
          <button className="btn" disabled={busy || change.trim() === ''}>
            {t('pic.change')}
          </button>
          <button type="button" className="link-btn" onClick={() => setChange(undefined)}>
            {t('store.cancel')}
          </button>
        </form>
      )}
      <Dialog open={big} onOpenChange={setBig}>
        <DialogContent aria-describedby={undefined} className="picture-big sm:max-w-fit">
          <DialogTitle className="sr-only">{t('pic.title')}</DialogTitle>
          <img src={url} alt={prompt} />
        </DialogContent>
      </Dialog>
    </figure>
  );
}
