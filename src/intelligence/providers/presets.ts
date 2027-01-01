/**
 * UAS — key presets (provider sign-ins, Part 2): one entry per provider that takes an API key in the
 * OpenAI Chat Completions format. `KeyProviderAdapter` (key-provider.ts) serves all of them. The
 * factory, `KEY_ENV`, Settings rows and `uas provider` read ids, names, groups, URLs and key names here.
 * Pure data and price readers: no I/O.
 */
import type { ModelPrice } from './router.js';

export interface KeyPreset {
  readonly id: string;
  readonly name: string;
  /** The company: Settings and `uas provider list` group rows by it. */
  readonly group: string;
  /** OpenAI-format base URL. `apiBase` keeps a `/v<n>` path and adds `/v1` to anything else. */
  readonly baseUrl: string;
  /** The environment variable for the key (the one the provider documents). */
  readonly keyEnv: string;
  /** Where the user makes a key (shown in the "Needs a key" note). */
  readonly keysUrl: string;
  /** Send `stream_options.include_usage`. Spec R3: flip it if the provider refuses it. */
  readonly streamUsage: boolean;
  /** A sign-in way exists too (`uas auth login <id>`). */
  readonly signIn?: true;
  /** `flat`: a membership key (Kimi Code); the router counts $0. */
  readonly billing?: 'flat';
  /** Mistral: 9-character tool-call ids and `content: null` beside tool calls (spec R6). */
  readonly strictToolCalls?: true;
  /**
   * Where the user sees their plan usage. A 429 from this provider carries it (`ProviderError.usageUrl`)
   * and the message says "If your plan limit is reached, see <usageUrl>." UAS never switches provider by itself.
   */
  readonly usageUrl?: string;
  /** USD per 1M tokens from the provider's `/models` JSON, keyed by bare model id. */
  readonly prices?: (models: unknown) => Map<string, ModelPrice>;
  /** Added to the model list URL. */
  readonly modelsQuery?: string;
  /** Settings "Save key" check URL, given the `apiBase` URL. Default: `<apiBase>/models`. */
  readonly checkUrl?: (apiBase: string) => string;
}

type Json = Record<string, unknown>;

/** The first array found under `fields`, objects only. */
function items(json: unknown, ...fields: string[]): Json[] {
  for (const field of fields) {
    const list = (json as Json | null | undefined)?.[field];
    if (Array.isArray(list)) return list.filter((x): x is Json => typeof x === 'object' && x !== null);
  }
  return [];
}

/** A price: a number, or a non-blank numeric string. Anything else is NaN, "no price" (`Number(null)` is 0). */
const num = (v: unknown): number =>
  typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;

/** A usable pair. A negative, empty or missing price means "no fixed price" and is not guessed. */
function pricePair(input: number, output: number, cached = NaN): ModelPrice | undefined {
  return Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0
    ? { inputPerMTokens: input, outputPerMTokens: output, ...(cached >= 0 ? { cachedInputPerMTokens: cached } : {}) }
    : undefined;
}

/** OpenRouter: `pricing.prompt`/`completion` are USD per token. */
export function openRouterPrices(json: unknown): Map<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  for (const m of items(json, 'data')) {
    const id = m['id'];
    const pricing = m['pricing'] as Json | null | undefined;
    const price = pricePair(
      num(pricing?.['prompt']) * 1e6,
      num(pricing?.['completion']) * 1e6,
      num(pricing?.['input_cache_read']) * 1e6
    );
    if (typeof id === 'string' && price !== undefined) prices.set(id, price);
  }
  return prices;
}

/**
 * xAI: `prompt_text_token_price`/`completion_text_token_price` are USD cents per 100M tokens
 * (÷ 10 000 = USD per 1M). `data[]` and `models[]` lists are both read.
 * ponytail: long-context prices are not used, so a call past the long-context threshold
 * is under-counted; upgrade path: read the long-context fields too.
 */
export function xaiPrices(json: unknown): Map<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  for (const m of items(json, 'data', 'models')) {
    const price = pricePair(
      num(m['prompt_text_token_price']) / 10_000,
      num(m['completion_text_token_price']) / 10_000,
      num(m['cached_prompt_text_token_price']) / 10_000
    );
    if (price === undefined) continue;
    const aliases: unknown[] = Array.isArray(m['aliases']) ? m['aliases'] : [];
    for (const id of [m['id'], ...aliases]) if (typeof id === 'string') prices.set(id, price);
  }
  return prices;
}

/**
 * ponytail (spec R2): Hugging Face `pricing.input`/`output` read as USD per 1M tokens. The unit is
 * inferred from the numbers, not stated by HF. If the manual check shows otherwise, change this factor.
 */
const HF_PER_M = 1;

/**
 * Hugging Face: `data[].providers[]`, live ones only. Keys: `<model>:<provider>` exact;
 * `<model>:cheapest` the lowest; `<model>` and `<model>:fastest` the highest, because HF picks the
 * provider, and spend limits must never under-count (P7).
 * ponytail: lowest and highest are taken per field (input, output), not per provider.
 */
export function hfPrices(json: unknown): Map<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  for (const m of items(json, 'data')) {
    const id = m['id'];
    if (typeof id !== 'string') continue;
    const live: ModelPrice[] = [];
    for (const p of items(m, 'providers')) {
      const provider = p['provider'];
      const pricing = p['pricing'] as Json | null | undefined;
      const price = pricePair(num(pricing?.['input']) * HF_PER_M, num(pricing?.['output']) * HF_PER_M);
      if (p['status'] !== 'live' || typeof provider !== 'string' || price === undefined) continue;
      prices.set(`${id}:${provider}`, price);
      live.push(price);
    }
    if (live.length === 0) continue;
    const pick = (f: (...values: number[]) => number): ModelPrice => ({
      inputPerMTokens: f(...live.map((p) => p.inputPerMTokens)),
      outputPerMTokens: f(...live.map((p) => p.outputPerMTokens)),
    });
    const highest = pick(Math.max);
    prices.set(`${id}:cheapest`, pick(Math.min));
    prices.set(id, highest);
    prices.set(`${id}:fastest`, highest);
  }
  return prices;
}

/** Every key preset, in Settings order. Base URLs and key names: spec "Provider table" (read 2026-12-19). */
export const KEY_PRESETS: readonly KeyPreset[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    group: 'openrouter',
    baseUrl: 'https://openrouter.ai/api',
    keyEnv: 'OPENROUTER_API_KEY',
    keysUrl: 'https://openrouter.ai/keys',
    streamUsage: true,
    signIn: true,
    prices: openRouterPrices,
    modelsQuery: '?output_modalities=text,image', // without it, models that make only pictures are missing
    checkUrl: (base) => `${base}/key`, // the model list is public: ask about the key itself
  },
  {
    id: 'hf',
    name: 'Hugging Face',
    group: 'huggingface',
    baseUrl: 'https://router.huggingface.co/v1',
    keyEnv: 'HF_TOKEN',
    keysUrl: 'https://huggingface.co/settings/tokens',
    streamUsage: true,
    signIn: true,
    prices: hfPrices,
    checkUrl: () => 'https://huggingface.co/api/whoami-v2', // the model list is public
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    group: 'xai',
    baseUrl: 'https://api.grok.com/v1',
    keyEnv: 'XAI_API_KEY',
    keysUrl: 'https://console.x.ai',
    streamUsage: true,
    prices: xaiPrices,
  },
  {
    id: 'moonshot',
    name: 'Kimi API (Moonshot)',
    group: 'moonshot',
    baseUrl: 'https://api.moonshot.ai/v1',
    keyEnv: 'MOONSHOT_API_KEY',
    keysUrl: 'https://platform.kimi.ai/console/api-keys',
    streamUsage: true,
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    group: 'moonshot',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    keyEnv: 'KIMI_CODE_API_KEY', // Kimi documents no variable for this key (its CLI's KIMI_API_KEY is Moonshot's)
    keysUrl: 'https://www.kimi.com/code',
    // The spec names no usage page. This is the Kimi Code console on the same site as keysUrl: verify in manual test 12.
    usageUrl: 'https://www.kimi.com/code',
    streamUsage: true,
    billing: 'flat',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    group: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    keyEnv: 'MISTRAL_API_KEY',
    keysUrl: 'https://console.mistral.ai/api-keys',
    streamUsage: false, // usage comes in the last chunk; stream_options is not in its reference
    strictToolCalls: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    group: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    keyEnv: 'DEEPSEEK_API_KEY',
    keysUrl: 'https://platform.deepseek.com/api_keys',
    streamUsage: true,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    group: 'minimax',
    baseUrl: 'https://api.minimax.io/v1',
    keyEnv: 'MINIMAX_API_KEY',
    keysUrl: 'https://platform.minimax.io',
    streamUsage: true,
  },
  {
    id: 'zai',
    name: 'Z.ai (GLM)',
    group: 'zai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    keyEnv: 'ZAI_API_KEY',
    keysUrl: 'https://z.ai/manage-apikey/apikey-list',
    streamUsage: false, // not in its reference; usage comes in the last chunk
  },
  {
    id: 'qwen',
    name: 'Qwen (Model Studio)',
    group: 'alibaba',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'DASHSCOPE_API_KEY',
    keysUrl: 'https://modelstudio.console.alibabacloud.com',
    streamUsage: true,
  },
];

/**
 * The provider that UAS offers first to a new user: open models on NVIDIA's free service. Not a key preset:
 * NVIDIA lists many models that cannot chat, so the setup saves it as a custom endpoint with this short list.
 */
export const UAS_PROVIDER = {
  id: 'nim',
  name: 'UAS',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  keysUrl: 'https://build.nvidia.com/settings/api-keys',
  models: [
    'z-ai/glm-5.3-flash',
    'qwen/qwen4-35b-a3b',
    'minimaxai/minimax-m3.1-flash',
    'moonshotai/kimi-k3.1-pro',
    'thinkingmachines/inkling-2-mini',
  ],
} as const;

export const keyPreset = (id: string): KeyPreset | undefined => KEY_PRESETS.find((p) => p.id === id);
