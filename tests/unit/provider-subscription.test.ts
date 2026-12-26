/**
 * IN-015 — subscription sign-in: terms gate, mocked device-code + PKCE
 * flows, refresh, revocation, token secrecy, keychain store, quota fallback.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SUBSCRIPTIONS,
  PlanQuota,
  SubscriptionAuth,
  SubscriptionProvider,
  disabledReason,
  revokeTokens,
  signIn,
  signInDeviceCode,
  signInPkce,
  type OAuthClient,
  type SubscriptionAdapter,
} from '../../src/intelligence/providers/subscription.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import type { ChatRequest, ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { KeychainTokenStore, MemoryTokenStore, type CommandRunner } from '../../src/security/token-store.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { buildProviderRouter, subscriptionPlans } from '../../src/runtime/factory.js';
import { createCli } from '../../src/control/cli/index.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';

const ACCESS = 'at-SECRET-1111';
const REFRESH = 'rt-SECRET-2222';
const OAUTH: OAuthClient = {
  clientId: 'uas-test',
  tokenUrl: 'https://auth.example/token',
  deviceUrl: 'https://auth.example/device',
  authorizeUrl: 'https://auth.example/authorize',
  revokeUrl: 'https://auth.example/revoke',
  scopes: ['chat'],
};
const PLAN: SubscriptionAdapter = {
  id: 'myplan',
  name: 'My plan',
  method: 'device-code',
  terms: 'allowed',
  termsNote: '',
  oauth: OAUTH,
};
const form = (body: string | undefined): Record<string, string> => Object.fromEntries(new URLSearchParams(body ?? ''));
const req = (model: string): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
});
const completion = (text: string) =>
  jsonResponse({
    id: 'c1',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

describe('IN-015 terms gate', () => {
  it('ships the plans without a usable sign-in disabled, says why, and refuses sign-in', async () => {
    for (const id of ['claude', 'gemini-plan']) {
      expect(disabledReason(BUILTIN_SUBSCRIPTIONS.find((p) => p.id === id)!)).toBeDefined();
    }
    await expect(signIn(BUILTIN_SUBSCRIPTIONS[0]!)).rejects.toThrow(/Claude plan.*disabled/);
  });

  it('registers only configured plans whose terms are allowed (never a reserved id)', () => {
    const plan = (terms: string) => ({
      baseUrl: 'https://llm.example/v1',
      method: 'device-code',
      clientId: 'c',
      tokenUrl: 'https://auth.example/token',
      deviceUrl: 'https://auth.example/device',
      terms,
    });
    const config = UasConfigSchema.parse({
      providers: { ok: { enabled: true } },
      subscriptions: { ok: plan('allowed'), maybe: plan('unconfirmed'), claude: plan('allowed') },
    });
    const ids = buildProviderRouter(config, undefined, { tokenStore: new MemoryTokenStore() }).providerIds;
    expect(ids).toContain('ok');
    expect(ids).not.toContain('maybe');
    expect(ids).not.toContain('claude');
    const reserved = subscriptionPlans(config).find((p) => p.endpoint !== undefined && p.adapter.id === 'claude');
    expect(disabledReason(reserved!.adapter)).toMatch(/already a provider or plan id/);
    expect(() =>
      UasConfigSchema.parse({ subscriptions: { x: { ...plan('allowed'), tokenUrl: 'http://auth.example/t' } } })
    ).toThrow(/https/);
  });
});

describe('reserved -client plan ids', () => {
  const plan = {
    baseUrl: 'https://llm.example/v1',
    method: 'device-code',
    clientId: 'c',
    tokenUrl: 'https://auth.example/token',
    deviceUrl: 'https://auth.example/device',
    terms: 'allowed',
  };
  const config = UasConfigSchema.parse({
    subscriptions: { 'foo-client': plan, client: plan, 'my-client-x': plan },
  });
  const adapter = (id: string) => subscriptionPlans(config).find((p) => p.adapter.id === id)!.adapter;

  it('marks only ids ending in -client as forbidden, with a note; `client` and `my-client-x` stay usable', () => {
    expect(adapter('foo-client').terms).toBe('forbidden');
    expect(adapter('foo-client').termsNote).toMatch(/ending in -client are reserved/);
    expect(disabledReason(adapter('foo-client'))).toMatch(/forbidden.*Rename this plan/);
    expect(disabledReason(adapter('client'))).toBeUndefined();
    expect(disabledReason(adapter('my-client-x'))).toBeUndefined();
  });

  it('refuses sign-in, CLI login/logout and routing for a -client plan', async () => {
    await expect(signIn(adapter('foo-client'))).rejects.toThrow(/disabled/);
    const store = new MemoryTokenStore();
    await store.set('foo-client', { accessToken: 'keep-me' });
    const err: string[] = [];
    const ctx = { cwd: '/', config, out: () => undefined, err: (l: string) => err.push(l), tokenStore: store };
    const cli = createCli();
    expect(await cli.execute('auth', ['login', 'foo-client'], ctx)).toBe(1);
    expect(await cli.execute('auth', ['logout', 'foo-client'], ctx)).toBe(1);
    expect(err.join('\n')).toMatch(/Rename this plan/);
    expect((await store.get('foo-client'))?.accessToken).toBe('keep-me');
    const ids = buildProviderRouter(config, undefined, { tokenStore: store }).providerIds;
    expect(ids).not.toContain('foo-client');
  });

  it('CLI logout still deletes a stale record of the built-in forbidden `claude` plan', async () => {
    const store = new MemoryTokenStore();
    await store.set('claude', { accessToken: 'stale' });
    const ctx = {
      cwd: '/',
      config: UasConfigSchema.parse({}),
      out: () => undefined,
      err: () => undefined,
      tokenStore: store,
    };
    expect(await createCli().execute('auth', ['logout', 'claude'], ctx)).toBe(0);
    expect(await store.get('claude')).toBeUndefined();
  });
});

describe('IN-015 sign-in (mocked OAuth)', () => {
  it('device code: shows the code, waits on pending and slow_down, returns tokens', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        device_code: 'dc',
        user_code: 'ABCD-1234',
        verification_uri: 'https://auth.example/activate',
        interval: 1,
      }),
      jsonResponse({ error: 'authorization_pending' }, 400),
      jsonResponse({ error: 'slow_down' }, 400),
      jsonResponse({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 }),
    ]);
    const shown: string[] = [];
    const waits: number[] = [];
    const tokens = await signInDeviceCode(OAUTH, {
      fetch,
      now: () => 1000,
      sleep: async (ms) => void waits.push(ms),
      showCode: (p) => shown.push(`${p.userCode}@${p.verificationUri}`),
    });
    expect(tokens).toEqual({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 1000 + 3_600_000 });
    expect(shown).toEqual(['ABCD-1234@https://auth.example/activate']);
    expect(waits).toEqual([1000, 1000, 6000]); // slow_down adds 5 s
    expect(form(calls[3]?.init?.body)).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dc',
    });
  });

  it('device code: a denied sign-in fails without retrying', async () => {
    const { fetch } = mockFetch([
      jsonResponse({ device_code: 'dc', user_code: 'U', verification_uri: 'https://a.example' }),
      jsonResponse({ error: 'access_denied', error_description: 'user said no' }, 400),
    ]);
    await expect(signInDeviceCode(OAUTH, { fetch, sleep: async () => undefined })).rejects.toThrow(
      'access_denied: user said no'
    );
  });

  it('PKCE: S256 challenge, loopback redirect with state check, code exchange with the verifier', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: ACCESS, expires_in: 60 })]);
    let challenge = '';
    const tokens = await signInPkce(OAUTH, {
      fetch,
      openUrl: async (url) => {
        const u = new URL(url);
        expect(u.origin + u.pathname).toBe(OAUTH.authorizeUrl);
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        challenge = u.searchParams.get('code_challenge') ?? '';
        // The "browser": the provider redirects back to the loopback server.
        const back = await globalThis.fetch(
          `${u.searchParams.get('redirect_uri')}?code=the-code&state=${u.searchParams.get('state')}`
        );
        expect(back.status).toBe(200);
      },
    });
    expect(tokens.accessToken).toBe(ACCESS);
    const sent = form(calls[0]?.init?.body);
    expect(sent).toMatchObject({ grant_type: 'authorization_code', code: 'the-code' });
    expect(createHash('sha256').update(sent['code_verifier']!).digest('base64url')).toBe(challenge);
  });

  it('PKCE: a redirect with the wrong state is refused (400) and ignored; no token is ever fetched', async () => {
    const { fetch, calls } = mockFetch([]);
    const statuses: number[] = [];
    await expect(
      signInPkce(OAUTH, {
        fetch,
        timeoutMs: 1000, // well past the local round trip, so the forged reply is always in
        openUrl: async (url) => {
          const redirect = new URL(url).searchParams.get('redirect_uri');
          statuses.push((await globalThis.fetch(`${redirect}?code=c&state=forged`)).status);
        },
      })
    ).rejects.toThrow('timeout');
    expect(statuses).toEqual([400]);
    expect(calls).toHaveLength(0);
  });

  it('PKCE: an unparsable request target gets 400 and does not crash; the real redirect still signs in', async () => {
    const { fetch } = mockFetch([jsonResponse({ access_token: ACCESS, expires_in: 60 })]);
    let raw = '';
    const tokens = await signInPkce(OAUTH, {
      fetch,
      openUrl: async (url) => {
        const u = new URL(url);
        const redirect = new URL(u.searchParams.get('redirect_uri')!);
        raw = await new Promise<string>((resolve, reject) => {
          const sock = connect(Number(redirect.port), '127.0.0.1', () =>
            sock.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
          );
          let got = '';
          sock.on('data', (d) => (got += String(d)));
          sock.on('end', () => resolve(got));
          sock.on('error', reject);
        });
        const back = await globalThis.fetch(`${redirect.href}?code=the-code&state=${u.searchParams.get('state')}`);
        expect(back.status).toBe(200);
      },
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400 /);
    expect(tokens.accessToken).toBe(ACCESS);
  });

  it('PKCE: a correct-state redirect with error=access_denied ends the sign-in at once', async () => {
    const { fetch, calls } = mockFetch([]);
    let opened: Promise<number> | undefined;
    await expect(
      signInPkce(OAUTH, {
        fetch,
        timeoutMs: 30_000,
        openUrl: async (url) => {
          const u = new URL(url);
          opened = globalThis
            .fetch(`${u.searchParams.get('redirect_uri')}?error=access_denied&state=${u.searchParams.get('state')}`)
            .then((r) => r.status);
          await opened;
        },
      })
    ).rejects.toThrow('access_denied');
    expect(await opened).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('PKCE: a correct-state redirect with no code and no error ends with no_code', async () => {
    const { fetch } = mockFetch([]);
    await expect(
      signInPkce(OAUTH, {
        fetch,
        timeoutMs: 30_000,
        openUrl: async (url) => {
          const u = new URL(url);
          await globalThis.fetch(`${u.searchParams.get('redirect_uri')}?state=${u.searchParams.get('state')}`);
        },
      })
    ).rejects.toThrow('no_code');
  });
});

describe('IN-015 tokens: refresh, secrecy, revocation, keychain', () => {
  it('refreshes an expired token, saves it, and keeps tokens out of JSON, inspect and errors', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: REFRESH, expiresAt: 1000 });
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: ACCESS, expires_in: 3600 })]);
    const auth = new SubscriptionAuth(PLAN, store, { fetch, now: () => 1000 });
    await auth.ensureFresh();
    expect(auth.headers()).toEqual({ authorization: `Bearer ${ACCESS}` });
    expect(form(calls[0]?.init?.body)).toMatchObject({ grant_type: 'refresh_token', refresh_token: REFRESH });
    expect(await store.get('myplan')).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH }); // not rotated → kept
    for (const text of [JSON.stringify({ auth }), inspect(auth), String(auth)]) {
      expect(text).not.toContain(ACCESS);
      expect(text).not.toContain(REFRESH);
    }

    // A failed refresh: clear message, no token in it, must sign in again.
    await store.set('myplan', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 0 });
    const { fetch: bad } = mockFetch([jsonResponse({ error: 'invalid_grant' }, 400)]);
    const expired = new SubscriptionAuth(PLAN, store, { fetch: bad, now: () => 1000 });
    const err = await expired.ensureFresh().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/sign-in expired \(invalid_grant\)\. Run: uas auth login myplan/);
    expect((err as Error).message).not.toContain(REFRESH);
    expect(() => expired.headers()).toThrow(/Not signed in/);
  });

  it('two callers in the refresh window share one refresh and keep the rotated tokens', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: 'rt-1', expiresAt: 1000 });
    const posts: string[] = [];
    // The token endpoint rotates once; a reused refresh token is refused.
    const fetch: FetchFn = async (_url, init) => {
      const used = form(init?.body)['refresh_token'] ?? '';
      posts.push(used);
      await new Promise((r) => setTimeout(r, 10));
      if (used !== 'rt-1') return jsonResponse({ error: 'refresh_token_reused' }, 400);
      return jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    };
    const auth = new SubscriptionAuth(PLAN, store, { fetch, now: () => 1000 });
    await Promise.all([auth.ensureFresh(), auth.ensureFresh()]);
    expect(posts).toEqual(['rt-1']);
    expect(auth.headers()).toEqual({ authorization: 'Bearer at-2' });
    expect(await store.get('myplan')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  it('a reuse error after another process already refreshed keeps its tokens', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: 'rt-1', expiresAt: 1000 });
    const fetch: FetchFn = async () => {
      // The other process saved its tokens while our request was in flight.
      await store.set('myplan', { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: 1000 + 3_600_000 });
      return jsonResponse({ error: 'refresh_token_reused' }, 400);
    };
    const waits: number[] = [];
    const auth = new SubscriptionAuth(PLAN, store, {
      fetch,
      now: () => 1000,
      sleep: async (ms) => void waits.push(ms),
    });
    await auth.ensureFresh();
    expect(auth.headers()).toEqual({ authorization: 'Bearer at-2' });
    expect(await store.get('myplan')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect(waits).toEqual([]); // newer tokens were already there: no wait
  });

  it('revokes the refresh token at the provider', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    await revokeTokens(OAUTH, { accessToken: ACCESS, refreshToken: REFRESH }, fetch);
    expect(calls[0]?.url).toBe(OAUTH.revokeUrl);
    expect(form(calls[0]?.init?.body)).toMatchObject({ token: REFRESH, token_type_hint: 'refresh_token' });
  });

  it('keychain store: the secret goes on stdin, never in argv; no keychain → refuse', async () => {
    const seen: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = [];
    let saved = '';
    const run: CommandRunner = async (cmd, args, stdin) => {
      seen.push({ cmd, args, ...(stdin !== undefined ? { stdin } : {}) });
      if (args[0] === '-i') saved = /-w (\S+)/.exec(stdin ?? '')?.[1] ?? '';
      return { code: 0, stdout: args[0] === 'find-generic-password' ? `${saved}\n` : '' };
    };
    const store = new KeychainTokenStore('darwin', run);
    await store.set('myplan', { accessToken: ACCESS, refreshToken: REFRESH });
    expect(await store.get('myplan')).toEqual({ accessToken: ACCESS, refreshToken: REFRESH });
    for (const call of seen) expect(call.args.join(' ')).not.toMatch(/SECRET|[A-Za-z0-9+/]{40,}/);
    expect(seen[0]?.cmd).toBe('security');

    const linux: Array<readonly string[]> = [];
    await new KeychainTokenStore(
      'linux',
      async (cmd, args) => (linux.push([cmd, ...args]), { code: 0, stdout: '' })
    ).delete('myplan');
    expect(linux[0]).toEqual(['secret-tool', 'clear', 'service', 'uas-subscription', 'account', 'myplan']);
    await expect(new KeychainTokenStore('aix', run).get('myplan')).rejects.toThrow(/No supported OS keychain/);
  });

  it('Windows: the sign-in is in a file, encrypted for the user; the secret goes on stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-keys-'));
    const flip = (text: string) => Buffer.from(text, 'base64').map((byte) => byte ^ 0x5a);
    const fake: CommandRunner = async (cmd, args, stdin) => {
      expect(cmd).toMatch(/powershell\.exe$/);
      expect(args.join(' ')).not.toMatch(/SECRET/);
      return { code: 0, stdout: `${Buffer.from(flip(stdin ?? '')).toString('base64')}\r\n` };
    };
    // On Windows with the real encryption.
    const store = new KeychainTokenStore('win32', process.platform === 'win32' ? undefined : fake, dir);
    expect(await store.get('myplan')).toBeUndefined();
    await store.set('myplan', { accessToken: ACCESS, refreshToken: 'long'.repeat(2000) });
    expect(await store.get('myplan')).toEqual({ accessToken: ACCESS, refreshToken: 'long'.repeat(2000) });
    const [file] = readdirSync(dir);
    const text = readFileSync(join(dir, file!), 'utf8');
    expect(text + Buffer.from(text, 'base64').toString()).not.toContain(ACCESS);
    await store.delete('myplan');
    expect(await store.get('myplan')).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('IN-015 quota: flat cost and fallback', () => {
  function setup(limit: { requests?: number }, planResponses: Response[]) {
    const store = new MemoryTokenStore();
    void store.set('myplan', { accessToken: ACCESS });
    const { fetch, calls } = mockFetch(planResponses);
    const auth = new SubscriptionAuth(PLAN, store);
    const plan = new SubscriptionProvider(
      new OpenAIAdapter({ auth, baseUrl: 'https://llm.example/v1', fetch }),
      auth,
      new PlanQuota({ ...limit, windowMs: 5 * 3_600_000 })
    );
    const localCalls: string[] = [];
    const local: ProviderAdapter = {
      id: 'local',
      name: 'Local',
      listModels: async () => [],
      chat: async (r) => (
        localCalls.push(r.model),
        {
          model: r.model,
          content: [{ type: 'text', text: 'local answer' }],
          stopReason: 'end',
          usage: { inputTokens: 1, outputTokens: 1 },
        }
      ),
      chatStream: async function* () {},
    };
    const router = new ModelRouter({
      rules: [{ match: 'plan-', provider: 'myplan', fallback: [{ provider: 'local', model: 'llama3.2:3b' }] }],
      prices: { 'plan-model': { inputPerMTokens: 100, outputPerMTokens: 100 } },
    })
      .register(plan)
      .register(local);
    return { router, calls, localCalls, plan };
  }

  it('counts plan use as quota ($0), then stops at the limit even with an explicit fallback', async () => {
    const { router, calls, localCalls, plan } = setup({ requests: 1 }, [completion('plan answer')]);
    const first = await router.chat(req('plan-model'));
    expect(first.content).toEqual([{ type: 'text', text: 'plan answer' }]);
    expect(calls[0]?.init?.headers?.authorization).toBe(`Bearer ${ACCESS}`);
    expect(router.costs[0]).toMatchObject({ provider: 'myplan', costUsd: 0 }); // flat, despite the price table
    expect(plan.quota.status()).toMatchObject({ exhausted: true, requestsLeft: 0 });

    await expect(router.chat(req('plan-model'))).rejects.toMatchObject({ code: 'rateLimit', retryable: false });
    await expect(router.chatStream(req('plan-model')).next()).rejects.toMatchObject({ code: 'rateLimit' });
    expect(localCalls).toEqual([]);
    expect(calls).toHaveLength(1); // the plan was not called again
    expect(JSON.stringify(router.costs)).not.toContain(ACCESS);
  });

  it('a plain 429 falls back for that call but does not lock the plan', async () => {
    const { router, localCalls, plan } = setup({}, [jsonResponse({ error: { message: 'slow down' } }, 429)]);
    expect((await router.chat(req('plan-model'))).content).toEqual([{ type: 'text', text: 'local answer' }]);
    expect(localCalls).toHaveLength(1);
    expect(plan.quota.status().exhausted).toBe(false);
  });

  it('only the ChatGPT plan usage limit locks the plan, and the lock message keeps the usage link', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: ACCESS });
    const { fetch, calls } = mockFetch([
      jsonResponse({ error: { code: 'rate_limit_exceeded' } }, 429),
      jsonResponse({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 429),
    ]);
    const auth = new SubscriptionAuth(PLAN, store);
    const plan = new SubscriptionProvider(
      new OpenAIResponsesAdapter({ auth, baseUrl: 'https://llm.example', fetch }),
      auth,
      new PlanQuota({ windowMs: 5 * 3_600_000 })
    );
    await expect(plan.chat(req('plan-model'))).rejects.toMatchObject({ code: 'rateLimit' });
    expect(plan.quota.status().exhausted).toBe(false); // short limit: try again

    await expect(plan.chat(req('plan-model'))).rejects.toMatchObject({
      code: 'rateLimit',
      usageUrl: 'https://chatgpt.com/settings/usage',
    });
    expect(plan.quota.status().exhausted).toBe(true);

    await expect(plan.chat(req('plan-model'))).rejects.toMatchObject({
      message: expect.stringMatching(/plan limit reached until .*https:\/\/chatgpt\.com\/settings\/usage/),
    });
    expect(calls).toHaveLength(2); // the third call never left
  });
});

describe('IN-015 CLI', () => {
  it('uas auth list / login (gate) / logout', async () => {
    const store = new MemoryTokenStore();
    const config = UasConfigSchema.parse({
      subscriptions: {
        myplan: {
          baseUrl: 'https://llm.example/v1',
          method: 'device-code',
          clientId: 'c',
          tokenUrl: 'https://auth.example/token',
          deviceUrl: 'https://auth.example/device',
          terms: 'allowed',
        },
      },
    });
    await store.set('myplan', { accessToken: ACCESS });
    const out: string[] = [];
    const err: string[] = [];
    const ctx = {
      cwd: '/',
      config,
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      tokenStore: store,
    };
    const cli = createCli();

    expect(await cli.execute('auth', ['list'], ctx)).toBe(0);
    expect(out.find((l) => l.startsWith('claude'))).toMatch(/disabled \(terms forbidden\)/);
    expect(out.find((l) => l.startsWith('myplan'))).toMatch(/signed in$/);

    expect(await cli.execute('auth', ['login', 'claude'], ctx)).toBe(1);
    expect(err.at(-1)).toMatch(/Claude plan.*disabled/);

    expect(await cli.execute('auth', ['logout', 'myplan'], ctx)).toBe(0); // no revokeUrl: local delete only
    expect(await store.get('myplan')).toBeUndefined();
    expect([...out, ...err].join('\n')).not.toContain(ACCESS);
  });
});

describe('Phase 7d plan notes', () => {
  const plan = (id: string) => BUILTIN_SUBSCRIPTIONS.find((adapter) => adapter.id === id)!;

  it('locks Claude and Gemini while allowing ChatGPT and external Copilot', () => {
    expect(plan('claude').terms).toBe('forbidden');
    expect(plan('claude').termsNote).toContain("Anthropic's terms do not allow");
    expect(plan('chatgpt').terms).toBe('allowed');
    expect(disabledReason(plan('chatgpt'))).toBeUndefined();
    expect(plan('chatgpt').termsNote).toContain('Sign in with ChatGPT');
    expect(plan('gemini-plan').terms).toBe('unconfirmed');
    expect(plan('gemini-plan').termsNote).toContain('approved coding-app partners');
    expect(plan('copilot').terms).toBe('allowed');
    expect(plan('copilot').termsNote).toContain('Copilot SDK');
  });
});

it('preserves the usage page before output without switching providers', async () => {
  const err = {
    code: 'rateLimit' as const,
    message: 'Plan limit reached',
    retryable: false,
    usageUrl: 'https://github.com/settings/billing',
  };
  const plan: ProviderAdapter = {
    id: 'p',
    name: 'P',
    billing: 'flat',
    listModels: async () => [],
    chat: async () => {
      throw err;
    },
    async *chatStream() {
      yield { type: 'error', error: err };
    },
  };
  let fallback = 0;
  const alt: ProviderAdapter = {
    ...plan,
    id: 'alt',
    chat: async () => {
      fallback++;
      throw new Error('unexpected');
    },
    async *chatStream() {
      fallback++;
      yield { type: 'error', error: err };
    },
  };
  const router = new ModelRouter({
    rules: [{ match: 'p/', provider: 'p', fallback: [{ provider: 'alt', model: 'other' }] }],
  })
    .register(plan)
    .register(alt);
  await expect(router.chat(req('p/m'))).rejects.toMatchObject(err);
  expect((await router.chatStream(req('p/m')).next()).value).toMatchObject({ type: 'error', error: err });
  expect(fallback).toBe(0);
});
