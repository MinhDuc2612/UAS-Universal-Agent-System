/** What is different on Windows: paths, text files, other programs. Each test here was a bug once. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attach } from '../../src/control/chat/attachments.js';
import { ownService } from '../../src/control/service.js';
import { shellHookRunner } from '../../src/ecosystem/ecc-hooks.js';
import { fetchRepo } from '../../src/ecosystem/store/source.js';
import { git } from '../../src/engineering/git.js';
import { loadConfig, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import { copyFolderSync } from '../../src/infrastructure/files.js';
import { detectHardware } from '../../src/infrastructure/resource-cost/hardware.js';
import { connectMcp } from '../../src/interop/mcp/servers.js';
import { BUILTIN_TOOLS, type ToolResult } from '../../src/runtime/tool-executor.js';
import { HostShell, Sandbox } from '../../src/security/sandbox.js';

let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-windows-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const use = (name: string, input: Record<string, unknown>): Promise<ToolResult> =>
  BUILTIN_TOOLS.find((t) => t.name === name)!.execute(input, {
    root,
    sandbox: new Sandbox({ root, backend: new HostShell() }),
  });
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('text files that Windows programs made', () => {
  it('grep finds the end of a line in a file with Windows line ends', async () => {
    writeFileSync(join(root, 'a.txt'), 'one\r\ntwo\r\n');
    expect((await use('grep', { pattern: 'one$' })).output).toBe('a.txt:1:one');
  });
  it('reads, finds, attaches and edits a UTF-16 file and keeps it UTF-16', async () => {
    const file = join(root, 'a.txt');
    writeFileSync(file, '\uFEFFchào bố\r\nxin\r\n', 'utf16le');
    expect((await use('read', { path: 'a.txt' })).output).toContain('chào bố');
    expect((await use('grep', { pattern: 'chào' })).output).toContain('a.txt:1:');
    expect(attach(root, ['a.txt']).text).toContain('chào bố');
    expect((await use('edit', { path: 'a.txt', oldText: 'xin', newText: 'cảm ơn' })).ok).toBe(true);
    expect(readFileSync(file, 'utf16le')).toBe('\uFEFFchào bố\r\ncảm ơn\r\n');
  });
  it('starts with a config.json that Notepad or PowerShell saved with a mark at the start', () => {
    writeFileSync(join(root, 'config.json'), '\uFEFF{"logLevel":"debug"}');
    expect(loadConfig({ globalDir: root, cwd: join(root, 'x'), env: {} }).logLevel).toBe('debug');
  });
});

describe.runIf(process.platform === 'win32')('on Windows', () => {
  it('file tools take a path the way Git Bash prints it', async () => {
    writeFileSync(join(root, 'a.txt'), 'hello');
    const pwd = (await use('bash', { command: 'pwd' })).output.split('\n')[2]!;
    expect((await use('read', { path: `${pwd}/a.txt` })).output, pwd).toBe('hello');
    const plain = `/${root[0]!.toLowerCase()}${root.slice(2).replaceAll('\\', '/')}`;
    expect((await use('read', { path: `${plain}/a.txt` })).output, plain).toBe('hello');
  });
  it('search takes a full path with backslashes or a small drive letter', async () => {
    writeFileSync(join(root, 'a.txt'), '');
    expect((await use('search', { pattern: join(root, '*.txt') })).output).toBe('a.txt');
    const small = root[0]!.toLowerCase() + root.slice(1).replaceAll('\\', '/');
    expect((await use('search', { pattern: `${small}/*.txt` })).output).toBe('a.txt');
  });
  it.each([
    ['python', `python -c "print('ch\\u00e0o b\\u1ed1')"`],
    ['powershell', `powershell -NoProfile -Command "[char]0x1ed1 + 'x'"`],
    ['cmd', 'cmd //c "echo bố"'],
    ['node', `node -e "console.log('b\\u1ed1')"`],
    ['bash', 'echo bố; ls'],
  ])('keeps Vietnamese letters in the output of %s', async (_name, command) => {
    writeFileSync(join(root, 'ghi chú của bố.txt'), '');
    const { output } = await use('bash', { command });
    expect(output).toContain('ố');
  });
  it('a hook that takes too long is ended with all it started', async () => {
    const start = Date.now();
    await shellHookRunner('sleep 15; echo late', {
      stdin: '{}',
      timeoutMs: 1000,
      env: { ...process.env } as Record<string, string>,
      cwd: root,
    });
    expect(Date.now() - start).toBeLessThan(8000);
  });
  it('closing an MCP server ends the program behind npx or a script too', async () => {
    const server = join(root, 'server.mjs');
    writeFileSync(
      server,
      `import { writeFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
       writeFileSync(${JSON.stringify(join(root, 'pid'))}, String(process.pid)); setInterval(() => {}, 1000);
       createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
         const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } : { tools: [] };
         console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); });`
    );
    const outer = `require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(server)}], { stdio: 'inherit' })`;
    const mcp = await connectMcp({ name: 's', command: process.execPath, args: ['-e', outer], env: [] }, root);
    expect(mcp).toBeDefined();
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    expect(alive(pid)).toBe(true);
    mcp!.close();
    await expect.poll(() => alive(pid), { timeout: 8000 }).toBe(false);
  });
  it('saves settings while another program (antivirus, search) reads the file', async () => {
    const file = join(root, 'config.json');
    writeFileSync(file, '{}');
    const reader = spawn('powershell', [
      '-NoProfile',
      '-Command',
      `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'ReadWrite'); 'open'; Start-Sleep -Milliseconds 400; $f.Close()`,
    ]);
    await new Promise((r) => reader.stdout.once('data', r));
    updateGlobalConfig(root, { logLevel: 'debug' });
    expect(readFileSync(file, 'utf8')).toContain('debug');
    await new Promise((r) => reader.once('close', r));
  });
  it('starts when the lock of a dead UAS has the number of another program', () => {
    // Fast Startup: Windows counts on over a shutdown, so the age of the lock says nothing.
    const other = spawn('powershell', ['-NoProfile', '-Command', 'Start-Sleep 20']);
    try {
      writeFileSync(join(root, 'service.lock'), String(other.pid));
      ownService(root).close();
    } finally {
      other.kill();
    }
  });
  it('commands work in a folder with a very long path, and a wrong folder does not end UAS', async () => {
    let long = root;
    while (long.length < 300) long = join(long, 'thư mục rất dài');
    mkdirSync(long, { recursive: true });
    writeFileSync(join(long, 'a.txt'), 'hello');
    expect((await use('bash', { command: 'cat a.txt', cwd: long })).output).toContain('hello');
    // Node reports this on the pipes of the child too, and nobody heard it there.
    const wrong = await use('bash', { command: 'pwd', cwd: join(long, 'a.txt') });
    expect(wrong).toMatchObject({ ok: false });
    await expect(git(join(long, 'a.txt'), ['status'])).rejects.toThrow('git status');
    const hook = await shellHookRunner('pwd', { stdin: '', timeoutMs: 5000, env: {}, cwd: join(long, 'a.txt') });
    expect(hook.exitCode).toBe(1);
  });
  it('Stop also ends a program that the shell was just starting', async () => {
    // Each command has its own time, to find it in the list of programs.
    const times = Array.from({ length: 24 }, (_, i) => `98${process.pid}.${100 + i}`);
    const box = new HostShell();
    const run = async (time: string, ms: number): Promise<void> => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), ms);
      await box.run(`sleep ${time}`, { root, signal: stop.signal });
    };
    for (let i = 0; i < times.length; i += 6)
      await Promise.all(times.slice(i, i + 6).map((time, k) => run(time, 10 + ((i + k) % 8) * 25)));
    const left = (): string[] => {
      const all = `Get-CimInstance Win32_Process -Filter "Name='sleep.exe'" | % CommandLine`;
      const list = execFileSync('powershell', ['-NoProfile', '-Command', all], { encoding: 'utf8' });
      return times.filter((time) => list.includes(time));
    };
    await expect.poll(left, { timeout: 12_000, interval: 1000 }).toEqual([]);
  }, 60_000);
  it('copies a folder whose name has Vietnamese letters', () => {
    // `cpSync` wrote the first copy to a wrong place, and the second one ended UAS.
    mkdirSync(join(root, 'a', 'thư mục'), { recursive: true });
    writeFileSync(join(root, 'a', 'thư mục', 'bố.txt'), 'x');
    copyFolderSync(join(root, 'a'), join(root, 'Bố', 'đích'));
    copyFolderSync(join(root, 'Bố'), join(root, 'b'));
    copyFolderSync(join(root, 'Bố'), join(root, 'b')); // over the files that are there now
    expect(readFileSync(join(root, 'b', 'đích', 'thư mục', 'bố.txt'), 'utf8')).toBe('x');
  });
  it('git takes very long paths', async () => {
    const repo = join(root, 'r');
    mkdirSync(repo);
    await git(repo, ['init', '-q']);
    const deep = join(repo, ...Array.from({ length: 8 }, (_, i) => `${i}`.repeat(40)));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'a.txt'), 'x');
    await git(repo, ['add', '-A']);
    expect(await git(repo, ['status', '--porcelain'])).toContain('a.txt');
  });
  it.runIf(process.env.UAS_NET_TESTS)(
    'gets a real repo',
    async () => {
      await fetchRepo('octocat/Hello-World', undefined, join(root, 'x'));
      expect(existsSync(join(root, 'x', 'README'))).toBe(true);
    },
    60_000
  );
  it('says how much the processor works', async () => {
    const busy = spawn(process.execPath, ['-e', 'for(;;);']);
    try {
      await detectHardware();
      await sleep(1500);
      expect((await detectHardware()).cpu.load1).toBeGreaterThan(0.3);
    } finally {
      busy.kill();
    }
  });
  it('Windows programs with switches work', async () => {
    const r = await use('bash', {
      command: 'tasklist /FI "IMAGENAME eq node.exe" /NH; where node; ipconfig /all | head -3',
    });
    expect(r.output).toMatch(/node\.exe/);
  });
});
