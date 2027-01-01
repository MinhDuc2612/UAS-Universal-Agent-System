import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { PHONE_PASS } from '../../src/interop/api/phone.js';
import { PHONE_RELAY_CODE, PHONE_RELAY_KEY } from '../../src/interop/api/relay.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import type { ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { HostShell } from '../../src/security/sandbox.js';
import { createStorage } from '../../src/runtime/storage/index.js';

// Without a key the computer itself needs none: the phone still does.
it.each(['k', undefined])('lets the phone in with its own pass only, and off ends it (key: %s)', async (apiKey) => {
  const home = mkdtempSync(join(tmpdir(), 'uas-phone-'));
  const port = await new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const at = (s.address() as AddressInfo).port;
      s.close(() => done(at));
    });
  });
  let address: string | undefined;
  const storage = createStorage({ backend: 'sqlite', sqlitePath: ':memory:' });
  const runtime = createRuntime({
    provider: { id: 'none' } as unknown as ProviderAdapter,
    cwd: home,
    storage,
    config: UasConfigSchema.parse({ homeDir: home }),
  });
  writeFileSync(join(home, 'config.json'), '{}');
  const server = new UasApiServer({
    runtime,
    configDir: home,
    port: 0,
    approvals: new ApprovalQueue(),
    ...(apiKey === undefined ? {} : { apiKey }),
    phoneAt: { address: () => address, port },
    // The bridge of the relay stays in the test: a port that has no relay on it.
    relayAt: { url: () => 'http://127.0.0.1:1', delays: { hot: 60_000, idle: 60_000, hotMs: 60_000 } },
  });
  const here = `http://127.0.0.1:${await server.listen()}`;
  const there = `http://127.0.0.1:${port}`;
  const call = (base: string, key: string | undefined, path: string, body?: unknown) =>
    fetch(base + path, {
      headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
  const settings = async (base = here, key = apiKey) =>
    (await (await call(base, key, '/api/v1/settings')).json()) as {
      phone?: { on: boolean; relay: string | null; link: string | null };
    };
  const turn = (phone: unknown) => call(here, apiKey, '/api/v1/settings', { phone });
  try {
    expect((await settings()).phone).toEqual({ on: false, relay: null, link: null });
    await expect(call(there, apiKey, '/api/v1/settings')).rejects.toThrow();
    expect((await turn('yes')).status).toBe(400);

    // On, but Tailscale is not there yet. The site link is there from the start.
    expect((await turn(true)).status).toBe(200);
    const first = (await settings()).phone!;
    expect(first.on).toBe(true);
    expect(first.link).toBeNull();
    expect(/^https?:\/\/[\w.-]+(?::\d+)?\/r\/[\w-]{20,}\/#phone=[\w-]{32,}$/.test(first.relay ?? '')).toBe(true);
    const env = readFileSync(join(home, '.env'), 'utf8');
    expect(env).toContain(PHONE_RELAY_CODE + '=');
    expect(env).toContain(PHONE_RELAY_KEY + '=');
    address = '127.0.0.1';
    await turn(true);
    const { link, relay } = (await settings()).phone!;
    const pass = /^http:\/\/127\.0\.0\.1:\d+\/#phone=([\w-]{32})$/.exec(link ?? '')![1]!;
    expect(readFileSync(join(home, '.env'), 'utf8')).toContain(`${PHONE_PASS}=${pass}`);
    expect(relay).toBe(first.relay); // Still on: the same code, the same link.

    // Its own pass, at its own door.
    expect((await call(there, pass, '/api/v1/settings')).status).toBe(200);
    for (const wrong of [undefined, 'k', `${pass}x`, 'x'.repeat(32)])
      expect((await call(there, wrong, '/api/v1/settings')).status).toBe(401);
    if (apiKey !== undefined) expect((await call(here, pass, '/api/v1/settings')).status).toBe(401);
    // A command of an agent does not get it.
    const shell = await new HostShell().run('env', { root: home });
    expect(shell.stdout).toContain('PATH=');
    expect(shell.stdout).not.toContain(pass);
    // Another web page cannot use it.
    const evil = await fetch(`${there}/api/v1/settings`, {
      headers: { authorization: `Bearer ${pass}`, origin: 'http://evil.example' },
    });
    expect(evil.status).toBe(403);

    // The phone has the chats. It does not see the link, change the door or stop UAS.
    expect((await call(there, pass, '/api/v1/chats')).status).toBe(200);
    expect((await settings(there, pass)).phone).toBeUndefined();
    expect((await call(there, pass, '/api/v1/settings', { phone: false })).status).toBe(403);
    expect((await call(there, pass, '/api/v1/service/stop', { force: true })).status).toBe(403);

    await turn(false);
    await expect(call(there, pass, '/api/v1/settings')).rejects.toThrow();
    const off = readFileSync(join(home, '.env'), 'utf8');
    expect(off).not.toContain(PHONE_PASS);
    expect(off).not.toContain(PHONE_RELAY_CODE); // the site door dies with the Tailscale door
    expect(off).not.toContain(PHONE_RELAY_KEY);
    await turn(true);
    expect((await call(there, pass, '/api/v1/settings')).status).toBe(401);
  } finally {
    await server.close();
    storage.close();
    for (const name of [PHONE_PASS, PHONE_RELAY_CODE, PHONE_RELAY_KEY]) {
      delete process.env[name];
      loadedFromEnvFile.delete(name);
    }
    rmSync(home, { recursive: true, force: true });
  }
});
