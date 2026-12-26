import { PlainError, type Values } from '../messages/plain.js';

/** An expected problem in a chat. The message is plain and safe to show. */
export class ChatError extends PlainError {
  constructor(
    /** `big` and `changed` can be confirmed: send the same call again with `confirm: true`. */
    readonly code: 'big' | 'changed' | 'busy' | 'file' | 'model' | 'mode' | 'missing' | 'conflict' | 'input',
    key: PlainError['key'],
    values?: Values,
    details?: string
  ) {
    super(key, values, details);
  }
}
