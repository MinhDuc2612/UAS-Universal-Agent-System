import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UpdateState } from '../../src/control/chat/contract.js';
import { SelfUpdate } from '../../src/control/self-update.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { requiredPermission } from '../../src/security/identity.js';

let dir: string;
let origin: string;
let root: string;
let active: number;
let started: string[];
let update: SelfUpdate;
const MAIN = 'dist/src/control/cli/main.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
/** A tiny UAS: its "compile" writes the program and the page with the text of `text.txt`. */
const build = `
const fs = require('node:fs');
const text = fs.readFileSync('text.txt', 'utf8');
if (text === 'broken') { console.error('error TS1005: broken on purpose'); process.exit(1); }
fs.mkdirSync('dist/src/control/cli', { recursive: true });
fs.mkdirSync('dashboard/dist', { recursive: true });
fs.writeFileSync('${MAIN}', '// ' + text);
fs.writeFileSync('dashboard/dist/index.html', text);
`;
const publish = (text: string, subject: string): void => {
  writeFileSync(join(origin, 'text.txt'), text);
  git(origin, 'commit', '-qam', subject);
};
const until = (test: (s: UpdateState) => boolean): Promise<UpdateState> =>
  vi.waitFor(
    async () => {
      const s = await update.info();
      if (!test(s)) throw new Error(JSON.stringify(s));
      return s;
    },
    { timeout: 30_000, interval: 50 }
  );

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-update-')));
  origin = join(dir, 'origin');
  root = join(dir, 'của tôi uas');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  writeFileSync(
    join(origin, 'package.json'),
    JSON.stringify({ name: 'uas', version: '0.1.0', scripts: { compile: 'node build.cjs' } })
  );
  writeFileSync(
    join(origin, 'package-lock.json'),
    JSON.stringify({
      name: 'uas',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: { '': { name: 'uas', version: '0.1.0' } },
    })
  );
  writeFileSync(join(origin, 'build.cjs'), build);
  writeFileSync(join(origin, 'text.txt'), 'one');
  writeFileSync(join(origin, '.gitignore'), 'node_modules/\ndist/\n.uas/\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'first');
  git(dir, 'clone', '-q', origin, root);
  execFileSync('node', ['build.cjs'], { cwd: root });
  chmodSync(join(root, MAIN), 0o755);
  active = 0;
  started = [];
  update = new SelfUpdate({ root, active: () => active, restart: (main) => started.push(main), waitMs: 20 });
});
afterEach(async () => {
  update.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10 }); // Windows keeps a folder a little longer
});

it('says when there is nothing new, and does nothing then', async () => {
  expect(await update.info()).toMatchObject({ kind: 'git', phase: 'idle' });
  expect((await update.check()).found).toEqual({ changes: 0 });
  expect((await update.start()).phase).toBe('idle');
});

it('builds the new version, puts it in place and starts it', async () => {
  publish('two', 'feat: two');
  writeFileSync(join(root, 'my notes.md'), 'mine');
  const { found } = await update.check();
  expect(found).toMatchObject({ changes: 1, notes: ['feat: two'] });
  expect((await update.start()).phase).toBe('working');
  await vi.waitFor(() => expect(started).toContain(join(root, MAIN)), { timeout: 30_000 });
  expect(readFileSync(join(root, MAIN), 'utf8')).toBe('// two');
  expect(readFileSync(join(root, 'dashboard/dist/index.html'), 'utf8')).toBe('two');
  expect(git(root, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'HEAD'));
  if (process.platform !== 'win32') expect(statSync(join(root, MAIN)).mode & 0o111).toBe(0o111); // `uas` in the terminal still starts
  expect(readFileSync(join(root, 'my notes.md'), 'utf8')).toBe('mine');
  expect(existsSync(join(root, '.uas/update'))).toBe(false);
  expect(git(root, 'worktree', 'list').split('\n')).toHaveLength(1);
}, 40_000);

it('waits for the tasks that run', async () => {
  publish('two', 'feat: two');
  active = 1;
  await update.check();
  await update.start();
  await until((s) => s.phase === 'waiting');
  await new Promise((done) => setTimeout(done, 150));
  expect(started).toEqual([]);
  expect(readFileSync(join(root, MAIN), 'utf8')).toBe('// one');
  active = 0;
  await vi.waitFor(() => expect(started).not.toEqual([]), { timeout: 5000 });
  expect(readFileSync(join(root, MAIN), 'utf8')).toBe('// two');
}, 40_000);

it('a build that fails changes nothing', async () => {
  const before = git(root, 'rev-parse', 'HEAD');
  publish('broken', 'feat: broken');
  await update.check();
  await update.start();
  const state = await until((s) => s.error !== undefined);
  expect(state).toMatchObject({ phase: 'idle', error: { key: 'update.failed' } });
  expect(state.error?.details).toContain('broken on purpose');
  expect(started).toEqual([]);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(before);
  expect(readFileSync(join(root, MAIN), 'utf8')).toBe('// one');
}, 40_000);

it('goes back when git cannot put the new version in place', async () => {
  const before = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(origin, 'notes.md'), 'theirs');
  git(origin, 'add', '.');
  publish('two', 'feat: notes');
  writeFileSync(join(root, 'notes.md'), 'mine'); // git must not write over it
  await update.check();
  await update.start();
  await until((s) => s.error !== undefined);
  expect(readFileSync(join(root, 'notes.md'), 'utf8')).toBe('mine');
  expect(git(root, 'rev-parse', 'HEAD')).toBe(before);
  expect(readFileSync(join(root, MAIN), 'utf8')).toBe('// one');
  expect(started).toEqual([]);
}, 40_000);

it('leaves a folder with own work alone', async () => {
  publish('two', 'feat: two');
  writeFileSync(join(root, 'text.txt'), 'my change');
  expect((await update.check()).found?.blocked).toBe('update.changed');
  expect((await update.start()).phase).toBe('idle');
  git(root, 'commit', '-qam', 'my commit');
  expect((await update.check()).found?.blocked).toBe('update.changed');
  git(root, 'switch', '-q', '-c', 'mine');
  expect((await update.check()).found?.blocked).toBe('update.branch');
});

it('says it when the network is away', async () => {
  rmSync(origin, { recursive: true });
  expect(await update.check()).toMatchObject({ phase: 'idle', error: { key: 'msg.network' } });
});

it('the Mac app: a newer installer for this Mac, only from the UAS releases', async () => {
  const app = join(dir, 'app');
  mkdirSync(join(app, 'node/bin'), { recursive: true });
  writeFileSync(join(app, 'node/bin/node'), '');
  const base = 'https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases/download';
  const ask = async (tag: string, url: string, status = 200) => {
    const fetcher = async () =>
      new Response(JSON.stringify({ tag_name: tag, assets: [{ browser_download_url: url }] }), { status });
    return (await new SelfUpdate({ root: app, active: () => 0, fetcher }).check()).found;
  };
  const file = process.platform === 'win32' ? `UAS-windows-${process.arch}.exe` : `UAS-mac-${process.arch}.dmg`;
  const good = `${base}/v9.0.0/${file}`;
  expect(await ask('v9.0.0', good)).toEqual({ changes: 1, notes: ['UAS 9.0.0'], url: good });
  expect(await ask('v0.0.1', good)).toEqual({ changes: 0 });
  expect(await ask('v9.0.0', `https://example.com/${file}`)).toEqual({ changes: 0 });
  expect(await ask('', '', 404)).toEqual({ changes: 0 });
});

it('only the owner may update', () => {
  expect(requiredPermission('GET', '/api/v1/update')).toBe('read');
  expect(requiredPermission('POST', '/api/v1/update/check')).toBe('admin');
  expect(requiredPermission('POST', '/api/v1/update')).toBe('admin');
});

it('a UAS that cannot start itself again has no button', async () => {
  const runtime = createRuntime({
    cwd: dir,
    provider: { chat: () => Promise.reject(new Error('no model here')) },
    config: UasConfigSchema.parse({ homeDir: join(dir, 'home'), storage: { backend: 'memory' } }),
  });
  const ask = async (method: string, path: string, stopService?: () => void) => {
    const server = new UasApiServer({
      runtime,
      configDir: join(dir, 'home'),
      apiKey: 'k',
      port: 0,
      ...(stopService ? { stopService } : {}),
    });
    const base = server.baseUrl(await server.listen());
    const headers = { authorization: 'Bearer k', 'content-type': 'application/json' };
    const res = await fetch(base + path, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) });
    const json = (await res.json()) as UpdateState;
    await server.close();
    return { status: res.status, kind: json.kind };
  };
  expect(await ask('GET', '/api/v1/update')).toEqual({ status: 200, kind: 'none' });
  expect((await ask('POST', '/api/v1/update')).status).toBe(403);
  expect((await ask('POST', '/api/v1/update/check')).status).toBe(403);
  expect((await ask('POST', '/api/v1/update', () => {})).status).toBe(200);
  runtime.close();
});
