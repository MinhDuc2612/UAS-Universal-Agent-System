import { it, expect, vi } from 'vitest';
import { inspect } from 'node:util';
import { CloudCredential } from '../../src/intelligence/providers/cloud-credential.js';
it('coalesces Azure reads and accepts both token and expiration formats', async () => {
  let now = Date.UTC(2026, 0, 1);
  const run = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify({ accessToken: 'private-value', expires_on: (now + 3600000) / 1000 }),
  }));
  const c = new CloudCredential('azure', {}, run, () => now);
  await Promise.all(Array.from({ length: 5 }, () => c.get()));
  expect(run).toHaveBeenCalledTimes(1);
  expect(c.headers().authorization).toBe('Bearer private-value');
  expect(JSON.stringify(c) + inspect(c)).not.toContain('private-value');
  now += 56 * 60000;
  run.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify({ access_token: 'second', expiresOn: new Date(now + 3600000).toISOString() }),
  });
  await c.get();
  expect(c.headers().authorization).toBe('Bearer second');
  c.reset();
  await c.get();
  expect(run).toHaveBeenCalledTimes(3);
});
it('expires Google and AWS CLI caches, hides even inspected AWS records', async () => {
  let now = 0;
  for (const id of ['vertex', 'bedrock'] as const) {
    const run = vi.fn(async () => ({
      code: 0,
      stdout:
        id === 'vertex'
          ? 'private-value\n'
          : JSON.stringify({ AccessKeyId: 'example', SecretAccessKey: 'private-value', SessionToken: 'temporary' }),
    }));
    const c = new CloudCredential(id, {}, run, () => now);
    await c.get();
    await c.get();
    expect(run).toHaveBeenCalledTimes(1);
    if (id === 'bedrock') expect(inspect(c.aws()) + JSON.stringify(c.aws())).not.toContain('private-value');
    now += id === 'vertex' ? 181000 : 901000;
    await c.get();
    expect(run).toHaveBeenCalledTimes(2);
  }
});
it('reports only fixed messages for invalid JSON, CLI errors and missing programs', async () => {
  for (const code of [0, 1])
    await expect(
      new CloudCredential('azure', {}, async () => ({ code, stdout: 'private-value' })).get()
    ).rejects.toEqual({
      code: 'auth',
      message: expect.stringMatching(/^Azure sign-in needed: run az login\.$/),
      retryable: false,
    });
  await expect(
    new CloudCredential('bedrock', {}, async () => {
      throw { code: 'ENOENT' };
    }).get()
  ).rejects.toMatchObject({ message: expect.stringContaining('AWS CLI') });
});
