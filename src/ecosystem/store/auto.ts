/**
 * UAS — The auto Store. UAS keeps a short log of the work, by day, on this
 * computer. At most once a week, after steady work, the user's own model reads it
 * and picks the Store pack that would most improve the results.
 */
import type { Catalog, CatalogEntry } from './catalog.js';
import type { AutoChange, PlanPart } from './contract.js';
import type { Store } from './index.js';

export const DAY_MS = 86_400_000;
/** Steady work: 4 of the last 14 days. One question a week. An item nobody used for 30 days goes away. */
export const RULES = {
  windowDays: 14,
  activeDays: 4,
  everyDays: 7,
  maxAuto: 10,
  maxParts: 12,
  pickParts: 5,
  unusedDays: 30,
} as const;
const WORK = 'store/work';
const KEEP_DAYS = 60;
const TITLES_A_DAY = 20;

export interface AutoStorage {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

/** One turn, as the work log keeps it: no message, only the chat's title. */
export interface WorkTurn {
  readonly title: string;
  readonly paths: readonly string[];
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  /** The turn failed, or its checks still failed after the fixes. */
  readonly failed: boolean;
}

export interface WorkProfile {
  readonly activeDays: number;
  readonly text: string;
}

interface Day {
  turns: number;
  failed: number;
  titles: string[];
  files: Record<string, number>;
  tools: Record<string, number>;
  skills: Record<string, number>;
}
type Days = Record<string, Day>;

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const bump = (counts: Record<string, number>, keys: readonly string[]): Record<string, number> => {
  const out = { ...counts };
  for (const key of keys) out[key] = (out[key] ?? 0) + 1;
  return out;
};
const endingOf = (path: string): string => {
  const name = (path.split(/[\\/]/).pop() ?? '').toLowerCase();
  return name.includes('.') ? (name.split('.').pop() ?? '') : name;
};
const top = (counts: Record<string, number>, n = 8): string =>
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([key, count]) => `${key} ${count}`)
    .join(', ') || 'none';

export class WorkLog {
  constructor(
    private readonly storage: AutoStorage,
    private readonly now: () => number = Date.now
  ) {}

  note(turn: WorkTurn): void {
    const days: Days = { ...(this.storage.get<Days>(WORK) ?? {}) };
    const today = dayOf(this.now());
    const day = days[today] ?? { turns: 0, failed: 0, titles: [], files: {}, tools: {}, skills: {} };
    const title = turn.title.replace(/\s+/g, ' ').trim().slice(0, 80);
    days[today] = {
      turns: day.turns + 1,
      failed: day.failed + (turn.failed ? 1 : 0),
      titles: title === '' || day.titles.includes(title) ? day.titles : [...day.titles, title].slice(-TITLES_A_DAY),
      files: bump(
        day.files,
        turn.paths.map(endingOf).filter((e) => e !== '')
      ),
      tools: bump(day.tools, turn.tools),
      skills: bump(day.skills, turn.skills),
    };
    const oldest = dayOf(this.now() - KEEP_DAYS * DAY_MS);
    for (const d of Object.keys(days)) if (d < oldest) delete days[d];
    this.storage.set(WORK, days);
  }

  /** The last `windowDays` days, as a short text for the model. */
  profile(windowDays: number): WorkProfile {
    const from = dayOf(this.now() - (windowDays - 1) * DAY_MS);
    const days = Object.entries(this.storage.get<Days>(WORK) ?? {})
      .filter(([d]) => d >= from)
      .map(([, day]) => day);
    const sum = (of: (day: Day) => Record<string, number>): Record<string, number> => {
      const all: Record<string, number> = {};
      for (const day of days) for (const [key, n] of Object.entries(of(day))) all[key] = (all[key] ?? 0) + n;
      return all;
    };
    const turns = days.reduce((n, d) => n + d.turns, 0);
    const failed = days.reduce((n, d) => n + d.failed, 0);
    const titles = [...new Set(days.flatMap((d) => d.titles))].slice(-40);
    const text = [
      `Active on ${days.length} of the last ${windowDays} days: ${turns} turns, ${failed} failed (an error, or checks that still failed).`,
      `Chats: ${titles.join('; ') || 'none'}`,
      `Files written: ${top(sum((d) => d.files))}`,
      `Tools used: ${top(sum((d) => d.tools))}`,
      `Skills used: ${top(sum((d) => d.skills))}`,
    ].join('\n');
    return { activeDays: days.length, text };
  }
}

const LAST_ASK = 'store/auto-asked';
/** Item id → when it was last used (ISO time): one of its skills or agents, or a tool of its MCP server. */
export const USED = 'store/used';
/** Parts UAS adds by itself. */
const AUTO_PARTS: ReadonlySet<string> = new Set(['skill', 'agent', 'command', 'hook', 'mcp']);
/** Parts that run by themselves once on: they come in off unless the user lets UAS turn them on. */
const RUNS: ReadonlySet<string> = new Set(['hook', 'mcp']);
/** A `<...>` value in a server template: only the user can give it. */
const VALUE = /<[^<>]+>/;

/** What UAS may add by itself: GitHub packs, and listed servers that need no key or value. */
const addable = (e: CatalogEntry): boolean =>
  e.source.type === 'github' || (e.source.type === 'mcp' && !VALUE.test(JSON.stringify(e.source.server)));

const PICK = `You choose Store items for a coding assistant. Below is a short log of the user's work over the last days, and the Store items (skill packs and MCP servers) the user does not have.
Pick the ONE item that would most improve the results of this work: better code, fewer failed turns and checks, tasks done faster. Not only a missing tool. Pick none if no item clearly helps.
Answer with JSON only: {"id": "<item id, or null>", "why": "<one short sentence for the user>"}

Work:
{work}

Items:
{items}`;

const PARTS = `This pack is big. From its parts, pick at most {n} that would most improve the results of this work. Pick none if none clearly helps.
Answer with JSON only: {"parts": ["<part id>"]}

Work:
{work}

Parts:
{parts}`;

/** A skill or agent of an item was used: `<item>/<kind>/<name>` counts for `<item>`. A bare item id counts too. */
export function markUsed(storage: AutoStorage, capabilityId: string, now = Date.now()): void {
  const item = capabilityId.split('/')[0] ?? capabilityId;
  storage.set(USED, { ...(storage.get<Record<string, string>>(USED) ?? {}), [item]: new Date(now).toISOString() });
}

/** The JSON object in a model's answer, or an empty one. */
function answerOf(text: string): Record<string, unknown> {
  try {
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    const parsed: unknown = json === undefined ? undefined : JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface AutoStoreDeps {
  readonly store: Pick<Store, 'plan' | 'add' | 'remove' | 'installed' | 'declined'>;
  readonly catalog: () => Catalog;
  readonly work: WorkLog;
  readonly storage: AutoStorage;
  /** The user's own default model: one question, one answer. */
  readonly ask: (prompt: string) => Promise<string>;
  /** Settings › "Add skills that would improve my results". */
  readonly on: () => boolean;
  /** Settings › "Let UAS turn on the hooks and servers it adds". */
  readonly turnOn: () => boolean;
  readonly cwd: string;
  readonly tell: (change: AutoChange) => void;
  readonly now?: () => number;
}

/** Remove what UAS added and nobody used for 30 days; at most once a week, add the item the user's model picks. */
export async function autoStore(deps: AutoStoreDeps): Promise<void> {
  if (!deps.on()) return;
  const now = deps.now?.() ?? Date.now();

  const used = deps.storage.get<Record<string, string>>(USED) ?? {};
  const old = (iso: string | undefined): boolean =>
    iso === undefined || now - Date.parse(iso) > RULES.unusedDays * DAY_MS;
  for (const item of deps.store.installed()) {
    if (item.auto === undefined || !old(item.auto.at) || !old(used[item.id])) continue;
    if (!deps.on()) return;
    await deps.store.remove(item.id); // added by UAS: the Store also keeps it from coming back
    deps.tell({ kind: 'removed', name: item.name });
  }

  if (!deps.on() || now - (deps.storage.get<number>(LAST_ASK) ?? 0) < RULES.everyDays * DAY_MS) return;
  const work = deps.work.profile(RULES.windowDays);
  if (work.activeDays < RULES.activeDays) return;
  const installed = deps.store.installed();
  if (installed.filter((i) => i.auto !== undefined).length >= RULES.maxAuto) return;
  const skip = new Set([...installed.map((i) => i.id), ...deps.store.declined()]);
  const offered = deps.catalog().entries.filter((e) => addable(e) && !skip.has(e.id));
  if (offered.length === 0) return;
  deps.storage.set(LAST_ASK, now);

  const list = offered.map((e) => `- ${e.id}: ${e.name}. ${e.description} (${[...e.kinds, ...e.tags].join(', ')})`);
  const choice = answerOf(
    await deps.ask(PICK.replace('{work}', () => work.text).replace('{items}', () => list.join('\n')))
  );
  const entry = offered.find((e) => e.id === choice['id']);
  const why = typeof choice['why'] === 'string' ? choice['why'].replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (!deps.on() || entry === undefined || why === '') return;

  const plan = await deps.store.plan(entry.id, deps.cwd);
  if (!deps.on() || 'choose' in plan || !plan.scan.ok || plan.signature === 'untrusted') return;
  let turnOn = deps.turnOn();
  // A part that needs a key or value waits for the user: UAS cannot fill it.
  const needy = new Set(plan.needs.map((n) => n.part));
  let parts: PlanPart[] = plan.parts.filter(
    (p) => p.blocked === undefined && AUTO_PARTS.has(p.kind) && !needy.has(p.id)
  );
  const pickable = parts.filter((p) => p.kind !== 'hook' || turnOn);
  if (pickable.length > RULES.maxParts) {
    // A big pack: only the few parts that help. Its hooks only when UAS may turn them on.
    const rows = pickable.map((p) => `- ${p.id}: ${p.description.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n');
    const prompt = PARTS.replace('{n}', String(RULES.pickParts))
      .replace('{work}', () => work.text)
      .replace('{parts}', () => rows);
    const picked = answerOf(await deps.ask(prompt))['parts'];
    turnOn = turnOn && deps.turnOn();
    const ids = new Set(Array.isArray(picked) ? picked.filter((x): x is string => typeof x === 'string') : []);
    parts = pickable.filter((p) => ids.has(p.id) && (p.kind !== 'hook' || turnOn)).slice(0, RULES.pickParts);
  }
  if (!parts.some((p) => p.kind !== 'hook')) return;
  // The user may have turned this off or handled the same item while we waited.
  if (!deps.on() || deps.store.installed().some((i) => i.id === plan.id) || deps.store.declined().includes(plan.id))
    return;
  const runs = parts.filter((p) => RUNS.has(p.kind)).map((p) => p.id);
  const item = await deps.store.add(plan.token, {
    only: parts.map((p) => p.id),
    on: turnOn ? runs : [],
    auto: { why },
  });
  deps.tell({ kind: 'added', name: item.name, why, ...(!turnOn && runs.length > 0 ? { off: true as const } : {}) });
}
