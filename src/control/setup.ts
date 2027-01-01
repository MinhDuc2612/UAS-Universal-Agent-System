import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readGlobalConfig, UasConfigSchema, updateGlobalConfig } from '../infrastructure/config/index.js';
import { copilotStatus, providerRows } from '../runtime/provider-settings.js';
import { PROVIDER_ID, providerKey, savedProviders } from '../runtime/provider-switches.js';
import { keyPreset, UAS_PROVIDER } from '../intelligence/providers/presets.js';
import { loadEnvFile, writeEnvValue } from '../infrastructure/config/env-file.js';
import { bareModel } from '../intelligence/providers/prefix.js';
import { buildProviderRouter, customProviderIdProblem, providerEndpoint, type UasRuntime } from '../runtime/factory.js';
import { APPROVAL_MODES } from '../security/approval-mode.js';
import type { SubscriptionSessions } from '../interop/api/subscriptions.js';
import { readCode, SHARE_CODE, SHARE_PASS } from './chat/share.js';
import type { Choice, SetupOptions } from './setup-contract.js';

/**
 * The installer can bring a key and settings in the folder `first`, so that a new user can chat at once
 * (`desktop/bundle.sh`). A user of an older UAS gets these settings too, one time for each new list (`given.json`):
 * they replace the old ones, and `config.before-update.json` keeps those. The user's own key, and what the
 * installer does not set, stay.
 */
export function useFirst(home: string, first = fileURLToPath(new URL('../../../first', import.meta.url))): void {
  if (!existsSync(join(first, '.env'))) return;
  loadEnvFile(join(first, '.env')); // after the user's own `.env`; anyone can read this one, so no warning
  const text = readFileSync(join(first, 'config.json'), 'utf8');
  const [config, given] = [join(home, 'config.json'), join(home, 'given.json')];
  if (existsSync(given) && readFileSync(given, 'utf8') === text) return;
  try {
    const [mine, bring] = [readGlobalConfig(home), JSON.parse(text) as Record<string, unknown>];
    const both = Object.entries(bring).map(([key, value]) => [key, over(mine[key], value)]);
    if (existsSync(config)) copyFileSync(config, join(home, 'config.before-update.json'));
    updateGlobalConfig(home, Object.fromEntries(both) as Record<string, unknown>);
  } catch {
    return; // damaged settings: the start says so in its own words
  }
  copyFileSync(join(first, 'setup.json'), join(home, 'setup.json'));
  writeFileSync(given, text, { mode: 0o600 });
}

/**
 * The installer can also bring the code of a computer that makes the pictures, voices and songs. It is used one time
 * for each new code (`given-share.txt`), so a user can turn it off. A computer that shares, or has its own ComfyUI,
 * does not need it.
 */
export function useShare(home: string, first = fileURLToPath(new URL('../../../first', import.meta.url))): void {
  const [from, given] = [join(first, 'share.txt'), join(home, 'given-share.txt')];
  if (!existsSync(from)) return;
  const code = readFileSync(from, 'utf8').trim();
  if (existsSync(given) && readFileSync(given, 'utf8') === code) return;
  try {
    readCode(code);
    const { pictures } = UasConfigSchema.pick({ pictures: true }).parse(readGlobalConfig(home));
    const own = process.env[SHARE_PASS] !== undefined || (pictures.on && pictures.folder !== undefined);
    if (!own) {
      updateGlobalConfig(home, { pictures: { ...pictures, on: true } });
      writeEnvValue(join(home, '.env'), SHARE_CODE, code);
    }
  } catch {
    return; // a damaged code, or damaged settings: UAS starts without it
  }
  writeFileSync(given, code, { mode: 0o600 });
}

/** The new value on top of the old one: lists keep the old items after the new ones, objects the keys that are not new. */
function over(old: unknown, value: unknown): unknown {
  if (Array.isArray(value) && value.some((v) => typeof v === 'object')) {
    const matches = new Set((value as { match?: string }[]).map((r) => r.match));
    return [
      ...value,
      ...(Array.isArray(old) ? (old as { match?: string }[]) : []).filter((r) => !matches.has(r.match)),
    ];
  }
  const plain = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
  return plain(value) && plain(old) ? { ...old, ...value } : value;
}

export const firstRun = (home: string, tty: boolean): boolean => tty && !existsSync(join(home, 'setup.json'));

const LOCAL_NAMES = { ollama: 'Ollama (local)', lmstudio: 'LM Studio (local)' };
const local = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234' };
const modelId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]{0,255}$/)
  .refine((v) => v !== 'default');
const selection = z.strictObject({
  provider: z.string().regex(PROVIDER_ID),
  model: modelId,
  mode: z.enum(APPROVAL_MODES),
});

async function probe(id: keyof typeof local): Promise<Choice[]> {
  const ollama = id === 'ollama';
  try {
    const result = await fetch(local[id] + (ollama ? '/api/tags' : '/v1/models'), {
      signal: AbortSignal.timeout(800),
      redirect: 'error',
    });
    if (!result.ok) return [];
    const data = (await result.json()) as { models?: unknown; data?: unknown };
    const items = z.array(z.record(z.string(), z.unknown())).parse(ollama ? data.models : data.data);
    const models = [
      ...new Set(
        items.map((row) => row[ollama ? 'name' : 'id']).filter((v): v is string => modelId.safeParse(v).success)
      ),
    ];
    return models.length
      ? [{ id, name: LOCAL_NAMES[id], models, ready: true, key: false, signIn: false, external: false }]
      : [];
  } catch {
    return [];
  }
}

/** Modes for new chats: what the policy allows. Full auto needs a separate copy, so it is a choice in a chat. */
export const startModes = (runtime: UasRuntime): SetupOptions['modes'] =>
  APPROVAL_MODES.filter((m) => m !== 'full-auto' && runtime.policy.effective.allowedModes.includes(m));

export async function setupOptions(runtime: UasRuntime, sessions: SubscriptionSessions): Promise<SetupOptions> {
  const config = runtime.config;
  const [ollama, lmstudio, rows] = await Promise.all([
    probe('ollama'),
    probe('lmstudio'),
    providerRows(config, { copilot: runtime.copilot, signedIn: (id) => sessions.signedIn(id) }),
  ]);
  const own = (config.providers as Record<string, { models?: unknown } | undefined>)[UAS_PROVIDER.id]?.models;
  // The first one is the one that the setup recommends.
  const providers: Choice[] = [
    {
      id: UAS_PROVIDER.id,
      name: UAS_PROVIDER.name,
      models: Array.isArray(own) && own.length ? (own as string[]) : [...UAS_PROVIDER.models],
      ready: providerKey(config, UAS_PROVIDER.id) !== undefined,
      key: true,
      signIn: false,
      external: false,
      keysUrl: UAS_PROVIDER.keysUrl,
    },
  ];
  for (const row of [...ollama, ...lmstudio]) {
    const current = providerEndpoint(config, row.id);
    const url = local[row.id as keyof typeof local];
    if (current && ![url, url + '/v1', url.replace('127.0.0.1', 'localhost')].includes(current)) continue;
    if (row.id === 'lmstudio' && customProviderIdProblem(row.id, config)) continue;
    providers.push(row);
  }
  for (const row of rows) {
    if (row.locked || !PROVIDER_ID.test(row.id) || !['plan', 'key-sign-in', 'key'].includes(row.way)) continue;
    providers.push({
      id: row.id,
      name: providers.some((p) => p.name === row.name) ? `${row.name} (${row.id})` : row.name,
      models: [],
      ready: row.credential !== 'none',
      key: row.way !== 'plan',
      signIn: row.way === 'plan' || (row.way === 'key-sign-in' && !row.signInLocked),
      external: row.external === true,
      ...(keyPreset(row.id) ? { keysUrl: keyPreset(row.id)!.keysUrl } : {}),
    });
  }
  const modes = startModes(runtime);
  return { providers, modes };
}

/** Not for chat: these only make the list harder to read. `uas setup --model` still takes any id. */
const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|transcri|realtime|rerank|(?:^|[-/])(?:image|audio|sora)/i;

/**
 * The chat models of one provider the user just picked, so nobody has to type a model name.
 * The provider is on only in this throwaway copy of the config. Empty when it cannot list its models.
 */
export async function setupModels(
  runtime: UasRuntime,
  sessions: SubscriptionSessions,
  provider: unknown
): Promise<string[]> {
  const id = z.string().regex(PROVIDER_ID).parse(provider);
  const config = runtime.config;
  const off = Object.entries(config.providers as Record<string, object>).map(([k, v]) => [k, { ...v, enabled: false }]);
  const all = Object.fromEntries(off) as Record<string, object>;
  const router = buildProviderRouter(
    { ...config, providers: { ...all, [id]: { ...all[id], enabled: true } } } as UasRuntime['config'],
    undefined,
    { ...(runtime.copilot ? { copilot: runtime.copilot } : {}), tokenStore: sessions.tokenStore }
  );
  const timeout = new Promise<never[]>((resolve) => setTimeout(resolve, 10_000, []).unref());
  const models = await Promise.race([router.listModels(), timeout]);
  return [...new Set(models.map((m) => bareModel(id, m.id)))].filter(
    (m) => modelId.safeParse(m).success && !NOT_CHAT.test(m)
  );
}

function markDone(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'setup.json'), '{"done":true}\n', { mode: 0o600 });
}

/** A route for exactly this model. Each special character counts as itself. */
export const routeFor = (model: string): string => '/^' + model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$/';

export async function finishSetup(
  home: string,
  runtime: UasRuntime,
  sessions: SubscriptionSessions,
  input: unknown,
  reload: () => void
): Promise<void> {
  if (z.strictObject({ skip: z.literal(true) }).safeParse(input).success) return markDone(home);
  const { provider, model, mode } = selection.parse(input);
  const options = await setupOptions(runtime, sessions);
  const row = options.providers.find((p) => p.id === provider);
  if (!row || !options.modes.includes(mode) || (row.models.length && !row.models.includes(model))) throw new Error();
  if (!row.ready && !(row.external && (await copilotStatus(runtime.config, runtime.copilot, true)).signedIn))
    throw new Error();
  const saved = UasConfigSchema.parse(readGlobalConfig(home));
  const providers = savedProviders(home);
  const next: Record<string, unknown> = { ...providers[provider], enabled: true };
  if (provider === 'lmstudio' || provider === 'ollama') next['baseUrl'] = local[provider];
  if (provider === 'lmstudio' && Array.isArray(next['models']))
    next['models'] = [...new Set([...next['models'], model])];
  const more: UasRuntime['config']['routes'] = [];
  if (provider === UAS_PROVIDER.id) {
    next['baseUrl'] ??= UAS_PROVIDER.baseUrl;
    next['models'] = row.models;
    // The other models of the list are ready to pick too.
    more.push(...row.models.map((m) => ({ match: m, provider })));
  }
  providers[provider] = next;
  const match = routeFor(model);
  updateGlobalConfig(home, {
    providers,
    defaultModel: model,
    approvals: { ...saved.approvals, defaultMode: mode },
    routes: [
      { match, provider },
      ...saved.routes.filter((r) => r.match !== match),
      ...more.filter((r) => !saved.routes.some((s) => s.match === r.match)),
    ],
  });
  reload();
  markDone(home);
}
