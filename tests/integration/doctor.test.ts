/** Every doctor check that can fail, and every fix (Phase 7g Part 5). */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { EXAMPLES, TOPICS } from '../../src/control/cli/help.js';
import { explain } from '../../src/control/messages/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { countUnmatchedIn, unmatchedErrors } from '../../src/infrastructure/observability/unmatched.js';
import { runDoctorChecks, runDoctorFix } from '../../src/runtime/doctor.js';

let home: string;
let servers: Server[];
const oldPath = process.env.PATH;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'uas-doctor-'));
  servers = [];
});
afterEach(() => {
  process.env.PATH = oldPath;
  vi.unstubAllGlobals();
  for (const s of servers) s.close();
  rmSync(home, { recursive: true, force: true });
});

const config = (saved: object) => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { backend: 'memory' }, ...saved }));
  return loadConfig({ cwd: home, globalDir: home, env: { UAS_HOME_DIR: home } });
};
async function listen(port = 0): Promise<number> {
  const s = createServer((_, res) => res.end('ok'));
  servers.push(s);
  await new Promise<void>((done) => s.listen(port, '127.0.0.1', done));
  return (s.address() as AddressInfo).port;
}
const find = async (saved: object, name: string, mcp = false) =>
  (await runDoctorChecks(config(saved), home, { globalDir: home, mcp })).filter((c) => c.name === name && !c.ok)[0];

/** A program on PATH, written in Node, so the test needs no real one. Windows starts no such script. */
function program(name: string, code: string): void {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!${process.execPath}\n${code}`);
  chmodSync(join(bin, name), 0o755);
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
}
const MCP = `
let text = '';
process.stdin.on('data', (d) => {
  text += d;
  for (let i; (i = text.indexOf('\\n')) >= 0; text = text.slice(i + 1)) {
    const m = JSON.parse(text.slice(0, i));
    if (m.id === undefined) continue;
    const result = m.method === 'tools/list'
      ? { tools: [{ name: 'hi', inputSchema: { type: 'object' } }] }
      : { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});`;

describe('doctor', () => {
  it('says which provider has no key or does not answer', async () => {
    expect(await find({}, 'providers')).toMatchObject({
      key: 'msg.provider',
      action: { route: '/settings/providers' },
    });
    vi.stubEnv('XAI_API_KEY', '');
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const checks = await runDoctorChecks(
      config({ providers: { xai: { enabled: true }, mine: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1' } } }),
      home,
      { globalDir: home }
    );
    expect(checks.filter((c) => !c.ok).map((c) => [c.key, c.values?.name])).toEqual(
      expect.arrayContaining([
        ['msg.keyMissing', 'xAI (Grok)'],
        ['msg.unreachable', 'mine'],
        ['msg.unreachable', 'Store'],
      ])
    );
  });

  it('stays on this computer when only local models are on', async () => {
    const port = await listen();
    const seen: string[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      seen.push(new URL(url).hostname);
      return real(url, init);
    });
    const saved = { providers: { ollama: { enabled: true, baseUrl: `http://127.0.0.1:${port}` } } };
    const checks = await runDoctorChecks(config(saved), home, { globalDir: home });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(new Set(seen)).toEqual(new Set(['127.0.0.1']));
  });

  it('fix: moves keys out of the settings file', async () => {
    const saved = { providers: { xai: { enabled: false, apiKey: 'xai-test' } } };
    expect(await find(saved, 'provider keys')).toMatchObject({ key: 'msg.oldKeys', action: { fix: 'move-keys' } });
    await runDoctorFix('move-keys', config(saved), home, home);
    expect(readFileSync(join(home, 'config.json'), 'utf8')).not.toContain('xai-test');
    expect(readFileSync(join(home, '.env'), 'utf8')).toContain('xai-test');
  });

  it.skipIf(process.platform === 'win32')('fix: starts Ollama', async () => {
    const port = await listen();
    await new Promise((done) => servers.pop()!.close(done)); // free, and nobody answers
    const saved = { providers: { ollama: { enabled: true, baseUrl: `http://127.0.0.1:${port}` } } };
    expect(await find(saved, 'Ollama')).toMatchObject({ key: 'msg.ollamaDown', action: { fix: 'start-ollama' } });
    program(
      'ollama',
      `if (process.argv[2] !== 'serve') process.exit(1);
       require('node:http').createServer((q, r) => r.end('Ollama is running')).listen(${port}, '127.0.0.1');
       setTimeout(() => process.exit(0), 4000);`
    );
    await runDoctorFix('start-ollama', config(saved), home, home);
    expect(await find(saved, 'Ollama')).toBeUndefined();
  });

  it('fix: an Ollama on another computer is never started here', async () => {
    const saved = { providers: { ollama: { enabled: true, baseUrl: 'http://ollama.example.com' } } };
    await expect(runDoctorFix('start-ollama', config(saved), home, home)).rejects.toThrow("Ollama isn't running.");
  });

  it('fix: clears old downloads, but not an open card', async () => {
    for (const d of ['cache', 'staging/old', 'staging/open']) mkdirSync(join(home, d), { recursive: true });
    const before = new Date(Date.now() - 7_200_000);
    utimesSync(join(home, 'staging/old'), before, before);
    await runDoctorFix('clear-cache', config({}), home, home);
    expect(['cache', 'staging/old', 'staging/open'].map((d) => existsSync(join(home, d)))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it.skipIf(process.platform === 'win32')('fix: tries an MCP server again', async () => {
    const saved = { mcp: { servers: { notes: { command: 'uas-test-mcp', enabled: true } } } };
    expect(await find(saved, 'notes')).toBeUndefined(); // only when asked: it starts programs
    expect(await find(saved, 'notes', true)).toMatchObject({ key: 'msg.mcpDown', action: { fix: 'mcp:notes' } });
    await expect(runDoctorFix('mcp:notes', config(saved), home, home)).rejects.toThrow("notes doesn't start.");
    program('uas-test-mcp', MCP);
    await runDoctorFix('mcp:notes', config(saved), home, home);
    expect(await find(saved, 'notes', true)).toBeUndefined();
  });

  it('refuses a fix it does not know', async () => {
    await expect(runDoctorFix('rm -rf', config({}), home, home)).rejects.toMatchObject({ key: 'msg.invalid' });
    await expect(runDoctorFix('mcp:nobody', config({}), home, home)).rejects.toMatchObject({ key: 'msg.invalid' });
  });
});

describe('in the terminal', () => {
  const run = async (name: string, argv: string[], saved: object = {}) => {
    const out: string[] = [];
    const line = (l: string): void => void out.push(l);
    const ctx: CliContext = { cwd: home, config: config(saved), globalDir: home, out: line, err: line };
    return { code: await createCli().execute(name, argv, ctx), text: out.join('\n') };
  };

  it('doctor shows the problems first, then the details', async () => {
    writeFileSync(join(home, 'service.json'), '{}'); // left by a UAS that stopped by itself
    const { code, text } = await run('doctor', []);
    expect(code).toBe(1);
    expect(text).toMatch(/^Problems: 2\n✗ No provider enabled\.\n {2}Choose a provider: uas setup\n/);
    expect(text).toContain("✗ UAS isn't running in the background.\n  Start again: uas doctor --fix");
    expect(text).toContain('Details:\n✓ node version');
  });

  it('counts errors with no plain message, and keeps no text of them', async () => {
    countUnmatchedIn(home);
    class OddError extends Error {
      override name = 'OddError';
      code = 'E_ODD';
    }
    for (let i = 0; i < 2; i++) explain(new OddError('/Users/me/secret-plan.txt'), 'chat');
    explain(Object.assign(new Error('x'), { code: 'free text with spaces' }), 'store');
    explain({ status: 401 }, 'chat'); // has a plain message
    expect(unmatchedErrors(home)).toMatchObject([
      { errorClass: 'OddError', code: 'E_ODD', step: 'chat', count: 2 },
      { errorClass: 'Error', code: '', step: 'store', count: 1 },
    ]);
    expect(readFileSync(join(home, 'logs', 'unmatched-errors.json'), 'utf8')).not.toMatch(/secret-plan|free text/);
    expect((await run('doctor', ['--errors'])).text).toContain('    2  OddError · E_ODD · chat');
  });

  it('help: topics in plain words, and examples first for every command', async () => {
    const all = (await run('help', [])).text;
    const names = [...all.split('Commands')[1]!.matchAll(/^ {2}([a-z-]+) /gm)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(40);
    expect(names.filter((n) => EXAMPLES[n] === undefined)).toEqual([]);
    for (const n of names) expect((await run(n, ['--help'])).text, n).toContain(`Examples:\n  uas ${n}`);
    for (const topic of Object.keys(TOPICS)) {
      const { code, text } = await run('help', [topic]);
      expect(code).toBe(0);
      expect(text, topic).not.toMatch(/ {3}$/m); // every line has its words
      expect(existsSync(join('docs/guides', TOPICS[topic]!.guide)), topic).toBe(true);
    }
    expect((await run('help', ['nope'])).code).toBe(2);
  });
});
