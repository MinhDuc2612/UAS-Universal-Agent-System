/** UAS lends a model to another program (UAS Chord): the owner only, and no provider secrets in the answer. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ChatRequest } from '../../../src/intelligence/providers/interface.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

let root: string;
let runtime: UasRuntime;
let server: UasApiServer;
let base: string;
let seen: ChatRequest[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uas-lend-'));
  seen = [];
  const answer = { ...textResponse('hello'), raw: { secret: 'provider-only' } };
  runtime = createRuntime({
    provider: mockProvider({ responses: [answer], onCall: (r) => seen.push(r) }),
    cwd: root,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'memory'),
  });
  server = new UasApiServer({ runtime, apiKey: 'owner-key' });
  base = `http://127.0.0.1:${await server.listen()}/api/v1/models/chat`;
});
afterEach(async () => {
  await server.close();
  runtime.close();
  await rm(root, { recursive: true, force: true });
});

const ask = (body: unknown, key = 'owner-key') =>
  fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
const hi = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];

it('answers with the model, then says why it cannot', async () => {
  const tools = [{ name: 'look', description: '', parameters: { type: 'object', properties: { at: {} } } }];
  const good = await (await ask({ model: 'm', messages: hi, tools })).text();
  expect(good).toContain('"text":"hello"');
  expect(good).toContain('"type":"done"');
  expect(good).not.toContain('provider-only');
  expect(seen[0]).toMatchObject({ model: 'm', messages: hi, tools });

  const bad = await (await ask({ model: 'm', messages: hi })).text(); // the mock has no second answer
  expect(bad).toContain('"type":"error"');
});

it('refuses a wrong key, a wrong body and a picture from an address', async () => {
  expect((await ask({ model: 'm', messages: hi }, 'other')).status).toBe(401);
  expect((await ask({ model: 'm', messages: [] })).status).toBe(400);
  expect((await ask({ model: 'm', messages: hi, signal: 1 })).status).toBe(400);
  const image = [{ role: 'user', content: [{ type: 'image', url: 'http://10.0.0.1/a.png', mimeType: 'image/png' }] }];
  expect((await ask({ model: 'm', messages: image })).status).toBe(400);
  expect(seen).toHaveLength(0);
});
