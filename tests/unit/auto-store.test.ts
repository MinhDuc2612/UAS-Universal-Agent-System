import { describe, expect, it } from 'vitest';
import { DAY_MS, WorkLog, autoStore, markUsed, type AutoStoreDeps } from '../../src/ecosystem/store/auto.js';
import type { Catalog, CatalogEntry } from '../../src/ecosystem/store/catalog.js';
import type { AddPlan, AutoChange, InstalledItem, PlanPart } from '../../src/ecosystem/store/contract.js';
import { createStorage } from '../../src/runtime/storage/index.js';

describe('work log', () => {
  it('keeps titles, file kinds, tools, skills and failures by day, never the messages', () => {
    let now = Date.UTC(2026, 11, 1, 9);
    const log = new WorkLog(createStorage({ backend: 'memory' }), () => now);
    log.note({
      title: 'Fix the login page',
      paths: ['src/Login.tsx', 'src/a.ts'],
      tools: ['write', 'browser'],
      skills: [],
      failed: true,
    });
    log.note({
      title: 'Fix the login page',
      paths: ['src/b.ts'],
      tools: ['write'],
      skills: ['superpowers:tdd'],
      failed: false,
    });
    now += 3 * DAY_MS;
    log.note({ title: 'Add a pricing table', paths: ['src/Price.tsx'], tools: ['write'], skills: [], failed: false });
    const p = log.profile(14);
    expect(p.activeDays).toBe(2);
    expect(p.text).toBe(
      [
        'Active on 2 of the last 14 days: 3 turns, 1 failed (an error, or checks that still failed).',
        'Chats: Fix the login page; Add a pricing table',
        'Files written: tsx 2, ts 2',
        'Tools used: write 3, browser 1',
        'Skills used: superpowers:tdd 1',
      ].join('\n')
    );
  });

  it('counts only the days of the window, and forgets days older than 60', () => {
    let now = Date.UTC(2026, 11, 1, 9);
    const log = new WorkLog(createStorage({ backend: 'memory' }), () => now);
    log.note({ title: 'old', paths: [], tools: [], skills: [], failed: false });
    now += 20 * DAY_MS;
    expect(log.profile(14).activeDays).toBe(0);
    now += 50 * DAY_MS;
    log.note({ title: 'new', paths: [], tools: [], skills: [], failed: false });
    expect(log.profile(90).activeDays).toBe(1);
    expect(log.profile(90).text).toContain('Chats: new');
  });
});

const entry = (id: string, more: Partial<CatalogEntry> = {}): CatalogEntry => ({
  id,
  name: id,
  description: 'A test entry.',
  kinds: ['skill'],
  category: 'coding',
  tags: [],
  source: { type: 'github', repo: 'example/skills-repo', ref: 'a'.repeat(40) },
  license: 'MIT',
  ...more,
});
/** A listed server. `key`: it needs a value that only the user can give. */
const server = (id: string, key = false): CatalogEntry =>
  entry(id, {
    kinds: ['mcp'],
    source: {
      type: 'mcp',
      server: { url: 'https://example.com/mcp', ...(key ? { headers: { Authorization: 'Bearer <key>' } } : {}) },
    },
  });
const catalog = (entries: CatalogEntry[]): Catalog => ({ version: 1, packs: [], entries });

const NOW = Date.UTC(2026, 11, 20, 9);
const part = (id: string): PlanPart => {
  const [kind = '', name = ''] = id.split(':');
  return { id, kind, name, description: `The ${name} part.`, risky: ['hook', 'mcp', 'plugin'].includes(kind) };
};
const planOf = (ids: string[], id = 'gstack'): AddPlan => ({
  token: 't1',
  id,
  name: id,
  description: '',
  from: 'store',
  version: '1',
  parts: ids.map(part),
  can: { run: true, internet: false, keys: [] },
  signature: 'unsigned',
  license: 'MIT',
  licenseOk: true,
  scan: { ok: true, findings: [] },
  needs: [],
});
const MIXED = planOf(['skill:a', 'agent:b', 'command:c', 'hook:hooks', 'mcp:x', 'plugin:code', 'rule:r', 'context:k']);
const WHY = 'Your UI work often fails its checks; gstack reviews it first.';

/** A Store, a work log with `days` active days, and a model that gives `answers` in order. */
function world({
  days = 4,
  plan = MIXED,
  items = [] as InstalledItem[],
  answers = [] as string[],
  turnOn = false,
} = {}) {
  const storage = createStorage({ backend: 'memory' });
  let now = NOW - 6 * DAY_MS;
  const work = new WorkLog(storage, () => now);
  for (let d = 0; d < days; d++, now += DAY_MS)
    work.note({
      title: `Fix the page ${d}`,
      paths: ['src/Page.tsx'],
      tools: ['write'],
      skills: [],
      failed: d % 2 === 0,
    });
  now = NOW;
  const prompts: string[] = [];
  const added: { token: string; only: readonly string[] | undefined; on: readonly string[] | undefined }[] = [];
  const told: AutoChange[] = [];
  const declined: string[] = [];
  let list = [...items];
  let on = true;
  const deps: AutoStoreDeps = {
    store: {
      plan: async () => plan,
      add: async (token, options = {}) => {
        added.push({ token, only: options.only, on: options.on });
        const item: InstalledItem = {
          id: plan.id,
          name: plan.name,
          description: '',
          from: 'store',
          version: '1',
          on: true,
          parts: [],
          ...(options.auto !== undefined ? { auto: { why: options.auto.why, at: new Date(NOW).toISOString() } } : {}),
        };
        list.push(item);
        return item;
      },
      remove: async (id) => {
        if (list.find((i) => i.id === id)?.auto !== undefined) declined.push(id);
        list = list.filter((i) => i.id !== id);
      },
      installed: () => list,
      declined: () => declined,
    },
    catalog: () => catalog([entry('gstack'), server('context7'), server('brave', true)]),
    work,
    storage,
    ask: async (prompt) => {
      prompts.push(prompt);
      return answers.shift() ?? '{}';
    },
    on: () => on,
    turnOn: () => turnOn,
    cwd: '/tmp',
    tell: (change) => told.push(change),
    now: () => now,
  };
  return { deps, prompts, added, told, storage, off: () => (on = false), later: (d: number) => (now += d * DAY_MS) };
}

describe('autoStore', () => {
  it('after steady work, asks the user model once a week and adds its pick, hooks and servers off', async () => {
    const w = world({ answers: [`{"id": "gstack", "why": "${WHY}"}`] });
    await autoStore(w.deps);
    await autoStore(w.deps); // the same week: no second question
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain('Active on 4 of the last 14 days: 4 turns, 2 failed');
    expect(w.prompts[0]).toContain('- gstack: gstack. A test entry.');
    expect(w.prompts[0]).toContain('- context7: context7.'); // a listed server that needs no key
    expect(w.prompts[0]).not.toContain('brave'); // UAS cannot fill a key
    expect(w.added).toEqual([
      { token: 't1', only: ['skill:a', 'agent:b', 'command:c', 'hook:hooks', 'mcp:x'], on: [] },
    ]);
    expect(w.told).toEqual([{ kind: 'added', name: 'gstack', why: WHY, off: true }]);
    w.later(7);
    await autoStore(w.deps);
    expect(w.prompts).toHaveLength(2); // a week later it asks again
    expect(w.added).toHaveLength(1); // and the model picked nothing
  });

  it('turns on the hooks and servers it adds only when the user lets it', async () => {
    const w = world({ turnOn: true, answers: [`{"id": "gstack", "why": "${WHY}"}`] });
    await autoStore(w.deps);
    expect(w.added).toEqual([
      { token: 't1', only: ['skill:a', 'agent:b', 'command:c', 'hook:hooks', 'mcp:x'], on: ['hook:hooks', 'mcp:x'] },
    ]);
    expect(w.told).toEqual([{ kind: 'added', name: 'gstack', why: WHY }]);
  });

  it('adds a listed server that needs no key, and leaves out a part that needs one', async () => {
    const one = world({ plan: planOf(['mcp:context7'], 'context7'), answers: [`{"id": "context7", "why": "${WHY}"}`] });
    await autoStore(one.deps);
    expect(one.added).toEqual([{ token: 't1', only: ['mcp:context7'], on: [] }]);
    expect(one.told).toEqual([{ kind: 'added', name: 'context7', why: WHY, off: true }]);

    const needy = {
      ...planOf(['skill:a', 'mcp:keyed']),
      needs: [{ id: 'mcp:keyed|K', part: 'mcp:keyed', label: 'K', secret: true }],
    };
    const two = world({ plan: needy, turnOn: true, answers: [`{"id": "gstack", "why": "${WHY}"}`] });
    await autoStore(two.deps);
    expect(two.added).toEqual([{ token: 't1', only: ['skill:a'], on: [] }]);
  });

  it('waits for steady work: 3 active days are not enough', async () => {
    const w = world({ days: 3, answers: [`{"id": "gstack", "why": "${WHY}"}`] });
    await autoStore(w.deps);
    expect(w.prompts).toEqual([]);
  });

  it('adds nothing when the model picks none, or an item that is not on the list', async () => {
    for (const answer of ['{"id": null, "why": ""}', '{"id": "ecc", "why": "x"}', 'no idea']) {
      const w = world({ answers: [answer] });
      await autoStore(w.deps);
      expect(w.prompts).toHaveLength(1);
      expect(w.added).toEqual([]);
    }
  });

  it('from a big pack adds only the few parts the model picks; hooks only when the user lets it', async () => {
    const big = planOf([...Array.from({ length: 20 }, (_, i) => `skill:s${i}`), 'hook:hooks']);
    const w = world({
      plan: big,
      answers: [`{"id": "gstack", "why": "${WHY}"}`, '{"parts": ["skill:s1", "skill:s2", "hook:hooks", "skill:nope"]}'],
    });
    await autoStore(w.deps);
    expect(w.prompts[1]).toContain('- skill:s1: The s1 part.');
    expect(w.prompts[1]).not.toContain('hook:hooks');
    expect(w.added).toEqual([{ token: 't1', only: ['skill:s1', 'skill:s2'], on: [] }]);

    const w2 = world({
      plan: big,
      turnOn: true,
      answers: [`{"id": "gstack", "why": "${WHY}"}`, '{"parts": ["hook:hooks", "skill:s3"]}'],
    });
    await autoStore(w2.deps);
    expect(w2.prompts[1]).toContain('- hook:hooks: The hooks part.');
    expect(w2.added).toEqual([{ token: 't1', only: ['skill:s3', 'hook:hooks'], on: ['hook:hooks'] }]);
  });

  it('does nothing when the user turned it off', async () => {
    const w = world({ answers: [`{"id": "gstack", "why": "${WHY}"}`] });
    w.off();
    await autoStore(w.deps);
    expect(w.prompts).toEqual([]);
    expect(w.added).toEqual([]);
  });

  it('removes what UAS added and nobody used for 30 days, and never touches what the user added', async () => {
    const at = new Date(NOW - 40 * DAY_MS).toISOString();
    const mine: InstalledItem = {
      id: 'mine',
      name: 'Mine',
      description: '',
      from: 'x',
      version: '1',
      on: true,
      parts: [],
    };
    const idle: InstalledItem = { ...mine, id: 'idle', name: 'Idle', auto: { why: 'x', at } };
    const busy: InstalledItem = { ...mine, id: 'busy', name: 'Busy', auto: { why: 'x', at } };
    const w = world({ days: 0, items: [mine, idle, busy] });
    markUsed(w.storage, 'busy/skill/one', NOW - 2 * DAY_MS);
    await autoStore(w.deps);
    expect(w.deps.store.installed().map((i) => i.id)).toEqual(['mine', 'busy']);
    expect(w.told).toEqual([{ kind: 'removed', name: 'Idle' }]);
    expect(w.deps.store.declined()).toEqual(['idle']);
    expect(w.prompts).toEqual([]);
  });
});

it('honours a change of either permission while the model chooses parts', async () => {
  for (const disable of ['autoAdd', 'autoOn']) {
    const plan = planOf([...Array.from({ length: 13 }, (_, i) => 'skill:s' + i), 'mcp:x', 'hook:hooks']);
    const w = world({ plan });
    let calls = 0;
    await autoStore({
      ...w.deps,
      turnOn: () => calls < 2,
      ask: async () => {
        if (++calls === 1) return '{"id":"gstack","why":"Useful"}';
        if (disable === 'autoAdd') w.off();
        return '{"parts":["skill:s1","mcp:x","hook:hooks"]}';
      },
    });
    expect(w.added).toEqual(disable === 'autoAdd' ? [] : [{ token: 't1', only: ['skill:s1', 'mcp:x'], on: [] }]);
  }
});

it('ignores unsafe plans and items removed while the model was choosing', async () => {
  for (const plan of [
    { ...MIXED, scan: { ok: false, findings: [] } },
    { ...MIXED, signature: 'untrusted' as const },
    MIXED,
  ]) {
    const w = world({ plan });
    await autoStore({
      ...w.deps,
      ask: async () => {
        if (plan === MIXED) w.deps.store.declined().push('gstack');
        return '{"id":"gstack","why":"Useful"}';
      },
    });
    expect(w.added).toEqual([]);
  }
});
