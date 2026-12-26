/** EV-006: workloads from the project itself. A model redoes a past commit; the project's own tests grade it. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { evalPassRates, loadScenarios, parseScenario, runEval } from '../../../src/evaluation/eval-harness.js';
import { loadConfig, type UasConfig } from '../../../src/infrastructure/config/index.js';
import type { ChatResponse } from '../../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

const BUGGY =
  'export function sum(xs) {\n  let t = 0;\n  for (let i = 1; i < xs.length; i++) t += xs[i];\n  return t;\n}\n';
const FIXED = BUGGY.replace('let i = 1', 'let i = 0');
const TEST =
  "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.js';\n" +
  "test('sum', () => assert.equal(sum([1, 2, 3]), 6));\n";

/** A project with two commits: the bug, then its fix with a test. Its packages are not in git. */
function setup(responses: ChatResponse[]) {
  const root = mkdtempSync(join(tmpdir(), 'uas-work-'));
  roots.push(root);
  git(root, 'init', '-q');
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(root, 'sum.js'), BUGGY);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'first');
  const first = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'sum.js'), FIXED);
  writeFileSync(join(root, 'sum.test.js'), TEST);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'fix: sum starts at the first item', '-m', 'The loop skipped index 0.');
  const fix = git(root, 'rev-parse', 'HEAD');
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'dep', 'package.json'), '{ "name": "dep", "main": "index.js" }\n');
  writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  const config: UasConfig = {
    ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }),
    homeDir: join(root, 'home'),
  };
  const runtime = createRuntime({
    provider: mockProvider({ responses }),
    cwd: root,
    config,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
  });
  runtimes.push(runtime);
  return { root, runtime, config, first, fix };
}

const redo = (commit: string) =>
  parseScenario('redo', {
    task: 'Make the tests pass.',
    commit,
    graders: [
      { type: 'command', run: 'node --test sum.test.js' },
      // The project's own packages are there, as in the project.
      { type: 'command', run: 'node -e "require(\'dep\')"' },
      // A tool can keep its cache in node_modules (vitest writes node_modules/.vite-temp).
      { type: 'command', run: "node -e \"require('fs').mkdirSync('node_modules/.cache-test')\"" },
      // A test setup can make temp folders (the system one is outside the sandbox).
      { type: 'command', run: "node -e \"require('fs').mkdtempSync(require('os').tmpdir() + '/x-')\"" },
    ],
  });

describe('workloads from the project (EV-006)', () => {
  it('starts from the commit before, with that commit tests and the project packages', async () => {
    const { root, runtime, fix } = setup([
      // The first run fixes the code; the second changes nothing.
      toolCallResponse('t1', 'write', { path: 'sum.js', content: FIXED }),
      textResponse('Fixed.'),
      textResponse('I changed nothing.'),
    ]);
    const fixed = await runEval(runtime, [redo(fix)], { model: 'm' });
    expect(fixed.results[0]).toMatchObject({ passed: true });
    const untouched = await runEval(runtime, [redo(fix)], { model: 'm' });
    expect(untouched.results[0]?.passed).toBe(false);
    expect(untouched.results[0]?.grades.map((g) => g.passed)).toEqual([false, true, true, true]);
    // The project is as it was: the fix stays, and its packages too (the link was removed, not followed).
    expect(readFileSync(join(root, 'sum.js'), 'utf8')).toBe(FIXED);
    expect(existsSync(join(root, 'node_modules', 'dep', 'index.js'))).toBe(true);
    expect(existsSync(join(root, 'node_modules', '.cache-test'))).toBe(false);
    expect(git(root, 'status', '--porcelain')).toBe('?? .uas/'); // only the run traces
  });

  it('refuses a commit that is not a hash, not in the project, or has no parent', async () => {
    expect(() =>
      parseScenario('x', { task: 't', commit: '--upload-pack=evil', graders: [{ type: 'regex', pattern: 'x' }] })
    ).toThrow(/commit/);
    const { runtime, first } = setup([]);
    const run = await runEval(runtime, [redo('0123456789abcdef0123'), redo(first)], { model: 'm' });
    expect(run.results.map((r) => r.passed)).toEqual([false, false]);
    expect(run.results[0]?.error).toMatch(/not a commit in this project/);
    expect(run.results[1]?.error).toMatch(/has no parent/);
  });

  it('uas eval from-commit writes the scenario from the commit message', async () => {
    const { root, runtime, config, fix } = setup([]);
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l), runtime };
    const cli = createCli();
    expect(await cli.execute('eval', ['from-commit', 'HEAD'], ctx)).toBe(2);
    expect(err.at(-1)).toContain('--test');
    expect(await cli.execute('eval', ['from-commit', 'nope'], ctx)).toBe(2);
    expect(await cli.execute('eval', ['from-commit', 'HEAD', '--test', 'node --test sum.test.js'], ctx)).toBe(0);
    const id = `commit-${fix.slice(0, 7)}`;
    expect(out.at(-1)).toContain(`uas eval bench <model,model> ${id}`);
    const [scenario] = loadScenarios(join(root, 'evals'), [id]);
    expect(scenario).toMatchObject({ commit: fix, graders: [{ type: 'command', run: 'node --test sum.test.js' }] });
    expect(scenario?.task).toContain('fix: sum starts at the first item');
    expect(scenario?.task).toContain('The loop skipped index 0.');
    // With a test script, `npm test` is the default.
    writeFileSync(join(root, 'package.json'), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
    expect(await cli.execute('eval', ['from-commit', fix.slice(0, 7), '--name', 'sum-fix'], ctx)).toBe(0);
    expect(loadScenarios(join(root, 'evals'), ['sum-fix'])[0]?.graders).toEqual([{ type: 'command', run: 'npm test' }]);
  });
});

describe('pass rates for the model picker (EV-006)', () => {
  it('takes the newest result per model and scenario', () => {
    const storage = createStorage({ backend: 'memory' });
    const result = (scenario: string, passed: boolean) => ({
      scenario,
      passed,
      grades: [],
      ms: 1,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    const run = (id: string, model: string, results: ReturnType<typeof result>[]) =>
      storage.set(`eval/runs/${id}`, { id, model, startedAt: '', status: 'done', passed: 0, total: 0, results });
    run('a1', 'm', [result('x', true), result('y', true)]);
    run('a2', 'm', [result('x', false)]);
    run('a3', 'n', [result('x', true)]);
    expect(evalPassRates(storage)).toEqual({ m: { passed: 1, total: 2 }, n: { passed: 1, total: 1 } });
  });
});
