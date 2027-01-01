import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { PHONE_PASS } from '../../src/interop/api/phone.js';
import { PHONE_RELAY_CODE, PHONE_RELAY_KEY } from '../../src/interop/api/relay.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import type { ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';

/** One part of an answer, as the site carries it. */
interface Part {
  readonly i: number;
  readonly s?: number;
  readonly h?: Record<string, string>;
  readonly c?: string;
  readonly d?: 1;
  readonly e?: string;
}

/**
 * The relay of the site, as small as the tests need it: the computer takes its
 * requests from one line, brings the answer parts on the other. The first key
 * that names a code keeps it, as the real relay does.
 */
class FakeRelay {
  private readonly queue = new Map<string, Asked[]>();
  private readonly answers = new Map<string, Part[]>();
  private readonly keys = new Map<string, string>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => void this.route(req, res));
  }

  async listen(): Promise<string> {
    const port = await new Promise<number>((done) =>
      this.server.listen(0, '127.0.0.1', () => done((this.server.address() as AddressInfo).port))
    );
    return `http://127.0.0.1:${port}`;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const code = url.searchParams.get('c') ?? '';
    const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const known = this.keys.get(code);
    if (known === undefined) this.keys.set(code, key);
    if (this.keys.get(code) !== key) {
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === '/api/relay-pull') {
      const requests = this.queue.get(code) ?? [];
      this.queue.set(code, []);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ requests }));
      return;
    }
    if (url.pathname === '/api/relay-push') {
      const body = JSON.parse(await readAll(req)) as { id: string; part: Part };
      const list = this.answers.get(body.id) ?? [];
      list.push(body.part);
      this.answers.set(body.id, list);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  }

  /** Put one phone request in, and wait for the computer's answer, part by part. */
  async ask(code: string, request: Omit<Asked, 'id'>): Promise<{ status: number; type: string; body: Buffer }> {
    const id = Math.random().toString(36).slice(2);
    const answers: Part[] = [];
    this.answers.set(id, answers);
    const line = this.queue.get(code) ?? [];
    this.queue.set(code, line);
    line.push({ ...request, id });
    const got: Part[] = [];
    const until = Date.now() + 5_000;
    for (;;) {
      const part = answers.shift();
      if (part !== undefined) got.push(part);
      if (part !== undefined && part.e !== undefined) throw new Error(part.e);
      if (part !== undefined && part.d === 1) {
        const head = got.find((p) => p.s !== undefined);
        return {
          status: head?.s ?? 200,
          type: head?.h?.['content-type'] ?? 'application/json',
          body: Buffer.concat(got.map((p) => Buffer.from(p.c ?? '', 'base64'))),
        };
      }
      if (Date.now() > until) throw new Error('The computer did not answer in time');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((resolvePromise) => this.server.close(() => resolvePromise()));
  }
}

interface Asked {
  readonly id: string;
  readonly m: string;
  readonly p: string;
  readonly h?: Record<string, string>;
  readonly b?: string;
}

function readAll(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const parts: Buffer[] = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => resolvePromise(Buffer.concat(parts).toString('utf8')));
    req.on('error', rejectPromise);
  });
}

it('the phone comes in through the site: same pass, same rules, and off ends it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uas-relay-'));
  const relay = new FakeRelay();
  const relayUrl = await relay.listen();
  const storage = createStorage({ backend: 'sqlite', sqlitePath: ':memory:' });
  const runtime = createRuntime({
    provider: { id: 'none' } as unknown as ProviderAdapter,
    cwd: home,
    storage,
    config: UasConfigSchema.parse({ homeDir: home }),
  });
  writeFileSync(join(home, 'config.json'), '{}');
  const server = new UasApiServer({
    runtime,
    configDir: home,
    port: 0,
    approvals: new ApprovalQueue(),
    apiKey: 'k',
    relayAt: {
      url: () => relayUrl,
      code: () => process.env[PHONE_RELAY_CODE],
      key: () => process.env[PHONE_RELAY_KEY],
      // Fast while the test runs; quiet afterwards.
      delays: { hot: 5, idle: 500, hotMs: 60_000 },
    },
  });
  const here = `http://127.0.0.1:${await server.listen()}`;
  const settings = async () =>
    (await (await fetch(`${here}/api/v1/settings`, { headers: { authorization: 'Bearer k' } })).json()) as {
      phone?: { on: boolean; relay: string | null; link: string | null };
    };
  const turn = (phone: boolean) =>
    fetch(`${here}/api/v1/settings`, {
      method: 'POST',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
  const ask = (path: string, key: string | undefined, code = process.env[PHONE_RELAY_CODE]) =>
    relay.ask(code ?? '', { m: 'GET', p: path, h: key === undefined ? {} : { authorization: `Bearer ${key}` } });
  try {
    // Off: no link, and the bridge has nothing to pick up.
    expect((await settings()).phone).toEqual({ on: false, relay: null, link: null });

    expect((await turn(true)).status).toBe(200);
    const on = (await settings()).phone!;
    expect(on.on).toBe(true);
    expect(on.link).toBeNull(); // no Tailscale in the test
    const code = process.env[PHONE_RELAY_CODE]!;
    const pass = process.env[PHONE_PASS]!;
    expect(on.relay).toBe(`${relayUrl}/r/${code}/#phone=${pass}`);

    // A phone page asks through the relay, with the phone pass. It gets the
    // settings, but the link itself is only for the computer to see.
    const page = await ask('/api/v1/settings', pass);
    expect(page.status).toBe(200);
    expect(JSON.parse(page.body.toString())).not.toHaveProperty('phone');

    // The door keeps its rules: the phone cannot stop UAS.
    const stop = await relay.ask(process.env[PHONE_RELAY_CODE] ?? '', {
      m: 'POST',
      p: '/api/v1/service/stop',
      h: { authorization: `Bearer ${pass}`, 'content-type': 'application/json' },
      b: Buffer.from('{"force":true}').toString('base64'),
    });
    expect(stop.status).toBe(403);

    // The rules of the door do not change with the way in.
    for (const wrong of [undefined, 'k', `${pass}x`]) {
      const answer = await ask('/api/v1/settings', wrong);
      expect(answer.status).toBe(401);
    }

    // Off: the site does not know this code any more.
    expect((await turn(false)).status).toBe(200);
    expect((await settings()).phone).toEqual({ on: false, relay: null, link: null });
    expect(process.env[PHONE_RELAY_CODE]).toBeUndefined();
    expect(process.env[PHONE_RELAY_KEY]).toBeUndefined();
  } finally {
    await server.close();
    await relay.close();
    storage.close();
    for (const name of [PHONE_PASS, PHONE_RELAY_CODE, PHONE_RELAY_KEY]) {
      delete process.env[name];
      loadedFromEnvFile.delete(name);
    }
    rmSync(home, { recursive: true, force: true });
  }
});
