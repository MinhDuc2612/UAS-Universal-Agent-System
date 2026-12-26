import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCli } from '../../../src/control/cli/index.js';
import { ensureService, older, ownService, stopService } from '../../../src/control/service.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { createRuntime, UAS_VERSION, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { ApprovalQueue } from '../../../src/interop/api/approvals.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';
import * as hardware from '../../../src/infrastructure/resource-cost/hardware.js';

vi.mock('node:child_process', async (real) => {
  const all = await real<typeof import('node:child_process')>();
  return { ...all, spawn: vi.fn(all.spawn) };
});

let home: string;
let runtime: UasRuntime;
const secret = 'must-stay-out-of-output';
const headers = { authorization: 'Bearer ' + secret, 'content-type': 'application/json' };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'uas-service-'));
  runtime = createRuntime({
    cwd: home,
    provider: mockProvider({ responses: [textResponse(secret)] }),
    memoryRoot: join(home, 'memory'),
    storage: createStorage({ backend: 'memory' }),
  });
  vi.stubEnv('UAS_API_KEY', secret);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  runtime.close();
  rmSync(home, { recursive: true, force: true });
});

it('rejects conflicting hosts and discovers and stops the authenticated CLI without exposing its key', async () => {
  const cli = createCli();
  const output: string[] = [];
  const out = (s: string) => output.push(s);
  const ctx = {
    globalDir: home,
    cwd: home,
    config: loadConfig({ cwd: home, globalDir: home }),
    runtime,
    out,
    err: out,
  };
  expect(await cli.execute('serve', ['--host', '0.0.0.0'], ctx)).toBe(2);
  const serving = cli.execute('serve', ['--port', '0'], ctx);
  const file = join(home, 'service.json');
  await vi.waitFor(() => expect(existsSync(file)).toBe(true));
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data).toEqual({
      pid: process.pid,
      port: expect.any(Number),
      version: UAS_VERSION,
      startedAt: expect.any(String),
      buildId: expect.any(String),
    });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const { baseUrl, token } = await ensureService(home);
    expect(baseUrl).toBe('http://127.0.0.1:' + data.port);
    expect(token).toBe(secret);
    for (const path of ['health', 'events']) {
      expect((await fetch(baseUrl + '/api/v1/' + path)).status).toBe(401);
    }
    expect(
      (
        await fetch(baseUrl + '/api/v1/service/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        })
      ).status
    ).toBe(401);
    const health = await fetch(baseUrl + '/api/v1/health', { headers });
    expect(await health.json()).toMatchObject({ activeTasks: 0, version: UAS_VERSION, pid: process.pid });
    expect(await cli.execute('serve', ['--background'], ctx)).toBe(0);
    expect(output.join(' ')).not.toContain(secret);
    expect(await cli.execute('stop', [], ctx)).toBe(0);
  } finally {
    if (existsSync(file)) await stopService(home, true);
    expect(await serving).toBe(0);
  }
  expect(existsSync(file)).toBe(false);
  expect(older('0.9.2', '0.10.0')).toBe(true);
  expect(older('1.0.0', '0.10.0')).toBe(false);
});

it('detects a rebuilt dashboard at the same version and waits for active tasks before restarting', async () => {
  const dashboard = join(home, 'index.html');
  writeFileSync(dashboard, '<html>first build</html>');
  const file = join(home, 'service.json');
  const config = loadConfig({ cwd: home, globalDir: home });
  const ctx = { globalDir: home, cwd: home, config, runtime, out: vi.fn(), err: vi.fn() };
  vi.spyOn(runtime, 'runTask').mockImplementation(() => new Promise(() => {}));
  const serving = createCli().execute('serve', ['--port', '0', '--static', home], ctx);
  await vi.waitFor(() => expect(existsSync(file)).toBe(true));
  try {
    const warn = vi.fn();
    const current = await ensureService(home, { warn });
    await fetch(current.baseUrl + '/api/v1/tasks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ task: 'busy' }),
    });
    expect(warn).not.toHaveBeenCalled();

    writeFileSync(dashboard, '<html>second build</html>');
    const rebuilt = new Date(Date.now() + 2000);
    utimesSync(dashboard, rebuilt, rebuilt);
    await expect(ensureService(home, { staticDir: home, warn })).resolves.toEqual(current);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Restart when tasks finish'));
  } finally {
    await stopService(home, true);
    expect(await serving).toBe(0);
  }
});

it('a new build takes the address of the old service, so open windows come back', async () => {
  const dashboard = join(home, 'index.html');
  writeFileSync(dashboard, '<html>first build</html>');
  const file = join(home, 'service.json');
  const config = loadConfig({ cwd: home, globalDir: home });
  const ctx = { globalDir: home, cwd: home, config, runtime, out: vi.fn(), err: vi.fn() };
  const serving = createCli().execute('serve', ['--port', '0', '--static', home], ctx);
  await vi.waitFor(() => expect(existsSync(file)).toBe(true));
  const { port } = JSON.parse(readFileSync(file, 'utf8')) as { port: number };
  const rebuilt = new Date(Date.now() + 2000);
  utimesSync(dashboard, rebuilt, rebuilt);
  // Only the call counts here: the source has no compiled program to start.
  const ended = { on: vi.fn(), unref: vi.fn(), exitCode: 1 };
  vi.mocked(spawn).mockReturnValueOnce(ended as unknown as ReturnType<typeof spawn>);
  await expect(ensureService(home, { staticDir: home })).rejects.toThrow('UAS stopped');
  expect(await serving).toBe(0);
  expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(expect.arrayContaining(['--port', String(port)]));
});

// The Windows app starts it in the home folder itself (`desktop/src/main.rs`).
it.skipIf(process.platform === 'win32')(
  'starts in the home folder when the start folder cannot be written, as when the Mac app starts it in /',
  async () => {
    const start = async (folder: string) => {
      vi.spyOn(process, 'cwd').mockReturnValue(folder);
      vi.mocked(spawn).mockClear();
      vi.mocked(spawn).mockImplementationOnce(() => {
        throw new Error('started');
      });
      await expect(ensureService(home)).rejects.toThrow('started');
      return (vi.mocked(spawn).mock.calls[0]![2] as { cwd?: string }).cwd;
    };
    expect(await start(home)).toBe(home);
    chmodSync(home, 0o500);
    try {
      expect(await start(home)).toBe(dirname(home));
    } finally {
      chmodSync(home, 0o700);
    }
  }
);

it('starts at the port of the last time, so an open window finds it; at a free one when that is taken', async () => {
  const port = async () => {
    vi.mocked(spawn).mockClear();
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('started');
    });
    await expect(ensureService(home)).rejects.toThrow('started');
    const args = vi.mocked(spawn).mock.calls[0]![1];
    return Number(args[args.indexOf('--port') + 1]);
  };
  expect(await port()).toBe(0);
  const other = createServer();
  await new Promise<void>((ready) => other.listen(0, '127.0.0.1', ready));
  const last = (other.address() as AddressInfo).port;
  const service = ownService(home);
  service.publish(last);
  service.close();
  expect(await port()).toBe(0);
  await new Promise((done) => other.close(done));
  expect(await port()).toBe(last);
  writeFileSync(join(home, 'service-port'), 'odd');
  expect(await port()).toBe(0);
});

it('refuses an idle-only stop while work is running', async () => {
  const stop = vi.fn();
  const server = new UasApiServer({ runtime, apiKey: secret, stopService: stop });
  const base = server.baseUrl(await server.listen()) + '/api/v1';
  const run = vi.spyOn(runtime, 'runTask').mockImplementation(() => new Promise(() => {}));
  try {
    await fetch(base + '/tasks', { method: 'POST', headers, body: JSON.stringify({ task: 'busy' }) });
    expect(run).toHaveBeenCalled();
    const request = (force: boolean) =>
      fetch(base + '/service/stop', { method: 'POST', headers, body: JSON.stringify({ force }) });
    expect((await request(false)).status).toBe(409);
    expect(stop).not.toHaveBeenCalled();
    expect((await request(true)).status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    await server.close();
  }
});

it('streams only safe summaries and samples once per interval with listeners', async () => {
  const sample = vi.spyOn(hardware, 'detectHardware').mockResolvedValue({
    memory: { kind: 'discrete', totalBytes: 100, freeBytes: 20 },
    cpu: { cores: 2, model: secret, load1: 1 },
    gpus: [{ name: secret, vendor: 'amd', index: 0, utilizationPct: 80 }],
  });
  const approvals = new ApprovalQueue();
  const server = new UasApiServer({ runtime, approvals, apiKey: secret });
  const base = server.baseUrl(await server.listen()) + '/api/v1';
  const signal = new AbortController();
  try {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sample).not.toHaveBeenCalled();
    const stream = await fetch(base + '/events', { headers, signal: signal.signal });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = stream.body!.getReader();
    const pending = approvals.approver({ kind: 'file', target: secret }, secret);
    approvals.decide(approvals.list()[0]!.id, 'deny');
    await pending;
    await fetch(base + '/tasks', { method: 'POST', headers, body: JSON.stringify({ task: secret, model: secret }) });
    await vi.advanceTimersByTimeAsync(5000);
    let text = '';
    while (!text.includes('task.done') || !text.includes('resource.sample')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    for (const type of [
      'chat.status',
      'approval.requested',
      'approval.resolved',
      'limit.updated',
      'task.done',
      'resource.sample',
    ]) {
      expect(text).toContain('event: ' + type);
    }
    expect(text).not.toContain(secret);
    expect(sample).toHaveBeenCalledOnce();
    signal.abort();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sample).toHaveBeenCalledOnce();
  } finally {
    signal.abort();
    vi.useRealTimers();
    await server.close();
  }
});

it('explains a second start, survives a crashed container lock, and names a busy port', async () => {
  const lock = join(home, 'service.lock');
  writeFileSync(lock, String(process.ppid));
  expect(() => ownService(home)).toThrow('UAS is starting. Try again.');
  writeFileSync(join(home, 'service.json'), '{}');
  expect(() => ownService(home)).toThrow('UAS is already running. Run uas stop first.');
  // Same pid as this process: a container that crashed and started again.
  writeFileSync(lock, String(process.pid));
  ownService(home).close();
  // The power went away, and after the restart another program has the pid.
  writeFileSync(lock, String(process.ppid));
  utimesSync(lock, 1, 1);
  ownService(home).close();
  expect(existsSync(lock)).toBe(false);

  await expect(new UasApiServer({ runtime, apiKey: secret, host: '0.0.0.0' }).listen()).rejects.toThrow('127.0.0.1');

  const busy = new UasApiServer({ runtime, apiKey: secret });
  const port = await busy.listen();
  const lines: string[] = [];
  const out = (s: string) => lines.push(s);
  const config = loadConfig({ cwd: home, globalDir: home });
  const ctx = { globalDir: home, cwd: home, config, runtime, out, err: out };
  try {
    expect(await createCli().execute('serve', ['--port', String(port)], ctx)).toBe(1);
    expect(lines).toContain('Port is busy. Choose another with --port.');
    expect(existsSync(lock)).toBe(false);
  } finally {
    await busy.close();
  }
});

it('waits for a busy service instead of starting a second one', async () => {
  let answer = false;
  const slow = createServer((_req, res) => {
    // Accepts the call at once, but answers only later: a service in the middle of heavy work.
    setTimeout(() => res.writeHead(answer ? 200 : 503).end('{}'), 1500);
  });
  await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
  try {
    const { port } = slow.address() as AddressInfo;
    const row = { pid: process.pid, port, version: UAS_VERSION, startedAt: new Date().toISOString() };
    writeFileSync(join(home, 'service.json'), JSON.stringify(row));
    answer = true;
    const started = Date.now();
    // It waits for the answer. This one cannot prove that it has the key, so it is refused, not replaced.
    await expect(ensureService(home)).rejects.toThrow('UAS key changed');
    expect(Date.now() - started).toBeGreaterThan(1400);
    expect(existsSync(join(home, 'service.lock'))).toBe(false);
  } finally {
    slow.closeAllConnections();
    await new Promise((done) => slow.close(done));
  }
});
