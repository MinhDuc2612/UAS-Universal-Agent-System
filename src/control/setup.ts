import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readGlobalConfig, UasConfigSchema, updateGlobalConfig } from '../infrastructure/config/index.js';
import { copilotStatus, providerRows } from '../runtime/provider-settings.js';
import { PROVIDER_ID, savedProviders } from '../runtime/provider-switches.js';
import { keyPreset } from '../intelligence/providers/presets.js';
import { bareModel } from '../intelligence/providers/prefix.js';
import { buildProviderRouter, customProviderIdProblem, providerEndpoint, type UasRuntime } from '../runtime/factory.js';
import { APPROVAL_MODES } from '../security/approval-mode.js';
import type { SubscriptionSessions } from '../interop/api/subscriptions.js';
import type { Choice, SetupOptions } from './setup-contract.js';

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
  const providers: Choice[] = [];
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
  providers[provider] = next;
  const match = routeFor(model);
  updateGlobalConfig(home, {
    providers,
    defaultModel: model,
    approvals: { ...saved.approvals, defaultMode: mode },
    routes: [{ match, provider }, ...saved.routes.filter((r) => r.match !== match)],
  });
  reload();
  markDone(home);
}
