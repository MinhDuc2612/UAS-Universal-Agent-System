/**
 * UAS — The Store: add, list, switch, update and remove skills, agents,
 * plugins and MCP servers from one place.
 *
 * Adding has two steps. `plan` downloads and reads the source and returns the
 * safety card. `add` installs exactly those files, only the parts the user
 * chose. Parts that can run commands stay off until the user turns them on.
 */
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { z } from 'zod';
import {
  readGlobalConfig,
  UasConfigSchema,
  updateGlobalConfig,
  type UasConfig,
} from '../../infrastructure/config/index.js';
import { scanFiles } from '../validation.js';
import type { AuditLog } from '../../security/audit-log.js';
import type { SecretStore } from '../../security/secrets.js';
import { createEccAdapter } from '../adapters/ecc.js';
import type { CapabilityStore, InstallResult } from '../lifecycle.js';
import { isImportable, type LicenseId, type ScanFinding } from '../provenance.js';
import { hashFiles, SIGNATURE_FILE, verifySource } from '../signing.js';
import { sha256 } from '../../security/signature.js';
import { slashes } from '../../security/programs.js';
import type { AddPlan, InstalledItem, InstalledPart, PlanNeed, PlanPart, PluginChoice, ServerHit } from './contract.js';
import { onePerApp, searchServers, serverEntry, type RegistryGet } from './servers.js';
import { copyTree } from './copy.js';
import { githubLogo, Logos, type LogoGet, type LogoPlace } from './logos.js';
import { loadCatalog, STORE_ID, type Catalog, type CatalogEntry, type McpTemplate } from './catalog.js';
import {
  detect,
  hasContent,
  layout,
  layoutPath,
  onlyListed,
  needsTree,
  plain,
  PLUGIN_ROOT,
  TREE,
  type Found,
  type MarketPlugin,
  type Part,
} from './detect.js';
import {
  fetchRepo,
  parseSource,
  refuseOutsideLinks,
  requireFolder,
  StoreError,
  type AddSource,
  type FetchOptions,
} from './source.js';

export { StoreError } from './source.js';
export type * from './contract.js';

/** How long a card can wait for the answer. After that the download is deleted. */
const PLAN_MS = 30 * 60_000;
const VALUE = /<([^<>]+)>/;

export interface AddOptions {
  /** Part ids. Default: every part that is not blocked. */
  readonly only?: readonly string[];
  readonly values?: Readonly<Record<string, string>>;
  /** Part ids to turn on now: web servers the user confirmed, or risky parts. */
  readonly on?: readonly string[];
  /** UAS adds it by itself (the auto Store), for this reason. */
  readonly auto?: { readonly why: string };
}

const ItemSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** What the user typed: an update reads it again. */
  input: z.string(),
  from: z.string(),
  link: z.string().exactOptional(),
  version: z.string(),
  license: z.string(),
  addedAt: z.string(),
  /** Part id → a hash of what it is, to see changes in an update. */
  parts: z.record(z.string(), z.string()),
  /** Part id → the server name in the config. */
  mcp: z.record(z.string(), z.string()),
  plugins: z.array(z.string()),
  /** Set when UAS added it by itself. */
  auto: z.object({ why: z.string(), at: z.string() }).exactOptional(),
});
type Item = z.infer<typeof ItemSchema>;
const FileSchema = z.object({
  format: z.literal(1),
  items: z.record(z.string(), ItemSchema),
  /** UAS added these and the user removed them: UAS does not add them again. */
  declined: z.array(z.string()).default([]),
});
type StoreFile = z.infer<typeof FileSchema>;

interface Staged {
  readonly plan: AddPlan;
  readonly input: string;
  readonly root: string;
  readonly parts: readonly Part[];
  readonly raw: boolean;
  readonly until: number;
}

export interface StoreOptions {
  /** `<homeDir>`: capabilities, plugins and the Store's own list. */
  readonly home: string;
  /** Where `config.json` is. */
  readonly configDir: string;
  readonly capabilities: CapabilityStore;
  readonly trustedKeys?: readonly string[];
  readonly secrets: () => Promise<SecretStore>;
  readonly audit?: AuditLog;
  /** Called after each change, so the running service uses it at once. */
  readonly reload: () => Promise<void>;
  readonly catalog?: () => Promise<Catalog>;
  readonly fetch?: FetchOptions;
  /** The public MCP list. Tests give their own. */
  readonly registry?: RegistryGet;
  /** Gets a logo from the web. Tests give their own. */
  readonly logoGet?: LogoGet;
}

type Servers = UasConfig['mcp']['servers'];
type Server = Servers[string];

const hash = (v: unknown): string => sha256(JSON.stringify(v)).slice(0, 32);
const secretName = (server: string, key: string): string => `mcp.${server}.${key.replace(/[^A-Za-z0-9_.:-]/g, '_')}`;

/** Text files of a folder by relative path, for the safety scan. */
function textFiles(dir: string, names: RegExp): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && names.test(f.name) && statSync(join(f.parentPath, f.name)).size < 1_000_000)
      .slice(0, 1000)
      .map((f) => join(f.parentPath, f.name))
      .map((path) => [slashes(path.slice(dir.length + 1)), readFileSync(path, 'utf8')])
  );
}

const LICENSE_FILE = /^(?:licen[cs]e|notice|copying)(?:\.|$)/i;
/**
 * A card can take one folder of a repo. The repo's license file comes along, so the card and the
 * added copy both keep it. A signed folder stays as it is: its files must match the signature.
 */
function bringLicense(top: string, dir: string): void {
  const own = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true })
      .filter((f) => f.isFile() && LICENSE_FILE.test(f.name))
      .map((f) => f.name);
  if (dir === top || !existsSync(dir) || existsSync(join(dir, SIGNATURE_FILE)) || own(dir).length > 0) return;
  for (const name of own(top)) if (!existsSync(join(dir, name))) copyFileSync(join(top, name), join(dir, name));
}

export class Store {
  private readonly staged = new Map<string, Staged>();
  /** One change at a time: each one reads and writes the same files. */
  private queue: Promise<unknown> = Promise.resolve();

  private readonly logos: Logos;
  /** Where the logos of the last servers on the page can be, so no server is asked for twice. */
  private readonly places = new Map<string, readonly LogoPlace[]>();
  constructor(private readonly options: StoreOptions) {
    this.logos = new Logos(join(options.home, 'cache', 'store-logos'), options.logoGet);
  }

  catalog(): Promise<Catalog> {
    return this.options.catalog?.() ?? loadCatalog(this.options.home);
  }

  /** Servers from the public MCP list, one card per app. UAS has not checked them. */
  async servers(query: string): Promise<ServerHit[]> {
    if (this.places.size > 1000) this.places.clear();
    const found = searchServers(query, this.options.registry, (input, places) => this.places.set(input, places));
    const [hits, catalog] = await Promise.all([found, this.catalog()]);
    return onePerApp(hits, catalog);
  }

  /** The logo of `mcp:<server name>`, `github.com/<owner>/<repo>` or a Store id. Undefined: none was found. */
  async logo(input: string): Promise<Buffer | undefined> {
    const owner = /^github\.com\/([A-Za-z0-9-]+)\/[\w.-]+$/.exec(input)?.[1];
    if (owner !== undefined) return this.logos.find(`github.com/${owner}`, async () => githubLogo(owner));
    if (input.startsWith('mcp:'))
      return this.logos.find(
        input,
        async () =>
          this.places.get(input) ?? (await serverEntry(input.slice('mcp:'.length), this.options.registry)).logos
      );
    const entry = (await this.catalog()).entries.find((e) => e.id === input);
    if (entry === undefined) return undefined;
    if (entry.source.type === 'github') return this.logo(`github.com/${entry.source.repo}`);
    const { homepage } = entry;
    return homepage === undefined ? undefined : this.logos.find(homepage, async () => [{ page: homepage }]);
  }

  /** Download and read a source. Nothing is installed. */
  async plan(input: string, cwd: string): Promise<AddPlan | PluginChoice> {
    this.expire();
    // A server from the public MCP list: `mcp:<server name>`.
    if (input.trim().startsWith('mcp:')) {
      const { entry, server } = await serverEntry(input.trim().slice('mcp:'.length), this.options.registry);
      return this.stageServer(input.trim(), entry, server);
    }
    const source = parseSource(input, cwd);
    const entry =
      source.type === 'catalog' ? (await this.catalog()).entries.find((e) => e.id === source.id) : undefined;
    if (source.type === 'catalog' && entry === undefined) throw new StoreError('msg.notInStore', { name: source.id });
    if (entry?.source.type === 'mcp') return this.stageServer(input.trim(), entry, entry.source.server);

    const staging = join(this.options.home, 'staging', randomBytes(8).toString('hex'));
    try {
      const plugin = source.plugin !== undefined ? { plugin: source.plugin } : {};
      const at: AddSource =
        entry?.source.type === 'github'
          ? {
              type: 'github',
              repo: entry.source.repo,
              ref: entry.source.ref,
              ...(entry.source.path !== undefined ? { path: entry.source.path } : {}),
              ...plugin,
            }
          : source;
      // An update reads this again, from any folder: a relative path must not stay relative.
      const again =
        source.type === 'folder'
          ? `${source.plugin !== undefined ? `${source.plugin}@` : ''}${source.path}`
          : input.trim();
      const got = await this.get(at, staging);
      if ('choose' in got) {
        rmSync(staging, { recursive: true, force: true });
        return {
          choose: got.choose.map((p) => ({
            input: `${p.name}@${again}`,
            name: p.name,
            description: p.description,
          })),
        };
      }
      return await this.stage(again, entry, got, staging);
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  /** Install the parts of a card. Only the exact files that the card was made from. */
  add(token: string, options: AddOptions = {}): Promise<InstalledItem> {
    return this.run(async () => {
      this.expire();
      const staged = this.staged.get(token);
      if (staged === undefined) throw new StoreError('msg.cardOld');
      const { plan, root } = staged;
      if (staged.input.startsWith('mcp:')) {
        if (options.auto !== undefined) throw new StoreError('msg.noServer', { name: plan.name });
        this.checkServerId(plan.id, staged.input);
      }
      const wanted = options.only ?? staged.parts.filter((p) => p.blocked === undefined).map((p) => p.id);
      const parts = staged.parts.filter((p) => wanted.includes(p.id));
      const wrong =
        wanted.find((id) => !parts.some((p) => p.id === id)) ?? parts.find((p) => p.blocked !== undefined)?.id;
      if (parts.length === 0) throw new StoreError('msg.pickOne');
      if (wrong !== undefined) throw new StoreError('msg.partBlocked', { name: wrong });

      const before = this.items()[plan.id];
      const hadContent = this.options.capabilities.list().has(plan.id);
      if (options.auto !== undefined && (before !== undefined || hadContent || this.declined().includes(plan.id)))
        throw new StoreError('msg.cardOld');
      const undo: (() => void)[] = [];
      const cleanup: (() => void)[] = [];
      /** Added before, and exactly the same now: the user's choice to turn it on still counts. */
      const same = (p: Part): boolean => before?.parts[p.id] === this.fingerprint(root, p);
      /** The user turned it off: an update does not turn it on. */
      const wasOff = this.options.capabilities.list().get(plan.id)?.off === true;
      const hooksWereOn = this.options.capabilities.list().get(plan.id)?.hooks === true;
      try {
        const items = this.items();
        let result: InstallResult | undefined;
        if (hasContent(parts)) {
          const folder = staged.raw && parts.length === staged.parts.length ? root : join(root, '..', `out-${token}`);
          if (folder !== root) await layout(root, parts, folder);
          result = await this.options.capabilities.install(plan.id, folder, {
            ...(folder === root ? {} : { store: plan.from }),
            version: plan.version,
            licenseApproved: !plan.licenseOk,
          });
          if (result.state === 'refused') throw new StoreError('msg.noFit', {}, result.check?.problems.join('\n'));
          if (result.state === 'quarantined')
            throw new StoreError('msg.notTrusted', {}, `To trust it: uas capability approve ${plan.id}`);
          if (result.state === 'installed')
            undo.push(
              () =>
                void (hadContent
                  ? this.options.capabilities.rollback(plan.id)
                  : this.options.capabilities.remove(plan.id))
            );
        } else if (hadContent && before !== undefined) this.options.capabilities.remove(plan.id);

        const config = this.config();
        const servers: Servers = { ...config.mcp.servers };
        const mcp: Record<string, string> = {};
        for (const p of parts.filter((x) => x.kind === 'mcp')) {
          const name = before?.mcp[p.id] ?? this.freeName(servers, p.name);
          const kept = same(p) ? servers[name] : undefined;
          servers[name] = kept ?? (await this.server(name, p, plan.id, options));
          mcp[p.id] = name;
        }
        for (const [part, name] of Object.entries(before?.mcp ?? {})) if (mcp[part] === undefined) delete servers[name];

        const enabled = new Set(config.plugins.enabled);
        const plugins: string[] = [];
        for (const p of parts.filter((x) => x.kind === 'plugin')) {
          await this.putPlugin(root, p.name, before?.plugins.includes(p.name) === true, undo, cleanup);
          // New code is a new decision: it stays off until the user turns it on.
          if (options.on?.includes(p.id) === true) enabled.add(p.name);
          else if (!same(p)) enabled.delete(p.name);
          plugins.push(p.name);
        }
        items[plan.id] = {
          name: plan.name,
          description: plan.description,
          input: staged.input,
          from: plan.from,
          ...(plan.link !== undefined ? { link: plan.link } : {}),
          version: plan.version,
          license: plan.license,
          addedAt: new Date().toISOString(),
          parts: Object.fromEntries(parts.map((p) => [p.id, this.fingerprint(root, p)])),
          mcp,
          plugins,
          ...(options.auto !== undefined ? { auto: { why: options.auto.why, at: new Date().toISOString() } } : {}),
        };
        updateGlobalConfig(this.options.configDir, {
          mcp: { servers },
          plugins: { ...config.plugins, enabled: [...enabled] },
        });
        // The user's own add wins over an old "no".
        this.save(items, options.auto === undefined ? this.declined().filter((d) => d !== plan.id) : undefined);
        const hooks = parts.find((p) => p.kind === 'hook');
        if (result !== undefined && (hooks !== undefined || before !== undefined))
          this.options.capabilities.set(plan.id, {
            on: !wasOff,
            hooks: hooks !== undefined && (options.on?.includes(hooks.id) === true || (hooksWereOn && same(hooks))),
          });
      } catch (err) {
        for (const step of undo.reverse()) step();
        throw err;
      }
      for (const step of cleanup) step();
      this.audit('store.add', plan.id, { version: plan.version, from: plan.from, parts: parts.map((p) => p.id) });
      this.drop(token);
      await this.options.reload();
      return this.get1(plan.id);
    });
  }

  /** Everything that is added: by the Store, `uas capability` and `uas mcp`. */
  installed(): InstalledItem[] {
    const { capabilities } = this.options;
    const config = this.config();
    const items = this.items();
    const sources = capabilities.list();
    const out: InstalledItem[] = Object.entries(items).map(([id, item]) => {
      const source = sources.get(id);
      const blocked = source !== undefined ? capabilities.blocked(id) : undefined;
      const parts = Object.keys(item.parts).map((part): InstalledPart => {
        const at = part.indexOf(':');
        const kind = part.slice(0, at);
        const name = part.slice(at + 1);
        const server = config.mcp.servers[item.mcp[part] ?? ''];
        const on =
          kind === 'mcp'
            ? server?.enabled === true
            : kind === 'plugin'
              ? config.plugins.enabled.includes(name)
              : kind === 'hook'
                ? source?.hooks === true && source.off !== true
                : source !== undefined && source.off !== true;
        return {
          id: part,
          kind,
          name,
          on,
          risky: kind === 'plugin' || kind === 'hook' || (server !== undefined && 'command' in server),
        };
      });
      return {
        id,
        name: item.name,
        description: item.description,
        from: item.from,
        // From the Store or the public list: its own logo. From a link: the picture of the GitHub account.
        logo: item.input.startsWith('mcp:') || STORE_ID.test(item.input) ? item.input : item.from,
        ...(item.link !== undefined ? { link: item.link } : {}),
        version: item.version,
        license: item.license,
        on: parts.some((p) => p.on),
        parts,
        ...(blocked !== undefined ? { blocked } : {}),
        ...(item.auto !== undefined ? { auto: item.auto } : {}),
      };
    });
    for (const [id, s] of sources) {
      if (items[id] !== undefined) continue;
      const blocked = capabilities.blocked(id) ?? s.quarantined?.reason;
      out.push({
        id,
        name: id,
        description: '',
        from: s.from,
        logo: s.from,
        version: s.current?.version ?? s.quarantined?.version ?? '',
        on: s.current !== undefined && s.off !== true,
        parts: [],
        ...(blocked !== undefined ? { blocked } : {}),
        manual: true,
      });
    }
    const known = new Set(Object.values(items).flatMap((i) => Object.values(i.mcp)));
    for (const [name, server] of Object.entries(config.mcp.servers)) {
      if (known.has(name)) continue;
      const from = 'url' in server ? new URL(server.url).host : server.command;
      const part = { id: `mcp:${name}`, kind: 'mcp', name, on: server.enabled, risky: 'command' in server };
      out.push({
        id: `mcp:${name}`,
        name,
        description: '',
        from,
        version: '',
        on: server.enabled,
        parts: [part],
        manual: true,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Turn an item, or one part of it, on or off. Turning an item on never turns on a part that can run commands. */
  switch(id: string, on: boolean, part?: string): Promise<InstalledItem> {
    return this.run(async () => {
      const item = this.get1(id);
      const targets = item.parts.filter((p) => (part !== undefined ? p.id === part : !on || !p.risky));
      if (part !== undefined && targets.length === 0) throw new StoreError('msg.notAdded', { name: part });
      const config = this.config();
      const servers: Servers = { ...config.mcp.servers };
      const plugins = new Set(config.plugins.enabled);
      const names = this.items()[id]?.mcp ?? { [id]: id.slice('mcp:'.length) };
      let content = item.parts.length === 0 || part === undefined;
      for (const p of targets) {
        const server = servers[names[p.id] ?? ''];
        if (p.kind === 'mcp' && server !== undefined) {
          if (on) this.ready(server);
          servers[names[p.id]!] = { ...server, enabled: on };
        } else if (p.kind === 'plugin') {
          if (on) plugins.add(p.name);
          else plugins.delete(p.name);
        } else if (p.kind === 'hook') this.options.capabilities.set(id, { hooks: on });
        else content = true;
      }
      if (content && this.options.capabilities.list().has(id)) this.options.capabilities.set(id, { on });
      updateGlobalConfig(this.options.configDir, {
        mcp: { servers },
        plugins: { ...config.plugins, enabled: [...plugins] },
      });
      this.audit('store.switch', id, { on, ...(part !== undefined ? { part } : {}) });
      await this.options.reload();
      return this.get1(id);
    });
  }

  /** Delete an item with its files, servers and saved keys. */
  remove(id: string): Promise<void> {
    return this.run(async () => {
      this.get1(id);
      const items = this.items();
      const item = items[id];
      const config = this.config();
      const servers: Servers = { ...config.mcp.servers };
      const gone =
        item !== undefined ? Object.values(item.mcp) : id.startsWith('mcp:') ? [id.slice('mcp:'.length)] : [];
      const secrets = gone.flatMap((name) => {
        const server = servers[name];
        const values = server === undefined ? {} : 'url' in server ? server.headers : server.env;
        return Object.values(values).flatMap((v) => (typeof v === 'string' ? [] : [v.secret]));
      });
      for (const name of gone) delete servers[name];
      const plugins = config.plugins.enabled.filter((p) => item?.plugins.includes(p) !== true);
      updateGlobalConfig(this.options.configDir, {
        mcp: { servers },
        plugins: { ...config.plugins, enabled: plugins },
      });
      delete items[id];
      // UAS added it and the user took it away: UAS does not add it again.
      this.save(items, item?.auto !== undefined ? [...new Set([...this.declined(), id])] : undefined);
      this.options.capabilities.remove(id);
      await this.options.reload();
      for (const p of item?.plugins ?? [])
        rmSync(join(this.options.home, 'plugins', p), { recursive: true, force: true });
      if (secrets.length > 0) {
        const store = await this.options.secrets();
        for (const name of secrets) store.delete(name);
      }
      this.audit('store.remove', id, {});
    });
  }

  /** The card for the newest version of an item. `undefined`: it is the newest already. */
  async update(id: string): Promise<AddPlan | undefined> {
    const item = this.items()[id];
    if (item === undefined) throw new StoreError('msg.noUpdate', { name: id });
    const plan = await this.plan(item.input, '/');
    if ('choose' in plan) throw new StoreError('msg.noUpdate', { name: id });
    const u = plan.update;
    if (
      u !== undefined &&
      u.added.length + u.removed.length + u.changed.length === 0 &&
      plan.version === item.version
    ) {
      this.drop(plan.token);
      return undefined;
    }
    return plan;
  }

  /** Delete every download that waits for an answer. */
  close(): void {
    for (const token of this.staged.keys()) this.drop(token);
  }

  // ── reading a source ──────────────────────────────────────────────

  private async get(
    source: AddSource,
    dest: string
  ): Promise<
    { root: string; found: Found; commit?: string; from: string; link?: string } | { choose: readonly MarketPlugin[] }
  > {
    let at = source;
    /** The name in the marketplace wins over the name in the other repo. */
    let listed: { name?: string; description?: string } = {};
    // A marketplace can point to another repo. One more step is enough: no chains.
    for (let hop = 0; hop < 2; hop++) {
      const folder = join(dest, `src${hop}`);
      let commit: string | undefined;
      let top: string;
      if (at.type === 'github') {
        commit = await fetchRepo(at.repo, at.ref, folder, this.options.fetch);
        top = realpathSync(folder);
      } else if (at.type === 'folder') {
        const real = requireFolder(at.path);
        // The home folder, for one: it holds UAS itself, and everything else.
        const { home } = this.options;
        if (`${existsSync(home) ? realpathSync(home) : home}${sep}`.startsWith(real.endsWith(sep) ? real : real + sep))
          throw new StoreError('msg.tooBigRepo', {}, real);
        refuseOutsideLinks(real);
        // Copy first: the files on the card are the files that are added.
        await copyTree(real, folder, { skip: (p) => ['.git', 'node_modules'].includes(basename(p)) });
        top = realpathSync(folder);
      } else break;
      const sub = at.type === 'github' && at.path !== undefined ? join(top, at.path) : top;
      if (!existsSync(sub) || !statSync(sub).isDirectory()) throw new StoreError('msg.noFolder');
      bringLicense(top, sub);
      const from = at.type === 'github' ? `github.com/${at.repo}` : at.path;
      const meta = {
        ...(commit !== undefined ? { commit } : {}),
        from,
        ...(at.type === 'github' ? { link: `https://${from}` } : {}),
      };
      const found = detect(sub, at.plugin);
      if (found.plugins === undefined) return { root: sub, found: { ...found, ...listed }, ...meta };
      const [one] = found.plugins;
      if (one === undefined) throw new StoreError('msg.pluginGone');
      if (found.plugins.length > 1) return { choose: found.plugins };
      listed = { name: one.name, ...(one.description !== '' ? { description: one.description } : {}) };
      if ('path' in one.at) {
        const inner = join(sub, one.at.path);
        bringLicense(top, inner);
        return { root: inner, found: { ...onlyListed(detect(inner), one), ...listed }, ...meta };
      }
      at = { type: 'github', ...one.at };
    }
    throw new StoreError('msg.nothingInside', {}, 'This marketplace points to another one. Add that one.');
  }

  private async stage(
    input: string,
    entry: CatalogEntry | undefined,
    got: { root: string; found: Found; commit?: string; from: string; link?: string },
    staging: string
  ): Promise<AddPlan> {
    const { root } = got;
    // An app is one card: its skills and its own server. The catalog's server replaces one with the same name.
    const server = entry?.source.type === 'github' ? entry.source.server : undefined;
    const app: Part[] =
      entry === undefined || server === undefined
        ? []
        : [{ id: `mcp:${entry.id}`, kind: 'mcp', name: entry.id, description: entry.description, path: '', server }];
    const found = { ...got.found, parts: [...got.found.parts.filter((p) => !app.some((a) => a.id === p.id)), ...app] };
    if (found.parts.length === 0)
      throw new StoreError(
        'msg.nothingInside',
        {},
        'Looked for: SKILL.md, agents/, commands/, rules/, hooks/hooks.json, Claude plugins and marketplaces, opencode and MCP config files, uas-plugin.json.'
      );
    const token = randomBytes(16).toString('hex');
    const label = entry?.id ?? found.name ?? basename(got.from);
    const id = this.idFor(label, input);
    const signed = existsSync(join(root, SIGNATURE_FILE));
    const keys = this.options.trustedKeys ?? [];
    const trust = signed ? verifySource(root, keys).status : 'unsigned';

    // Read the parts the way UAS will load them: that gives the license and the safety scan.
    const probe = join(staging, 'probe');
    const content = found.parts.filter((p) => p.kind !== 'mcp' && p.kind !== 'plugin' && p.blocked === undefined);
    await layout(root, content, probe, false); // the scan reads the parts, not the other files
    const caps = await createEccAdapter({ sourceId: id, sourceRepo: got.from }).discover(probe);
    const failed = new Map<string, readonly ScanFinding[]>();
    const findings: ScanFinding[] = [];
    for (const cap of caps) {
      const scan = cap.provenance.securityScan;
      const label = `${cap.kind} ${cap.name}: `;
      findings.push(...(scan?.findings ?? []).map((f) => ({ ...f, file: `${label}${f.file}` })));
      if (scan?.status !== 'failed') continue;
      const part = content.find((p) => layoutPath(p) === cap.provenance.sourcePath.split('#')[0]);
      if (part !== undefined) failed.set(part.id, scan.findings);
    }
    // The agent can run a skill's own scripts: check them too. The user sees what was found.
    let scriptsOk = true;
    for (const p of content.filter((x) => x.kind === 'skill')) {
      const scan = scanFiles(textFiles(join(probe, 'skills', p.name), /\.(?:sh|bash|py|[cm]?js|ts|rb|ps1)$/));
      findings.push(...scan.findings.map((f) => ({ ...f, file: `${p.name}/${f.file}` })));
      if (scan.status === 'failed') scriptsOk = false;
    }
    rmSync(probe, { recursive: true, force: true });
    const license: LicenseId = caps[0]?.provenance.license ?? (await this.licenseOf(root));
    const parts = found.parts.map((p): Part => {
      if (p.blocked !== undefined || !failed.has(p.id)) return p;
      const bad = failed.get(p.id)!.find((f) => f.severity === 'block');
      return { ...p, blocked: `the safety check found a problem: ${bad?.message ?? 'unsafe text'}` };
    });
    if (parts[0]?.kind === 'plugin') {
      const scan = scanFiles(textFiles(root, /\.(?:[cm]?js|json|md|sh)$/));
      findings.push(...scan.findings);
      if (scan.status === 'failed') parts[0] = { ...parts[0], blocked: 'the safety check found a problem' };
    }
    return this.card(
      { input, root, parts, raw: signed || (id === 'ecc' && found.parts.every((p) => p.blocked === undefined)) },
      {
        token,
        id,
        name: entry?.name ?? found.name ?? label,
        description: entry?.description ?? found.description ?? '',
        from: got.from,
        ...(got.link !== undefined ? { link: got.link } : {}),
        version: got.commit?.slice(0, 12) ?? hash(parts.map((p) => this.fingerprint(root, p))),
        signature: trust === 'trusted' ? 'trusted' : signed || keys.length > 0 ? 'untrusted' : 'unsigned',
        license,
        licenseOk: isImportable(license),
      },
      findings,
      scriptsOk
    );
  }

  // Two public names can share a short Store id. Check again when the card is accepted.
  private checkServerId(id: string, input: string): void {
    const item = this.items()[id];
    if (item !== undefined ? item.input !== input : this.options.capabilities.list().has(id))
      throw new StoreError('msg.noServer', { name: input.slice(4) });
  }

  private stageServer(input: string, entry: CatalogEntry, server: McpTemplate): AddPlan {
    if (input.startsWith('mcp:')) this.checkServerId(entry.id, input);
    const part: Part = {
      id: `mcp:${entry.id}`,
      kind: 'mcp',
      name: entry.id,
      description: entry.description,
      path: '',
      server,
    };
    const pkg =
      'command' in server
        ? server.args.map((a) => /^(@?[^@\s]+)@(\d[\w.-]*)$/.exec(a)).find((m) => m !== null)
        : undefined;
    return this.card(
      { input, root: '', parts: [part], raw: false },
      {
        token: randomBytes(16).toString('hex'),
        id: entry.id,
        name: entry.name,
        description: entry.description,
        from: 'url' in server ? new URL(server.url).host : `npm ${pkg?.[1] ?? server.command}`,
        ...(entry.homepage !== undefined ? { link: entry.homepage } : {}),
        version: pkg?.[2] ?? 'latest', // a web service has no version to pin
        signature: 'unsigned',
        license: entry.license,
        licenseOk: true,
      },
      []
    );
  }

  private card(
    staged: Pick<Staged, 'input' | 'root' | 'parts' | 'raw'>,
    about: Omit<AddPlan, 'parts' | 'can' | 'scan' | 'needs' | 'update'>,
    findings: readonly ScanFinding[],
    scriptsOk = true
  ): AddPlan {
    const parts = staged.parts.map((p): PlanPart => {
      const { id, kind, name, description, server, blocked } = p;
      return {
        id,
        kind,
        name,
        description,
        risky: kind === 'hook' || kind === 'plugin' || (server !== undefined && 'command' in server),
        ...(server !== undefined && 'url' in server ? { site: new URL(server.url).host } : {}),
        ...(server !== undefined && 'command' in server ? { runs: [server.command, ...server.args].join(' ') } : {}),
        ...(blocked !== undefined ? { blocked } : {}),
      };
    });
    const needs = staged.parts.filter((p) => p.blocked === undefined).flatMap((p) => this.needsOf(p));
    const scripts = staged.parts.some((p) => p.kind === 'skill' && this.hasScripts(join(staged.root, p.path)));
    const before = this.items()[about.id];
    const update = before === undefined ? undefined : this.compare(before, staged, parts);
    const plan: AddPlan = {
      ...about,
      parts,
      can: {
        run: scripts || parts.some((p) => p.risky),
        internet: parts.some((p) => p.site !== undefined) || findings.some((f) => f.rule === 'network-egress'),
        keys: needs.filter((n) => n.secret).map((n) => n.label),
      },
      scan: {
        ok: scriptsOk && !parts.some((p) => p.blocked?.startsWith('the safety check') === true),
        findings: findings.slice(0, 50),
      },
      needs,
      ...(update !== undefined ? { update } : {}),
    };
    this.staged.set(about.token, { ...staged, plan, until: Date.now() + PLAN_MS });
    return plan;
  }

  private compare(
    before: Item,
    staged: Pick<Staged, 'root' | 'parts'>,
    parts: readonly PlanPart[]
  ): NonNullable<AddPlan['update']> {
    const now = new Map(staged.parts.map((p) => [p.id, this.fingerprint(staged.root, p)]));
    const added = [...now.keys()].filter((id) => before.parts[id] === undefined);
    const changed = [...now]
      .filter(([id, h]) => before.parts[id] !== undefined && before.parts[id] !== h)
      .map(([id]) => id);
    return {
      added,
      changed,
      removed: Object.keys(before.parts).filter((id) => !now.has(id)),
      newRisks: parts
        .filter((p) => (p.risky || p.site !== undefined) && (added.includes(p.id) || changed.includes(p.id)))
        .map((p) => p.id),
    };
  }

  /** The values in `<...>` of a server. Values in the environment or a header are secrets. */
  private needsOf(p: Part): PlanNeed[] {
    if (p.server === undefined) return [];
    const need = (key: string, text: string, secret: boolean): PlanNeed[] => {
      const label = VALUE.exec(text)?.[1];
      return label === undefined ? [] : [{ id: `${p.id}|${key}`, part: p.id, label, secret }];
    };
    const secrets = Object.entries(('url' in p.server ? p.server.headers : p.server.env) ?? {});
    const args = 'command' in p.server ? p.server.args : [];
    return [...secrets.flatMap(([k, v]) => need(k, v, true)), ...args.flatMap((a, i) => need(String(i), a, false))];
  }

  // ── writing ───────────────────────────────────────────────────────

  private async server(name: string, p: Part, item: string, options: AddOptions): Promise<Server> {
    const on = options.on?.includes(p.id) === true;
    const missing: string[] = [];
    const fill = (key: string, text: string): string => {
      const label = VALUE.exec(text)?.[1];
      if (label === undefined) return text;
      const value = options.values?.[`${p.id}|${key}`]?.trim() ?? '';
      if (value === '') missing.push(label);
      if (/[\r\n\0]/.test(value)) throw new StoreError('msg.oneLine', { name: label });
      // Keep the text around it: "Bearer <token>" → "Bearer abc". A function, so `$&` in a key stays as it is.
      return value === '' ? text : text.replace(VALUE, () => value);
    };
    const spec = p.server!;
    const place = (text: string): string => {
      if (!text.includes(PLUGIN_ROOT)) return text;
      const dir = this.options.capabilities.dir(item);
      return dir === undefined ? text : text.replaceAll(PLUGIN_ROOT, join(dir, TREE));
    };
    const plain = Object.entries(('url' in spec ? spec.headers : spec.env) ?? {});
    const filled = plain.map(([k, v]) => [k, fill(k, v), VALUE.test(v)] as const);
    const args = 'command' in spec ? spec.args.map((a, i) => place(fill(String(i), a))) : [];
    if (missing.length > 0 && on) throw new StoreError('msg.valueMissing', { name: missing[0]! });
    const values: Record<string, string | { secret: string }> = {};
    for (const [key, value, secret] of filled) {
      if (!secret) values[key] = place(value);
      else if (VALUE.test(value))
        values[key] = { secret: secretName(name, key) }; // not given yet
      else {
        (await this.options.secrets()).set(secretName(name, key), value);
        values[key] = { secret: secretName(name, key) };
      }
    }
    const enabled = on && missing.length === 0;
    return 'url' in spec
      ? { url: spec.url, headers: values, enabled }
      : { command: place(spec.command), args, env: values, enabled };
  }

  /** A server with an empty `<...>` cannot start: say so now, not in a log later. */
  private ready(server: Server): void {
    const gap = 'args' in server ? server.args.map((a) => VALUE.exec(a)?.[1]).find((v) => v !== undefined) : undefined;
    if (gap !== undefined) throw new StoreError('msg.valueMissing', { name: gap });
  }

  private async putPlugin(
    root: string,
    id: string,
    ours: boolean,
    undo: (() => void)[],
    cleanup: (() => void)[]
  ): Promise<void> {
    const dir = join(this.options.home, 'plugins', id);
    if (existsSync(dir) && !ours) throw new StoreError('msg.nameTaken', { name: id });
    const old = `${dir}.old`;
    const next = `${dir}.new`;
    rmSync(next, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    mkdirSync(join(this.options.home, 'plugins'), { recursive: true, mode: 0o700 });
    await copyTree(root, next, { dereference: true });
    if (existsSync(dir)) renameSync(dir, old);
    renameSync(next, dir);
    undo.push(() => {
      rmSync(dir, { recursive: true, force: true });
      if (existsSync(old)) renameSync(old, dir);
    });
    cleanup.push(() => rmSync(old, { recursive: true, force: true }));
  }

  // ── small helpers ─────────────────────────────────────────────────

  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private config(): UasConfig {
    return UasConfigSchema.parse(readGlobalConfig(this.options.configDir));
  }

  private get1(id: string): InstalledItem {
    const item = this.installed().find((i) => i.id === id);
    if (item === undefined) throw new StoreError('msg.notAdded', { name: id });
    return item;
  }

  private file(): StoreFile {
    const file = join(this.options.home, 'store.json');
    if (!existsSync(file)) return { format: 1, items: {}, declined: [] };
    try {
      return FileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new StoreError('msg.damaged', { name: basename(file) }, `${file}: ${String(err)}`);
    }
  }

  private items(): Record<string, Item> {
    return { ...this.file().items };
  }

  /** Ids UAS must not add again. */
  declined(): string[] {
    return [...this.file().declined];
  }

  /** The item that added a config server. MCP tools are `mcp__<server>__<tool>`. */
  serverItem(server: string): string | undefined {
    return Object.entries(this.items()).find(([, item]) => Object.values(item.mcp).includes(server))?.[0];
  }

  private save(items: Record<string, Item>, declined: readonly string[] = this.declined()): void {
    const file = join(this.options.home, 'store.json');
    mkdirSync(this.options.home, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ format: 1, items, declined }, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  /** The id of an item: its name, or with a number when another source has that name. */
  private idFor(label: string, input: string): string {
    const base =
      plain(label)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^[-_]+|[-_]+$/g, '')
        .slice(0, 40) || 'item';
    const items = this.items();
    const taken = this.options.capabilities.list();
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (items[id]?.input === input || (items[id] === undefined && !taken.has(id) && STORE_ID.test(id))) return id;
    }
  }

  private freeName(servers: Servers, name: string): string {
    for (let n = 1; ; n++) {
      const free = n === 1 ? name : `${name}-${n}`;
      if (servers[free] === undefined) return free;
    }
  }

  /**
   * What a part is, to see a change. A hook, or a server that runs from the
   * source's own files, is only as safe as those files: there it is all of them.
   */
  private fingerprint(root: string, p: Part): string {
    const tree = needsTree([p]);
    if (p.server !== undefined && !tree) return hash(p.server);
    const at = tree ? root : join(root, p.path);
    if (!existsSync(at)) return '';
    if (statSync(at).isFile()) return hash(readFileSync(at, 'latin1'));
    return hash([p.server ?? '', hashFiles(at)]);
  }

  private hasScripts(dir: string): boolean {
    if (!existsSync(dir)) return false;
    return readdirSync(dir, { recursive: true }).some((f) => /\.(?:sh|bash|py|[cm]?js|ts|rb|ps1)$/.test(String(f)));
  }

  private async licenseOf(root: string): Promise<LicenseId> {
    const { extractLicenseText, detectLicense } = await import('../license.js');
    const text = extractLicenseText(root);
    return text === undefined ? 'Unknown' : detectLicense(text);
  }

  private expire(): void {
    for (const [token, s] of this.staged) if (s.until < Date.now()) this.drop(token);
  }

  private drop(token: string): void {
    const s = this.staged.get(token);
    this.staged.delete(token);
    if (s === undefined || s.root === '') return;
    const waiting = join(this.options.home, 'staging');
    if (!existsSync(waiting)) return;
    const base = realpathSync(waiting);
    const top = s.root.startsWith(base) ? s.root.slice(base.length + 1).split(/[/\\]/)[0] : undefined;
    if (top !== undefined && top !== '') rmSync(join(base, top), { recursive: true, force: true });
  }

  private audit(action: string, target: string, context: Record<string, unknown>): void {
    this.options.audit?.record({ action, target, outcome: 'ok', context });
  }
}
