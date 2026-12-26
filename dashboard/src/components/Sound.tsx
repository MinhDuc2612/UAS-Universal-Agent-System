import { useT } from '../i18n';
import type { Picture as Data } from '../../../src/control/chat/contract';
import { type PictureActions, usePicture } from './Picture';

/** A voice or a song in the chat: how far it is, then a player. */
export function Sound({ sound, actions }: { sound: Data; actions: PictureActions }) {
  const t = useT();
  const { chatId, busy, onMake, onStop, onSave } = actions;
  const { state, prompt, seed, step = 0, steps, memory } = sound;
  const { url, gone } = usePicture(chatId, sound);
  const song = sound.sound?.kind === 'song' ? sound.sound : undefined;
  const making = t(song !== undefined ? 'snd.song' : 'snd.voice');
  const same = { prompt, sound: sound.sound };

  if (state === 'stopped') return null; // the turn says it
  if (state === 'failed')
    return (
      <div role="alert" className="err">
        {sound.problem}{' '}
        <button
          className="link-btn acc"
          disabled={busy}
          onClick={() =>
            onMake({
              ...same,
              seed,
              text: t(memory === true ? 'pic.anyway' : 'pic.again'),
              ...(memory === true ? { confirm: true } : {}),
            })
          }
        >
          {t(memory === true ? 'pic.anyway' : 'pic.again')}
        </button>
      </div>
    );
  return (
    <figure className="picture sound">
      {url !== undefined ? (
        <audio controls src={url} aria-label={prompt} />
      ) : (
        <div className="picture-frame empty" role={state === 'making' ? 'status' : undefined}>
          {state === 'making' ? (
            <>
              <span>{making}</span>
              {steps !== undefined && <progress aria-label={making} value={step} max={steps} />}
              <button className="link-btn" onClick={onStop}>
                {t('chat.stop')}
              </button>
            </>
          ) : (
            gone && <span>{t('snd.gone')}</span>
          )}
        </div>
      )}
      {url !== undefined && (
        <>
          <p className="picture-by">
            {t(sound.there === true ? 'share.by' : song !== undefined ? 'snd.bySong' : 'snd.byVoice')}
          </p>
          {song?.lyrics !== undefined && (
            <details className="sound-lyrics">
              <summary>{t('snd.lyrics')}</summary>
              <p dir="auto">{song.lyrics}</p>
            </details>
          )}
          <figcaption className="chat-turn-tools">
            <button className="link-btn" disabled={busy} onClick={() => onMake({ ...same, text: t('pic.again') })}>
              {t('pic.again')}
            </button>
            <button className="link-btn" onClick={() => onSave(sound.id)}>
              {t('general.save')}
            </button>
          </figcaption>
        </>
      )}
    </figure>
  );
}
