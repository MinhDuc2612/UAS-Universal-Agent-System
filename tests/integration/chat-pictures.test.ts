/** Pictures in the chat, with a small fake ComfyUI: no model, no Python, almost no memory. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEvent, type ChatEvent, type ChatView, type Picture } from '../../src/control/chat/contract.js';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { isComfy, PictureStudio, recipe } from '../../src/control/chat/pictures.js';
import { UasConfigSchema, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, ContentBlock, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { HostShell } from '../../src/security/sandbox.js';
import { fakeComfy, PNG } from '../fixtures/fake-comfy.js';

type Step = string | { tool: string; input: Record<string, unknown> };
let dir: string;
let comfy: string;
let runtime: UasRuntime;
let engine: ChatEngine;
let studio: PictureStudio;
let steps: Step[];
let requests: ChatRequest[];
let free: number;
let on: boolean;
const seen = () =>
  existsSync(join(comfy, 'seen.jsonl'))
    ? readFileSync(join(comfy, 'seen.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, any>)
    : [];
const started = () => seen().filter((s) => s['argv'] !== undefined);
const jobs = () => seen().filter((s) => s['prompt'] !== undefined);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pictures = (chat: ChatView): Picture[] =>
  chat.turns.flatMap((t) => t.items.flatMap((i) => (i.type === 'picture' ? [i.picture] : [])));
const idle = (id: string) => vi.waitFor(() => expect(engine.view(id).state).toBe('idle'), { timeout: 15_000 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uas-pictures-Bố-'));
  comfy = join(dir, 'ComfyUI');
  mkdirSync(join(dir, 'work'));
  fakeComfy(dir);
  [steps, requests, free, on] = [[], [], 20e9, true];
  const provider = {
    async chat(): Promise<never> {
      throw new Error('not used');
    },
    async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request);
      const step = steps.shift() ?? 'ok';
      const content: ContentBlock[] =
        typeof step === 'string'
          ? [{ type: 'text', text: step }]
          : [{ type: 'toolCall', id: `c${requests.length}`, name: step.tool, input: step.input }];
      const stopReason = typeof step === 'string' ? 'end' : 'toolCall';
      yield {
        type: 'done',
        response: { model: 'm', content, stopReason, usage: { inputTokens: 10, outputTokens: 1 } },
      };
    },
    async listModels() {
      const capabilities = { toolCalling: true, streaming: true, multimodal: true, structuredOutput: false };
      return [{ id: 'm', name: 'm', capabilities, maxContextTokens: 100_000, pictures: 'no' as const }];
    },
  };
  const approvals = new ApprovalQueue();
  runtime = createRuntime({
    cwd: join(dir, 'work'),
    config: UasConfigSchema.parse({ homeDir: join(dir, 'home'), storage: { backend: 'memory' }, defaultModel: 'm' }),
    provider,
    approver: approvals.approver,
    storage: createStorage({ backend: 'memory' }),
    sandboxBackend: new HostShell(),
  });
  studio = new PictureStudio({
    dir: join(dir, 'home/pictures'),
    settings: () => ({ on, folder: comfy }),
    freeBytes: async () => free,
  });
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    pictures: studio,
    downloads: join(dir, 'Downloads'),
  });
});
afterEach(async () => {
  engine.close();
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});
const chat = (): string => engine.create({ cwd: join(dir, 'work') }).id;
const image = async (id: string, text: string): Promise<Picture> => {
  await engine.send(id, { text });
  await idle(id);
  return pictures(engine.view(id)).at(-1)!;
};

describe('pictures in the chat', () => {
  it('/image makes a picture without the chat model, and a window sees the same as a new one', async () => {
    const id = chat();
    let mirror: ChatView | undefined;
    engine.listen(id, (e: ChatEvent) => (mirror = applyEvent(mirror, e)));
    const made = await image(id, '/image wide a red fox');
    expect(made).toMatchObject({ state: 'done', shape: 'wide', prompt: 'a red fox' });
    expect(readFileSync(made.path!)).toEqual(PNG);
    expect(requests).toHaveLength(0);
    expect(engine.view(id).title).toBe('wide a red fox');
    expect(pictures(mirror!)).toEqual([made]);
    expect(jobs()[0]!['prompt'].start.inputs).toMatchObject({ width: 1024, height: 576 });
    // The chat model can read later what was made.
    await engine.send(id, { text: 'hi' });
    await idle(id);
    expect(JSON.stringify(requests[0]!.messages)).toContain('I made a picture without you: a red fox');
  });

  it('starts ComfyUI for this computer only, without the keys of UAS', async () => {
    process.env['UAS_TEST_API_KEY'] = 'secret';
    try {
      await image(chat(), '/image a fox');
    } finally {
      delete process.env['UAS_TEST_API_KEY'];
    }
    const { argv, env } = started()[0]!;
    expect(argv.join(' ')).toContain('--listen 127.0.0.1');
    expect(argv.join(' ')).toContain('--disable-all-custom-nodes --whitelist-custom-nodes ComfyUI-GGUF');
    expect(env).not.toContain('UAS_TEST_API_KEY');
  });

  it('the chat model makes one, then changes it, and its row and picture stay together', async () => {
    const id = chat();
    steps = [{ tool: 'make_picture', input: { prompt: 'A fox.', shape: 'tall' } }, 'Here it is.'];
    await engine.send(id, { text: 'draw a fox' });
    await idle(id);
    expect(engine.view(id).turns[0]!.items.map((i) => i.type)).toEqual(['tool', 'picture', 'text']);
    steps = [{ tool: 'make_picture', input: { prompt: 'Make the sky red.', change: true } }, 'Done.'];
    await engine.send(id, { text: 'red sky' });
    await idle(id);
    const [first, second] = pictures(engine.view(id));
    expect(second).toMatchObject({ state: 'done', from: first!.id });
    expect(jobs()[1]!['source']).toBe(PNG.toString('base64'));
    // One ComfyUI made both.
    expect(started()).toHaveLength(1);
  });

  it('a photo of the message is changed, and Again uses the same photo', async () => {
    const id = chat();
    const path = engine.upload(id, 'me.png', PNG);
    await engine.send(id, { text: '/image make it blue', files: [path] });
    await idle(id);
    const made = pictures(engine.view(id))[0]!;
    engine.makePicture(id, { text: 'Again', prompt: made.prompt, from: made.from });
    await idle(id);
    expect(jobs().map((j) => j['source'])).toEqual([PNG.toString('base64'), PNG.toString('base64')]);
  });

  it('too little memory: it says so, starts nothing, and goes on when the user says yes', async () => {
    free = 9e9;
    const id = chat();
    const made = await image(id, '/image a fox');
    expect(made).toMatchObject({ state: 'failed', memory: true });
    expect(made.problem).toContain('9');
    expect(started()).toHaveLength(0);
    engine.makePicture(id, { text: 'yes', prompt: 'a fox', confirm: true });
    await idle(id);
    expect(pictures(engine.view(id)).at(-1)!.state).toBe('done');
  });

  it('Stop ends ComfyUI at once and gives the memory back', async () => {
    writeFileSync(join(comfy, 'slow'), '');
    const id = chat();
    await engine.send(id, { text: '/image a fox' });
    await vi.waitFor(() => expect(jobs()).toHaveLength(1), { timeout: 10_000 });
    const pid = started()[0]!['pid'] as number;
    expect(alive(pid)).toBe(true);
    engine.stop(id);
    await idle(id);
    expect(engine.view(id).turns[0]!.state).toBe('stopped');
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  it('a ComfyUI that does not start, a missing model and a missing disk are plain messages', async () => {
    writeFileSync(join(comfy, 'broken'), '');
    const id = chat();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await image(id, '/image a fox')).problem).toBe('The picture failed. Try again.');
    expect(quiet.mock.calls.join()).toContain('No module named torch');
    quiet.mockRestore();
    rmSync(join(dir, 'AI-Models/comfyui/vae'), { recursive: true });
    expect((await image(id, '/image a fox')).problem).toContain('qwen_image_2.1_vae_bf16.safetensors');
    comfy = '/Volumes/NoSuchDisk/ComfyUI';
    expect((await image(id, '/image a fox')).problem).toBe('Connect the disk NoSuchDisk.');
  });

  it('off: no tool, and a clear answer', async () => {
    on = false;
    const id = chat();
    await engine.send(id, { text: 'hi' });
    await idle(id);
    expect(requests[0]!.tools?.map((t) => t.name)).not.toContain('make_picture');
    const made = await image(id, '/image a fox');
    expect(made.problem).toBe('m cannot do this. Turn on Pictures in Settings.');
  });

  it('save, branch and delete', async () => {
    const id = chat();
    const made = await image(id, '/image a red fox: "HI"!');
    expect(engine.savePicture(id, made.id)).toBe(join(dir, 'Downloads/a red fox HI.png'));
    expect(engine.savePicture(id, made.id)).toBe(join(dir, 'Downloads/a red fox HI 2.png'));
    expect(() => engine.picture(id, '../../secret')).toThrow('gone');
    const copy = engine.branch(id);
    engine.remove(id);
    expect(existsSync(made.path!)).toBe(false);
    expect(readFileSync(pictures(engine.view(copy.id))[0]!.path!)).toEqual(PNG);
    expect(readdirSync(join(dir, 'home/pictures/chats'))).toEqual([copy.id]);
  });

  it('two pictures wait for each other, and ComfyUI ends after the quiet time', async () => {
    const quick = new PictureStudio({
      dir: join(dir, 'quick'),
      settings: () => ({ on, folder: comfy }),
      freeBytes: async () => free,
      idleMs: 50,
    });
    const job = { prompt: 'x', shape: 'square', big: false, seed: 1, force: false, keep: true } as const;
    const signal = new AbortController().signal;
    await Promise.all([quick.make(job, signal, () => undefined), quick.make(job, signal, () => undefined)]);
    const pids = started().map((s) => s['pid'] as number);
    expect(pids).toHaveLength(1);
    await vi.waitFor(() => expect(alive(pids[0]!)).toBe(false));
  });

  it('recipes: big has more steps, a change keeps its fast part', () => {
    const job = { prompt: 'x', shape: 'square', big: true, seed: 5 } as const;
    expect(recipe(job)['paint']!.inputs).toMatchObject({ steps: 8, seed: 5 });
    expect(recipe(job, 'a.png')['fast']!.class_type).toBe('LoraLoaderModelOnly');
    expect(isComfy(join(dir, 'work'))).toBe(false);
  });

  it('API: settings check the folder, and the picture comes as PNG', async () => {
    const configDir = join(dir, 'global');
    updateGlobalConfig(configDir, { homeDir: join(dir, 'home') });
    vi.spyOn(runtime, 'reloadProviders').mockImplementation((config) => {
      vi.spyOn(runtime, 'config', 'get').mockReturnValue(config);
    });
    const server = new UasApiServer({ runtime, configDir, approvals: new ApprovalQueue(), apiKey: 'k', port: 0 });
    const port = await server.listen();
    const call = (path: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      expect((await call('/settings', { pictures: { on: true, folder: join(dir, 'work') } })).status).toBe(400);
      expect((await call('/settings', { pictures: { on: true, folder: comfy } })).status).toBe(200);
      expect(((await (await call('/settings')).json()) as any).pictures).toMatchObject({ on: true, folder: comfy });
      const made = await image(chat(), '/image a fox');
      const id = engine.list()[0]!.id;
      const png = await call(`/chats/${id}/pictures/${made.id}`);
      expect(png.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
      expect((await call(`/chats/${id}/pictures/nope`)).status).toBe(404);
      expect((await call(`/chats/${id}/pictures`, { text: 'x', prompt: 'x', shape: 'round' })).status).toBe(400);
    } finally {
      await server.close();
    }
  });
});
