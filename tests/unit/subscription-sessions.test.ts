import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { AuditLog } from '../../src/security/audit-log.js';

const ENV = join(tmpdir(), 'uas-sessions-unused', '.env');

const config = UasConfigSchema.parse({
  subscriptions: {
    testplan: {
      baseUrl: 'https://llm.example/v1',
      method: 'device-code',
      clientId: 'client',
      tokenUrl: 'https://auth.example/token',
      deviceUrl: 'https://auth.example/device',
      revokeUrl: 'https://auth.example/revoke',
      terms: 'allowed',
    },
  },
});

describe('dashboard subscription sessions', () => {
  it('returns only the code, completes into the keychain, revokes and deletes on logout', async () => {
    const store = new MemoryTokenStore();
    let finish!: () => void;
    const tokenResponse = new Promise<Response>((resolve) => {
      finish = () => resolve(Response.json({ access_token: 'never-in-api', refresh_token: 'refresh' }));
    });
    const fetch: FetchFn = async (url) => {
      if (url === 'https://auth.example/device') {
        return Response.json({
          device_code: 'dc',
          user_code: 'CODE-123',
          verification_uri: 'https://auth.example/activate',
          expires_in: 60,
          interval: 0,
        });
      }
      if (url === 'https://auth.example/token') return tokenResponse;
      if (url === 'https://auth.example/revoke') return Response.json({});
      throw new Error(`Unexpected ${url}`);
    };
    const audit = new AuditLog({ dir: mkdtempSync(join(tmpdir(), 'uas-audit-')) });
    const sessions = new SubscriptionSessions(store, fetch, audit, ENV);
    const pending = await sessions.start(config, 'testplan');
    expect(pending).toMatchObject({
      state: 'pending',
      userCode: 'CODE-123',
      verificationUrl: 'https://auth.example/activate',
    });
    expect(JSON.stringify(pending)).not.toContain('never-in-api');
    finish();
    await vi.waitFor(async () => expect((await sessions.status('testplan')).state).toBe('signed-in'));
    expect((await store.get('testplan'))?.accessToken).toBe('never-in-api');
    expect(await sessions.logout(config, 'testplan')).toEqual({ state: 'signed-out' });
    expect(await store.get('testplan')).toBeUndefined();
    expect(audit.query({ action: 'token.revoke' })).toHaveLength(1);
    await sessions.close();
  });

  it('refuses locked plans before any OAuth call', async () => {
    const sessions = new SubscriptionSessions(
      new MemoryTokenStore(),
      async () => {
        throw new Error('must not fetch');
      },
      undefined,
      ENV
    );
    await expect(sessions.start(config, 'claude')).rejects.toMatchObject({ status: 409 });
    await sessions.close();
  });

  it('refuses sign-in and sign-out for a plan id ending in -client, and keeps its keychain record', async () => {
    const store = new MemoryTokenStore();
    await store.set('foo-client', { accessToken: 'keep-me' });
    const sessions = new SubscriptionSessions(
      store,
      async () => {
        throw new Error('must not fetch');
      },
      undefined,
      ENV
    );
    const reserved = UasConfigSchema.parse({
      subscriptions: { 'foo-client': { ...config.subscriptions['testplan']!, terms: 'allowed' } },
    });
    await expect(sessions.start(reserved, 'foo-client')).rejects.toMatchObject({ status: 409 });
    await expect(sessions.logout(reserved, 'foo-client')).rejects.toMatchObject({ status: 409 });
    expect((await store.get('foo-client'))?.accessToken).toBe('keep-me');
    await sessions.close();
  });

  it('signs a stale record of the built-in forbidden `claude` plan out', async () => {
    const store = new MemoryTokenStore();
    await store.set('claude', { accessToken: 'stale' });
    const sessions = new SubscriptionSessions(store, async () => Response.json({}), undefined, ENV);
    expect(await sessions.logout(UasConfigSchema.parse({}), 'claude')).toMatchObject({ state: 'signed-out' });
    expect(await store.get('claude')).toBeUndefined();
    await sessions.close();
  });

  it('refuses sign-out for an id with no plan (404) and leaves any record under it alone', async () => {
    const store = new MemoryTokenStore();
    await store.set('chatgpt-client', { accessToken: 'issued' });
    const sessions = new SubscriptionSessions(store, async () => Response.json({}), undefined, ENV);
    const full = UasConfigSchema.parse({});
    await expect(sessions.logout(full, 'chatgpt-client')).rejects.toMatchObject({ status: 404 });
    await expect(sessions.logout(full, 'no-such-plan')).rejects.toMatchObject({ status: 404 });
    expect((await store.get('chatgpt-client'))?.accessToken).toBe('issued');
    await sessions.close();
  });

  it('dropKeyCopy forgets the cached status, so a stale "signed out" note does not outlive the keychain copy', async () => {
    const store = new MemoryTokenStore();
    const sessions = new SubscriptionSessions(store, async () => Response.json({}), undefined, ENV);
    const full = UasConfigSchema.parse({});
    await store.set('openrouter', { accessToken: 'sk-or-1' });
    expect(await sessions.logout(full, 'openrouter')).toMatchObject({ state: 'signed-out', note: expect.any(String) });
    await store.set('openrouter', { accessToken: 'sk-or-2' });
    await sessions.dropKeyCopy(full, 'openrouter');
    expect(await sessions.status('openrouter')).toEqual({ state: 'signed-out' }); // no stale note
  });

  it('an OpenRouter sign-out is audited as token.forget (nothing is revoked at OpenRouter)', async () => {
    const store = new MemoryTokenStore();
    const audit = new AuditLog({ dir: mkdtempSync(join(tmpdir(), 'uas-audit-')) });
    const sessions = new SubscriptionSessions(store, async () => Response.json({}), audit, ENV);
    await store.set('openrouter', { accessToken: 'sk-or-1' });
    await sessions.logout(UasConfigSchema.parse({}), 'openrouter');
    expect(audit.query({ action: 'token.forget' })).toHaveLength(1);
    expect(audit.query({ action: 'token.revoke' })).toHaveLength(0);
  });

  it('a revoke that fails at the provider is audited as token.forget, not token.revoke', async () => {
    const store = new MemoryTokenStore();
    await store.set('testplan', { accessToken: 'secret-access', refreshToken: 'secret-refresh' });
    const audit = new AuditLog({ dir: mkdtempSync(join(tmpdir(), 'uas-audit-')) });
    const sessions = new SubscriptionSessions(store, async () => new Response('boom', { status: 500 }), audit, ENV);
    expect(await sessions.logout(config, 'testplan')).toEqual({ state: 'signed-out' });
    expect(await store.get('testplan')).toBeUndefined();
    expect(audit.query({ action: 'token.revoke' })).toHaveLength(0);
    const forgotten = audit.query({ action: 'token.forget' });
    expect(forgotten).toHaveLength(1);
    expect(JSON.stringify(forgotten)).not.toContain('secret-');
  });
});
