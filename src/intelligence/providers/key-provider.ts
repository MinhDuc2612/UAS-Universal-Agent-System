/**
 * UAS — key providers (the `key` and `key-sign-in` ways): one adapter for every preset in
 * presets.ts (OpenRouter, Hugging Face, xAI, Kimi, Mistral, DeepSeek, MiniMax, Z.ai, Qwen).
 *
 * Models are named `<id>/<model>`. The key is looked up when each call starts (shell/.env first,
 * then the keychain: spec D2). Prices come from the provider's model list when it has them; else
 * config `prices`; else $0.
 */
import { inspect } from 'node:util';
import type { AuthKind, ProviderAuth } from './auth.js';
import { detectProfile } from './capabilities.js';
import { effortsFor, type Efforts } from './effort.js';
import { defaultFetch, readJson, saysPictures, type FetchFn } from './http.js';
import type {
  ChatRequest,
  ChatResponse,
  ModelInfo,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  UasId,
} from './interface.js';
import { apiBase, OpenAIAdapter } from './openai.js';
import { keyPreset, type KeyPreset } from './presets.js';
import { bareModel, withPrefix } from './prefix.js';
import type { ModelPrice } from './router.js';

export const OPENROUTER_URL = keyPreset('openrouter')!.baseUrl;

/** Bearer auth whose key is set before each call. Never serialized. */
class LoadedKeyAuth implements ProviderAuth {
  readonly kind: AuthKind = 'apiKey';
  key: string | undefined;

  constructor(
    private readonly id: string,
    private readonly noKey: string
  ) {}

  headers(): Record<string, string> {
    if (this.key === undefined) throw new Error(this.noKey);
    return { authorization: `Bearer ${this.key}` };
  }
  toJSON(): Record<string, string> {
    return { kind: this.kind, provider: this.id };
  }
  [inspect.custom](): string {
    return `LoadedKeyAuth(${this.id})`;
  }
}

interface ModelEntry {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  /** OpenRouter: the request fields a model takes; `reasoning` means it can think. */
  supported_parameters?: unknown;
}

/** A gateway model's levels: the table by name; a reasoning model the table does not know gets three. */
function gatewayEfforts(m: ModelEntry, id: string): Efforts | undefined {
  const known = effortsFor(id.startsWith('anthropic/') ? 'anthropic' : 'openai', id);
  if (!Array.isArray(m.supported_parameters)) return known;
  if (!m.supported_parameters.includes('reasoning')) return undefined;
  return known ?? { efforts: ['low', 'medium', 'high'] };
}

export interface KeyProviderOptions {
  readonly preset: KeyPreset;
  /** The key, looked up when a call starts. May throw (an expired sign-in): the call fails with `auth`. */
  readonly key: () => Promise<string | undefined>;
  /** Replaces the preset URL (config `baseUrl`, e.g. another region). */
  readonly baseUrl?: string;
  readonly fetch?: FetchFn;
  /** Sent as `User-Agent`. UAS sends its own name (`UAS/<version>`), never another app's (spec R8). */
  readonly userAgent?: string;
}

export class KeyProviderAdapter implements ProviderAdapter {
  readonly id: string;
  readonly name: string;
  readonly billing: 'metered' | 'flat';
  private readonly preset: KeyPreset;
  private readonly noKey: string;
  private readonly auth: LoadedKeyAuth;
  private readonly key: () => Promise<string | undefined>;
  private readonly inner: OpenAIAdapter;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private models: readonly ModelInfo[] = [];
  private prices = new Map<string, ModelPrice>();
  listError: unknown;
  private loaded: Promise<void> | undefined;

  constructor(options: KeyProviderOptions) {
    const { preset, userAgent } = options;
    this.preset = preset;
    this.id = preset.id;
    this.name = preset.name;
    this.billing = preset.billing ?? 'metered';
    const shortName = preset.name.replace(/ \(.*\)$/, ''); // "xAI (Grok)" -> "xAI"
    this.noKey =
      `No ${shortName} key. Set ${preset.keyEnv} or add it in Settings` +
      `${preset.signIn ? `, or sign in: uas auth login ${preset.id}` : ''}.`;
    this.auth = new LoadedKeyAuth(preset.id, this.noKey);
    this.key = options.key;
    this.baseUrl = apiBase(options.baseUrl ?? preset.baseUrl);
    const base = options.fetch ?? defaultFetch;
    this.fetch =
      userAgent === undefined
        ? base
        : (url, init) => base(url, { ...init, headers: { ...init?.headers, 'user-agent': userAgent } });
    this.inner = new OpenAIAdapter({
      auth: this.auth,
      baseUrl: this.baseUrl,
      fetch: this.fetch,
      streamUsage: preset.streamUsage,
      ...(preset.strictToolCalls ? { strictToolCalls: true } : {}),
    });
  }

  /** The provider's list, prefixed. Empty when it cannot load (never OpenAI's offline list). */
  async listModels(): Promise<readonly ModelInfo[]> {
    await this.loadModels(await this.key().catch(() => undefined));
    return withPrefix(this.id, this.models);
  }

  /** Price per million tokens, once the model list is loaded (presets with a price reader). */
  price(model: UasId): ModelPrice | undefined {
    return this.prices.get(bareModel(this.id, model));
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    await this.before();
    try {
      return await this.inner.chat({ ...request, model: bareModel(this.id, request.model) });
    } catch (err) {
      throw this.atLimit(err);
    }
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await this.before();
    for await (const event of this.inner.chatStream({ ...request, model: bareModel(this.id, request.model) })) {
      yield event.type === 'error' ? { type: 'error', error: this.atLimit(event.error) } : event;
    }
  }

  /**
   * A 429 from a plan key (Kimi Code) is usually the plan limit: say where to see usage. The call stops
   * (not retried); UAS never switches provider by itself (spec D3).
   */
  private atLimit<T>(err: T): T | ProviderError {
    const usageUrl = this.preset.usageUrl;
    const e = err as Partial<ProviderError> | null;
    if (usageUrl === undefined || e?.code !== 'rateLimit') return err;
    return {
      ...(e as ProviderError),
      message: `${(e.message ?? 'HTTP 429').replace(/\.$/, '')}. If your plan limit is reached, see ${usageUrl}.`,
      retryable: false,
      usageUrl,
    };
  }

  private async before(): Promise<void> {
    try {
      this.auth.key = await this.key();
    } catch {
      const message = this.preset.signIn
        ? `${this.name}: sign-in expired or unavailable. Run: uas auth login ${this.id}`
        : this.noKey;
      throw { code: 'auth', message, retryable: false } satisfies ProviderError;
    }
    if (this.auth.key === undefined)
      throw { code: 'auth', message: this.noKey, retryable: false } satisfies ProviderError;
    if (this.preset.prices !== undefined) await this.loadModels(this.auth.key); // prices for cost counting
  }

  /** `GET <apiBase>/models`, with the key when there is one (OpenRouter's and HF's lists are public). */
  private loadModels(key: string | undefined): Promise<void> {
    return (this.loaded ??= (async () => {
      const res = await this.fetch(`${this.baseUrl}/models${this.preset.modelsQuery ?? ''}`, {
        ...(key !== undefined ? { headers: { authorization: `Bearer ${key}` } } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await readJson<{ data?: ModelEntry[]; models?: ModelEntry[] }>(res);
      const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
      this.models = list.flatMap((m): ModelInfo[] =>
        typeof m.id === 'string'
          ? [
              {
                id: m.id,
                name: typeof m.name === 'string' ? m.name : m.id,
                capabilities: detectProfile(this.id, m.id).capabilities,
                ...(typeof m.context_length === 'number' ? { maxContextTokens: m.context_length } : {}),
                ...gatewayEfforts(m, m.id),
                ...saysPictures(m),
              },
            ]
          : []
      );
      if (this.preset.prices !== undefined) this.prices = this.preset.prices(json);
      this.listError = undefined;
    })().catch((err: unknown) => {
      this.listError = err;
      this.loaded = undefined; // offline or no key yet: try again on the next call
    }));
  }
}

/** OpenRouter (Part 1 name, kept for its callers and tests). */
export class OpenRouterAdapter extends KeyProviderAdapter {
  constructor(options: Omit<KeyProviderOptions, 'preset'>) {
    super({ ...options, preset: keyPreset('openrouter')! });
  }
}
