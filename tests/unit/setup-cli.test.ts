import { afterEach, expect, it, vi } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { connect } from '../../src/control/cli/client.js';
import { ask } from '../../src/control/cli/prompt.js';

vi.mock('../../src/control/cli/client.js', () => ({ connect: vi.fn() }));
vi.mock('../../src/control/cli/prompt.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/control/cli/prompt.js')>()),
  ask: vi.fn(),
}));
const tty = [process.stdin.isTTY, process.stdout.isTTY] as const;
afterEach(() => {
  [process.stdin.isTTY, process.stdout.isTTY] = tty;
  vi.unstubAllEnvs();
});

const row = { models: [], ready: false, key: true, signIn: false, external: false };

it('setup: counts the steps, asks again after a wrong key, and says what to do next', async () => {
  vi.stubEnv('LC_ALL', 'en');
  process.stdin.isTTY = process.stdout.isTTY = true;
  const keys: string[] = [];
  let saved: unknown;
  vi.mocked(connect).mockResolvedValue((async (path: string, _method?: string, body?: { key: string }) => {
    if (path === 'setup/options')
      return {
        providers: [
          { ...row, id: 'far', name: 'Far' },
          { ...row, id: 'near', name: 'Near', models: ['m1'], ready: true },
        ],
        modes: ['ask'],
      };
    if (path === 'store/catalog') return { packs: [] };
    if (path.endsWith('/key')) return { works: keys.push(body!.key) > 1 };
    if (path.startsWith('setup/models')) return { models: ['big'] };
    saved = body;
    return {};
  }) as never);
  const asked: { label: string; choices: readonly string[] | undefined }[] = [];
  const answers = ['Far', 'bad', 'good', 'big', 0, 0, 0];
  vi.mocked(ask).mockImplementation(async (label, choices) => {
    asked.push({ label, choices });
    const next = answers.shift()!;
    return typeof next === 'number' ? choices![next]! : next;
  });
  const lines: string[] = [];
  const say = (l: string): void => void lines.push(l);
  const ctx = { cwd: '/', config: {}, out: say, err: say } as unknown as CliContext;
  expect(await createCli().execute('setup', [], ctx)).toBe(0);
  expect(asked[0]!.label).toBe('1/4  Choose a provider');
  expect(asked[0]!.choices).toEqual(['Near · Ready', 'Far', 'Skip for now']); // what works now comes first
  expect(keys).toEqual(['bad', 'good']);
  expect(lines.join('\n')).toContain('Sign-in failed.');
  expect(saved).toEqual({ provider: 'far', model: 'big', mode: 'ask' });
  expect(lines.join('\n')).toMatch(/✓ far \/ big · Ask[\s\S]*uas +New chat[\s\S]*uas doctor/);
});

it('help: every command is in one group', async () => {
  const lines: string[] = [];
  const cli = createCli();
  await cli.execute('help', [], { out: (l: string) => void lines.push(l) } as unknown as CliContext);
  const text = lines.join('\n');
  for (const group of ['Every day', 'Models and providers', 'Skills and tools', 'Server and safety', 'Code'])
    expect(text).toContain(`\n${group}\n`);
  expect(text).not.toContain('\nOther\n');
});
