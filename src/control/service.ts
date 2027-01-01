import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { uptime } from 'node:os';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { parseEnvFile, writeEnvValue } from '../infrastructure/config/env-file.js';
import { UAS_VERSION } from '../runtime/factory.js';
import { renameSync } from '../infrastructure/files.js';

const info = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  version: z.string(),
  startedAt: z.string(),
  buildId: z.string().optional(),
  staticDir: z.string().optional(),
});
const health = z.object({
  pid: z.number(),
  version: z.string(),
  activeTasks: z.number().int().nonnegative(),
  serverMode: z.boolean(),
});
type Connection = { baseUrl: string; token: string };
/** An expected failure. Its message is safe and plain: the CLI prints it as is. */
export class ServiceError extends Error {}
const unavailable = 'UAS stopped. Run uas serve again.';
const pathFor = (home: string) => join(home, 'service.json');

const entry = fileURLToPath(new URL('./cli/main.js', import.meta.url));

/** Default dashboard directory relative to the compiled server. */
export function defaultStaticDir(): string {
  return fileURLToPath(new URL('../../../dashboard/dist', import.meta.url));
}

function currentBuildId(staticDir: string | undefined): string {
  const index = resolve(staticDir ?? defaultStaticDir(), 'index.html');
  return JSON.stringify([entry, index].map((file) => [file, statSync(file, { throwIfNoEntry: false })?.mtimeMs]));
}

function key(home: string): string | undefined {
  const path = join(home, '.env');
  return (
    process.env.UAS_API_KEY ||
    (existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')).get('UAS_API_KEY') : undefined)
  );
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Has another program the number of a UAS that is gone? With Fast Startup, Windows counts `uptime` on over a
 * shutdown, so the age of the lock does not say it. Windows takes a second for the answer: ask only when it counts.
 */
function otherProgram(pid: number): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const list = execFileSync(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe'),
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true }
    );
    return /^"/m.test(list) && !list.toLowerCase().includes(`"${basename(process.execPath).toLowerCase()}"`);
  } catch {
    return false; // Nobody knows: a second UAS must not start.
  }
}

// The bound server owns the lock. Concurrent launchers converge on its discovery file.
export function ownService(home: string, staticDir?: string) {
  const buildId = currentBuildId(staticDir);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, 'service.lock');
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    const age = Date.now() - statSync(lock).mtimeMs;
    // In a container every start has the same pid, so our own pid means a crashed run left the lock.
    // A lock from before this computer started (power loss): another program can have that pid now.
    if ((pid !== process.pid && alive(pid) && age < uptime() * 1000 && !otherProgram(pid)) || (age < 1000 && !pid))
      throw new ServiceError(
        existsSync(pathFor(home)) ? 'UAS is already running. Run uas stop first.' : 'UAS is starting. Try again.'
      );
    rmSync(lock, { force: true });
  }
  writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
  const file = pathFor(home);
  const tmp = file + '.' + process.pid + '.tmp';
  const close = () => {
    rmSync(tmp, { force: true });
    rmSync(file, { force: true });
    rmSync(lock, { force: true });
  };
  try {
    let token = key(home);
    if (!token) {
      token = randomBytes(32).toString('base64url');
      writeEnvValue(join(home, '.env'), 'UAS_API_KEY', token);
    }
    return {
      token,
      close,
      publish(port: number) {
        writeFileSync(
          tmp,
          JSON.stringify({
            pid: process.pid,
            port,
            version: UAS_VERSION,
            startedAt: new Date().toISOString(),
            buildId,
            ...(staticDir !== undefined ? { staticDir: resolve(staticDir) } : {}),
          }),
          { mode: 0o600, flag: 'wx' }
        );
        renameSync(tmp, file);
        writeFileSync(lastPort(home), String(port), { mode: 0o600 });
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}

export function older(a: string, b: string) {
  return a.localeCompare(b, 'en', { numeric: true }) < 0;
}

async function discover(home: string, deadline: number) {
  const file = pathFor(home);
  let row;
  try {
    row = info.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return;
  }
  const token = key(home);
  if (!token || !alive(row.pid)) return;
  const baseUrl = 'http://127.0.0.1:' + row.port;
  // A busy service answers late. It is not dead: a second one must not start.
  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  // Never send a credential to an arbitrary process that reused a stale port.
  const nonce = randomBytes(24).toString('hex');
  const probe = await fetch(baseUrl + '/health', {
    signal,
    redirect: 'error',
    headers: { 'x-uas-challenge': nonce },
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError') throw new ServiceError('UAS is busy. Try again soon.');
    return undefined;
  });
  if (!probe) return;
  await probe.body?.cancel();
  const proof = createHmac('sha256', token)
    .update('uas:' + nonce + ':' + row.pid + ':' + row.port)
    .digest('hex');
  if (probe.headers.get('x-uas-proof') !== proof) throw new ServiceError('UAS key changed. Check your key.');
  const response = await fetch(baseUrl + '/api/v1/health', {
    signal,
    redirect: 'error',
    headers: { authorization: 'Bearer ' + token },
  });
  if (!response.ok) throw new ServiceError(unavailable);
  const status = health.parse(await response.json());
  if (status.pid !== row.pid) throw new ServiceError(unavailable);
  return { baseUrl, token, ...status, buildId: row.buildId, staticDir: row.staticDir };
}

async function stop(home: string, service: Connection, force: boolean, deadline: number) {
  const response = await fetch(service.baseUrl + '/api/v1/service/stop', {
    method: 'POST',
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    redirect: 'error',
    headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json' },
    body: JSON.stringify({ force }),
  });
  if (response.status === 409) return health.pick({ activeTasks: true }).parse(await response.json()).activeTasks;
  if (!response.ok) throw new ServiceError(unavailable);
  await response.body?.cancel();
  while (existsSync(pathFor(home))) {
    if (Date.now() >= deadline) throw new ServiceError(unavailable);
    await sleep(40);
  }
  return 0;
}

/** Does the shared UAS of this home answer? */
export async function serviceRuns(home: string): Promise<boolean> {
  return (await discover(home, Date.now() + 5000).catch(() => undefined)) !== undefined;
}

export async function stopService(home: string, force = false): Promise<number> {
  const deadline = Date.now() + 10_000;
  const service = await discover(home, deadline);
  return service ? stop(home, service, force, deadline) : 0;
}

/**
 * The folder the shared UAS starts in: the first folder of new chats, with its audit log and traces in `.uas`.
 * An app that the Mac opens starts in `/`, where nobody can write: every model call and every chat failed.
 */
function startFolder(home: string): string {
  try {
    accessSync(process.cwd(), constants.W_OK);
    return process.cwd();
  } catch {
    return dirname(home);
  }
}

const lastPort = (home: string): string => join(home, 'service-port');

/** The port of the last service, or 0 (any port) when there is none or another program has it now. */
async function freeLastPort(home: string): Promise<number> {
  let port = 0;
  try {
    port = Number(readFileSync(lastPort(home), 'utf8'));
  } catch {
    return 0; // the first start
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return 0;
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(0));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(port)));
  });
}

export async function ensureService(
  home: string,
  options: {
    port?: number;
    server?: boolean;
    staticDir?: string;
    restart?: boolean;
    warn?: (message: string) => void;
  } = {}
): Promise<Connection> {
  const running = await discover(home, Date.now() + 20_000);
  let deadline = Date.now() + 10_000;
  let serverMode = !!options.server;
  const staticDir = options.staticDir ?? running?.staticDir;
  if (running) {
    if (serverMode && !running.serverMode) throw new ServiceError('Local UAS is running. Run uas stop.');
    const current = { baseUrl: running.baseUrl, token: running.token };
    if (!options.restart && !older(running.version, UAS_VERSION) && running.buildId === currentBuildId(staticDir))
      return current;
    if (await stop(home, running, !!options.restart, deadline)) {
      (options.warn ?? console.warn)('UAS updated. Restart when tasks finish. Run uas serve --background --restart.');
      return current;
    }
    serverMode = running.serverMode;
  }
  // The same address as before: an open window or terminal finds the new service by itself, and a
  // browser keeps what it saved for this address (dark mode, language).
  const port = options.port ?? (running ? Number(new URL(running.baseUrl).port) : await freeLastPort(home));
  const args = [entry, 'serve', '--background', '--child', '--port', String(port)];
  if (serverMode) args.push('--server');
  if (staticDir !== undefined) args.push('--static', staticDir);
  const child = spawn(process.execPath, args, {
    cwd: startFolder(home),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, HOME: dirname(home), USERPROFILE: dirname(home), UAS_SERVICE_HOME: home },
  });
  // The first start after an install can be slow: the antivirus of Windows reads every file. A UAS that ends says so.
  deadline = Date.now() + 60_000;
  let failed = false;
  child.on('error', () => {
    failed = true;
  });
  child.on('exit', () => {
    deadline = Math.min(deadline, Date.now() + 10_000); // perhaps another UAS is just starting
  });
  child.unref();
  while (!failed && Date.now() < deadline) {
    await sleep(50);
    const ready = await discover(home, Date.now() + 10_000);
    if (ready) return { baseUrl: ready.baseUrl, token: ready.token };
    if (child.exitCode !== null && !existsSync(join(home, 'service.lock'))) break;
  }
  throw new ServiceError(unavailable);
}
