import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig, UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import type { TokenStore } from '../../src/security/token-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  builtinSubscriptions,
  disabledReason,
  revokeTokens,
  signIn,
  SubscriptionAuth,
  type SubscriptionAdapter,
} from '../../src/intelligence/providers/subscription.js';
import { subscriptionPlans } from '../../src/runtime/factory.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';

const hf = (env: Record<string, string> = { UAS_HF_CLIENT_ID: 'hf-app' }): SubscriptionAdapter =>
  builtinSubscriptions(env).find((a) => a.id === 'hf')!;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Plays the browser: Hugging Face sends the user back to `redirect_uri` with a code and the state. */
async function comeBack(pageUrl: string): Promise<void> {
  const page = new URL(pageUrl);
  const back = new URL(page.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', 'hf-code');
  back.searchParams.set('state', page.searchParams.get('state')!);
  await globalThis.fetch(back);
}

describe('Hugging Face sign-in', () => {
  it('is locked with a note while no app ID is set, and unlocks with UAS_HF_CLIENT_ID', async () => {
    const locked = hf({});
    expect(locked).toMatchObject({ grant: 'token', terms: 'allowed', method: 'oauth-pkce' });
    expect(locked.oauth).toBeUndefined();
    expect(disabledReason(locked)).toContain('Testers: set UAS_HF_CLIENT_ID');
    await expect(signIn(locked)).rejects.toThrow(/Hugging Face: disabled: Sign-in is not set up/);
    expect(disabledReason(hf())).toBeUndefined();
    expect(hf().oauth?.clientId).toBe('hf-app');
    const copilot = builtinSubscriptions({}).find((a) => a.id === 'copilot')!;
    expect(disabledReason(copilot)).toBeUndefined();
    expect(copilot.method).toBe('external');
    const config = UasConfigSchema.parse({});
    expect(subscriptionPlans(config, {}).find((p) => p.adapter.id === 'hf')?.adapter.oauth).toBeUndefined();
    expect(
      subscriptionPlans(config, { UAS_HF_CLIENT_ID: 'hf-app' }).find((p) => p.adapter.id === 'hf')?.adapter.oauth
        ?.clientId
    ).toBe('hf-app');
  });

  it('browser + PKCE: app ID, inference-api scope, loopback redirect, S256, state; then the token form', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ access_token: 'hf_oauth_a', refresh_token: 'hf_oauth_r', expires_in: 28_800 }),
    ]);
    let page!: URL;
    const tokens = await signIn(hf(), {
      fetch,
      now: () => 1_000,
      openUrl: async (url) => {
        page = new URL(url); // set before the redirect: sign-in can finish before comeBack() returns
        await comeBack(url);
      },
    });
    expect(page.origin + page.pathname).toBe('https://huggingface.co/oauth/authorize');
    expect(page.searchParams.get('client_id')).toBe('hf-app');
    expect(page.searchParams.get('scope')).toBe('inference-api');
    expect(page.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(page.searchParams.get('state')).toMatch(/.{16,}/);
    expect(calls[0]?.url).toBe('https://huggingface.co/oauth/token');
    const form = new URLSearchParams(calls[0]?.init?.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('client_id')).toBe('hf-app');
    expect(form.get('code')).toBe('hf-code');
    expect(form.get('code_verifier')).toBeTruthy();
    expect(tokens).toEqual({ accessToken: 'hf_oauth_a', refreshToken: 'hf_oauth_r', expiresAt: 1_000 + 28_800_000 });
  });

  it('freshToken: none without a sign-in; refreshed before use when about to expire', async () => {
    const store = new MemoryTokenStore();
    const { fetch, calls } = mockFetch([
      jsonResponse({ access_token: 'hf_new', refresh_token: 'hf_r2', expires_in: 28_800 }),
    ]);
    const auth = new SubscriptionAuth(hf(), store, { fetch, now: () => 10_000 });
    expect(await auth.freshToken()).toBeUndefined();
    expect(calls).toHaveLength(0);

    await store.set('hf', { accessToken: 'hf_old', refreshToken: 'hf_r1', expiresAt: 10_000 + 30_000 }); // inside the margin
    expect(await auth.freshToken()).toBe('hf_new');
    expect(calls[0]?.url).toBe('https://huggingface.co/oauth/token');
    const form = new URLSearchParams(calls[0]?.init?.body);
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('hf_r1');
    expect(await store.get('hf')).toMatchObject({ accessToken: 'hf_new', refreshToken: 'hf_r2' });
    expect(JSON.stringify(auth)).not.toContain('hf_new');
  });

  it('an expired token with no refresh token asks to sign in again (spec R1)', async () => {
    const store = new MemoryTokenStore();
    await store.set('hf', { accessToken: 'hf_old', expiresAt: 1 });
    const auth = new SubscriptionAuth(hf(), store, { fetch: mockFetch([]).fetch, now: () => 10_000 });
    await expect(auth.freshToken()).rejects.toThrow('Run: uas auth login hf');
  });

  it('a stored token with no app ID set cannot refresh: invalid_grant, the token is removed, sign in again', async () => {
    const store = new MemoryTokenStore();
    await store.set('hf', { accessToken: 'hf_old', refreshToken: 'hf_r', expiresAt: 1 });
    const { fetch, calls } = mockFetch([]);
    const auth = new SubscriptionAuth(hf({}), store, { fetch, now: () => 10_000 }); // UAS_HF_CLIENT_ID unset
    await expect(auth.freshToken()).rejects.toThrow(/invalid_grant.*uas auth login hf/);
    expect(await store.get('hf')).toBeUndefined();
    expect(calls).toHaveLength(0); // nothing could be sent without an app ID
  });

  it('sign-out revokes both tokens with one JSON call to /api/credentials/revoke', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    await revokeTokens(hf().oauth, { accessToken: 'hf_a', refreshToken: 'hf_r' }, fetch);
    expect(calls[0]?.url).toBe('https://huggingface.co/api/credentials/revoke');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.headers?.['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0]?.init?.body ?? '{}')).toEqual({ credentials: ['hf_a', 'hf_r'] });
    await expect(
      revokeTokens(hf().oauth, { accessToken: 'hf_a' }, mockFetch([jsonResponse({}, 401)]).fetch)
    ).rejects.toThrow('HTTP 401');
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uas-hf-'));
  dirs.push(dir);
  return dir;
}

/** A keychain that cannot be read (a headless Linux box with no secret service). */
function brokenStore(): TokenStore {
  const fail = (): Promise<never> => Promise.reject(new Error('no secret service'));
  return { get: fail, set: fail, delete: fail };
}

function cliContext(store: TokenStore, out: string[]): CliContext {
  const dir = tempDir();
  return {
    cwd: dir,
    globalDir: dir,
    config: loadConfig({ cwd: dir, globalDir: dir, env: {} }),
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    tokenStore: store,
    openUrl: async (url) => {
      await comeBack(url);
    },
  };
}

/** Hugging Face's token and revoke endpoints answer here; loopback calls go to the real fetch. */
function stubHuggingFace(): string[] {
  const real = globalThis.fetch;
  const seen: string[] = [];
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith('https://huggingface.co/')) return real(url, init);
    seen.push(`${String(url)} ${typeof init?.body === 'string' ? init.body : ''}`);
    return Promise.resolve(jsonResponse({ access_token: 'hf_cli_a', refresh_token: 'hf_cli_r', expires_in: 28_800 }));
  });
  return seen;
}

describe('Hugging Face sign-in: CLI and Settings', () => {
  it('uas auth login hf: --save-to env is refused; the token goes to the keychain; nothing in .env', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    stubHuggingFace();
    const store = new MemoryTokenStore();
    const out: string[] = [];
    const ctx = cliContext(store, out);
    const cli = createCli();

    expect(await cli.execute('auth', ['login', 'hf', '--save-to', 'env'], ctx)).toBe(2);
    expect(out.at(-1)).toBe(
      'Hugging Face sign-in gives a token that expires, so it stays in the keychain. For .env, make an access token and set HF_TOKEN.'
    );

    expect(await cli.execute('auth', ['login', 'hf'], ctx)).toBe(0);
    expect(await store.get('hf')).toMatchObject({ accessToken: 'hf_cli_a', refreshToken: 'hf_cli_r' });
    expect(existsSync(join(ctx.globalDir!, '.env'))).toBe(false);
    expect(out.join('\n')).toContain('Signed in to Hugging Face. The token is in the OS keychain.');
    expect(out.join('\n')).not.toContain('hf_cli_');

    // Signing in never turns a provider on: the row is still off and no config was written.
    const seen = out.length;
    expect(await cli.execute('provider', ['list'], ctx)).toBe(0);
    expect(out.slice(seen).some((line) => /^\s+hf\s+off\s+key-sign-in\s/.test(line))).toBe(true);
    expect(existsSync(join(ctx.globalDir!, 'config.json'))).toBe(false);
  });

  it('a keychain that cannot be read stops the token sign-in before the browser opens, without offering --save-to env', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    const seen = stubHuggingFace();
    const out: string[] = [];
    const ctx = cliContext(brokenStore(), out);
    expect(await createCli().execute('auth', ['login', 'hf'], ctx)).toBe(1);
    expect(out.at(-1)).toBe('The OS keychain is not available. Use an access token instead: set HF_TOKEN.');
    expect(out.join('\n')).not.toContain('--save-to');
    expect(out.join('\n')).not.toContain('Sign in in your browser'); // the browser never opened
    expect(seen).toHaveLength(0); // no token was asked for
  });

  it('dashboard: the same unreadable keychain is a 409 for the token grant, with the same advice', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    const dir = tempDir();
    const sessions = new SubscriptionSessions(brokenStore(), mockFetch([]).fetch, undefined, join(dir, '.env'));
    const err = await sessions.start(loadConfig({ cwd: dir, globalDir: dir, env: {} }), 'hf').catch((e: unknown) => e);
    await sessions.close();
    expect(err).toMatchObject({
      status: 409,
      message: 'The OS keychain is not available. Use an access token instead: set HF_TOKEN.',
    });
    expect((err as Error).message).not.toContain('--save-to');
    expect((await sessions.status('hf')).state).not.toBe('pending'); // no sign-in began
  });

  it('uas auth logout hf: revokes at HF, deletes the token, says HF_TOKEN is still used and where to remove the app', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    vi.stubEnv('HF_TOKEN', 'hf_shell');
    const seen = stubHuggingFace();
    const store = new MemoryTokenStore();
    await store.set('hf', { accessToken: 'hf_a', refreshToken: 'hf_r' });
    const out: string[] = [];
    expect(await createCli().execute('auth', ['logout', 'hf'], cliContext(store, out))).toBe(0);
    expect(seen).toEqual(['https://huggingface.co/api/credentials/revoke {"credentials":["hf_a","hf_r"]}']);
    expect(await store.get('hf')).toBeUndefined();
    const text = out.join('\n');
    expect(text).toContain('HF_TOKEN is still set');
    expect(text).toContain('https://huggingface.co/settings/connected-applications');
    expect(text).not.toContain('hf_shell');
  });

  it('Settings "Save key" for hf signs out the sign-in (the hand key would always win)', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    const store = new MemoryTokenStore();
    await store.set('hf', { accessToken: 'hf_a' });
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    const dir = tempDir();
    const sessions = new SubscriptionSessions(store, fetch, undefined, join(dir, '.env'));
    await sessions.dropKeyCopy(loadConfig({ cwd: dir, globalDir: dir, env: {} }), 'hf');
    expect(calls[0]?.url).toBe('https://huggingface.co/api/credentials/revoke');
    expect(await store.get('hf')).toBeUndefined();
    expect((await sessions.status('hf')).state).toBe('signed-out');
  });

  it('uas auth list: hf shows its lock reason and the four locked plans show their notes', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', undefined as unknown as string);
    const out: string[] = [];
    expect(await createCli().execute('auth', ['list'], cliContext(new MemoryTokenStore(), out))).toBe(0);
    const line = (id: string): string => out.find((l) => l.startsWith(`${id} `)) ?? '';
    expect(line('hf')).toContain('Hugging Face: disabled:');
    expect(line('hf')).toContain('Testers: set UAS_HF_CLIENT_ID');
    expect(line('supergrok')).toContain('Use an xAI API key');
    expect(line('mistral-plan')).toContain('Use a Mistral API key');
    expect(line('glm-plan')).toContain('Use a Z.ai API key');
    expect(line('qwen-plan')).toContain('closed on 2026-04-15');
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    const open: string[] = [];
    await createCli().execute('auth', ['list'], cliContext(new MemoryTokenStore(), open));
    expect(open.find((l) => l.startsWith('hf '))).toMatch(/Hugging Face: not signed in$/);
  });

  it('uas provider list: new groups, and the HF row marked "(sign-in locked)" until an app ID is set', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', undefined as unknown as string);
    const out: string[] = [];
    expect(await createCli().execute('provider', ['list'], cliContext(new MemoryTokenStore(), out))).toBe(0);
    expect(out).toContain('huggingface:');
    expect(out).toContain('alibaba:');
    expect(out.some((line) => /^\s+hf\s+off\s+key-sign-in\s.*\(sign-in locked\)$/.test(line))).toBe(true);
  });
});
