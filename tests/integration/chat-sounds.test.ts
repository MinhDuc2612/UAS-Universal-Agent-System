import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import type { ChatView, Picture } from '../../src/control/chat/contract.js';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { PictureStudio } from '../../src/control/chat/pictures.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { HostShell } from '../../src/security/sandbox.js';
import { fakeComfy, fakeVoice, WAV } from '../fixtures/fake-comfy.js';

let dir: string;
let comfy: string;
let runtime: UasRuntime;
let engine: ChatEngine;
let steps: (string | { tool: string; input: Record<string, unknown> })[];
let requests: ChatRequest[];
let free: number;
let on: boolean;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = Record<string, any>;
const lines = (file: string): Line[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Line)
    : [];
const spoken = () => lines(join(dir, 'spoken.jsonl'));
const sung = () => lines(join(comfy, 'seen.jsonl')).filter((s) => s['prompt'] !== undefined);
const sounds = (chat: ChatView): Picture[] =>
  chat.turns.flatMap((t) => t.items.flatMap((i) => (i.type === 'picture' ? [i.picture] : [])));
const idle = (id: string) => vi.waitFor(() => expect(engine.view(id).state).toBe('idle'), { timeout: 15_000 });
const chat = (): string => engine.create({ cwd: join(dir, 'work') }).id;
const ask = async (id: string, text: string): Promise<Picture> => {
  await engine.send(id, { text });
  await idle(id);
  return sounds(engine.view(id)).at(-1)!;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uas-sounds-'));
  mkdirSync(join(dir, 'work'));
  comfy = fakeComfy(dir);
  fakeVoice(dir);
  [steps, requests, free, on] = [[], [], 20e9, true];
  const provider = {
    async chat(): Promise<never> {
      throw new Error('not used');
    },
    async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request);
      if (request.model === 'plain' && request.tools !== undefined) throw new Error('plain does not support tools');
      const step = steps.shift() ?? 'ok';
      yield {
        type: 'done',
        response: {
          model: 'm',
          content:
            typeof step === 'string'
              ? [{ type: 'text', text: step }]
              : [{ type: 'toolCall', id: `c${requests.length}`, name: step.tool, input: step.input }],
          stopReason: typeof step === 'string' ? 'end' : 'toolCall',
          usage: { inputTokens: 10, outputTokens: 1 },
        },
      };
    },
    async listModels() {
      const capabilities = { toolCalling: true, streaming: true, multimodal: true, structuredOutput: false };
      const model = { capabilities, maxContextTokens: 100_000, pictures: 'no' as const };
      return ['m', 'plain'].map((id) => ({ id, name: id, ...model }));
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
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    pictures: new PictureStudio({
      dir: join(dir, 'home/pictures'),
      settings: () => ({ on, folder: comfy }),
      freeBytes: async () => free,
    }),
    downloads: join(dir, 'Downloads'),
  });
});
afterEach(async () => {
  engine.close();
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('voice and songs in the chat', () => {
  it('/voice reads the words out loud, without ComfyUI and without the keys of UAS', async () => {
    vi.stubEnv('SOME_API_KEY', 'x');
    const id = chat();
    const made = await ask(id, '/voice Hello there.\nSecond line.');
    vi.unstubAllEnvs();
    expect(made).toMatchObject({ state: 'done', prompt: 'Hello there.\nSecond line.', sound: { kind: 'voice' } });
    expect(made.path).toMatch(/\.wav$/);
    expect(engine.picture(id, made.id)).toEqual(WAV);
    expect(spoken()[0]).toMatchObject({ text: 'Hello there.\nSecond line.', seed: made.seed });
    expect(spoken()[0]!['env']).not.toContain('SOME_API_KEY');
    expect(lines(join(comfy, 'seen.jsonl'))).toEqual([]);
    expect(engine.savePicture(id, made.id)).toBe(join(dir, 'Downloads/Hello there Second line.wav'));
    // A copy of the chat has the sound too. A change is never a change of a sound.
    const copy = engine.branch(id);
    engine.remove(id);
    expect(readFileSync(sounds(engine.view(copy.id))[0]!.path!)).toEqual(WAV);
    steps = [{ tool: 'make_picture', input: { prompt: 'red', change: true } }, 'ok'];
    await engine.send(copy.id, { text: 'make it red' });
    await idle(copy.id);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('No picture to change');
  });

  it('the chat model writes a song, and wrong numbers do not reach ComfyUI', async () => {
    const id = chat();
    const input = { prompt: 'warm folk', lyrics: '[Verse]\nRain', seconds: 9000, bpm: 90, language: 'xx' };
    steps = [{ tool: 'make_song', input }, 'Here it is.'];
    const made = await ask(id, 'sing about rain');
    expect(made).toMatchObject({
      state: 'done',
      prompt: 'warm folk',
      sound: { kind: 'song', lyrics: '[Verse]\nRain' },
    });
    expect(made.path).toMatch(/\.mp3$/);
    expect(sung()[0]!['prompt'].yes.inputs).toMatchObject({
      tags: 'warm folk',
      lyrics: '[Verse]\nRain',
      duration: 180,
      bpm: 90,
      language: 'unknown',
    });
    expect(engine.view(id).turns[0]!.items.map((i) => i.type)).toEqual(['tool', 'picture', 'text']);
  });

  it('a model without tools asks with a line, and the line is not shown', async () => {
    const { id } = engine.create({ cwd: join(dir, 'work'), model: 'plain' });
    steps = ['Sure.\n/song happy pop\n[Verse]\nSun is up\n\n[Chorus]\nHey'];
    const made = await ask(id, 'a happy song');
    expect(made).toMatchObject({
      state: 'done',
      prompt: 'happy pop',
      sound: { kind: 'song', lyrics: '[Verse]\nSun is up\n\n[Chorus]\nHey' },
    });
    expect(engine.view(id).turns[0]!.items[0]).toEqual({ type: 'text', text: 'Sure.' });
  });

  it('too little memory for a song: it asks. A voice needs less, so it is made', async () => {
    free = 5e9;
    const id = chat();
    const song = await ask(id, '/song folk');
    expect(song).toMatchObject({ state: 'failed', memory: true });
    expect(song.problem).toContain('11 GB needed');
    engine.makePicture(id, { text: 'yes', prompt: 'folk', sound: song.sound, confirm: true });
    await idle(id);
    expect(sounds(engine.view(id)).at(-1)!.state).toBe('done');
    expect((await ask(id, '/voice Hi.')).state).toBe('done');
  });

  it('problems are plain words, Stop ends the program, and off means off', async () => {
    const id = chat();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await ask(id, '/voice break')).problem).toBe('The sound failed. Try again.');
    expect(quiet.mock.calls.join()).toContain('no Metal device');
    quiet.mockRestore();
    await engine.send(id, { text: '/voice slow' });
    await vi.waitFor(() => expect(sounds(engine.view(id)).at(-1)).toMatchObject({ step: 0, steps: 2 }));
    engine.stop(id);
    await idle(id);
    expect(sounds(engine.view(id)).at(-1)!.state).toBe('stopped');
    await vi.waitFor(() => expect(() => process.kill(spoken().at(-1)!['pid'] as number, 0)).toThrow());
    await expect(engine.send(id, { text: '/voice' })).rejects.toThrow('Write what to say');
    await expect(engine.send(id, { text: `/voice ${'a'.repeat(4001)}` })).rejects.toThrow('4000 characters');
    rmSync(join(dir, 'voice-env'), { recursive: true });
    expect((await ask(id, '/voice Hi.')).problem).toBe('The voice needs mlx-audio and the OmniVoice model.');
    rmSync(join(dir, 'AI-Models/comfyui/checkpoints'), { recursive: true });
    expect((await ask(id, '/song folk')).problem).toContain('ace_step_1.5_turbo_aio.safetensors');
    on = false;
    expect((await ask(id, '/song folk')).problem).toBe('Turn on Pictures in Settings first.');
    await engine.send(id, { text: 'hi' });
    await idle(id);
    expect(requests.at(-1)!.tools?.map((t) => t.name)).not.toContain('make_song');
  });
});
