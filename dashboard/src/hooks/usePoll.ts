import { useEffect, useRef } from 'react';
import { ApiError } from '../api/client';
import { translate } from '../i18n';

/** Call `fn` now and then every `ms` while `active` (live views, CC-007/CC-009). Uses the latest `fn`. */
export function usePoll(fn: () => void, ms: number, active = true): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (!active) return;
    latest.current();
    const timer = setInterval(() => latest.current(), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
}

/** An error as display text. */
export function errText(e: unknown): string {
  // The browser's own words for "no answer" ("Failed to fetch") say nothing to a user.
  if ((e as { code?: unknown } | undefined)?.code === 'SERVICE_STOPPED')
    return translate(document.documentElement.lang, 'msg.stopped');
  if (e instanceof ApiError && e.short !== '') return e.short;
  return e instanceof Error ? e.message : String(e);
}
