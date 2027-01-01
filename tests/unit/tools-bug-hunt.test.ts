import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, type ToolResult } from '../../src/runtime/tool-executor.js';
import { HostShell, Sandbox, SeatbeltSandbox } from '../../src/security/sandbox.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'uas-tools-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const use = (name: string, input: Record<string, unknown>, sandbox = new Sandbox({ root })): Promise<ToolResult> =>
  BUILTIN_TOOLS.find((t) => t.name === name)!.execute(input, { root, sandbox });

const shells = [
  ['chat', () => new HostShell()] as const,
  ...(process.platform === 'darwin' ? [['sandbox', () => new SeatbeltSandbox()] as const] : []),
];
describe.each(shells)('bash in the %s shell', (_name, backend) => {
  const bash = (input: Record<string, unknown>) => use('bash', input, new Sandbox({ root, backend: backend() }));
  it('says that the time limit stopped it, also when the limit is sent as text', async () => {
    const r = await bash({ command: 'echo start; sleep 20', timeoutMs: '500' });
    expect(r.output).toMatch(/exit 124[\s\S]*start[\s\S]*took longer than 0.5 seconds/);
  });
  it('does not wait for a server that runs in the background, and lets it live', async () => {
    const started = Date.now();
    const r = await bash({ command: '(sleep 2; echo hi; echo alive > late.txt) & echo started' });
    expect(r).toMatchObject({ ok: true, output: expect.stringContaining('started') });
    expect(Date.now() - started).toBeLessThan(1_900);
    await expect.poll(() => readFileSync(join(root, 'late.txt'), 'utf8'), { timeout: 5_000 }).toBe('alive\n');
  });
  it('does not hang on a command that reads the keyboard', async () => {
    expect((await bash({ command: 'cat; echo done' })).output).toContain('done');
  });
  it('keeps the end of a very big output', async () => {
    const r = await bash({ command: 'yes 0123456789 | head -c 11000000; echo; echo LAST' });
    expect(r.ok).toBe(true);
    expect(r.output.trimEnd().endsWith('LAST')).toBe(true);
  });
});

it('works in the folder / too', () => {
  if (process.platform !== 'win32') expect(new Sandbox({ root: '/' }).resolveWithinRoot('/etc/x')).toBe('/etc/x');
});

it('edit does not guess which of several places is meant', async () => {
  writeFileSync(join(root, 'a.txt'), 'x\ny\nx\n');
  expect(await use('edit', { path: 'a.txt', oldText: 'x', newText: 'z' })).toMatchObject({
    ok: false,
    error: expect.stringContaining('2 times'),
  });
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('x\ny\nx\n');
  expect((await use('edit', { path: 'a.txt', oldText: 'x', newText: 'z', replaceAll: true })).ok).toBe(true);
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('z\ny\nz\n');
});

it('reads a part of a file', async () => {
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\nfour');
  const r = await use('read', { path: 'a.txt', offset: 2, limit: 2 });
  expect(r.output).toBe('[lines 2 to 3 of 4]\ntwo\nthree');
  expect((await use('read', { path: 'a.txt', offset: 9 })).ok).toBe(false);
});

it('search takes ./, a full path and braces; grep takes (?i)', async () => {
  writeFileSync(join(root, 'a.txt'), 'Hello');
  writeFileSync(join(root, 'b.md'), 'x');
  expect((await use('search', { pattern: './*.txt' })).output).toBe('a.txt');
  expect((await use('search', { pattern: `${root}/*.txt` })).output).toBe('a.txt');
  expect((await use('search', { pattern: '*.{txt,md}' })).output.split('\n').sort()).toEqual(['a.txt', 'b.md']);
  expect((await use('grep', { pattern: '(?i)hELLO' })).output).toBe('a.txt:1:Hello');
});
