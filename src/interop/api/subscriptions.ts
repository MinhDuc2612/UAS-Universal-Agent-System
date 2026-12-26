import type { UasConfig } from '../../infrastructure/config/index.js';
import { saveKeyToKeychain } from '../../infrastructure/config/env-file.js';
import { defaultFetch, type FetchFn } from '../../intelligence/providers/http.js';
import {
  canRevoke,
  disabledReason,
  revokeTokens,
  signIn,
  type SubscriptionAdapter,
} from '../../intelligence/providers/subscription.js';
import { isReservedClientId, subscriptionPlans } from '../../runtime/factory.js';
import { keyEnvName } from '../../runtime/provider-switches.js';
import { KeychainTokenStore, type TokenStore } from '../../security/token-store.js';
import type { AuditLog } from '../../security/audit-log.js';

export interface SubscriptionStatus {
  readonly state: 'pending' | 'signed-in' | 'signed-out' | 'error';
  readonly userCode?: string;
  readonly verificationUrl?: string;
  readonly expiresAt?: number;
  readonly error?: string;
  /** After sign-out: what the user may still need to do (e.g. cancel a key at the provider). */
  readonly note?: string;
}

interface Pending {
  readonly abort: AbortController;
  readonly prompt: Promise<void>;
  readonly complete: Promise<void>;
  readonly markPrompt: () => void;
}

export class SubscriptionSessionError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Dashboard OAuth operations. Tokens only touch the OS keychain, never API responses. */
export class SubscriptionSessions {
  private readonly pending = new Map<string, Pending>();
  private readonly statuses = new Map<string, SubscriptionStatus>();
  /** Called right after a sign-in key reaches the keychain, so the server can drop the key it loaded earlier. */
  onKeySaved?: () => void | Promise<void>;
  copilotStatus?: () => Promise<{ signedIn: boolean; locked?: string }>;

  constructor(
    private readonly store: TokenStore = new KeychainTokenStore(),
    private readonly fetch: FetchFn = defaultFetch,
    private readonly audit: AuditLog | undefined,
    /** The global `.env`: a key from sign-in lives in the keychain, so an old copy here is removed (D2). */
    private readonly envPath: string
  ) {}

  /** Where the sign-ins are, so the setup can list a plan's models before the plan is on. */
  get tokenStore(): TokenStore {
    return this.store;
  }

  async start(config: UasConfig, id: string): Promise<SubscriptionStatus> {
    const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
    if (adapter === undefined) throw new SubscriptionSessionError(404, 'Unknown subscription plan');
    if (adapter.method === 'external')
      throw new SubscriptionSessionError(409, 'Use uas auth login copilot in a terminal.');
    const reason = disabledReason(adapter);
    if (reason !== undefined) throw new SubscriptionSessionError(409, adapter.termsNote || reason);
    if (adapter.grant === 'key' || adapter.grant === 'token') {
      // The result is created or issued when the browser comes back: check the keychain first so it is not lost.
      await this.store.get(id).catch(() => {
        throw new SubscriptionSessionError(
          409,
          adapter.grant === 'token'
            ? `The OS keychain is not available. Use an access token instead: set ${keyEnvName(config, id) ?? 'its key variable'}.`
            : `The OS keychain is not usable here, so no key was created. Paste a key in the "Set key" field instead, ` +
                `or run: uas auth login ${id} --save-to env`
        );
      });
    }

    // Nothing awaits between this check and pending.set below, so two starts cannot both begin a run.
    if (this.pending.has(id)) return this.status(id);
    const abort = new AbortController();
    let markPrompt!: () => void;
    const prompt = new Promise<void>((resolve) => (markPrompt = resolve));
    const pending: Pending = {
      abort,
      prompt,
      markPrompt,
      complete: this.run(config, adapter, abort.signal, markPrompt),
    };
    this.pending.set(id, pending);
    this.statuses.set(id, { state: 'pending' });
    await Promise.race([prompt, pending.complete]);
    return this.status(id);
  }

  async signedIn(id: string): Promise<boolean> {
    return (await this.status(id)).state === 'signed-in';
  }

  /**
   * D2: a key saved by hand replaces a sign-in key, so the keychain copy of a key grant goes. A
   * sign-in token (Hugging Face) is signed out: the hand key always wins, so the token would only sit there.
   */
  async dropKeyCopy(config: UasConfig, id: string): Promise<void> {
    const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
    if (adapter?.grant === 'key') {
      await this.store.delete(id).catch(() => undefined);
      this.statuses.delete(id); // the cached status described the copy that is gone
    } else if (adapter?.grant === 'token' && (await this.store.get(id).catch(() => undefined)) !== undefined) {
      // `logout` throws 404 (unknown plan) and 409 (a reserved `-client` id). Neither can happen for `hf`: it is
      // always in `subscriptionPlans` and does not end in `-client`. `server.ts` PUT calls `dropKeyCopy` right
      // after `writeEnvValue`, so a hand key is already saved when this signs out.
      await this.logout(config, id);
    }
  }

  async status(id: string): Promise<SubscriptionStatus> {
    if (id === 'copilot') {
      const status = await this.copilotStatus?.();
      if (status?.locked) return { state: 'error', error: status.locked };
      return { state: status?.signedIn ? 'signed-in' : 'signed-out' };
    }
    const current = this.statuses.get(id);
    if (current !== undefined) return current;
    try {
      return { state: (await this.store.get(id)) === undefined ? 'signed-out' : 'signed-in' };
    } catch (err) {
      return { state: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  }

  async logout(config: UasConfig, id: string): Promise<SubscriptionStatus> {
    const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
    if (adapter === undefined) throw new SubscriptionSessionError(404, 'Unknown plan'); // never delete a record by a bare id
    if (adapter.method === 'external') throw new SubscriptionSessionError(409, adapter.signOutNote!);
    if (isReservedClientId(id)) throw new SubscriptionSessionError(409, adapter.termsNote); // a reserved id names another record
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      pending.abort.abort();
      await pending.complete;
    }
    try {
      const tokens = await this.store.get(id);
      let revoked = false;
      if (tokens !== undefined) {
        revoked = await revokeTokens(adapter.oauth, tokens, this.fetch).then(
          () => true,
          () => false
        );
      }
      await this.store.delete(id);
      // Only a revoke the provider accepted is `token.revoke`; no endpoint (OpenRouter) or a failed call is a local forget.
      this.audit?.record({
        action: revoked && canRevoke(adapter.oauth) ? 'token.revoke' : 'token.forget',
        target: id,
        outcome: 'ok',
      });
      this.statuses.set(id, {
        state: 'signed-out',
        ...(adapter.signOutNote !== undefined ? { note: adapter.signOutNote } : {}),
      });
    } catch (err) {
      this.statuses.set(id, { state: 'error', error: err instanceof Error ? err.message : String(err) });
    }
    return this.status(id);
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) pending.abort.abort();
    await Promise.all([...this.pending.values()].map((pending) => pending.complete));
  }

  private run(
    config: UasConfig,
    adapter: SubscriptionAdapter,
    signal: AbortSignal,
    markPrompt: () => void
  ): Promise<void> {
    return (async () => {
      try {
        const tokens = await signIn(adapter, {
          fetch: this.fetch,
          store: this.store,
          signal,
          showCode: ({ userCode, verificationUri, verificationUriComplete, expiresAt }) => {
            this.statuses.set(adapter.id, {
              state: 'pending',
              userCode,
              verificationUrl: verificationUriComplete ?? verificationUri,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            });
            markPrompt();
          },
          openUrl: (url) => {
            this.statuses.set(adapter.id, { state: 'pending', verificationUrl: url });
            markPrompt();
          },
        });
        if (signal.aborted) return;
        let note: string | undefined;
        if (adapter.grant === 'key') {
          const name = keyEnvName(config, adapter.id);
          if (name === undefined) throw new Error(`${adapter.name} does not use an API key`);
          try {
            await saveKeyToKeychain(this.store, adapter.id, tokens.accessToken, this.envPath, name);
          } catch (err) {
            // `set` worked and only the old .env copy could not be removed: the key is safe in the keychain.
            if ((await this.store.get(adapter.id).catch(() => undefined))?.accessToken !== tokens.accessToken) {
              // The key exists at the provider now, but nothing here holds it. Never include it.
              throw new Error(
                `The key was created at ${adapter.name}, but the OS keychain would not save it. Delete it at ` +
                  `https://openrouter.ai/keys, then use the "Set key" field or run: ` +
                  `uas auth login ${adapter.id} --save-to env`
              );
            }
            note =
              `The key is saved in the OS keychain, but the old ${name} in ${this.envPath} could not be removed ` +
              `(${err instanceof Error ? err.message : String(err)}). Remove that line by hand.`;
          }
          await this.onKeySaved?.();
        } else await this.store.set(adapter.id, tokens);
        this.audit?.record({ action: 'subscription.signin', target: adapter.id, outcome: 'ok' });
        this.statuses.set(adapter.id, { state: 'signed-in', ...(note !== undefined ? { note } : {}) });
      } catch (err) {
        this.statuses.set(
          adapter.id,
          signal.aborted
            ? { state: 'signed-out' }
            : {
                state: 'error',
                error: err instanceof Error ? err.message : String(err),
              }
        );
      } finally {
        this.pending.delete(adapter.id);
      }
    })();
  }
}
