/**
 * UAS — The MCP store: the public MCP list (the official MCP Registry).
 *
 * UAS has not checked these servers. The user reads the safety card and adds one
 * by hand; the auto Store never adds one. UAS runs only a web address or an npm
 * package with a pinned version. Every answer of the list is checked first.
 */
import { z } from 'zod';
import { STORE_ID, type Catalog, type CatalogEntry, type McpTemplate } from './catalog.js';
import type { ServerHit } from './contract.js';
import { serverLogos, type LogoPlace } from './logos.js';
import { StoreError } from './source.js';

export const REGISTRY = 'https://registry.modelcontextprotocol.io/v0.1';
const OFFICIAL = 'io.modelcontextprotocol.registry/official';
/** A server name, e.g. `io.github.owner/weather`. */
const NAME = /^[A-Za-z0-9.-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
/** An npm package name. It can never start with `-`, so it is never an npx option. */
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^\d[\w.+-]*$/;

/** GET a path of the list. Tests give their own. */
export type RegistryGet = (path: string) => Promise<unknown>;

export const registryGet: RegistryGet = async (path) => {
  try {
    const res = await fetch(`${REGISTRY}${path}`, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    return res.ok ? await res.json() : undefined;
  } catch (err) {
    throw new StoreError('msg.registry', {}, String(err));
  }
};

const Value = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .refine((key) => key !== '__proto__'),
  isRequired: z.boolean().optional(),
});
const ServerSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  version: z.string(),
  websiteUrl: z.string().optional(),
  repository: z.object({ url: z.string().optional() }).optional(),
  // Only for the look of the card: a wrong icon must not hide the server.
  icons: z
    .array(z.object({ src: z.string(), theme: z.string().optional() }))
    .optional()
    .catch(undefined),
  packages: z
    .array(
      z.object({
        registryType: z.string(),
        identifier: z.string(),
        version: z.string().optional(),
        transport: z.object({ type: z.string() }),
        environmentVariables: z.array(Value).optional(),
        packageArguments: z.array(z.object({ isRequired: z.boolean().optional() })).optional(),
      })
    )
    .optional(),
  remotes: z.array(z.object({ type: z.string(), url: z.string(), headers: z.array(Value).optional() })).optional(),
});
const RecordSchema = z.object({ server: ServerSchema, _meta: z.record(z.string(), z.unknown()).optional() });
type ListedServer = z.infer<typeof ServerSchema>;

const active = (meta: Record<string, unknown> | undefined): boolean =>
  (meta?.[OFFICIAL] as { status?: unknown } | undefined)?.status === 'active';

/** Required values become `<NAME>`: the user fills them on the card. */
const values = (list: readonly z.infer<typeof Value>[] = []): Record<string, string> =>
  Object.fromEntries(list.filter((v) => v.isRequired === true).map((v) => [v.name, `<${v.name}>`]));

/** How UAS runs it: a web address, or an npm package with a pinned version. Undefined: UAS can't run it. */
function templateOf(s: ListedServer): McpTemplate | undefined {
  const remote = s.remotes?.find(
    (r) => r.type === 'streamable-http' && r.url.startsWith('https://') && !r.url.includes('{') && URL.canParse(r.url)
  );
  if (remote !== undefined) {
    const headers = values(remote.headers);
    return { url: remote.url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
  }
  const npm = s.packages?.find(
    (p) =>
      p.registryType === 'npm' &&
      p.transport.type === 'stdio' &&
      NPM.test(p.identifier) &&
      VERSION.test(p.version ?? '') &&
      !(p.packageArguments ?? []).some((a) => a.isRequired === true)
  );
  if (npm === undefined) return undefined;
  const env = values(npm.environmentVariables);
  return {
    command: 'npx',
    args: ['-y', `${npm.identifier}@${npm.version}`],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

interface Listed {
  readonly entry: CatalogEntry;
  readonly server: McpTemplate;
  readonly logos: readonly LogoPlace[];
}
function entryOf(s: ListedServer): Listed | undefined {
  const server = templateOf(s);
  if (server === undefined || !NAME.test(s.name) || !STORE_ID.test(slug(s.name))) return undefined;
  const homepage = s.websiteUrl ?? s.repository?.url;
  return {
    server,
    logos: serverLogos(s),
    entry: {
      id: slug(s.name),
      name: (s.title ?? s.name.split('/').pop() ?? s.name).slice(0, 80),
      description: (s.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || s.name,
      kinds: ['mcp'],
      category: 'registry',
      tags: [],
      source: { type: 'mcp', server },
      license: 'unknown',
      ...(homepage?.startsWith('https://') === true && URL.canParse(homepage) ? { homepage } : {}),
    },
  };
}

/** Up to 30 active servers whose name has the words, only ones UAS can run. Under 3 letters: none, no call. */
export async function searchServers(
  query: string,
  get: RegistryGet = registryGet,
  onLogos?: (input: string, places: readonly LogoPlace[]) => void
): Promise<ServerHit[]> {
  const q = query.trim();
  if ([...q].length < 3) return [];
  const body = z
    .object({ servers: z.array(z.unknown()) })
    .safeParse(await get(`/servers?search=${encodeURIComponent(q)}&version=latest&limit=30`));
  if (!body.success) throw new StoreError('msg.registry');
  return body.data.servers.slice(0, 30).flatMap((raw): ServerHit[] => {
    const r = RecordSchema.safeParse(raw);
    if (!r.success || !active(r.data._meta)) return [];
    const found = entryOf(r.data.server);
    if (found === undefined) return [];
    const { entry, server, logos } = found;
    onLogos?.(`mcp:${r.data.server.name}`, logos);
    return [
      {
        id: entry.id,
        input: `mcp:${r.data.server.name}`,
        name: entry.name,
        description: entry.description,
        from: 'url' in server ? new URL(server.url).host : `npm ${server.args[1]}`,
        keys: Object.keys(('url' in server ? server.headers : server.env) ?? {}).length,
      },
    ];
  });
}

/** Words of a name, in lower case: `PayPal, guarded` gives `paypal` and `guarded`. */
const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
/** Words that say nothing about which app it is. */
const GENERIC = new Set(['mcp', 'server', 'servers', 'official', 'remote', 'api', 'ai', 'connector', 'tools']);
/** Who published it, from the verified name: `io.github.<owner>/…` gives the owner, `com.paypal.mcp/…` gives `paypal`. */
function makerOf(name: string): string {
  const space = (name.split('/')[0] ?? '').toLowerCase().split('.');
  return (space[0] === 'io' && space[1] === 'github' ? space[2] : space[1]) ?? '';
}
/** The same server: its web host, or its npm package without the version. */
function sameAs(server: McpTemplate): string {
  if ('url' in server) return new URL(server.url).host;
  const pkg = server.args.map((a) => /^(@?[^@\s]+)@\d/.exec(a)?.[1]).find((p) => p !== undefined);
  return `npm ${pkg ?? server.command}`;
}

/**
 * One card per app. The public list has many cards for one app: the maker's web server and its npm
 * package, other publishers' servers with the app's name, and copies of servers in the Store catalog.
 * The catalog card wins; else the maker's own server, the web one first. The rest are not shown.
 * ponytail: matches whole words of the name, so a tool that only names an app ("Notion to Calendar")
 * is hidden too when that app has a card; a fork with a new word ("context7fork") still shows.
 */
export function onePerApp(hits: readonly ServerHit[], catalog: Catalog): ServerHit[] {
  const inCatalog = new Set(
    catalog.entries.flatMap((e) => (e.source.server === undefined ? [] : [sameAs(e.source.server)]))
  );
  const apps = new Set(catalog.entries.flatMap((e) => (e.app === undefined ? [] : [e.app])));
  const about = hits.map((hit) => {
    const name = hit.input.slice('mcp:'.length);
    const maker = makerOf(name);
    const own = words(name.split('/')[1] ?? '');
    const all = new Set([...own, ...words(hit.name)]);
    // The maker's own server: its name or its title is only the maker's name. "Stripe MCP by usefulapi" is not.
    const named = (ws: string[]): string[] => ws.filter((w) => !GENERIC.has(w));
    const title = named(words(hit.name));
    const official = named(own).every((w) => w === maker) || (title.length > 0 && title.every((w) => w === maker));
    return { hit, maker, all, official };
  });
  const brands = new Set([...apps, ...about.filter((a) => a.official).map((a) => a.maker)]);
  const makers = new Set<string>();
  const shown = new Set<ServerHit>();
  const webFirst = [...about].sort(
    (a, b) => Number(a.hit.from.startsWith('npm ')) - Number(b.hit.from.startsWith('npm '))
  );
  for (const a of webFirst) {
    if (inCatalog.has(a.hit.from.replace(/@\d[\w.+-]*$/, ''))) continue;
    if (a.official ? apps.has(a.maker) || makers.has(a.maker) : [...a.all].some((w) => brands.has(w))) continue;
    if (a.official) makers.add(a.maker);
    shown.add(a.hit);
  }
  return byApp(hits.filter((h) => shown.has(h)));
}

/** Small words that never name an app: "MCP for Telegram" is about Telegram. */
const FILLER = new Set(['the', 'a', 'an', 'for', 'by', 'my', 'of', 'and', 'to', 'with']);
/**
 * Many makers serve one app: the public list has a dozen Gmail servers. The first real word of a name says the
 * app ("Telegram by 1Social", "Zoom Phone MCP Server"). When two or more names start with the same word, every
 * server with that word in its name or id is one card. The app's own maker leads it, then a server named only
 * after the app, then one whose name starts with it. Names that only end alike ("Global Database") stay apart.
 */
function byApp(hits: readonly ServerHit[]): ServerHit[] {
  const real = (h: ServerHit): string[] => words(h.name).filter((w) => !GENERIC.has(w) && !FILLER.has(w));
  const count = new Map<string, number>();
  for (const h of hits) {
    const w = real(h)[0];
    if (w !== undefined) count.set(w, (count.get(w) ?? 0) + 1);
  }
  const apps = [...count]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([w]) => w);
  const appOf = (h: ServerHit): string | undefined => {
    const named = new Set([...words(h.name), ...words(h.input.split('/')[1] ?? '')]);
    return apps.find((w) => named.has(w));
  };
  const lead = new Map<string, ServerHit>();
  for (const app of apps) {
    const group = hits.filter((h) => appOf(h) === app);
    const first =
      group.find((h) => makerOf(h.input.slice('mcp:'.length)) === app) ??
      group.find((h) => real(h).join(' ') === app) ??
      group.find((h) => real(h)[0] === app) ??
      group[0];
    if (first !== undefined) lead.set(app, first);
  }
  return hits.flatMap((h) => {
    const app = appOf(h);
    if (app === undefined) return [h];
    if (lead.get(app) !== h) return [];
    return [{ ...h, others: hits.filter((o) => o !== h && appOf(o) === app) }];
  });
}

/** The latest version of one server, for its safety card. */
export async function serverEntry(name: string, get: RegistryGet = registryGet): Promise<Listed> {
  if (!NAME.test(name)) throw new StoreError('msg.noServer', { name });
  const r = RecordSchema.safeParse(await get(`/servers/${encodeURIComponent(name)}/versions/latest`));
  const found = r.success && r.data.server.name === name && active(r.data._meta) ? entryOf(r.data.server) : undefined;
  if (found === undefined) throw new StoreError('msg.noServer', { name });
  return found;
}
