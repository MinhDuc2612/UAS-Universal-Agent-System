/**
 * UAS — Smart add (Phase 7g): find a skill or plugin that fits the task. The
 * Store list on this computer comes first. Only when it has nothing does UAS
 * ask GitHub, without a sign-in. Nothing is fetched or added here: the user
 * opens the safety card of an offer, and adds it with a click.
 */
import type { Offer } from '../../control/chat/contract.js';
import type { Tool } from '../../runtime/tool-executor.js';
import type { Catalog } from './catalog.js';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const TOP = 3;
const HOUR_MS = 3_600_000;
const YEAR_MS = 365 * 86_400_000;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
/** One of these at the top of a repo: UAS can add it. */
const SIGNS = ['SKILL.md', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'uas-plugin.json'];

const wordsOf = (query: string): string[] =>
  [...new Set(query.toLowerCase().match(/[\p{L}\p{N}+#.-]{2,}/gu) ?? [])].slice(0, 8);

/** Entries where most words of the question appear, the best first. What is added already is left out. */
export function searchCatalog(query: string, catalog: Catalog, installed: readonly string[] = []): Offer[] {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  return catalog.entries
    .filter((e) => !installed.includes(e.id))
    .map((e) => {
      const name = `${e.id} ${e.name} ${e.tags.join(' ')}`.toLowerCase();
      const text = `${name} ${e.description} ${e.kinds.join(' ')}`.toLowerCase();
      const hits = words.filter((w) => text.includes(w)).length;
      return { e, hits, score: hits + words.filter((w) => name.includes(w)).length };
    })
    .filter((r) => r.hits * 2 >= words.length)
    .sort((a, b) => b.score - a.score || Number(b.e.popular ?? false) - Number(a.e.popular ?? false))
    .slice(0, TOP)
    .map(({ e }) => ({ input: e.id, name: e.name, description: e.description, from: 'store', license: e.license }));
}

interface Repo {
  full_name?: unknown;
  description?: unknown;
  stargazers_count?: unknown;
  pushed_at?: unknown;
  archived?: unknown;
  license?: { spdx_id?: unknown } | null;
}

/** GitHub projects for the question: by stars and fresh work, and first those that UAS can add. */
export async function searchGitHub(query: string, fetcher: typeof fetch = globalThis.fetch): Promise<Offer[]> {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  const url = `${API}/search/repositories?per_page=15&q=${encodeURIComponent(`${words.join(' ')} skill in:name,description,topics`)}`;
  const res = await fetcher(url, {
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'uas' },
  });
  if (!res.ok) throw new Error(`GitHub: HTTP ${res.status}`);
  const { items } = (await res.json()) as { items?: Repo[] };
  const found = (Array.isArray(items) ? items : []).flatMap((r) => {
    if (typeof r.full_name !== 'string' || !REPO.test(r.full_name) || r.archived === true) return [];
    const stars = typeof r.stargazers_count === 'number' ? r.stargazers_count : 0;
    const age = Date.now() - Date.parse(typeof r.pushed_at === 'string' ? r.pushed_at : '');
    const license =
      typeof r.license?.spdx_id === 'string' && r.license.spdx_id !== 'NOASSERTION' ? r.license.spdx_id : '';
    return [
      {
        repo: r.full_name,
        stars,
        license,
        description: typeof r.description === 'string' ? r.description.replace(/\s+/g, ' ').slice(0, 200) : '',
        score: Math.log10(stars + 1) + (age < YEAR_MS / 4 ? 1 : age < YEAR_MS ? 0.5 : 0),
      },
    ];
  });
  const best = found.sort((a, b) => b.score - a.score).slice(0, 6);
  const ready = await Promise.all(
    best.map(async ({ repo }) => {
      const looks = SIGNS.map((f) =>
        fetcher(`${RAW}/${repo}/HEAD/${f}`, {
          method: 'HEAD',
          redirect: 'error',
          signal: AbortSignal.timeout(4000),
        }).then(
          (r) => r.ok,
          () => false
        )
      );
      return (await Promise.all(looks)).includes(true);
    })
  );
  return best
    .map((r, i) => ({ ...r, score: r.score + (ready[i] === true ? 10 : 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP)
    .map((r) => ({
      input: `github.com/${r.repo}`,
      name: r.repo,
      description: r.description,
      from: 'github',
      stars: r.stars,
      ...(r.license !== '' ? { license: r.license } : {}),
    }));
}

export interface FinderOptions {
  /** The Store list that is on this computer now. */
  readonly catalog: () => Catalog;
  readonly installed: () => readonly string[];
  readonly fetch?: typeof fetch;
}

/** The answers of GitHub are kept for one hour. */
export class CapabilityFinder {
  private readonly kept = new Map<string, { readonly at: number; readonly offers: readonly Offer[] }>();
  constructor(private readonly options: FinderOptions) {}

  local(query: string): Offer[] {
    return searchCatalog(query, this.options.catalog(), this.options.installed());
  }

  async find(query: string): Promise<readonly Offer[]> {
    const here = this.local(query);
    if (here.length > 0) return here;
    const key = wordsOf(query).join(' ');
    const old = this.kept.get(key);
    if (old !== undefined && Date.now() - old.at < HOUR_MS) return old.offers;
    const offers = await searchGitHub(query, this.options.fetch);
    this.kept.set(key, { at: Date.now(), offers });
    return offers;
  }

  /** For the model. `show` puts the offers in front of the user. */
  tool(show: (offers: readonly Offer[]) => void): Tool {
    return {
      name: 'find_capability',
      description:
        'Look for a skill, plugin or MCP server that would help with this task, when none of yours fits. The user sees the results and decides. You cannot add anything yourself.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'A few plain words, e.g. "pdf forms". No private data.' } },
        required: ['query'],
      },
      // The list on this computer is only read. GitHub is the internet, so the approval mode decides.
      operation: (input) => {
        const query = String(input['query'] ?? '');
        return this.local(query).length > 0
          ? { kind: 'file', action: 'read', target: 'store/catalog' }
          : { kind: 'network', action: 'browse', target: `${API}/search/repositories?q=${encodeURIComponent(query)}` };
      },
      execute: async (input) => {
        try {
          const offers = await this.find(String(input['query'] ?? ''));
          if (offers.length === 0) return { ok: true, output: 'Nothing found. Go on without it.' };
          show(offers);
          const rows = offers.map((o) => `- ${o.name}: ${o.description}`);
          return {
            ok: true,
            output: `The user now sees these and can add one. Do not wait: go on with the task.\n${rows.join('\n')}`,
          };
        } catch (err) {
          return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
        }
      },
    };
  }
}
