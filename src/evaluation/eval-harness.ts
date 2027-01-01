/**
 * UAS — Eval harness (EV-001).
 *
 * A scenario (`evals/<id>.json`) is a task, the files it starts from, and
 * graders. Each scenario runs the real agent loop (`runtime.runTask`: policy,
 * budget, per-task spending cap, trace) in a new temp folder with a copy of the
 * files; then every grader checks the result. A scenario passes when all its
 * graders pass. Runs are saved in the runtime's storage (`eval/runs/<id>`).
 */
import { SHORT_ANSWER_TOKENS } from '../intelligence/providers/capabilities.js';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import { z } from 'zod';
import { CHECK_MS } from '../control/chat/checks.js';
import type { UasRuntime } from '../runtime/factory.js';
import type { StorageBackend } from '../runtime/storage/index.js';
import { DockerSandbox, HostShell, Sandbox, SeatbeltSandbox, type SandboxBackend } from '../security/sandbox.js';

const isRegex = (s: string): boolean => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
};
const inside = (p: string): boolean => {
  const n = normalize(p);
  return p !== '' && !isAbsolute(p) && n !== '.' && !n.split(/[\\/]/).includes('..');
};

const GraderSchema = z.discriminatedUnion('type', [
  /** The final answer, trimmed, equals `expect`. */
  z.object({ type: z.literal('exact'), expect: z.string() }),
  /** The final answer matches `pattern` (case-insensitive, like `uas models bench`). */
  z.object({ type: z.literal('regex'), pattern: z.string().refine(isRegex, 'pattern is not a valid regex') }),
  /** `run` exits 0 in the scenario's folder after the agent is done (e.g. the project's tests). */
  z.object({
    type: z.literal('command'),
    run: z.string().min(1),
    timeoutMs: z.number().int().positive().max(CHECK_MS).optional(),
    /** A Docker image to run it in, used only when Docker is present. */
    image: z.string().min(1).optional(),
  }),
  /** Another model grades the answer against `rubric`. Never the model under test. */
  z.object({ type: z.literal('judge'), rubric: z.string().min(1), model: z.string().min(1).optional() }),
]);

const ScenarioFileSchema = z
  .object({
    description: z.string().optional(),
    task: z.string().min(1),
    /** EV-006: start from the project at the commit before this one, with this commit's tests. */
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/i, 'commit must be a commit hash')
      .optional(),
    /** Starting files: path inside the scenario folder → text. Written after `commit`. */
    files: z.record(z.string(), z.string()).optional(),
    graders: z.array(GraderSchema).min(1, 'give at least one grader'),
    maxIterations: z.number().int().positive().optional(),
  })
  .superRefine((s, ctx) => {
    for (const path of Object.keys(s.files ?? {}))
      if (!inside(path))
        ctx.addIssue({ code: 'custom', path: ['files', path], message: 'must stay inside the folder' });
  });

export type Grader = z.infer<typeof GraderSchema>;
export type Scenario = z.infer<typeof ScenarioFileSchema> & { readonly id: string };

export interface Grade {
  readonly grader: Grader['type'];
  readonly passed: boolean;
  readonly detail: string;
}

export interface ScenarioResult {
  readonly scenario: string;
  readonly passed: boolean;
  readonly grades: readonly Grade[];
  /** Time the agent took, in ms. */
  readonly ms: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** USD the scenario spent, judge included. */
  readonly costUsd: number;
  /** Why the agent run stopped, when it did not finish. */
  readonly error?: string;
}

export interface EvalRun {
  readonly id: string;
  readonly model: string;
  readonly judge?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  // ponytail: a run whose process died stays "running"; mark it stale by age if that confuses anyone.
  readonly status: 'running' | 'done';
  readonly passed: number;
  readonly total: number;
  readonly results: readonly ScenarioResult[];
}

export interface EvalOptions {
  /** The model under test. */
  readonly model: string;
  /** Judge model for `judge` graders that name none. */
  readonly judge?: string | undefined;
  /** Run id; new by default. */
  readonly id?: string | undefined;
  /** EV-003: run every scenario as this saved agent (its prompt applies). */
  readonly agent?: string | undefined;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Check one scenario file. Throws with every problem. */
export function parseScenario(id: string, raw: unknown): Scenario {
  const parsed = ScenarioFileSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'scenario'}: ${i.message}`);
    throw new Error(`${id}: ${problems.join('; ')}`);
  }
  return { ...parsed.data, id };
}

/** The scenarios in `dir` (`<id>.json`): the named ones, in that order, or all by name. */
export function loadScenarios(dir: string, names: readonly string[] = []): Scenario[] {
  let ids: string[];
  try {
    ids = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  } catch {
    throw new Error(`No scenarios: ${dir} does not exist. Add evals/<name>.json.`);
  }
  for (const name of names) if (!ids.includes(name)) throw new Error(`No scenario "${name}" in ${dir}`);
  return (names.length > 0 ? names : ids).map((id) => {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8'));
    } catch (err) {
      throw new Error(`${id}.json: ${message(err)}`);
    }
    return parseScenario(id, raw);
  });
}

/** Throws when a judge would grade the model under test: a model must not grade its own work. */
export function checkJudges(scenarios: readonly Scenario[], model: string, judge?: string): void {
  for (const s of scenarios)
    for (const g of s.graders)
      if (g.type === 'judge' && (g.model ?? judge) === model)
        throw new Error(
          `${s.id}: the judge must be a different model from ${model}. A model must not grade its own work.`
        );
}

const RUNS = 'eval/runs/';
/** A new run id; ids sort by time. */
export const newEvalId = (): string => `${Date.now().toString(36).padStart(9, '0')}-${randomBytes(3).toString('hex')}`;
export const getEvalRun = (storage: StorageBackend, id: string): EvalRun | undefined => storage.get<EvalRun>(RUNS + id);
/**
 * EV-006: each model's pass rate over the saved eval runs, for the model
 * picker. The newest graded result per scenario counts; a run that broke
 * was not graded, so it does not count.
 */
export function evalPassRates(storage: StorageBackend): Record<string, { passed: number; total: number }> {
  const seen = new Set<string>();
  const rates: Record<string, { passed: number; total: number }> = {};
  for (const run of listEvalRuns(storage))
    for (const r of run.results) {
      const key = `${run.model}\0${r.scenario}`;
      if (r.error !== undefined || seen.has(key)) continue;
      seen.add(key);
      const rate = (rates[run.model] ??= { passed: 0, total: 0 });
      rate.total++;
      if (r.passed) rate.passed++;
    }
  return rates;
}

/** Saved runs, newest first. */
export const listEvalRuns = (storage: StorageBackend): EvalRun[] =>
  storage
    .keys(RUNS)
    .reverse()
    .flatMap((k) => storage.get<EvalRun>(k) ?? []);

/** Run every scenario on `options.model`, grade it, and save the run as it goes. */
export async function runEval(
  runtime: UasRuntime,
  scenarios: readonly Scenario[],
  options: EvalOptions
): Promise<EvalRun> {
  checkJudges(scenarios, options.model, options.judge);
  let run: EvalRun = {
    id: options.id ?? newEvalId(),
    model: options.model,
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    startedAt: new Date().toISOString(),
    status: 'running',
    passed: 0,
    total: scenarios.length,
    results: [],
  };
  runtime.storage.set(RUNS + run.id, run);
  for (const scenario of scenarios) {
    const result = await runScenario(runtime, scenario, options);
    run = { ...run, results: [...run.results, result], passed: run.passed + (result.passed ? 1 : 0) };
    runtime.storage.set(RUNS + run.id, run);
  }
  run = { ...run, status: 'done', finishedAt: new Date().toISOString() };
  runtime.storage.set(RUNS + run.id, run);
  return run;
}

async function runScenario(runtime: UasRuntime, s: Scenario, options: EvalOptions): Promise<ScenarioResult> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'uas-eval-run-')));
  const spentBefore = runtime.usage().used.costUsd;
  const start = performance.now();
  let ms = 0;
  let usage = { inputTokens: 0, outputTokens: 0 };
  const done = (passed: boolean, grades: Grade[], error?: string): ScenarioResult => ({
    scenario: s.id,
    passed,
    grades,
    ms,
    ...usage,
    costUsd: runtime.usage().used.costUsd - spentBefore,
    ...(error !== undefined ? { error } : {}),
  });
  try {
    const reads = s.commit !== undefined ? fromCommit(runtime.cwd, s.commit, folder) : [];
    for (const [path, text] of Object.entries(s.files ?? {})) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    const r = await runtime.runTask({
      task: s.task,
      model: options.model,
      folder,
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(s.maxIterations !== undefined ? { maxIterations: s.maxIterations } : {}),
    });
    ms = performance.now() - start;
    usage = { inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens };
    if (!r.ok) return done(false, [], r.error ?? `stopped: ${r.stopReason}`);
    const grades: Grade[] = [];
    for (const g of s.graders)
      grades.push(await grade(runtime, g, s.task, r.finalText, { folder, reads }, options.judge));
    return done(
      grades.every((g) => g.passed),
      grades
    );
  } catch (err) {
    ms ||= performance.now() - start;
    return done(false, [], message(err));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A path that holds tests, in the common layouts (`tests/`, `x.test.ts`, `x_test.go`, `test_x.py`). */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/;

/**
 * EV-006: a past commit as a workload. The folder gets the project as it was
 * before the commit, plus the tests that the commit added or changed, so the
 * model must redo the change to make them pass. Returns the folders the
 * graders may read (the project's packages).
 */
function fromCommit(project: string, commit: string, folder: string): string[] {
  const git = (args: string[]) => spawnSync('git', ['-C', project, ...args], { maxBuffer: 2 ** 30, windowsHide: true });
  if (git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]).status !== 0)
    throw new Error(`${commit} is not a commit in this project`);
  const before = git(['archive', '--format=tar', `${commit}^`]);
  if (before.status !== 0) throw new Error(`${commit} has no parent: there is no "before" to start from`);
  const tar = spawnSync('tar', ['-x', '-C', folder], { input: before.stdout, windowsHide: true });
  if (tar.status !== 0) throw new Error(`could not unpack ${commit}^: ${tar.stderr.toString().trim()}`);
  const changed = git(['diff', '--name-status', '--no-renames', '-z', `${commit}^`, commit])
    .stdout.toString()
    .split('\0');
  for (let i = 0; i + 1 < changed.length; i += 2) {
    const [status, path] = [changed[i]!, changed[i + 1]!];
    if (!TEST_PATH.test(path)) continue;
    const dest = join(folder, path);
    if (status === 'D') rmSync(dest, { force: true });
    else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, git(['show', `${commit}:${path}`]).stdout);
    }
  }
  return linkPackages(project, folder);
}

/**
 * The project's packages, so its tests run as they do in the project. The
 * folder gets a `node_modules` of its own with a link to each package: tools
 * write their caches there (vitest writes `node_modules/.vite-temp`), while
 * the sandbox follows each link and refuses writes into the project.
 */
function linkPackages(project: string, folder: string): string[] {
  const deps = join(project, 'node_modules');
  if (!existsSync(deps)) return [];
  const real = realpathSync(deps);
  const own = join(folder, 'node_modules');
  mkdirSync(own, { recursive: true });
  for (const name of readdirSync(real)) {
    const from = join(real, name);
    if ((name.startsWith('.') && name !== '.bin') || existsSync(join(own, name)) || !statSync(from).isDirectory())
      continue;
    symlinkSync(from, join(own, name), 'junction');
  }
  return [real];
}

const tail = (text: string, n = 500): string => (text.length > n ? `…${text.slice(-n)}` : text).trim();

async function grade(
  runtime: UasRuntime,
  g: Grader,
  task: string,
  answer: string,
  { folder, reads }: { folder: string; reads: readonly string[] },
  judge: string | undefined
): Promise<Grade> {
  const result = (passed: boolean, detail: string): Grade => ({ grader: g.type, passed, detail });
  switch (g.type) {
    case 'exact':
      return answer.trim() === g.expect.trim()
        ? result(true, 'answer matches')
        : result(false, `answer does not equal "${tail(g.expect, 80)}"`);
    case 'regex':
      return new RegExp(g.pattern, 'i').test(answer)
        ? result(true, `answer matches /${g.pattern}/`)
        : result(false, `answer does not match /${g.pattern}/`);
    case 'command': {
      try {
        const backend = commandBackend(g.image, reads);
        // Temp files go inside the folder: the sandbox lets the command write nowhere else.
        const tmp = join(folder, '.uas-tmp');
        mkdirSync(tmp, { recursive: true });
        const r = await new Sandbox({ root: folder, backend }).run(g.run, {
          timeoutMs: g.timeoutMs ?? CHECK_MS,
          env: {
            PATH: [dirname(realpathSync(process.execPath)), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
            TMPDIR: tmp,
            TMP: tmp,
            TEMP: tmp,
          },
        });
        return r.exitCode === 0
          ? result(true, `${g.run}: ok`)
          : result(false, `${g.run}: exit code ${r.exitCode}: ${tail(`${r.stdout}\n${r.stderr}`)}`);
      } catch (err) {
        return result(false, `${g.run}: ${message(err)}`);
      }
    }
    case 'judge': {
      const model = g.model ?? judge;
      if (model === undefined) return result(false, 'no judge model: set "model" on the grader or pass --judge');
      const prompt = [
        'You grade the answer of an AI agent. Be strict.',
        `Task: ${task}`,
        '',
        `Rubric: ${g.rubric}`,
        '',
        'Answer:',
        answer.slice(-8000),
        '',
        'Reply with one short reason, then a last line with PASS or FAIL only.',
      ].join('\n');
      try {
        const res = await runtime.infer({
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens: SHORT_ANSWER_TOKENS,
        });
        const reply = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
        const verdict = [...reply.matchAll(/\b(PASS|FAIL)\b/g)].at(-1)?.[1];
        return result(verdict === 'PASS', `${model}: ${tail(reply, 300)}`);
      } catch (err) {
        return result(false, `${model}: ${message(err)}`);
      }
    }
  }
}

/** Docker only when the grader names an image and Docker runs; else the Mac sandbox; else the plain shell. */
function commandBackend(image: string | undefined, reads: readonly string[] = []): SandboxBackend {
  if (
    image !== undefined &&
    spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 5000, windowsHide: true }).status === 0
  )
    return new DockerSandbox(image);
  // The Node that runs UAS, so a scenario's `node --test` works when Node lives in the home folder.
  const seatbelt = new SeatbeltSandbox([dirname(dirname(realpathSync(process.execPath))), ...reads]);
  return seatbelt.isAvailable() ? seatbelt : new HostShell();
}
