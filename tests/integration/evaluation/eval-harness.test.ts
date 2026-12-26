/** EV-001: eval scenarios run in a temp folder and are graded; pass/fail is reported and saved. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import {
  getEvalRun,
  listEvalRuns,
  loadScenarios,
  parseScenario,
  runEval,
  type Scenario,
} from '../../../src/evaluation/eval-harness.js';
import { loadConfig, type UasConfig } from '../../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(responses: ChatResponse[], seen: ChatRequest[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'uas-eval-'));
  roots.push(root);
  const config: UasConfig = {
    ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }),
    homeDir: join(root, 'home'),
  };
  const runtime = createRuntime({
    provider: mockProvider({ responses, onCall: (r) => seen.push(r) }),
    cwd: root,
    config,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
  });
  runtimes.push(runtime);
  return { root, runtime, config };
}

/** The model writes answer.txt, then says it is done. */
const writesAnswer = (): ChatResponse[] => [
  toolCallResponse('t1', 'write', { path: 'answer.txt', content: '42\n' }),
  textResponse('Done. The answer is 42.'),
];

const scenario = (graders: Scenario['graders'], extra: Partial<Scenario> = {}): Scenario => ({
  id: 'answer',
  task: 'Write the answer to answer.txt.',
  files: { 'question.txt': 'What is 6 * 7?' },
  graders,
  ...extra,
});

describe('scenario files (EV-001)', () => {
  it('accepts the four graders and refuses bad files', () => {
    const ok = parseScenario('s', {
      task: 'do it',
      files: { 'src/a.js': 'x' },
      graders: [
        { type: 'exact', expect: '42' },
        { type: 'regex', pattern: '\\b42\\b' },
        { type: 'command', run: 'test -f a.js' },
        { type: 'judge', rubric: 'Is it right?', model: 'judge-m' },
      ],
    });
    expect(ok.graders).toHaveLength(4);
    expect(() => parseScenario('s', { task: 'x', graders: [] })).toThrow(/grader/);
    expect(() => parseScenario('s', { task: 'x', graders: [{ type: 'magic' }] })).toThrow();
    expect(() => parseScenario('s', { task: 'x', graders: [{ type: 'regex', pattern: '(' }] })).toThrow(/regex/);
    for (const path of ['../out.txt', '/etc/passwd', 'a/../../b'])
      expect(() =>
        parseScenario('s', { task: 'x', files: { [path]: 'x' }, graders: [{ type: 'exact', expect: 'y' }] })
      ).toThrow(/inside/);
  });

  it('loads scenarios from evals/, by name or all', () => {
    const { root } = setup([]);
    mkdirSync(join(root, 'evals'));
    writeFileSync(
      join(root, 'evals', 'b.json'),
      JSON.stringify({ task: 'b', graders: [{ type: 'exact', expect: 'b' }] })
    );
    writeFileSync(
      join(root, 'evals', 'a.json'),
      JSON.stringify({ task: 'a', graders: [{ type: 'exact', expect: 'a' }] })
    );
    writeFileSync(join(root, 'evals', 'notes.md'), 'not a scenario');
    expect(loadScenarios(join(root, 'evals')).map((s) => s.id)).toEqual(['a', 'b']);
    expect(loadScenarios(join(root, 'evals'), ['b']).map((s) => s.id)).toEqual(['b']);
    expect(() => loadScenarios(join(root, 'evals'), ['gone'])).toThrow(/gone/);
    writeFileSync(join(root, 'evals', 'bad.json'), '{ nope');
    expect(() => loadScenarios(join(root, 'evals'))).toThrow(/bad\.json/);
  });
});

describe('runEval (EV-001)', () => {
  it('runs the task in a temp copy of the files, grades it, and saves the run', async () => {
    // A temp folder of its own: other test files make eval copies at the same time.
    const own = mkdtempSync(join(tmpdir(), 'uas-eval-'));
    roots.push(own);
    vi.stubEnv('TMPDIR', own);
    const { root, runtime } = setup(writesAnswer());
    const before = new Set(readdirSync(tmpdir()));
    const run = await runEval(
      runtime,
      [
        scenario([
          { type: 'exact', expect: 'Done. The answer is 42.' },
          { type: 'regex', pattern: 'answer is \\d+' },
          { type: 'command', run: 'grep -q 42 answer.txt && test -f question.txt' },
        ]),
      ],
      { model: 'mock-model' }
    );
    expect(run.status).toBe('done');
    expect(run.passed).toBe(1);
    expect(run.total).toBe(1);
    const [result] = run.results;
    expect(result!.passed).toBe(true);
    expect(result!.grades.map((g) => [g.grader, g.passed])).toEqual([
      ['exact', true],
      ['regex', true],
      ['command', true],
    ]);
    expect(result!.inputTokens).toBe(20);
    expect(result!.outputTokens).toBe(10);
    // The agent wrote into the temp copy, not the project, and the copy is gone.
    expect(existsSync(join(root, 'answer.txt'))).toBe(false);
    expect([...readdirSync(tmpdir())].filter((d) => !before.has(d) && d.startsWith('uas-eval-run-'))).toEqual([]);
    expect(getEvalRun(runtime.storage, run.id)).toEqual(run);
    expect(listEvalRuns(runtime.storage).map((r) => r.id)).toEqual([run.id]);
  });

  it('reports what failed', async () => {
    const { runtime } = setup(writesAnswer());
    const run = await runEval(
      runtime,
      [
        scenario([
          { type: 'exact', expect: '42' },
          { type: 'regex', pattern: '^nope$' },
          { type: 'command', run: 'grep -q 43 answer.txt' },
        ]),
      ],
      { model: 'mock-model' }
    );
    expect(run.passed).toBe(0);
    const grades = run.results[0]!.grades;
    expect(grades.every((g) => !g.passed)).toBe(true);
    expect(grades[0]!.detail).toMatch(/does not equal/);
    expect(grades[2]!.detail).toMatch(/exit code 1/);
  });

  it('a run that stops with an error fails, and the next scenario still runs', async () => {
    const { runtime } = setup([textResponse('second')]);
    // The first scenario gets the only answer; the second gets none: the mock throws.
    const run = await runEval(
      runtime,
      [
        scenario([{ type: 'exact', expect: 'second' }], { id: 'one' }),
        scenario([{ type: 'exact', expect: 'x' }], { id: 'two' }),
      ],
      { model: 'mock-model' }
    );
    expect(run.results.map((r) => [r.scenario, r.passed])).toEqual([
      ['one', true],
      ['two', false],
    ]);
    expect(run.results[1]!.error).toMatch(/no response queued/);
  });

  it('a judge never grades its own model', async () => {
    const seen: ChatRequest[] = [];
    const { runtime } = setup([textResponse('42'), textResponse('Good answer.\nPASS')], seen);
    const judged = scenario([{ type: 'judge', rubric: 'The answer is 42.' }]);
    await expect(runEval(runtime, [judged], { model: 'm1', judge: 'm1' })).rejects.toThrow(/different model/);
    await expect(
      runEval(runtime, [scenario([{ type: 'judge', rubric: 'r', model: 'm1' }])], { model: 'm1' })
    ).rejects.toThrow(/different model/);
    expect(seen).toHaveLength(0);
    const run = await runEval(runtime, [judged], { model: 'm1', judge: 'judge-m' });
    expect(run.results[0]!.grades[0]).toMatchObject({ grader: 'judge', passed: true });
    expect(seen.map((r) => r.model)).toEqual(['m1', 'judge-m']);
    expect(JSON.stringify(seen[1]!.messages)).toContain('The answer is 42.');
    // A thinking model needs room: with 400 its answer was cut, and a cut answer counts as FAIL.
    expect(seen[1]!.maxTokens).toBeGreaterThanOrEqual(4000);
  });

  it('a judge grade fails without a judge model', async () => {
    const { runtime } = setup([textResponse('42')]);
    const run = await runEval(runtime, [scenario([{ type: 'judge', rubric: 'r' }])], { model: 'm1' });
    expect(run.results[0]!.grades[0]).toMatchObject({ passed: false, detail: expect.stringMatching(/--judge/) });
  });
});

describe('the shipped scenarios (evals/)', () => {
  it('all parse, and fix-sum passes when the bug is fixed: real node --test in the sandbox', async () => {
    const shipped = loadScenarios(join(process.cwd(), 'evals'));
    expect(shipped.map((s) => s.id)).toContain('fix-sum');
    const fixSum = shipped.find((s) => s.id === 'fix-sum')!;
    const fixed = fixSum.files!['sum.js']!.replace('let i = 1', 'let i = 0');
    const { runtime } = setup([
      toolCallResponse('t1', 'write', { path: 'sum.js', content: fixed }),
      textResponse('Fixed: the loop skipped the first number.'),
    ]);
    const run = await runEval(runtime, [fixSum], { model: 'mock-model' });
    expect(run.results[0]!.grades).toEqual([
      expect.objectContaining({ grader: 'command', passed: true }),
      expect.objectContaining({ grader: 'regex', passed: true }),
    ]);
  });

  it('fix-sum fails while the bug is there', async () => {
    const fixSum = loadScenarios(join(process.cwd(), 'evals'), ['fix-sum'])[0]!;
    const { runtime } = setup([textResponse('Fixed: nothing, really.')]);
    const run = await runEval(runtime, [fixSum], { model: 'mock-model' });
    expect(run.results[0]!.grades[0]).toMatchObject({ grader: 'command', passed: false });
  });
});

describe('uas eval', () => {
  function cli(responses: ChatResponse[]) {
    const s = setup(responses);
    mkdirSync(join(s.root, 'evals'));
    writeFileSync(
      join(s.root, 'evals', 'answer.json'),
      JSON.stringify({ task: 'Write 42 to answer.txt.', graders: [{ type: 'command', run: 'grep -q 42 answer.txt' }] })
    );
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      cwd: s.root,
      config: s.config,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      runtime: s.runtime,
    };
    return { ...s, ctx, out, err };
  }

  it('runs scenarios, prints pass or fail, and lists past runs', async () => {
    const s = cli(writesAnswer());
    expect(await createCli().execute('eval', ['run', 'answer', '--model', 'mock-model'], s.ctx)).toBe(0);
    expect(s.out.join('\n')).toMatch(/PASS\s+answer/);
    expect(s.out.join('\n')).toMatch(/1\/1 passed/);
    s.out.length = 0;
    expect(await createCli().execute('eval', ['list'], s.ctx)).toBe(0);
    expect(s.out.join('\n')).toMatch(/mock-model\s+1\/1/);
  });

  it('exits 1 when a scenario fails, and 2 without a model', async () => {
    const s = cli([textResponse('no file')]);
    expect(await createCli().execute('eval', ['run', '--model', 'mock-model'], s.ctx)).toBe(1);
    expect(s.out.join('\n')).toMatch(/FAIL\s+answer/);
    expect(await createCli().execute('eval', ['run'], s.ctx)).toBe(2);
    expect(s.err.join('\n')).toMatch(/--model/);
  });
});
