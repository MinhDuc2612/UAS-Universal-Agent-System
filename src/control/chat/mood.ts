/** What the fox shows. The app and the terminal draw it, each in its own way. */
import { useEffect, useState } from 'react';
import type { ChatView } from './contract.js';

export type Mood = 'ready' | 'working' | 'ask' | 'done' | 'problem' | 'sleep';

const DONE_MS = 2000;
const SLEEP_MS = 5 * 60_000;
/** `touched` changes when the user does something: that wakes the fox. */
export function useMood(chat: ChatView, touched: unknown): Mood {
  const last = chat.turns.at(-1);
  const now: Mood =
    chat.approvals.length > 0
      ? 'ask'
      : last?.state === 'running'
        ? 'working'
        : last?.problem !== undefined
          ? 'problem'
          : 'ready';
  const [quiet, setQuiet] = useState<Mood>();
  const [before, setBefore] = useState({ id: chat.id, now });
  // While it draws, so there is no moment with the old face.
  if (before.id !== chat.id || before.now !== now) {
    setBefore({ id: chat.id, now });
    setQuiet(
      before.id === chat.id &&
        (before.now === 'working' || before.now === 'ask') &&
        now === 'ready' &&
        last?.state === 'done'
        ? 'done'
        : undefined
    );
  }
  useEffect(() => {
    if (quiet !== 'done') return;
    const timer = setTimeout(() => setQuiet(undefined), DONE_MS);
    return () => clearTimeout(timer);
  }, [quiet]);
  useEffect(() => {
    setQuiet((q) => (q === 'sleep' ? undefined : q));
    if (now !== 'ready') return;
    const timer = setTimeout(() => setQuiet('sleep'), SLEEP_MS);
    return () => clearTimeout(timer);
  }, [now, touched]);
  return quiet ?? now;
}
