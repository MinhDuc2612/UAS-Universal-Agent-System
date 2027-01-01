/**
 * UAS — health checks and their fixes (CC-001 `uas doctor`, CC-002 "Fix it" page).
 *
 * No model call. With only local models on, no check leaves this computer.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { mkdir, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { PlainError, type Values } from '../control/messages/plain.js';
import { catalogReachable } from '../ecosystem/store/catalog.js';
import type { UasConfig } from '../infrastructure/config/index.js';
import { detectHardware } from '../infrastructure/resource-cost/hardware.js';
import { KEY_PRESETS } from '../intelligence/providers/presets.js';
import { closeMcp } from '../interop/mcp/servers.js';
import { AuditLog, defaultAuditDir } from '../security/audit-log.js';
import { isLocalDestination } from '../security/residency.js';
import { Sandbox } from '../security/sandbox.js';
import { buildProviderRouter, providerEndpoint, resolveHomeDir, startMcpServers } from './factory.js';
import { moveConfigKeysToEnv } from './provider-settings.js';
import { isProviderOn, providerKey, savedProviders } from './provider-switches.js';
import { MemoryVault } from './memory/vault.js';
import { createStorage } from './storage/index.js';

type TextKey = PlainError['key'];

/** What the user can do about a problem: UAS fixes it (`fix`), or it shows where to go. */
export interface DoctorAction {
  readonly label: TextKey;
  /** `move-keys`, `start-ollama`, `clear-cache`, `start-service` or `mcp:<name>`. */
  readonly fix?: string;
  /** In the terminal. */
  readonly command?: string;
  /** In the app. */
  readonly route?: string;
}

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  /** The technical part. */
  readonly detail: string;
  /** The problem in plain words. */
  readonly key?: TextKey;
  readonly values?: Values;
  readonly action?: DoctorAction;
}

export interface DoctorOptions {
  readonly globalDir?: string;
  /** Also start each MCP server once to see if it works. */
  readonly mcp?: boolean;
}

const PROVIDERS = '/settings/providers';
const MIN_FREE = 1e9;

/** Any HTTP answer means that somebody is there. No key is sent. */
export async function isReachable(url: string | undefined, timeoutMs = 2000): Promise<boolean | undefined> {
  if (url === undefined) return undefined;
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/** A problem from a text key: the same words in the terminal and in the app. */
function problem(name: string, key: TextKey, detail: string, action?: DoctorAction, values?: Values): DoctorCheck {
  return {
    name,
    ok: false,
    detail,
    key,
    ...(values !== undefined ? { values } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

async function providerChecks(config: UasConfig): Promise<{ checks: DoctorCheck[]; online: boolean }> {
  const on = Object.keys(config.providers).filter((id) => isProviderOn(config, id));
  let online = false;
  const checks = await Promise.all(
    on.map(async (id): Promise<DoctorCheck | undefined> => {
      const endpoint = providerEndpoint(config, id);
      const local = endpoint !== undefined && isLocalDestination(endpoint);
      online ||= !local;
      const named = (config.providers[id] as { name?: unknown }).name;
      const preset = KEY_PRESETS.find((p) => p.id === id);
      const name = typeof named === 'string' ? named : (preset?.name ?? id);
      // A key from a sign-in is in the keychain, so only these are sure to need one here.
      const needsKey =
        ['anthropic', 'openai', 'gemini'].includes(id) || (preset !== undefined && preset.signIn !== true);
      if (needsKey && !local && providerKey(config, id) === undefined)
        return problem(
          name,
          'msg.keyMissing',
          'No key in ~/.uas/.env or the environment',
          {
            label: 'setup.key',
            command: 'uas setup',
            route: PROVIDERS,
          },
          { name }
        );
      if ((await isReachable(endpoint)) !== false) return undefined;
      if (id === 'ollama' && local)
        return problem('Ollama', 'msg.ollamaDown', endpoint, { label: 'status.startOllama', fix: 'start-ollama' });
      return problem(
        name,
        'msg.unreachable',
        endpoint ?? '',
        { label: 'setup.provider', command: 'uas provider list', route: PROVIDERS },
        { name }
      );
    })
  );
  return { checks: checks.filter((c) => c !== undefined), online };
}

/** Start each MCP server that is on, look at its tools, and stop it. */
export async function mcpChecks(config: UasConfig, cwd: string, only?: string): Promise<DoctorCheck[]> {
  const servers = Object.entries(config.mcp.servers).filter(
    ([name, s]) => s.enabled && (only === undefined || only === name)
  );
  const audit = new AuditLog({ dir: defaultAuditDir(cwd) });
  return Promise.all(
    servers.map(async ([name, server]) => {
      const started = await startMcpServers([[name, server]], cwd, config, audit);
      const tools = started.flatMap((c) => c.tools).length;
      closeMcp(started);
      return started.length > 0
        ? { name, ok: true, detail: `MCP server, ${tools} tools` }
        : problem(
            name,
            'msg.mcpDown',
            'url' in server ? server.url : server.command,
            { label: 'status.restart', fix: `mcp:${name}` },
            { name }
          );
    })
  );
}

async function computerChecks(home: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const at = existsSync(home) ? home : dirname(home);
  const disk = await statfs(at).catch(() => undefined);
  if (disk !== undefined) {
    const free = disk.bavail * disk.bsize;
    const size = `${(free / 1e9).toFixed(1)} GB`;
    checks.push(
      free >= MIN_FREE
        ? { name: 'disk', ok: true, detail: `${size} free` }
        : problem('disk', 'msg.diskLow', at, { label: 'status.clearCache', fix: 'clear-cache' }, { name: size })
    );
  }
  const git = await promisify(execFile)('git', ['--version'], { timeout: 5000, windowsHide: true }).catch(
    () => undefined
  );
  checks.push(
    git !== undefined
      ? { name: 'git', ok: true, detail: git.stdout.trim() }
      : problem('git', 'msg.noGit', 'https://git-scm.com/downloads')
  );
  return checks;
}

export async function runDoctorChecks(
  config: UasConfig,
  cwd: string,
  options: DoctorOptions = {}
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. Node version (>= 22 required).
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'node version', ok: major >= 22, detail: `v${process.versions.node} (need >= 22)` });

  // 2. Config: the caller already loaded and validated it.
  checks.push({ name: 'config', ok: true, detail: 'loaded' });

  // 3. Storage open.
  let storage: ReturnType<typeof createStorage> | undefined;
  try {
    const backend = config.storage.backend;
    const path = config.storage.path ?? join(resolveHomeDir(config), 'uas-doctor.sqlite');
    if (backend === 'sqlite') await mkdir(dirname(path), { recursive: true });
    storage = createStorage({ backend, ...(backend === 'sqlite' ? { sqlitePath: path } : {}) });
    checks.push({ name: 'storage', ok: true, detail: storage.name });
  } catch (err) {
    checks.push(problem('storage', 'msg.damaged', String(err), undefined, { name: 'uas-doctor.sqlite' }));
  }

  // The vault needs the storage. Look now and close: the checks below wait for the network, and Windows does
  // not delete a file that is open.
  let vault: DoctorCheck;
  try {
    const memory = new MemoryVault({
      rootDir: join(resolveHomeDir(config), 'memory'),
      storage: storage ?? createStorage({ backend: 'memory' }),
    });
    memory.list();
    vault = { name: 'memory vault', ok: true, detail: 'accessible' };
  } catch (err) {
    vault = problem('memory vault', 'msg.damaged', String(err), undefined, { name: 'memory' });
  }
  storage?.close();

  // 4. Providers: exactly what the real router registers, plus legacy config warnings.
  const providerIds = buildProviderRouter(config).providerIds;
  checks.push({
    name: 'providers',
    ok: providerIds.length > 0,
    ...(providerIds.length === 0
      ? {
          key: 'msg.provider' as const,
          action: { label: 'setup.provider' as const, command: 'uas setup', route: PROVIDERS },
        }
      : {}),
    detail:
      `${providerIds.length === 0 ? 'No provider is on. Open Settings or run: uas provider on <name>' : providerIds.join(', ')} · ` +
      (config.defaultModel !== undefined
        ? `default model ${config.defaultModel}`
        : 'no defaultModel (pass --model, or set it in ~/.uas/config.json)'),
  });
  const globalDir = options.globalDir ?? resolveHomeDir(config);
  const saved = savedProviders(globalDir);
  const legacyKeys = Object.keys(saved).filter((id) => typeof saved[id]?.['apiKey'] === 'string');
  if (legacyKeys.length > 0) {
    checks.push(
      problem('provider keys', 'msg.oldKeys', `In config.json: ${legacyKeys.join(', ')}`, {
        label: 'status.moveKeys',
        fix: 'move-keys',
      })
    );
  }
  const noSwitch = Object.keys(saved).filter((id) => saved[id]?.['enabled'] === undefined);
  if (noSwitch.length > 0) {
    checks.push({
      name: 'provider switches',
      ok: true,
      detail: `Off until explicitly enabled: ${noSwitch.join(', ')}. Run: uas provider on <name>`,
    });
  }
  if (!isProviderOn(config, 'ollama')) {
    const endpoint = providerEndpoint(config, 'ollama');
    try {
      const res = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(750) });
      if (res.ok)
        checks.push({
          name: 'Ollama',
          ok: true,
          detail: 'Ollama runs here but is off in UAS. Turn it on: uas provider on ollama',
        });
      await res.body?.cancel().catch(() => {});
    } catch {
      // An unreachable Ollama needs no extra warning.
    }
  }

  const { checks: providers, online } = await providerChecks(config);
  checks.push(...providers, ...(await computerChecks(globalDir)));

  // The Store list. With only local models on, UAS does not go online to look.
  if (!online) checks.push({ name: 'store', ok: true, detail: 'not checked: only local models are on' });
  else
    checks.push(
      (await catalogReachable(globalDir))
        ? { name: 'store', ok: true, detail: 'reachable' }
        : problem('store', 'msg.unreachable', 'raw.githubusercontent.com', undefined, { name: 'Store' })
    );
  if (options.mcp === true) checks.push(...(await mcpChecks(config, cwd)));

  // 5. Sandbox (informational): no isolation backend is the local-first
  // default — file tools still work and bash is default-deny.
  const sandbox = new Sandbox({ root: cwd });
  checks.push({
    name: 'sandbox',
    ok: true,
    detail: sandbox.isAvailable()
      ? `backend: ${sandbox.backendName}`
      : 'default-deny (no isolation backend; file tools still work)',
  });

  // 6. Memory vault access.
  checks.push(vault);

  // 7. GPU (informational): no GPU is a valid setup, models then run on the CPU.
  const hw = await detectHardware();
  checks.push({
    name: 'gpu',
    ok: true,
    detail:
      hw.gpus.length === 0
        ? 'none detected (models run on the CPU)'
        : `${hw.gpus.map((g) => g.name).join(', ')} · ${hw.memory.kind} memory`,
  });

  return checks;
}

/**
 * Do one fix. The caller has the user's yes. It throws a plain error when the fix does not help.
 * `start-service` is not here: only the terminal can meet a UAS that does not run.
 */
export async function runDoctorFix(fix: string, config: UasConfig, cwd: string, globalDir: string): Promise<void> {
  if (fix === 'move-keys') {
    const { kept } = moveConfigKeysToEnv(globalDir, config);
    if (kept.length > 0) throw new PlainError('msg.oldKeys', {}, `Another key is in .env already: ${kept.join(', ')}`);
    return;
  }
  if (fix === 'start-ollama') return startOllama(providerEndpoint(config, 'ollama'));
  if (fix === 'clear-cache') return clearCache(globalDir);
  const server = /^mcp:(.+)$/.exec(fix)?.[1];
  const [check] = server === undefined ? [] : await mcpChecks(config, cwd, server);
  if (check === undefined) throw new PlainError('msg.invalid', {}, 'Unknown fix');
  if (!check.ok) throw new PlainError('msg.mcpDown', { name: check.name }, check.detail);
}

/** Only an Ollama on this computer, with the program that the user installed. */
async function startOllama(endpoint: string | undefined): Promise<void> {
  if (endpoint === undefined || !isLocalDestination(endpoint)) throw new PlainError('msg.ollamaDown');
  if (await isReachable(endpoint)) return;
  const child = spawn('ollama', ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
  let failed: Error | undefined;
  child.on('error', (e) => (failed = e));
  child.unref();
  for (let i = 0; i < 40 && failed === undefined; i++) {
    await sleep(250);
    if (await isReachable(endpoint)) return;
  }
  throw new PlainError('msg.ollamaDown', {}, failed?.message ?? endpoint);
}

/** Old downloads of the Store. A card that is open now keeps its files. */
function clearCache(home: string): void {
  rmSync(join(home, 'cache'), { recursive: true, force: true });
  const staging = join(home, 'staging');
  if (!existsSync(staging)) return;
  for (const name of readdirSync(staging))
    if (Date.now() - statSync(join(staging, name)).mtimeMs > 3_600_000)
      rmSync(join(staging, name), { recursive: true, force: true });
}
