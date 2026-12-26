import { describe, expect, it } from 'vitest';
import { runKeychainHelper } from '../../src/security/token-store.js';

describe('keychain helper runner', () => {
  it('ignores EPIPE when the helper exits before reading stdin; the exit code decides', async () => {
    const big = 'x'.repeat(4_000_000);
    for (let i = 0; i < 5; i++) {
      expect(await runKeychainHelper('true', [], big)).toEqual({ code: 0, stdout: '' });
      expect((await runKeychainHelper('false', [], big)).code).toBe(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 50)); // let any late stream error surface
  });
});
