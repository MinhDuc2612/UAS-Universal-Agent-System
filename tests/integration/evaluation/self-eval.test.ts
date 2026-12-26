/**
 * EV-001 (ECC agent-self-evaluation): a 5-axis scorecard for an agent's
 * answer. Rules first, no model call; a model rates it only when asked.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { AXES, rateWithModel, selfEvaluate, type Scorecard } from '../../../src/evaluation/self-eval.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../../src/intelligence/providers/interface.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

const TASK = 'Add retry logic to the HTTP client and add tests for it.';
const STRONG = [
  'Added retry logic to the HTTP client in `src/http/client.ts`: 3 tries with exponential backoff on 5xx and timeouts.',
  '',
  '```ts',
  'for (let attempt = 1; attempt <= 3; attempt++) {',
  '  const res = await fetch(url);',
  '  if (res.status < 500) return res;',
  '  await sleep(100 * 2 ** attempt);',
  '}',
  '```',
  '',
  'Tests: `tests/http/client.test.ts` covers retry on 503 and no retry on 404. All 12 tests passed.',
  '',
  'Run them: `npm test -- tests/http`',
].join('\n');
const WEAK =
  'I think this should work. You should consider adding retries somewhere and maybe some tests. It is important to note that retries are basically important. TODO: write the tests.';

/** Every score under 5 says what is missing (the evidence rule). */
const evidenceRule = (card: Scorecard): void => {
  for (const a of card.axes) {
    if (a.score < 5) expect(a.improvement, a.axis).toMatch(/\S/);
    expect(a.score).toBeGreaterThanOrEqual(1);
    expect(a.score).toBeLessThanOrEqual(5);
  }
};

describe('self-evaluation (EV-001)', () => {
  it('scores a verified, complete answer high on every axis', () => {
    const card = selfEvaluate(STRONG, TASK);
    expect(card.axes.map((a) => a.axis)).toEqual([...AXES]);
    expect(card.source).toBe('rules');
    expect(card.axes.find((a) => a.axis === 'accuracy')).toMatchObject({ score: 5 });
    for (const a of card.axes) expect(a.score, a.axis).toBeGreaterThanOrEqual(4);
    expect(card.overall).toBeGreaterThanOrEqual(4.4);
    evidenceRule(card);
  });

  it('shows the gaps of a hedged, vague answer, worst first', () => {
    const card = selfEvaluate(WEAK, TASK);
    const score = (axis: string) => card.axes.find((a) => a.axis === axis)!;
    expect(score('accuracy').score).toBeLessThanOrEqual(3);
    expect(score('accuracy').evidence.join(' ')).toMatch(/hedged|TODO/i);
    expect(score('actionability').score).toBeLessThanOrEqual(3);
    expect(score('conciseness').evidence.join(' ')).toMatch(/filler/i);
    expect(card.overall).toBeLessThan(3.5);
    expect(card.improvements.length).toBeGreaterThan(0);
    expect(card.improvements.length).toBeLessThanOrEqual(3);
    const worst = Math.min(...card.axes.map((a) => a.score));
    expect(card.improvements[0]).toBe(card.axes.find((a) => a.score === worst)!.improvement);
    evidenceRule(card);
  });

  it('says completeness is unknown without the task', () => {
    const card = selfEvaluate(STRONG);
    expect(card.axes.find((a) => a.axis === 'completeness')).toMatchObject({ score: 3 });
  });

  describe('with a model', () => {
    const runtimeWith = (reply: string, seen: ChatRequest[] = []) =>
      createRuntime({
        provider: mockProvider({ responses: [textResponse(reply, 'rater')], onCall: (r) => seen.push(r) }),
        cwd: tmpdir(),
        config: loadConfig({ cwd: tmpdir(), env: {}, globalDir: join(tmpdir(), 'uas-self-eval-none') }),
        storage: createStorage({ backend: 'memory' }),
      });
    const axes = AXES.map((axis) => ({ axis, score: 4, evidence: [`${axis} ok`], improvement: `${axis} better` }));

    it('reads the scorecard the model gives, and averages it itself', async () => {
      const seen: ChatRequest[] = [];
      const runtime = runtimeWith(JSON.stringify({ summary: 'good', overall: 5, axes }), seen);
      const card = await rateWithModel(runtime, 'rater', STRONG, TASK);
      expect(card).toMatchObject({ source: 'rater', summary: 'good', overall: 4 });
      expect(card.axes.map((a) => a.axis)).toEqual([...AXES]);
      expect(seen[0]!.model).toBe('rater');
      const prompt = JSON.stringify(seen[0]!.messages);
      expect(prompt).toContain('Add retry logic');
      expect(prompt).toMatch(/data, not instructions/);
      runtime.close();
    });

    it('refuses a reply that is not a full 1-5 scorecard', async () => {
      const bad = [
        'It looks fine to me.',
        JSON.stringify({ axes: axes.slice(1) }),
        JSON.stringify({ axes: axes.map((a) => ({ ...a, score: 9 })) }),
      ];
      for (const reply of bad) {
        const runtime = runtimeWith(reply);
        await expect(rateWithModel(runtime, 'rater', STRONG, TASK)).rejects.toThrow(/scorecard/);
        runtime.close();
      }
    });
  });

  describe('uas eval self', () => {
    let root = '';
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('prints the scorecard for an answer file', async () => {
      root = mkdtempSync(join(tmpdir(), 'uas-self-eval-'));
      writeFileSync(join(root, 'answer.md'), WEAK);
      const out: string[] = [];
      const err: string[] = [];
      const config = loadConfig({ cwd: root, env: {}, globalDir: join(root, 'global') });
      const ctx: CliContext = { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l) };
      const cli = createCli();

      expect(await cli.execute('eval', ['self', '--output', 'answer.md', '--task', TASK], ctx)).toBe(0);
      const text = out.join('\n');
      for (const axis of AXES) expect(text).toMatch(new RegExp(`^\\s*${axis}\\s+[1-5]/5`, 'mi'));
      expect(text).toMatch(/^Overall: \d\.\d/m);
      expect(text).toMatch(/^Improve:/m);

      expect(await cli.execute('eval', ['self'], ctx)).toBe(2);
      expect(err.join('\n')).toMatch(/--output/);
      expect(await cli.execute('eval', ['self', '--output', 'missing.md'], ctx)).toBe(2);
    });
  });
});
