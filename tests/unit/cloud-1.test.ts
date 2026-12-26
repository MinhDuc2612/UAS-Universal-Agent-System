import { it, expect } from 'vitest';
import { runKeychainHelper as run } from '../../src/security/token-store.js';
it('caps output and kills slow helpers without forwarding their text', async () => {
  await expect(
    run(process.execPath, ['-e', 'console.log("fixture-sensitive")'], undefined, { maxBuffer: 4 })
  ).rejects.toThrow('Command failed');
  await expect(run(process.execPath, ['-e', 'setTimeout(()=>{},1000)'], undefined, { timeoutMs: 25 })).rejects.toThrow(
    'Command failed'
  );
  await expect(run('uas-missing-program-fixture', [])).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], 'roundtrip')).toEqual({
    code: 0,
    stdout: 'roundtrip',
  });
  expect(await run(process.execPath, ['-e', 'console.error("fixture-sensitive");process.exit(2)'])).toEqual({
    code: 2,
    stdout: '',
  });
});
