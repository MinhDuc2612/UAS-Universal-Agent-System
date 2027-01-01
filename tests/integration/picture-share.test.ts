import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UasApiServer } from '../../src/interop/api/server.js';
import { PictureStudio, type PictureJob } from '../../src/control/chat/pictures.js';
import { funnelUrl, newPass, PictureShare, readCode, tailnetAddress } from '../../src/control/chat/share.js';
import type { ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { UasConfigSchema, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { fakeComfy, fakeVoice, PNG, WAV } from '../fixtures/fake-comfy.js';

let dir: string;
let folder: string;
let here: PictureStudio;
let share: PictureShare;
let pass: string | undefined;
let address: string | undefined;
let free: number;
let web: string | undefined;
let port: number;
let far: (code?: string) => PictureStudio;
const job: PictureJob = { prompt: 'a fox', shape: 'wide', big: false, seed: 7, force: true, keep: true };
const seen = () =>
  existsSync(join(folder, 'seen.jsonl')) ? readFileSync(join(folder, 'seen.jsonl'), 'utf8').trim().split('\n') : [];
const make = (studio: PictureStudio, change: Partial<PictureJob> = {}, signal = new AbortController().signal) =>
  studio.make({ ...job, ...change }, signal, () => undefined);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'uas-share-'));
  folder = fakeComfy(dir);
  fakeVoice(dir);
  [pass, address, free, web] = [newPass(), '127.0.0.1', 20e9, undefined];
  port = await new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });
  here = new PictureStudio({
    dir: join(dir, 'here'),
    settings: () => ({ on: true, folder }),
    freeBytes: async () => free,
  });
  share = new PictureShare({
    pass: () => pass,
    make: (...a) => here.make(...a),
    address: () => address,
    funnel: async () => web,
    port,
  });
  await share.check();
  // The other computer: no ComfyUI.
  far = (code = share.code) => new PictureStudio({ dir: join(dir, 'far'), settings: () => ({ on: true, code }) });
});
afterEach(() => {
  share.close();
  here.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('a picture, a changed photo, a voice and a song are made on the other computer', async () => {
  expect(await make(far())).toEqual(PNG);
  expect(await make(far(), { source: PNG })).toEqual(PNG);
  expect(JSON.parse(seen().at(-1)!)).toMatchObject({ source: PNG.toString('base64') });
  // Only a Mac makes voices.
  if (process.platform !== 'win32') expect(await make(far(), { sound: { kind: 'voice' } })).toEqual(WAV);
  const song = await make(far(), { sound: { kind: 'song', lyrics: 'la', seconds: 30 } });
  expect(song.toString()).toBe('ID3song');
  expect(existsSync(join(dir, 'far'))).toBe(false);
}, 30_000);

it('only the pass opens it, for one kind of question; off closes it', async () => {
  const { url } = readCode(share.code!);
  const ask = (path: string, key?: string, body = '{}') =>
    fetch(`${url}${path}`, {
      method: 'POST',
      body,
      headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    });
  expect((await ask('/make')).status).toBe(401);
  expect((await ask('/make', newPass())).status).toBe(401);
  expect((await ask('/api/v1/settings', pass)).status).toBe(404);
  expect((await ask('/make', pass, 'no')).status).toBe(400);
  expect((await ask('/make', pass, JSON.stringify({ ...job, shape: '../x' }))).status).toBe(400);
  const old = share.code!;
  pass = newPass();
  await expect(make(far(old))).rejects.toThrow('This code does not work any more');
  pass = undefined;
  await share.check();
  expect(share.code).toBeUndefined();
  await expect(make(far(old))).rejects.toThrow('The other computer does not answer');
  expect(seen()).toEqual([]);
});

it('its problems are plain words, and the other person cannot force it', async () => {
  free = 1e9;
  const problem = 'The other computer says: Too little memory: 1 GB free, 13 GB needed. Close other apps.';
  await expect(make(far())).rejects.toThrow(problem);
  free = 20e9;
  writeFileSync(join(folder, 'broken'), '');
  const err = await make(far()).catch((e: unknown) => e as Error);
  expect(err).toMatchObject({ message: 'The other computer says: The picture failed. Try again.' });
  expect(JSON.stringify(err)).not.toContain('torch');
});

it('Stop on one computer stops the work on the other one', async () => {
  writeFileSync(join(folder, 'slow'), '');
  const stop = new AbortController();
  const making = make(far(), {}, stop.signal);
  await vi.waitFor(() => expect(seen()).toHaveLength(2), { timeout: 10_000 });
  stop.abort();
  await expect(making).rejects.toThrow();
  const { pid } = JSON.parse(seen()[0]!) as { pid: number };
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
}, 20_000);

it('it follows the address of Tailscale', async () => {
  address = undefined;
  await share.check();
  expect(share.code).toBeUndefined();
  address = '127.0.0.1';
  await share.check();
  expect(share.code).toContain('http://127.0.0.1:');
  expect(tailnetAddress() ?? '100.64.0.1').toMatch(/^100\./);
  for (const bad of ['', 'hello', 'http://x', 'file:///etc#aaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'http://x/#short'])
    expect(() => readCode(bad)).toThrow('This is not a code from UAS');
});

it('with Funnel the code is a web address, and only this computer itself can knock', async () => {
  address = '100.64.0.9'; // not an address of this computer: listening there would fail
  web = 'https://mac.tail1234.ts.net';
  await share.check();
  expect(share.code).toBe(`${web}/#${pass}`);
  expect(readCode(share.code!)).toEqual({ url: web, host: 'mac.tail1234.ts.net', pass });
  // Funnel hands the question to 127.0.0.1.
  expect(await make(far(`http://127.0.0.1:${port}/#${pass}`))).toEqual(PNG);
  address = undefined; // Tailscale is off, so Funnel is too
  await share.check();
  expect(share.code).toBeUndefined();

  const status = (proxy: string, open = true) =>
    JSON.stringify({
      TCP: { 443: { HTTPS: true } },
      Web: { 'mac.tail1234.ts.net:443': { Handlers: { '/': { Proxy: proxy } } } },
      AllowFunnel: { 'mac.tail1234.ts.net:443': open },
    });
  expect(funnelUrl(status('http://127.0.0.1:8791'), 8791)).toBe(web);
  expect(funnelUrl(status('http://127.0.0.1:3000'), 8791)).toBeUndefined(); // for another program
  expect(funnelUrl(status('http://127.0.0.1:8791', false), 8791)).toBeUndefined(); // only in the private network
  for (const none of ['{}', '', 'no']) expect(funnelUrl(none, 8791)).toBeUndefined();
}, 20_000);

it('Settings: share, stop, and use the code of another computer without a ComfyUI', async () => {
  const home = join(dir, 'home');
  updateGlobalConfig(home, { homeDir: home });
  const runtime = createRuntime({
    cwd: dir,
    provider: {} as ProviderAdapter,
    storage: createStorage({ backend: 'memory' }),
    config: UasConfigSchema.parse({ homeDir: home, storage: { backend: 'memory' }, pictures: { on: true, folder } }),
  });
  vi.spyOn(runtime, 'reloadProviders').mockImplementation((config) => {
    vi.spyOn(runtime, 'config', 'get').mockReturnValue(config);
  });
  const server = new UasApiServer({ runtime, configDir: home, apiKey: 'k', port: 0 });
  const url = `http://127.0.0.1:${await server.listen()}/api/v1/settings`;
  const headers = { authorization: 'Bearer k', 'content-type': 'application/json' };
  const get = async () =>
    ((await (await fetch(url, { headers })).json()) as { pictures: Record<string, unknown> }).pictures;
  const save = (pictures: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ pictures }) });
  try {
    expect(await get()).toMatchObject({ share: false, code: null, there: null });
    expect((await save({ share: true })).status).toBe(200);
    expect(await get()).toMatchObject({ on: true, folder, share: true });
    const env = () => readFileSync(join(home, '.env'), 'utf8');
    const first = env();
    expect(first).toMatch(/UAS_SHARE_PASS=[\w-]{32}/);
    await save({ share: false });
    expect(env()).not.toContain('UAS_SHARE_PASS');
    await save({ share: true });
    expect(env()).not.toBe(first);
    await save({ share: false });

    expect((await save({ there: 'hello' })).status).toBe(400);
    const code = `http://100.64.1.2:8791/#${newPass()}`;
    expect((await save({ on: true, folder: '/nothing', there: ` ${code} ` })).status).toBe(200);
    expect(await get()).toMatchObject({ on: true, there: '100.64.1.2' });
    expect(JSON.stringify(await get())).not.toContain(code.split('#')[1]);
    expect(readFileSync(join(home, 'config.json'), 'utf8')).not.toContain('100.64.1.2');
    await save({ there: null, on: false });
    expect(await get()).toMatchObject({ on: false, there: null });
  } finally {
    await server.close();
    for (const name of ['UAS_SHARE_PASS', 'UAS_SHARE_CODE']) {
      delete process.env[name];
      loadedFromEnvFile.delete(name);
    }
  }
}, 15_000);
