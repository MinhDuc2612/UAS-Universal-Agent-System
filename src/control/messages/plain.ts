/**
 * UAS — An expected problem, said in plain words (Phase 7g). It carries the key
 * of its text, so the app and the terminal can show it in the user's language.
 */
import en from '../../../dashboard/src/i18n/locales/en.json' with { type: 'json' };

export type Values = Readonly<Record<string, string | number>>;

/** What an API answer carries, so that a client can say it in its own language. */
export interface PlainBody {
  readonly error: string;
  readonly key: string;
  readonly values?: Values;
  readonly details?: string;
}

export class PlainError extends Error {
  constructor(
    readonly key: keyof typeof en,
    readonly values: Values = {},
    /** The technical part. It goes under "Details". */
    readonly details?: string
  ) {
    super(en[key].replace(/\{(\w+)\}/g, (slot: string, name: string) => String(values[name] ?? slot)));
  }

  body(): PlainBody {
    return {
      error: this.message,
      key: this.key,
      ...(Object.keys(this.values).length > 0 ? { values: this.values } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}
