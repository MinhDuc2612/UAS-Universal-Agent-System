import { expect, it } from 'vitest';
import { translate, type MessageKey } from '../i18n';
import { stateWord } from './status';

it('says a state in the language of the user, and leaves a word it does not know', () => {
  const t = (key: MessageKey): string => translate('vi', key);
  expect(['waiting', 'completed', 'rejected', 'superseded'].map((s) => stateWord(t, s))).toEqual([
    'đang chờ',
    'xong',
    'bị từ chối',
    'đã thay thế',
  ]);
  expect(stateWord(t, 'toString')).toBe('toString');
});
