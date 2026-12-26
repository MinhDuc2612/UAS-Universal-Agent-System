import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isDirectRun, main } from '../../../src/control/cli/main.js';

let home: string;
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-main-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('runs from a folder with a space and other letters in its name, also through a link', () => {
  const file = join(home, 'thư mục app.js');
  writeFileSync(file, '');
  symlinkSync(file, join(home, 'uas'));
  expect(isDirectRun(file, pathToFileURL(file).href)).toBe(true);
  expect(isDirectRun(join(home, 'uas'), pathToFileURL(file).href)).toBe(true);
  expect(isDirectRun(join(home, 'other.js'), pathToFileURL(file).href)).toBe(false);
});

it('stops UAS also when the settings file is broken; other commands say what is wrong', async () => {
  mkdirSync(join(home, '.uas'));
  writeFileSync(join(home, '.uas', 'config.json'), '{ broken');
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(await main(['status'])).toBe(1);
  expect(err.mock.calls.join('')).toContain('config.json');
  expect(await main(['stop'])).toBe(0);
});
