/**
 * Tests must never read or write the developer's real ~/.uas (config, kill
 * switch, tokens): every test file gets its own empty HOME.
 */
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const realHome = homedir();
process.env['DOCKER_CONFIG'] ??= join(realHome, '.docker'); // keep the Docker context for sandbox tests
// Keep Playwright's browsers (browser-tool test); its default cache is under HOME.
const cache =
  process.platform === 'darwin' ? 'Library/Caches' : process.platform === 'win32' ? 'AppData/Local' : '.cache';
process.env['PLAYWRIGHT_BROWSERS_PATH'] ??= join(realHome, cache, 'ms-playwright');
// The offline runner sets this probe flag only after selecting an OS sandbox.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('UAS_') && !['UAS_OFFLINE_OS', 'UAS_NET_TESTS'].includes(key)) delete process.env[key];
}
for (const who of ['AUTHOR', 'COMMITTER']) {
  process.env[`GIT_${who}_NAME`] ??= 'UAS Test';
  process.env[`GIT_${who}_EMAIL`] ??= 'test@uas.invalid';
}
const home = mkdtempSync(join(tmpdir(), 'uas-test-home-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home; // the home folder on Windows
if (process.platform === 'win32') {
  process.env['GIT_CONFIG_NOSYSTEM'] = '1'; // Git for Windows changes line ends
  // Windows keeps the folder of a program for a moment after it ended, so the cleanup of a test tries again.
  // Only calls from tests: UAS itself must show its faults.
  const remove = fs.rmSync;
  fs.rmSync = (path, options) => {
    const patient = /[\\/]tests[\\/]/.test(new Error().stack?.split('\n')[2] ?? '');
    for (let tries = patient ? 50 : 0; ; tries--) {
      try {
        return remove(path, options);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (tries === 0 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  };
  syncBuiltinESMExports();
}

afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
