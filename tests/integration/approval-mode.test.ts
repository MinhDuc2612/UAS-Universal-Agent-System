import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { UasConfigSchema, loadConfig, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import { createRuntime, openLocalPolicy, type UasRuntime } from '../../src/runtime/factory.js';
import { APPROVAL_MODES, decideMode, safeOrigin } from '../../src/security/approval-mode.js';
import { mergePolicies, PolicyFileSchema, PolicyEngine } from '../../src/security/policy-engine.js';
import { homeTools, HostShell, NullSandbox, Sandbox, SeatbeltSandbox } from '../../src/security/sandbox.js';
import type { Operation } from '../../src/security/permissions.js';
import { BUILTIN_TOOLS, ToolExecutor, type Tool, type Approver } from '../../src/runtime/tool-executor.js';

// Not the folder of UAS: after a build it has so many files that `rg` asks first.
const root = mkdtempSync(join(tmpdir(), 'uas-approval-'));
const sandbox = new Sandbox({ root });
afterAll(() => rmSync(root, { recursive: true, force: true }));
const policy = new PolicyEngine({ policy: mergePolicies([]) });
const origins = new Set(['https://enabled.test']);
const read: Operation = { kind: 'file', action: 'read', target: 'a' };
const write: Operation = { ...read, action: 'write' };
const command = (target: string): Operation => ({ kind: 'command', action: 'execute', target });
const network = (target: string): Operation => ({ kind: 'network', target });
const columns = [
  read,
  write,
  { ...write, target: '../outside' },
  command('echo hello'),
  network('https://outside.test'),
  { ...write, target: 'package.json' },
];

it.each([
  ['ask', 'allow ask ask ask ask ask'],
  ['auto-edit', 'allow allow ask ask ask ask'],
  ['auto', 'allow allow ask ask ask ask'],
  ['plan', 'allow deny deny deny ask ask'],
  ['full-auto', 'allow allow allow allow allow ask'],
] as const)('covers all six %s decisions', (mode, expected) => {
  expect(columns.map((op) => decideMode(mode, op, policy, sandbox, origins)).join(' ')).toBe(expected);
});

it('uses a positive list and rejects command composition and side effects', () => {
  const decide = (s: string, mode: 'plan' | 'auto') => decideMode(mode, command(s), policy, sandbox, origins);
  for (const s of [
    'ls -la',
    'cat a',
    'grep -n text a',
    'rg foo',
    'find . -name a',
    'git status',
    'git log',
    'git diff',
  ]) {
    expect(decide(s, 'plan')).toBe('allow');
    expect(decide(s, 'auto')).toBe('allow');
  }
  for (const s of [
    'find . -exec whoami {} +',
    'find . -fprint out',
    'git diff --output=file',
    'rg --pre cmd a',
    'cat a > b',
    'ls && echo hi',
    'ls\nwhoami',
    'cat $(id)',
    'ls|sh',
  ]) {
    expect(decide(s, 'plan')).toBe('deny');
    expect(decide(s, 'auto')).toBe('ask');
  }
  for (const s of ['npm test', 'npm run lint', 'pnpm build', 'yarn typecheck']) {
    expect(decide(s, 'auto')).toBe('allow');
    expect(decide(s, 'plan')).toBe('deny');
  }
  expect(decide('npm test && echo hi', 'auto')).toBe('ask');
  expect(decideMode('auto', command('npm test'), policy, sandbox, origins, 'other')).toBe('ask');
});

it('never reads secret files or leaves the project through a shell command without asking', () => {
  for (const s of [
    'cat .env',
    'cat sub/.env.local',
    'cat ./.ssh/id_rsa',
    'cat server.pem',
    'cat .npmrc',
    'cat /etc/passwd',
    'cat ../other/a',
    'ls /',
    'find .. -name a',
    'grep -r x .',
    'grep -R x .',
  ]) {
    expect(decideMode('auto', command(s), policy, sandbox, origins), s).toBe('ask');
    expect(decideMode('plan', command(s), policy, sandbox, origins), s).not.toBe('allow');
  }
  expect(decideMode('auto', command('cat ../a'), policy, sandbox, origins, 'src')).toBe('allow');
  expect(decideMode('auto', command('cat ../../a'), policy, sandbox, origins, 'src')).toBe('ask');
  expect(decideMode('full-auto', { ...read, target: 'x/id_ed25519' }, policy, sandbox, origins)).toBe('ask');
});

it('knows a key file by each name that Windows gives it', () => {
  const decide = (target: string, platform: NodeJS.Platform) =>
    decideMode('full-auto', { ...read, target }, policy, sandbox, origins, undefined, platform);
  for (const s of [
    'sub\\.env',
    'C:\\Users\\me\\.ssh\\config',
    '.env.',
    '.ENV ',
    'id_rsa::$DATA',
    'SERVER.PEM',
    'ID_RSA~1',
  ])
    expect(decide(s, 'win32'), s).toBe('ask');
  for (const s of ['C:\\work\\src\\environment.ts', '..\\a.txt', 'C:/work/a.b.c'])
    expect(decide(s, 'win32'), s).toBe('allow');
  expect(decide('notes~1.txt', 'linux')).toBe('allow');
  expect(decideMode('full-auto', command('cat "sub\\.env"'), policy, sandbox, origins)).toBe('ask');
});

it('asks in full-auto before a command that names a secret file', () => {
  for (const s of [
    'cat .env',
    'cat "sub/.env.local"',
    'head -1 <.env',
    'echo hi;cat ~/.ssh/id_rsa',
    'cp server.pem /tmp',
  ]) {
    expect(decideMode('full-auto', command(s), policy, sandbox, origins), s).toBe('ask');
  }
  for (const s of ['node -p process.env.HOME', 'cat src/environment.ts', 'npm test']) {
    expect(decideMode('full-auto', command(s), policy, sandbox, origins), s).toBe('allow');
  }
  // Plan mode stays closed: no question opens the way to a write.
  expect(decideMode('plan', command('echo x > .env'), policy, sandbox, origins)).toBe('deny');
});

it.runIf(process.platform === 'darwin')(
  'a reading tool never opens a key file that the command does not name',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-keys (1) '));
    roots.push(root);
    mkdirSync(join(root, '.ssh'));
    for (const f of ['.env', '.env.local', '.ssh/id_rsa', 'server.pem', 'a.txt'])
      writeFileSync(join(root, f), 'needle\n');
    const bash = BUILTIN_TOOLS.find((t) => t.name === 'bash')!;
    const run = async (command: string, backend = new SeatbeltSandbox() as SeatbeltSandbox | HostShell) =>
      (
        await bash.execute({ command }, { root, sandbox: new Sandbox({ root, backend }) } as Parameters<
          Tool['execute']
        >[1])
      ).output;
    for (const command of ['cat .e*', 'grep -rh needle .', 'head -5 .[a-z]*', 'cat *', 'find . -type f -exec cat {} +'])
      expect((await run(command)).split('\n').filter((l) => l.endsWith('needle')).length, command).toBe(
        /^cat \.e|^head/.test(command) ? 0 : 1 // only a.txt
      );
    // It cannot be copied to a harmless name either.
    expect(await run('cp .e* copy; cat copy')).not.toContain('needle');
    // The user's own shell (auto and plan mode run `rg` without a question): the same.
    if (existsSync('/opt/homebrew/bin/rg') || existsSync('/usr/local/bin/rg')) {
      const found = await run('rg needle', new HostShell());
      expect(found).toContain('a.txt:needle');
      expect(found).not.toContain('server.pem:needle');
    }
    // The user said yes to a command that names it (decideMode asks), and a program reads its own settings.
    expect(await run('cat .env')).toContain('needle');
    expect(await run('while read l; do echo "$l"; done < .env')).toContain('needle');
  }
);

it('asks before a reading tool that could open a key file, where the system cannot block it', () => {
  const root = mkdtempSync(join(tmpdir(), 'uas-keys-ask-'));
  roots.push(root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/a.ts'), '');
  // No `hidesSecrets`: what every backend is on Linux and Windows.
  const box = new Sandbox({ root });
  const decide = (s: string, mode: 'full-auto' | 'auto') => decideMode(mode, command(s), policy, box, origins);
  const opens = ['cat .e*', 'grep -rh needle .', 'cat src/*', 'tar cf x.tar .', 'find . -type f -exec cat {} +'];
  const more = ['cp -R . /tmp/x', "sh -c 'cat .e*'", 'rg --hidden needle', 'type *', 'findstr /s needle *'];
  for (const s of [...opens, 'rg needle']) expect(decide(s, 'full-auto'), s).toBe('allow'); // no key file here
  // Outside the project nobody looked.
  for (const s of ['cat ~/.a*', 'grep -r needle ..', 'cat /etc/*', 'cat $X/*'])
    expect(decide(s, 'full-auto'), s).toBe('ask');

  writeFileSync(join(root, 'src/.env'), 'needle');
  for (const s of [...opens, ...more]) expect(decide(s, 'full-auto'), s).toBe('ask');
  // `rg` alone skips hidden files, and these open no file that they do not name.
  for (const s of ['rg needle', 'cat src/a.ts', "find . -name '*.ts'", 'ls -R', 'npm run build'])
    expect(decide(s, 'full-auto'), s).toBe('allow');
  expect(decide('rg needle', 'auto')).toBe('allow');
  expect(decide('find . -name a.ts', 'auto')).toBe('allow');
  writeFileSync(join(root, 'src/server.pem'), 'needle');
  expect(decide('rg needle', 'full-auto')).toBe('ask');
  expect(decide('rg needle', 'auto')).toBe('ask');
});

it.runIf(process.platform === 'darwin')(
  "full auto: a temp folder of its own, Apple's tools, and nothing more of the home folder",
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas auto '));
    const home = mkdtempSync(join(tmpdir(), 'uas-home-'));
    roots.push(root, home);
    mkdirSync(join(home, '.nvm'));
    writeFileSync(join(home, '.nvm/nvm.sh'), 'needle');
    writeFileSync(join(home, 'private.txt'), 'needle');
    const box = new Sandbox({ root, backend: new SeatbeltSandbox([], homeTools(home)) });
    const run = async (c: string) => {
      const r = await box.run(c, { env: { HOME: home } });
      return `${r.exitCode} ${r.stdout}`.trim();
    };
    expect(await run('f=$(mktemp) && echo hi > "$f" && cat "$f"')).toBe('0 hi');
    const temp = (await run('d=$(mktemp -d) && touch "$d/x" && echo "$TMPDIR"')).slice(2);
    expect(existsSync(temp)).toBe(false); // deleted after the command
    expect(temp).toContain('uas-sandbox-');
    expect(await run(`touch "${tmpdir()}/uas-probe-out"`)).toMatch(/^1/); // the folder of all apps stays closed
    expect(await run('cat ~/.nvm/nvm.sh && echo changed > ~/.nvm/nvm.sh && cat ~/.nvm/nvm.sh')).toBe('0 needlechanged');
    expect(await run('git config --global user.name Mai && git config --global user.name')).toBe('0 Mai');
    // A link to another file opens nothing.
    await run('rm ~/.gitconfig; ln -s ~/private.txt ~/.gitconfig');
    for (const c of ['cat ~/.gitconfig', 'cat ~/private.txt', 'ls ~', 'touch ~/x', 'touch ~/.zshrc'])
      expect(await run(c), c).toMatch(/^1/);
    await run('rm ~/.gitconfig');
    if (existsSync('/var/select/developer_dir') || existsSync('/Library/Developer/CommandLineTools')) {
      vi.stubEnv('PATH', '/usr/bin:/bin'); // no Homebrew: Apple's own tools
      try {
        expect(await run('git init -q . && git --version')).toMatch(/^0 git version/);
        expect(await run('python3 -c "import tempfile; print(tempfile.mkdtemp())"')).toContain('uas-sandbox-');
      } finally {
        vi.unstubAllEnvs();
      }
    }
  },
  30_000
);

it('grep never opens a file that holds keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'uas-grep-'));
  roots.push(root);
  mkdirSync(join(root, '.ssh'));
  for (const f of ['.env', '.ssh/id_rsa', 'a.txt']) writeFileSync(join(root, f), 'needle');
  const grep = BUILTIN_TOOLS.find((t) => t.name === 'grep')!;
  const ctx = { root, sandbox: new Sandbox({ root }) } as Parameters<Tool['execute']>[1];
  expect((await grep.execute({ pattern: 'needle' }, ctx)).output).toBe('a.txt:1:needle');
  expect((await grep.execute({ pattern: 'needle', path: '.ssh' }, ctx)).output).toBe('No matches.');
  // One file is a path too, but not a way to a secret one.
  expect((await grep.execute({ pattern: 'needle', path: 'a.txt' }, ctx)).output).toBe('a.txt:1:needle');
  expect((await grep.execute({ pattern: 'needle', path: '.env' }, ctx)).output).toBe('No matches.');
});

it('uses enabled origins only and keeps gated actions explicit in all modes', () => {
  expect(decideMode('auto', network('https://enabled.test/a'), policy, sandbox, origins)).toBe('allow');
  for (const url of ['https://enabled.test.evil', 'https://enabled.test@evil.test', 'http://enabled.test', 'bad']) {
    expect(decideMode('auto', network(url), policy, sandbox, origins)).toBe('ask');
  }
  expect(safeOrigin('file:///tmp/x')).toBeUndefined();
  for (const mode of APPROVAL_MODES) {
    for (const op of [
      command('find . -delete'),
      command('git push origin main'),
      command('npm install x'),
      command('rm -rf out'),
      { ...write, target: '.uas/config.json' },
      { ...write, action: 'delete' },
      { kind: 'tool' as const, target: 'mcp__x__send_money' },
      { ...read, target: '.env' },
    ]) {
      expect(decideMode(mode, op, policy, sandbox, origins)).toBe('ask');
    }
  }
});

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(approver?: Approver, path = 'out.txt', isolated = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'uas-mode-'));
  roots.push(cwd);
  const homeDir = join(cwd, 'home');
  const config = UasConfigSchema.parse({ homeDir, storage: { backend: 'memory' }, lowEnd: 'off' });
  let turn = 0;
  const runtime = createRuntime({
    cwd,
    config,
    ...(approver ? { approver } : {}),
    ...(!isolated ? { sandboxBackend: new NullSandbox() } : {}),
    ...(isolated
      ? {
          sandboxBackend: {
            name: 'test',
            isAvailable: () => true,
            async run() {
              throw new Error('unexpected command');
            },
          },
        }
      : {}),
    provider: {
      async chat() {
        const use = ++turn % 2 === 1;
        return {
          model: 'stub',
          stopReason: use ? ('toolCall' as const) : ('end' as const),
          usage: { inputTokens: 1, outputTokens: 1 },
          content: use
            ? [{ type: 'toolCall' as const, id: 'call' + turn, name: 'write', input: { path, content: 'x' } }]
            : [{ type: 'text' as const, text: 'done' }],
        };
      },
    },
  });
  runtimes.push(runtime);
  return runtime;
}

it('validates persisted defaults and intersects org restrictions', () => {
  const r = setup();
  expect(r.config.approvals.defaultMode).toBe('ask');
  expect(UasConfigSchema.safeParse({ approvals: { defaultMode: 'bad' } }).success).toBe(false);
  const globalDir = r.config.homeDir;
  updateGlobalConfig(globalDir, { approvals: { defaultMode: 'plan' } });
  expect(loadConfig({ cwd: r.cwd, globalDir, env: {} }).approvals.defaultMode).toBe('plan');
  const restrict = (name: string, allowedModes: string[]) => ({
    name,
    policy: PolicyFileSchema.parse({ approvals: { allowedModes } }),
  });
  const merged = mergePolicies([restrict('org', ['ask', 'plan']), restrict('project', ['auto', 'plan'])]);
  expect(merged.allowedModes).toEqual(['plan']);
  r.policy.reload(merged);
  return expect(r.runTask({ task: 'write', approvalMode: 'auto' })).rejects.toThrow('mode');
});

it('persists a chat mode, audits automatic actions and preserves legacy execution', async () => {
  const ask = vi.fn(() => false);
  const r = setup(ask);
  const task = 'write';
  const first = await r.runTask({ task, chat: true });
  expect(ask).toHaveBeenCalledOnce();
  expect(existsSync(join(r.cwd, 'out.txt'))).toBe(false);
  expect(r.sessions.getSession(first.sessionId!)?.metadata?.approvalMode).toBe('ask');
  await r.runTask({ task, sessionId: first.sessionId, approvalMode: 'auto-edit' });
  await r.runTask({ task, sessionId: first.sessionId });
  expect(existsSync(join(r.cwd, 'out.txt'))).toBe(true);
  expect(r.audit.query({ action: 'approval.auto' }).map((e) => e.context?.mode)).toEqual(['auto-edit', 'auto-edit']);
  const legacy = setup(ask);
  await legacy.runTask({ task });
  expect(existsSync(join(legacy.cwd, 'out.txt'))).toBe(true);
  expect(ask).toHaveBeenCalledOnce();
});

it('requires real isolation before running and rejects executor overrides', async () => {
  const r = setup();
  const opts = { task: 'write', approvalMode: 'full-auto' as const };
  await expect(r.runTask(opts)).rejects.toThrow('Full auto needs');
  await expect(r.runTask({ ...opts, worktree: true })).rejects.toThrow('Full auto needs');
  await expect(r.runTask({ ...opts, executor: r.executor })).rejects.toThrow('executor');
  expect(r.sessions.listSessions()).toEqual([]);
  const isolated = setup(undefined, 'out.txt', true);
  await isolated.runTask(opts);
  expect(existsSync(join(isolated.cwd, 'out.txt'))).toBe(true);
});

it('checks tool and network policies before auto-allowing remote MCP calls', async () => {
  const r = setup();
  const call = vi.fn(async () => ({ ok: true, output: 'ok' }));
  const tool: Tool = {
    name: 'mcp__docs__look',
    description: 'Lookup',
    parameters: { type: 'object', properties: {} },
    operation: () => ({ kind: 'tool', target: 'mcp__docs__look', action: 'execute' }),
    remoteUrl: 'https://enabled.test/mcp',
    execute: call,
  };
  const executor = new ToolExecutor({
    root: r.cwd,
    sandbox: new Sandbox({ root: r.cwd }),
    tools: [tool],
    permissions: r.policy,
    chat: { mode: 'auto', origins, policy: r.policy, audit: r.audit },
  });
  const rules = (network: 'allow' | 'deny') =>
    mergePolicies([
      {
        name: 'network',
        policy: PolicyFileSchema.parse({
          permissions: [...openLocalPolicy(), { name: 'network', kind: 'network', effect: network }],
        }),
      },
    ]);
  // No rule about the internet: Auto allows a server that the user turned on (spec, "Approval modes").
  expect((await executor.execute(tool.name, {})).ok).toBe(true);
  expect(call).toHaveBeenCalledOnce();
  // A deny rule always wins.
  r.policy.reload(rules('deny'));
  expect((await executor.execute(tool.name, {})).ok).toBe(false);
  expect(call).toHaveBeenCalledOnce();
  r.policy.reload(rules('allow'));
  expect((await executor.execute(tool.name, {})).ok).toBe(true);
});

it('keeps strict and gated prompts, and denies even after a policy reload during approval', async () => {
  const ask = vi.fn(() => true);
  const gated = setup(ask, 'package.json');
  for (const mode of ['plan', 'auto'] as const) await gated.runTask({ task: 'write', approvalMode: mode });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(existsSync(join(gated.cwd, 'package.json'))).toBe(true);
  const deny = mergePolicies([
    {
      name: 'org',
      policy: PolicyFileSchema.parse({
        permissions: [{ name: 'no writes', kind: 'file', effect: 'deny' }],
      }),
    },
  ]);
  const strict: UasRuntime = setup(() => {
    strict.policy.reload(deny);
    return true;
  });
  strict.policy.reload(
    mergePolicies([
      { name: 'strict', policy: PolicyFileSchema.parse({ mode: 'strict', permissions: openLocalPolicy() }) },
    ])
  );
  await strict.runTask({ task: 'write', approvalMode: 'auto-edit' });
  expect(strict.policy.effective.mode).toBe('permissive');
  expect(existsSync(join(strict.cwd, 'out.txt'))).toBe(false);
  gated.policy.reload(deny);
  await gated.runTask({ task: 'write', approvalMode: 'plan' });
  expect(ask).toHaveBeenCalledTimes(2);
});
