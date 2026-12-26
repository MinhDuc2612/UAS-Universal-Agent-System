/** Who makes the picture: the chosen model when it can, else ComfyUI. Fake services only. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatView, Picture } from '../../src/control/chat/contract.js';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { PictureStudio } from '../../src/control/chat/pictures.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ModelInfo } from '../../src/intelligence/providers/interface.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { HostShell } from '../../src/security/sandbox.js';
import { fakeComfy, PNG } from '../fixtures/fake-comfy.js';

const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from('from the model')]);
type Body = Record<string, any>;
/** What the service does with each path. A number is an error status, with words. */
type Answer = Body | [status: number, words: string];
let service: (path: string, body: Body) => Answer;
let asked: { path: string; body: Body }[];
let says: Record<string, ModelInfo['pictures']>;
let model: string;
let on: boolean;
let dir: string;
let runtime: UasRuntime;
let engine: ChatEngine;

const picture = { data: [{ b64_json: WEBP.toString('base64') }], usage: { input_tokens: 5, output_tokens: 1000 } };
const words = (content: string): Body => ({
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
});
const drawn = (content = ''): Body => ({
  choices: [
    {
      message: {
        role: 'assistant',
        content,
        images: [{ type: 'image_url', image_url: { url: `data:image/webp;base64,${WEBP.toString('base64')}` } }],
      },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 10, cost: 0.04 },
});
const BLOCKED = "The GPU provider's safety filter blocked this request. Use UAS's AI instead?";
const NOT_FOUND: Answer = [404, 'no such address'];
/** A server for chats: it has no picture address, and may not know `modalities`. */
const textService = (path: string, body: Body): Answer =>
  path === '/chat/completions' ? words(body['modalities'] ? 'NO' : 'hello') : NOT_FOUND;

/** The same answer, as a stream. */
function sse(body: Body): string {
  const { message, finish_reason } = body['choices'][0];
  return `data: ${JSON.stringify({ choices: [{ delta: message, finish_reason }], usage: body['usage'] })}\n\ndata: [DONE]\n\n`;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uas-picture-models-'));
  mkdirSync(join(dir, 'work'));
  fakeComfy(dir);
  [asked, says, model, on, service] = [[], {}, 'zorblax-9', true, textService];
  const adapter = new OpenAIAdapter({
    baseUrl: 'https://models.test',
    fetch: async (url, init) => {
      const path = url.replace('https://models.test/v1', '');
      if (path === '/models')
        return Response.json({
          data: ['zorblax-9', 'super-image-painter', 'qwen4'].map((id) => ({
            id,
            ...(says[id] !== undefined
              ? {
                  architecture: {
                    output_modalities: { no: ['text'], yes: ['text', 'image'], only: ['image'] }[says[id]],
                  },
                }
              : {}),
          })),
        });
      const body = JSON.parse(init!.body!) as Body;
      asked.push({ path, body });
      const answer = service(path, body);
      if (Array.isArray(answer)) return Response.json({ error: { message: answer[1] } }, { status: answer[0] });
      return body['stream'] === true ? new Response(sse(answer)) : Response.json(answer);
    },
  });
  const router = new ModelRouter({ rules: [{ match: /^/, provider: 'openai' }] }).register(adapter);
  const approvals = new ApprovalQueue();
  runtime = createRuntime({
    cwd: join(dir, 'work'),
    config: UasConfigSchema.parse({ homeDir: join(dir, 'home'), storage: { backend: 'memory' } }),
    provider: router,
    approver: approvals.approver,
    storage: createStorage({ backend: 'memory' }),
    sandboxBackend: new HostShell(),
  });
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    pictures: new PictureStudio({
      dir: join(dir, 'home/pictures'),
      settings: () => ({ on, folder: join(dir, 'ComfyUI') }),
      freeBytes: async () => 20e9,
    }),
    downloads: join(dir, 'Downloads'),
  });
});
afterEach(async () => {
  engine.close();
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

const chat = (): string => engine.create({ cwd: join(dir, 'work'), model }).id;
const pictures = (view: ChatView): Picture[] =>
  view.turns.flatMap((t) => t.items.flatMap((i) => (i.type === 'picture' ? [i.picture] : [])));
const send = async (id: string, text: string, files: string[] = []): Promise<Picture | undefined> => {
  await engine.send(id, { text, files });
  await vi.waitFor(() => expect(engine.view(id).state).toBe('idle'), { timeout: 15_000 });
  return pictures(engine.view(id)).at(-1);
};
const file = (p: Picture | undefined): Buffer => readFileSync(p!.path!);
const comfyRan = (): boolean => existsSync(join(dir, 'ComfyUI/seen.jsonl'));

describe('the chosen model makes the picture when it can', () => {
  it('finds a picture model with a nonsense name by one try, and remembers it', async () => {
    service = (path) => (path === '/images/generations' ? picture : [400, 'This is not a chat model']);
    const id = chat();
    const made = await send(id, '/image wide a red fox');
    expect(made).toMatchObject({ state: 'done', by: 'zorblax-9', shape: 'wide' });
    expect(file(made)).toEqual(WEBP);
    expect(asked[0]!.body).toMatchObject({ model: 'zorblax-9', prompt: 'a red fox', size: '1536x1024' });
    expect(engine.pictureState({ id: 'zorblax-9' } as ModelInfo)).toEqual({ makesPictures: true });
    expect(comfyRan()).toBe(false);
    expect(engine.savePicture(id, made!.id)).toMatch(/a red fox\.webp$/);
  });

  /** Pictures that the model was asked for: each try begins at the picture address. */
  const tries = (): number => asked.filter((a) => a.path === '/images/generations').length;
  const push = async (id: string, own = true): Promise<Picture> => {
    engine.makePicture(id, { text: 'Try it', prompt: 'a fox', own });
    await vi.waitFor(() => expect(engine.view(id).state).toBe('idle'), { timeout: 15_000 });
    return pictures(engine.view(id)).at(-1)!;
  };

  it('two tries in a row without a picture: ComfyUI does this one and all after it', async () => {
    model = 'super-image-painter';
    const id = chat();
    const first = await send(id, '/image a fox');
    expect(file(first)).toEqual(PNG);
    expect(first).toMatchObject({ state: 'done', cannot: model });
    expect(tries()).toBe(2);
    expect(engine.pictureState({ id: model } as ModelInfo)).toEqual({ makesPictures: false });
    const again = await send(id, '/image a cat');
    expect(again?.by).toBeUndefined();
    expect(again?.note).toBeUndefined();
    expect(tries()).toBe(2);
  });

  it('one miss is not a "no": the second try makes it', async () => {
    let calls = 0;
    service = (path) => (path === '/images/generations' && ++calls > 1 ? picture : NOT_FOUND);
    expect(await send(chat(), '/image a fox')).toMatchObject({ by: 'zorblax-9' });
    expect(comfyRan()).toBe(false);
  });

  it('the user says that it can: one last try, then UAS says it still cannot', async () => {
    const id = chat();
    await send(id, '/image a fox');
    asked = [];
    const still = await push(id);
    expect(still).toMatchObject({
      state: 'failed',
      problem: 'I tried again. zorblax-9 cannot make this picture.',
    });
    expect(still.cannot).toBeUndefined();
    expect(tries()).toBe(1);
    service = (path) => (path === '/images/generations' ? picture : NOT_FOUND);
    expect(await push(id)).toMatchObject({ state: 'done', by: 'zorblax-9' });
    expect(await send(id, '/image a cat')).toMatchObject({ by: 'zorblax-9' });
  });

  it('it made pictures before and now says no: UAS says whose block it is, and it can still make them', async () => {
    service = (path) => (path === '/images/generations' ? picture : NOT_FOUND);
    const id = chat();
    await send(id, '/image a fox');
    service = (path) => (path === '/chat/completions' ? words('I will not draw this.') : NOT_FOUND);
    expect((await send(id, '/image a bad fox'))?.problem).toBe(BLOCKED);
    expect(engine.pictureState({ id: model } as ModelInfo).makesPictures).toBe(true);
  });

  it('a chat model that answers with pictures: the cost counts, and it changes a photo too', async () => {
    service = (path, body) =>
      path !== '/chat/completions' ? NOT_FOUND : body['modalities'] ? drawn() : words('hello');
    const id = chat();
    expect(await send(id, '/image tall a fox')).toMatchObject({ by: 'zorblax-9' });
    expect(asked.at(-1)!.body).toMatchObject({ modalities: ['image', 'text'], image_config: { aspect_ratio: '9:16' } });
    expect(engine.view(id).costUsd).toBeCloseTo(0.04);
    expect(engine.view(id).turns[0]!.costUsd).toBeCloseTo(0.04);
    const photo = join(dir, 'work/photo.png');
    writeFileSync(photo, PNG);
    expect(await send(id, '/image make it blue', [photo])).toMatchObject({ by: 'zorblax-9' });
    expect(JSON.stringify(asked.at(-1)!.body)).toContain(PNG.toString('base64'));
    expect(comfyRan()).toBe(false);
  });

  it('can make but not change: ComfyUI does the change', async () => {
    service = (path) => (path === '/images/generations' ? picture : NOT_FOUND);
    const id = chat();
    const first = await send(id, '/image a fox');
    engine.makePicture(id, { text: 'red', prompt: 'red', from: first!.id });
    await vi.waitFor(() => expect(engine.view(id).state).toBe('idle'), { timeout: 15_000 });
    const changed = pictures(engine.view(id)).at(-1)!;
    expect(file(changed)).toEqual(PNG);
    expect(changed.by).toBeUndefined();
    expect(await send(id, '/image a cat')).toMatchObject({ by: 'zorblax-9' });
  });

  it('leaves out a field that the service does not know', async () => {
    service = (path, body) => {
      if (path !== '/images/generations') return NOT_FOUND;
      const wrong = ['response_format', 'size'].find((key) => key in body);
      return wrong === undefined ? picture : [400, `Unknown parameter: '${wrong}'.`];
    };
    expect(await send(chat(), '/image a fox')).toMatchObject({ by: 'zorblax-9' });
    expect(asked).toHaveLength(3);
  });

  it('trouble is not a "no": ComfyUI makes this one and the reason shows', async () => {
    service = () => [402, 'You have no credit left'];
    const id = chat();
    const made = await send(id, '/image a fox');
    expect(file(made)).toEqual(PNG);
    expect(made?.note).toContain('This computer made it instead.');
    service = (path) => (path === '/images/generations' ? picture : NOT_FOUND);
    expect(await send(id, '/image a fox')).toMatchObject({ by: 'zorblax-9' });
  });

  it('a refusal: UAS says whose block it is, and nobody else tries', async () => {
    service = () => [400, 'Your request was rejected by our safety system.'];
    const id = chat();
    const made = await send(id, '/image a red fox');
    expect(made).toMatchObject({ state: 'failed', by: 'zorblax-9' });
    expect(made?.problem).toBe(BLOCKED);
    expect(comfyRan()).toBe(false);
    expect(made?.refused).toBe(true);
    // "No" is a normal message, and then a late "yes" is one too.
    service = (path) => (path === '/chat/completions' ? words('OK.') : NOT_FOUND);
    await send(id, 'no');
    await send(id, 'yes');
    expect(comfyRan()).toBe(false);
    // "Yes": this computer makes it, and the service is not asked again.
    service = () => [400, 'Your request was rejected by our safety system.'];
    await send(id, '/image wide a red fox');
    asked = [];
    const here = await send(id, 'Yes!');
    expect(here).toMatchObject({ state: 'done', prompt: 'a red fox', shape: 'wide' });
    expect(file(here)).toEqual(PNG);
    expect(asked).toHaveLength(0);
  });

  it('what the provider says needs no try', async () => {
    service = (path) => (path === '/images/generations' ? picture : words('hello'));
    says['qwen4'] = 'no';
    model = 'qwen4';
    const id = chat();
    expect(await send(id, '/image a fox')).toMatchObject({ cannot: 'qwen4' });
    expect(asked).toHaveLength(0);
    expect(await push(id)).toMatchObject({ by: 'qwen4' });
  });

  it('works with Pictures off: a picture model still does, a text model says what to do', async () => {
    on = false;
    const id = chat();
    expect((await send(id, '/image a fox'))?.problem).toBe('zorblax-9 cannot do this. Turn on Pictures in Settings.');
    expect(await send(id, '/image a fox')).toMatchObject({ state: 'failed', cannot: 'zorblax-9' });
    service = (path) => (path === '/images/generations' ? picture : NOT_FOUND);
    expect(await push(id)).toMatchObject({ by: 'zorblax-9' });
  });
});

describe('normal messages', () => {
  it('a photo to change and a model that cannot see: it passes the wish on, and ComfyUI changes the photo', async () => {
    const photo = join(dir, 'work/photo.png');
    writeFileSync(photo, PNG);
    let calls = 0;
    const call = { name: 'make_picture', arguments: JSON.stringify({ prompt: 'a red sky', change: true }) };
    service = (path, body) => {
      if (path !== '/chat/completions') return NOT_FOUND;
      if (body['modalities'] !== undefined) return words('NO');
      if (++calls === 1) return words('Which red?');
      if (calls > 2) return words('Here it is.');
      const tool_calls = [{ index: 0, id: 'c1', type: 'function', function: call }];
      return { choices: [{ message: { role: 'assistant', content: '', tool_calls }, finish_reason: 'tool_calls' }] };
    };
    const id = chat();
    // A question first: the photo is still there for the next message.
    expect(await send(id, 'make the sky red', [photo])).toBeUndefined();
    const made = await send(id, 'dark red');
    expect(made).toMatchObject({ state: 'done', prompt: 'a red sky', cannot: 'zorblax-9' });
    expect(file(made)).toEqual(PNG);
    expect(made?.from).toBeDefined();
    expect(JSON.stringify(asked[0]!.body['messages'])).toContain('You cannot see it');
    expect(JSON.stringify(asked[0]!.body)).not.toContain(PNG.toString('base64'));
    // Nobody can make pictures: then it is the old answer.
    on = false;
    await expect(engine.send(id, { text: 'again', files: [photo] })).rejects.toThrow("can't see images");
  });

  it('a model that makes only pictures: the first message finds it out, the next goes straight there', async () => {
    service = (path) => (path === '/images/generations' ? picture : [404, 'This is not a chat model']);
    const id = chat();
    expect(await send(id, 'a red fox')).toMatchObject({ state: 'done', by: 'zorblax-9', prompt: 'a red fox' });
    expect(engine.view(id).turns[0]).toMatchObject({ state: 'done', problem: undefined });
    asked = [];
    await send(id, 'a blue fox');
    expect(asked.map((a) => a.path)).toEqual(['/images/generations']);
    expect(pictures(engine.view(id))).toHaveLength(2);
  });

  it('a normal error stays the error it was', async () => {
    service = () => [401, 'Wrong key'];
    const id = chat();
    expect(await send(id, 'hi')).toBeUndefined();
    expect(engine.view(id).turns[0]!.state).toBe('failed');
    expect(asked.every((a) => a.path === '/chat/completions')).toBe(true);
  });

  it('a picture inside a normal answer shows, and is not kept in the messages', async () => {
    service = () => drawn('Here is your fox.');
    const id = chat();
    expect(await send(id, 'draw a fox')).toMatchObject({ by: 'zorblax-9' });
    const turn = engine.view(id).turns[0]!;
    expect(turn.items.map((i) => i.type)).toEqual(['text', 'picture']);
    expect(engine.pictureState({ id: model } as ModelInfo).makesPictures).toBe(true);
    expect(JSON.stringify(runtime.sessions.getSession(id)!.messages)).not.toContain(WEBP.toString('base64'));
    // Only a picture: the next message still works, and no odd text shows.
    service = () => drawn();
    await send(id, 'another');
    expect(engine.view(id).turns[1]!.items.map((i) => i.type)).toEqual(['picture']);
    // It can chat, so one error does not turn it into a model that makes only pictures.
    service = (path) => (path === '/images/generations' ? picture : [400, 'This chat is too long']);
    await send(id, 'hello');
    expect(engine.view(id).turns[2]!.state).toBe('failed');
  });

  it('a model without tools still chats, and asks for a picture with a line', async () => {
    model = 'qwen4';
    service = (path, body) => {
      if (path !== '/chat/completions') return NOT_FOUND;
      if (body['tools'] !== undefined) return [400, 'qwen4 does not support tools'];
      if (body['modalities'] !== undefined) return words('NO');
      return words('Sure.\n/image wide A red fox in the snow');
    };
    const id = chat();
    const made = await send(id, 'please draw a fox');
    expect(made).toMatchObject({ state: 'done', shape: 'wide', prompt: 'A red fox in the snow' });
    expect(file(made)).toEqual(PNG);
    expect(engine.view(id).turns[0]!.items[0]).toEqual({ type: 'text', text: 'Sure.' });
    expect(JSON.stringify(asked[1]!.body['messages'])).toContain('starts with /image');
    // It asks with tools only once.
    asked = [];
    await send(id, 'one more');
    expect(asked.some((a) => a.body['tools'] !== undefined)).toBe(false);
  });
});
