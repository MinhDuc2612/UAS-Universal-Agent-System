/**
 * UAS — The Store catalog: things to add that UAS keeps a list of.
 *
 * `catalog/index.json` ships with UAS. The service gets a newer copy from the
 * repo at most once a day and keeps it for offline use. Every entry is pinned
 * to one exact commit or package version, so its content cannot change unseen.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { renameSync } from '../../infrastructure/files.js';
import shipped from '../../../catalog/index.json' with { type: 'json' };

const CATALOG_URL =
  'https://raw.githubusercontent.com/MinhDuc2612/UAS---Universal-Agent-System/main/catalog/index.json';
const DAY_MS = 86_400_000;
const MAX_BYTES = 2_000_000;

export const STORE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
export const SUBPATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9_./ -]{0,200}$/;

const id = z.string().regex(STORE_ID);
const shortText = z
  .string()
  .min(1)
  .refine((s) => s.split(/\s+/).length <= 20, 'at most 20 words');
const strings = z.record(z.string(), z.string());
/** `<...>` marks a value that the user gives when they add it. */
const McpSchema = z.union([
  z.strictObject({ url: z.url({ protocol: /^https$/ }), headers: strings.optional() }),
  z.strictObject({ command: z.string().min(1), args: z.array(z.string()), env: strings.optional() }),
]);
export type McpTemplate = z.infer<typeof McpSchema>;
/** One word for the brand of an app, e.g. `paypal`. */
export const APP = /^[a-z0-9]{2,30}$/;

export const CatalogSchema = z
  .object({
    version: z.literal(1),
    // Bump this when the catalog entries or packs change. Old caches have no timestamp.
    updatedAt: z.iso.datetime().optional(),
    packs: z.array(z.object({ id, name: z.string(), description: shortText, entries: z.array(id).min(1) })),
    entries: z.array(
      z.object({
        id,
        name: z.string().min(1),
        description: shortText,
        kinds: z.array(z.string()).min(1),
        category: z.string(),
        tags: z.array(z.string()),
        /** The brand of an app. The public MCP list shows no other card for it. */
        app: z.string().regex(APP).optional(),
        source: z.discriminatedUnion('type', [
          z.object({
            type: z.literal('github'),
            repo: z.string().regex(REPO),
            ref: z.string().regex(/^[0-9a-f]{40}$/, 'a full commit id'),
            path: z.string().regex(SUBPATH).optional(),
            /** The app's own MCP server. It comes in the same card as the skills. */
            server: McpSchema.optional(),
          }),
          z.object({ type: z.literal('mcp'), server: McpSchema }),
        ]),
        license: z.string().min(1),
        homepage: z.url({ protocol: /^https$/ }).optional(),
        popular: z.boolean().optional(),
      })
    ),
  })
  .refine((c) => new Set(c.entries.map((e) => e.id)).size === c.entries.length, 'two entries have the same id')
  .refine((c) => c.packs.every((p) => p.entries.every((e) => c.entries.some((x) => x.id === e))), 'unknown pack entry');

export type Catalog = z.infer<typeof CatalogSchema>;
export type CatalogEntry = Catalog['entries'][number];

export const shippedCatalog = (): Catalog => CatalogSchema.parse(shipped);

function readCached(file: string): Catalog | undefined {
  try {
    return CatalogSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

const updatedAt = (catalog: Catalog): number =>
  catalog.updatedAt === undefined ? -Infinity : Date.parse(catalog.updatedAt);

function newest(first: Catalog, other: Catalog | undefined): Catalog {
  return other !== undefined && updatedAt(other) > updatedAt(first) ? other : first;
}

/** Pick the newest edition, checking for a download at most once a day. */
export async function loadCatalog(home: string, fetcher: typeof fetch = globalThis.fetch): Promise<Catalog> {
  const file = join(home, 'cache', 'catalog.json');
  const bundled = shippedCatalog();
  const cached = readCached(file);
  try {
    if (cached !== undefined && Date.now() - statSync(file).mtimeMs < DAY_MS) return newest(bundled, cached);
    const res = await fetcher(CATALOG_URL, { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new Error('too large');
    const remote = newest(CatalogSchema.parse(JSON.parse(text)), readCached(file));
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(remote), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return newest(bundled, remote);
  } catch {
    return newest(bundled, readCached(file));
  }
}

/** The list that is on this computer now. It never goes online. */
export function currentCatalog(home: string): Catalog {
  return newest(shippedCatalog(), readCached(join(home, 'cache', 'catalog.json')));
}

/** Can UAS see the Store list online? A copy from today needs no call. */
export async function catalogReachable(home: string, fetcher: typeof fetch = globalThis.fetch): Promise<boolean> {
  try {
    if (Date.now() - statSync(join(home, 'cache', 'catalog.json')).mtimeMs < DAY_MS) return true;
  } catch {
    // No copy yet.
  }
  try {
    await fetcher(CATALOG_URL, { method: 'HEAD', signal: AbortSignal.timeout(4000), redirect: 'error' });
    return true;
  } catch {
    return false;
  }
}
