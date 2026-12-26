import { describeError } from './catalog.js';
import { PlainError, type Values } from './plain.js';
import { scrubSecrets } from '../../infrastructure/observability/scrub.js';
import { countUnmatched } from '../../infrastructure/observability/unmatched.js';
import lang0 from '../../../dashboard/src/i18n/locales/en.json' with { type: 'json' };
import lang1 from '../../../dashboard/src/i18n/locales/ar.json' with { type: 'json' };
import lang2 from '../../../dashboard/src/i18n/locales/de.json' with { type: 'json' };
import lang3 from '../../../dashboard/src/i18n/locales/es.json' with { type: 'json' };
import lang4 from '../../../dashboard/src/i18n/locales/fr.json' with { type: 'json' };
import lang5 from '../../../dashboard/src/i18n/locales/hi.json' with { type: 'json' };
import lang6 from '../../../dashboard/src/i18n/locales/id.json' with { type: 'json' };
import lang7 from '../../../dashboard/src/i18n/locales/it.json' with { type: 'json' };
import lang8 from '../../../dashboard/src/i18n/locales/ja.json' with { type: 'json' };
import lang9 from '../../../dashboard/src/i18n/locales/ko.json' with { type: 'json' };
import lang10 from '../../../dashboard/src/i18n/locales/pl.json' with { type: 'json' };
import lang11 from '../../../dashboard/src/i18n/locales/pt.json' with { type: 'json' };
import lang12 from '../../../dashboard/src/i18n/locales/ru.json' with { type: 'json' };
import lang13 from '../../../dashboard/src/i18n/locales/tr.json' with { type: 'json' };
import lang14 from '../../../dashboard/src/i18n/locales/uk.json' with { type: 'json' };
import lang15 from '../../../dashboard/src/i18n/locales/vi.json' with { type: 'json' };
import lang16 from '../../../dashboard/src/i18n/locales/zh-CN.json' with { type: 'json' };
const translations: Record<string, Record<string, string>> = {
  en: lang0,
  ar: lang1,
  de: lang2,
  es: lang3,
  fr: lang4,
  hi: lang5,
  id: lang6,
  it: lang7,
  ja: lang8,
  ko: lang9,
  pl: lang10,
  pt: lang11,
  ru: lang12,
  tr: lang13,
  uk: lang14,
  vi: lang15,
  'zh-CN': lang16,
};
export function message(
  key: string,
  locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en'
): string {
  const base = locale.toLowerCase().split(/[_.-]/)[0] ?? 'en';
  const l = base === 'zh' ? 'zh-CN' : base;
  return translations[l]?.[key] ?? translations.en?.[key] ?? '';
}
/** `message` in the user's language, with its `{name}` parts filled in. */
export function say(key: string, values: Values = {}, locale?: string): string {
  return message(key, locale).replace(/\{(\w+)\}/g, (all, name: string) => String(values[name] ?? all));
}
export function explain(error: unknown, step: string, locale?: string) {
  const result = describeError(error, step, (k) => message(k, locale));
  if (error instanceof PlainError)
    return {
      ...result,
      id: error.key,
      text: say(error.key, error.values, locale),
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  if (result.id === 'unknown') {
    const e = (typeof error === 'object' && error !== null ? error : {}) as { name?: unknown; code?: unknown };
    countUnmatched({ errorClass: e.name, code: e.code, step });
  }
  if (result.id === 'providerBusy' || !(error instanceof Error) || !error.message) return result;
  const raw = error.message;
  const sensitive =
    /(authorization|token|cookie|password|secret|bearer|key[=: ]|[?&]\w+=|[a-z0-9_=-]{24,})/i.test(raw) ||
    Object.entries(process.env).some(([k, v]) => /token|key|pass|secret/i.test(k) && v && raw.includes(v));
  return { ...result, details: sensitive ? '[redacted]' : String(scrubSecrets(raw)).slice(0, 2048) };
}
