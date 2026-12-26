import { describeError } from '../../../src/control/messages/catalog';
import { api, ApiError } from '../api/client';
import { translate } from './index';

export function explain(error: unknown, step: string, locale = document.documentElement.lang || 'en') {
  const notice = describeError(error, step, (key) => translate(locale, key as Parameters<typeof translate>[1]));
  // The service knows better what went wrong.
  if (error instanceof ApiError && error.plain)
    return { ...notice, text: error.short, ...(error.details !== undefined ? { details: error.details } : {}) };
  // A failed count must never make a second problem.
  if (notice.id === 'unknown')
    api.countError({ errorClass: error instanceof Error ? error.name : typeof error, step }).catch(() => {});
  return notice;
}
