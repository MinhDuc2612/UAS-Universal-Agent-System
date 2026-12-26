import { it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { explain, message } from '../../src/control/messages/index.js';
import { KillSwitchEngaged } from '../../src/security/kill-switch.js';
it('keeps setup and catalog messages short in every locale', () => {
  const dir = 'dashboard/src/i18n/locales';
  const paths = readdirSync(dir).filter((f) => f.endsWith('.json'));
  expect(paths).toHaveLength(17);
  for (const path of paths) {
    const strings = JSON.parse(readFileSync(dir + '/' + path, 'utf8')) as Record<string, string>;
    for (const [k, v] of Object.entries(strings)) {
      if (!/^(msg|setup|store|chat)\./.test(k)) continue;
      expect(v, k).not.toMatch(/[\r\n]/);
      expect(v.length, k).toBeLessThanOrEqual(100);
      if (path === 'en.json') expect(v.split(/\s+/).length, k).toBeLessThanOrEqual(12);
    }
  }
});
it('maps safe error attributes and keeps user input out of labels', () => {
  for (const [error, id] of [
    [{ status: 401 }, 'auth'],
    [{ code: 'ECONNREFUSED' }, 'stopped'],
    [{ status: 403 }, 'denied'],
    [{ code: 'ENOSPC' }, 'storage'],
    [{ code: 'modelNotFound' }, 'model'],
    [new SyntaxError(), 'invalid'],
    [{ status: 429, usageUrl: 'https://github.com/settings/billing' }, 'limit'],
  ] as const) {
    const result = explain(error, 'setup', 'en');
    expect(result.id).toBe(id);
    expect(result.action?.label).toBeTruthy();
  }
  const failure = explain(new Error('Authorization: Bearer fixture-value'), 'fixture-value', 'en');
  expect(failure.text).toMatch(/^Something went wrong/);
  expect(JSON.stringify(failure)).not.toContain('fixture-value');
  expect(message('setup.model', 'vi-VN')).toBe('Chọn mô hình');
  expect(message('setup.model', 'xx')).toBe('Choose a model');
});

it.each(['server', 'network'])('explains a temporary provider %s error without its raw message', (code) => {
  const error = Object.assign(new Error('content safety screening is temporarily unavailable'), {
    code,
    retryable: true,
  });
  expect(explain(error, 'chat', 'en')).toEqual({
    id: 'providerBusy',
    text: 'The provider is busy, try again.',
    action: { label: message('setup.retry', 'en'), route: 'retry' },
  });
});

it('a chat that the kill switch stops says so, not "Something went wrong"', () => {
  expect(explain(new KillSwitchEngaged({ engaged: true }), 'chat', 'en')).toMatchObject({
    text: 'Kill switch engaged: all agent runs stop.',
    action: { label: 'Release', command: 'uas kill --release' },
  });
});
