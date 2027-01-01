import {
  CLOUDS,
  cloudIds,
  PLANNED_CLOUDS,
  configuredCloud,
  cloudProblem,
  cloudLogin,
  type CloudFields,
} from './cloud-settings.js';
import { KEY_PRESETS, UAS_PROVIDER, keyPreset } from '../intelligence/providers/presets.js';
/** Provider rows for CLI, doctor and Settings; never returns a secret. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UasConfig } from '../infrastructure/config/index.js';
import { loadedFromEnvFile, parseEnvFile, writeEnvValue } from '../infrastructure/config/env-file.js';
import { ApiKeyAuth } from '../intelligence/providers/auth.js';
import { defaultFetch, type FetchFn } from '../intelligence/providers/http.js';
import { apiBase, apiRoot, DEFAULT_BASE_URL as OPENAI_URL } from '../intelligence/providers/openai.js';
import { DEFAULT_BASE_URL as ANTHROPIC_URL } from '../intelligence/providers/anthropic.js';
import { DEFAULT_BASE_URL as GEMINI_URL } from '../intelligence/providers/gemini.js';
import { CopilotRuntime, type CopilotStatus } from '../intelligence/providers/copilot.js';
import { AuditLog, defaultAuditDir } from '../security/audit-log.js';
import { disabledReason } from '../intelligence/providers/subscription.js';
import { resolveHomeDir, providerEndpoint, subscriptionPlans } from './factory.js';
import { isProviderOn, keyEnvName, providerKey, savedProviders, updateSavedProvider } from './provider-switches.js';

export type Credential = 'shell' | 'envFile' | 'keychain' | 'login' | 'none' | 'not-needed' | 'cloud-cli';
/** Rule 1: how a provider is added. */
export type Way = 'key' | 'plan' | 'key-sign-in' | 'local' | 'custom' | 'cloud';
export interface ProviderRow {
  readonly external?: boolean;
  readonly id: string;
  readonly name: string;
  /** The company the row belongs to. Settings and `uas provider list` group by it. */
  readonly group: string;
  readonly way: Way;
  readonly kind: 'api' | 'local' | 'custom' | 'plan' | 'cloud';
  readonly settings?: CloudFields;
  readonly signIn?: { command: string; check: true };
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly credential: Credential;
  readonly keyEnv?: string;
  readonly baseUrl?: string;
  readonly note?: string;
  /** A `key-sign-in` row whose sign-in is locked: why. The key way still works. */
  readonly signInLocked?: string;
}

const NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic API',
  openai: 'OpenAI API',
  gemini: 'Gemini API',
  ollama: 'Ollama (local)',
  ...Object.fromEntries(KEY_PRESETS.map((p) => [p.id, p.name])),
};
const BUILTIN = new Set([...Object.keys(NAMES), ...cloudIds, ...Object.keys(PLANNED_CLOUDS)]);
/** Company of each built-in way; anything else is `custom`. */
const GROUP: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  chatgpt: 'openai',
  gemini: 'google',
  'gemini-plan': 'google',
  copilot: 'github',
  supergrok: 'xai',
  'mistral-plan': 'mistral',
  'glm-plan': 'zai',
  'qwen-plan': 'alibaba',
  ollama: 'ollama',
  ...Object.fromEntries(KEY_PRESETS.map((p) => [p.id, p.group])),
};
const GROUP_ORDER = [
  'anthropic',
  'openai',
  'google',
  'github',
  ...new Set(KEY_PRESETS.map((p) => p.group)),
  'ollama',
  'custom',
];

const groupOf = (id: string): string => GROUP[id] ?? 'custom';
type Env = Record<string, string | undefined>;

function keyRow(
  config: UasConfig,
  id: string,
  kind: 'api' | 'local' | 'custom',
  env: Env,
  keychain = false,
  signInLocked?: string
): ProviderRow {
  const enabled = isProviderOn(config, id);
  const keyEnv = keyEnvName(config, id);
  const hasKey = providerKey(config, id, env) !== undefined;
  const preset = kind === 'api' ? keyPreset(id) : undefined;
  const way: Way = preset?.signIn ? 'key-sign-in' : kind === 'api' ? 'key' : kind;

  const credential: Credential =
    keyEnv === undefined
      ? 'not-needed'
      : hasKey
        ? loadedFromEnvFile.has(keyEnv)
          ? 'envFile'
          : 'shell'
        : keychain
          ? 'keychain'
          : 'none';
  const baseUrl = kind === 'api' ? undefined : providerEndpoint(config, id);
  const configured = (config.providers as Record<string, Record<string, unknown>>)[id];
  const name =
    typeof configured?.['name'] === 'string'
      ? configured['name']
      : (NAMES[id] ?? (id === UAS_PROVIDER.id ? UAS_PROVIDER.name : id));
  const signInToo = way === 'key-sign-in' && signInLocked === undefined ? `, or sign in: uas auth login ${id}` : '';
  const getOne = preset !== undefined ? `. Get one at ${preset.keysUrl}` : '';
  const note =
    kind === 'api' && enabled && credential === 'none'
      ? `Needs a key: set ${keyEnv ?? ''} or add it in Settings${signInToo}${getOne}`
      : preset?.billing === 'flat' && enabled
        ? 'Uses your Kimi membership quota. Not counted as money.' // `flat` is only Kimi Code's key
        : undefined;
  return {
    id,
    name,
    group: groupOf(id),
    way,
    kind,
    enabled,
    locked: false,
    credential,
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(signInLocked !== undefined ? { signInLocked } : {}),
  };
}

export async function copilotStatus(
  config: UasConfig,
  shared?: CopilotRuntime,
  refresh = false
): Promise<CopilotStatus> {
  const runtime =
    shared ??
    new CopilotRuntime(resolveHomeDir(config), {
      record: (e) => new AuditLog({ dir: defaultAuditDir(process.cwd()) }).record(e),
    });
  try {
    if (!(await runtime.available())) return { signedIn: false, locked: runtime.locked ?? 'Copilot unavailable' };
    if (!refresh && !isProviderOn(config, 'copilot')) return { signedIn: false };
    return await runtime.status(refresh);
  } finally {
    if (!shared) await runtime.stop();
  }
}

/** Every way to add every provider (Rule 1), grouped by company. */
export async function providerRows(
  config: UasConfig,
  options: { copilot?: CopilotRuntime | undefined; env?: Env; signedIn?: (id: string) => Promise<boolean> } = {}
): Promise<ProviderRow[]> {
  const env = options.env ?? process.env;
  const signedIn = options.signedIn ?? (async () => false);
  const plans = subscriptionPlans(config, env);
  const rows: ProviderRow[] = ['anthropic', 'openai', 'gemini'].map((id) => keyRow(config, id, 'api', env));
  for (const preset of KEY_PRESETS) {
    const signInWay = preset.signIn ? plans.find((p) => p.adapter.id === preset.id)?.adapter : undefined;
    const signInLocked =
      signInWay !== undefined && disabledReason(signInWay) !== undefined ? signInWay.termsNote : undefined;
    const keychain = signInWay !== undefined ? await signedIn(preset.id) : false;
    rows.push(keyRow(config, preset.id, 'api', env, keychain, signInLocked));
  }
  rows.push(keyRow(config, 'ollama', 'local', env));

  for (const id of Object.keys(config.providers)) {
    if (BUILTIN.has(id) || providerEndpoint(config, id) === undefined) continue;
    rows.push(keyRow(config, id, 'custom', env));
  }
  for (const { adapter } of plans) {
    if (adapter.grant === 'key' || adapter.grant === 'token') continue; // shown on its provider's key row

    const enabled = isProviderOn(config, adapter.id);
    const external = adapter.method === 'external' ? await copilotStatus(config, options.copilot) : undefined;
    const reason = disabledReason(adapter);
    const locked = reason !== undefined || !!external?.locked;
    const isSignedIn = external?.signedIn ?? (await signedIn(adapter.id));
    const note =
      external?.locked ??
      (external && !enabled
        ? 'Uses your Copilot CLI sign-in. Turn on with uas provider on copilot.'
        : locked
          ? adapter.terms !== 'allowed' || adapter.oauth === undefined
            ? adapter.termsNote
            : reason
          : enabled && !isSignedIn
            ? `Needs sign-in: uas auth login ${adapter.id}`
            : undefined);
    rows.push({
      id: adapter.id,
      name: adapter.name,
      group: groupOf(adapter.id),
      ...(external ? { external: true } : {}),
      way: 'plan',
      kind: 'plan',
      enabled,
      locked,
      credential: isSignedIn ? 'login' : 'none',
      ...(note !== undefined ? { note } : {}),
    });
  }
  for (const id of cloudIds) {
    const [name, group] = CLOUDS[id];
    const keyEnv = keyEnvName(config, id);
    const hasKey = keyEnv !== undefined && providerKey(config, id, env) !== undefined;
    const credential = hasKey
      ? loadedFromEnvFile.has(keyEnv)
        ? 'envFile'
        : 'shell'
      : keyEnv && (await signedIn(id))
        ? 'keychain'
        : 'cloud-cli';
    let settings: CloudFields = {},
      problem: string | undefined;
    try {
      settings = configuredCloud(id, config.providers[id]);
      problem = cloudProblem(id, settings, credential !== 'cloud-cli');
    } catch {
      problem = 'Invalid cloud settings';
    }
    rows.push({
      id,
      name,
      group,
      way: 'cloud',
      kind: 'cloud',
      enabled: isProviderOn(config, id),
      locked: false,
      credential,
      settings,
      signIn: { command: cloudLogin(id, settings), check: true },
      ...(keyEnv ? { keyEnv } : {}),
      note: problem ?? 'Unset prices count as $0. Cloud charges still apply.',
    });
  }
  for (const [id, [name, group, alternative]] of Object.entries(PLANNED_CLOUDS)) {
    rows.push({
      id,
      name,
      group,
      way: 'cloud',
      kind: 'cloud',
      enabled: false,
      locked: true,
      credential: 'none',
      note: 'Planned. Use ' + alternative + ' for now.',
    });
  }

  return rows.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
}

function modelListRequest(id: string, key: string, baseUrl: string): { url: string; headers: Record<string, string> } {
  if (id === 'anthropic') {
    return {
      url: `${apiRoot(baseUrl)}/v1/models`,
      headers: { 'anthropic-version': '2023-06-01', ...new ApiKeyAuth(key, 'x-api-key').headers() },
    };
  }
  if (id === 'gemini') {
    return {
      url: `${baseUrl.replace(/\/+$/, '')}/v1beta/models`,
      headers: new ApiKeyAuth(key, 'x-goog-api-key').headers(),
    };
  }
  // A preset may check elsewhere: OpenRouter's /key and Hugging Face's whoami (their model lists are public).
  const base = apiBase(baseUrl);
  return { url: keyPreset(id)?.checkUrl?.(base) ?? `${base}/models`, headers: new ApiKeyAuth(key).headers() };
}

/** Check a key once; adapter caches must not turn a bad key into a success. */
export async function checkKey(
  id: string,
  key: string,
  baseUrl: string,
  fetchFn: FetchFn = defaultFetch
): Promise<{ works: boolean; error?: string; offline?: true }> {
  const { url, headers } = modelListRequest(id, key, baseUrl);
  try {
    if (apiBase(baseUrl) === UAS_PROVIDER.baseUrl) {
      // NVIDIA shows its model list with any key. A question without a message is free, and only a wrong key gets 403.
      const res = await fetchFn(`${UAS_PROVIDER.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: UAS_PROVIDER.models[1], messages: [] }),
        signal: AbortSignal.timeout(10_000),
      });
      const wrong = res.status === 401 || res.status === 403;
      return wrong ? { works: false, error: `The provider answered HTTP ${res.status}` } : { works: true };
    }
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
    return res.ok ? { works: true } : { works: false, error: `The provider answered HTTP ${res.status}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // No answer at all: this says nothing about the key.
    return { works: false, offline: true, error: message.split(key).join('***') };
  }
}

/** Move legacy config apiKey values to .env without overwriting a different saved key. */
export function moveConfigKeysToEnv(globalDir: string, config: UasConfig): { moved: string[]; kept: string[] } {
  const envPath = join(globalDir, '.env');
  const moved: string[] = [];
  const kept: string[] = [];
  for (const [id, saved] of Object.entries(savedProviders(globalDir))) {
    const key = saved['apiKey'];
    if (typeof key !== 'string' || key === '') continue;
    const name = keyEnvName(config, id);
    if (name === undefined) continue;
    const current = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, 'utf8')).get(name) : undefined;
    if (current !== undefined && current !== key) {
      kept.push(id);
      continue;
    }
    if (current === undefined) writeEnvValue(envPath, name, key);
    updateSavedProvider(globalDir, id, { apiKey: undefined, apiKeyEnv: name });
    moved.push(id);
  }
  return { moved, kept };
}

export const PROVIDER_DEFAULT_URLS: Readonly<Record<string, string>> = {
  anthropic: ANTHROPIC_URL,
  openai: OPENAI_URL,
  gemini: GEMINI_URL,
};
