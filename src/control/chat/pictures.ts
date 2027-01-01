/**
 * UAS — Pictures and songs in the chat (the voice is in `voice.ts`). UAS runs the user's own ComfyUI in the
 * background, on this computer only, with the models where they are. It sends only the recipes in this file: a chat
 * model picks the words and the shape, never a part of ComfyUI.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { homedir, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parseVmStat } from '../../infrastructure/resource-cost/hardware.js';
import { PlainError } from '../messages/plain.js';
import type { PictureShape, Sound } from './contract.js';
import { makeThere } from './share.js';
import { findVoice, speak } from './voice.js';

/** About the same number of points in each shape, so each takes about the same time. */
const SIZES: Record<
  PictureShape,
  { readonly fast: readonly [number, number]; readonly big: readonly [number, number] }
> = {
  square: { fast: [768, 768], big: [1024, 1024] },
  wide: { fast: [1024, 576], big: [1360, 768] },
  tall: { fast: [576, 1024], big: [768, 1360] },
};
const FILES = {
  make: 'Qwen-Image-2.1-Turbo-Q8_0.gguf',
  makeText: 'Qwen-Image-2.1-Turbo-Uncensored-AD-Q5_K.gguf',
  makeVae: 'vae/qwen_image_2.1_vae_bf16.safetensors',
  change: 'qwen-image-edit-2511-Q4_K_M.gguf',
  changeFast: 'Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors',
  changeText: 'split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors',
  changeVae: 'split_files/vae/qwen_image_vae.safetensors',
  song: 'ace_step_1.5_turbo_aio.safetensors',
} as const;
/** Where ComfyUI looks for each kind of model. */
const FOLDERS = {
  diffusion_models: ['diffusion_models', 'unet'],
  text_encoders: ['text_encoders', 'clip'],
  vae: ['vae'],
  loras: ['loras', 'Lora'],
  checkpoints: ['checkpoints'],
} as const;
/** The text part of the model alone takes 10 GB. With less than this free, the whole Mac gets slow. */
const NEEDS_BYTES = { picture: 13e9, song: 11e9, voice: 2e9 };
/** The languages that the song model knows. */
const SUNG =
  'ar az bg bn ca cs da de el en es fa fi fr he hi hr ht hu id is it ja ko la lt ms ne nl no pa pl pt ro ru sa sk sr sv sw ta te th tl tr uk ur vi yue zh'.split(
    ' '
  );
const KEYS = ['C major', 'A minor', 'G major', 'E minor', 'D major', 'F major'];
const between = (low: number, n: number, high: number): number => Math.round(Math.min(high, Math.max(low, n)));
const START_MS = 180_000;
const IDLE_MS = 10 * 60_000;

export interface PictureJob {
  readonly prompt: string;
  readonly shape: PictureShape;
  readonly sound?: Sound | undefined;
  /** Bigger, with more steps. */
  readonly big: boolean;
  readonly seed: number;
  /** The picture to change. Without it: a new picture. */
  readonly source?: Buffer | undefined;
  /** The user said yes to little free memory. */
  readonly force: boolean;
  /** Keep the models ready for the next picture. False when a local chat model needs the memory. */
  readonly keep: boolean;
}
export interface StudioOptions {
  /** `<home>/pictures`: its log, its paths file and the files of the running job. */
  readonly dir: string;
  readonly settings: () => {
    readonly on: boolean;
    readonly folder?: string | undefined;
    /** The code of another computer that makes them. */
    readonly code?: string | undefined;
  };
  /** For tests. */
  readonly freeBytes?: () => Promise<number | undefined>;
  readonly idleMs?: number;
}

type Graph = Record<string, { readonly class_type: string; readonly inputs: Record<string, unknown> }>;
const node = (class_type: string, inputs: Record<string, unknown>): Graph[string] => ({ class_type, inputs });

function songRecipe(style: string, song: Extract<Sound, { kind: 'song' }>, seed: number): Graph {
  const seconds = between(10, song.seconds ?? 60, 180);
  return {
    model: node('CheckpointLoaderSimple', { ckpt_name: FILES.song }),
    shift: node('ModelSamplingAuraFlow', { model: ['model', 0], shift: 3 }),
    yes: node('TextEncodeAceStepAudio1.5', {
      clip: ['model', 1],
      tags: style,
      lyrics: song.lyrics?.trim() || '[Instrumental]',
      seed,
      bpm: between(40, song.bpm ?? 110, 220),
      duration: seconds,
      timesignature: '4',
      language: SUNG.find((l) => l === song.language) ?? 'unknown',
      keyscale: KEYS[seed % KEYS.length],
      generate_audio_codes: true,
      cfg_scale: 2,
      temperature: 0.85,
      top_p: 0.9,
      top_k: 0,
      min_p: 0,
    }),
    no: node('ConditioningZeroOut', { conditioning: ['yes', 0] }),
    start: node('EmptyAceStep1.5LatentAudio', { seconds, batch_size: 1 }),
    paint: node('KSampler', {
      seed,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1,
      steps: 8,
      model: ['shift', 0],
      positive: ['yes', 0],
      negative: ['no', 0],
      latent_image: ['start', 0],
    }),
    audio: node('VAEDecodeAudio', { samples: ['paint', 0], vae: ['model', 2] }),
    save: node('SaveAudioMP3', { audio: ['audio', 0], filename_prefix: 'uas', quality: 'V0' }),
  };
}

/** The recipe for one job. `source` is a file name in ComfyUI's input folder. */
export function recipe(job: Pick<PictureJob, 'prompt' | 'shape' | 'big' | 'seed' | 'sound'>, source?: string): Graph {
  if (job.sound?.kind === 'song') return songRecipe(job.prompt, job.sound, job.seed);
  const sampler = { seed: job.seed, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 };
  if (source === undefined) {
    const [width, height] = SIZES[job.shape][job.big ? 'big' : 'fast'];
    return {
      model: node('UnetLoaderGGUF', { unet_name: FILES.make }),
      text: node('CLIPLoaderGGUF', { clip_name: FILES.makeText, type: 'qwen_image' }),
      vae: node('VAELoader', { vae_name: FILES.makeVae }),
      start: node('EmptySD3LatentImage', { width, height, batch_size: 1 }),
      yes: node('CLIPTextEncode', { clip: ['text', 0], text: job.prompt }),
      no: node('CLIPTextEncode', { clip: ['text', 0], text: '' }),
      paint: node('KSampler', {
        ...sampler,
        steps: job.big ? 8 : 4,
        model: ['model', 0],
        positive: ['yes', 0],
        negative: ['no', 0],
        latent_image: ['start', 0],
      }),
      image: node('VAEDecode', { samples: ['paint', 0], vae: ['vae', 0] }),
      save: node('SaveImage', { images: ['image', 0], filename_prefix: 'uas' }),
    };
  }
  const words = (prompt: string): Graph[string] =>
    node('TextEncodeQwenImageEditPlus', { clip: ['text', 0], vae: ['vae', 0], image1: ['small', 0], prompt });
  return {
    base: node('UnetLoaderGGUF', { unet_name: FILES.change }),
    fast: node('LoraLoaderModelOnly', { model: ['base', 0], lora_name: FILES.changeFast, strength_model: 1 }),
    shift: node('ModelSamplingAuraFlow', { model: ['fast', 0], shift: 3 }),
    model: node('CFGNorm', { model: ['shift', 0], strength: 1 }),
    text: node('CLIPLoader', { clip_name: FILES.changeText, type: 'qwen_image', device: 'default' }),
    vae: node('VAELoader', { vae_name: FILES.changeVae }),
    source: node('LoadImage', { image: source }),
    small: node('ImageScaleToTotalPixels', {
      image: ['source', 0],
      upscale_method: 'lanczos',
      megapixels: 0.5,
      resolution_steps: 1,
    }),
    yes: words(job.prompt),
    no: words(''),
    start: node('VAEEncode', { pixels: ['small', 0], vae: ['vae', 0] }),
    paint: node('KSampler', {
      ...sampler,
      steps: 4,
      model: ['model', 0],
      positive: ['yes', 0],
      negative: ['no', 0],
      latent_image: ['start', 0],
    }),
    image: node('VAEDecode', { samples: ['paint', 0], vae: ['vae', 0] }),
    save: node('SaveImage', { images: ['image', 0], filename_prefix: 'uas' }),
  };
}

export const isComfy = (folder: string): boolean => existsSync(join(folder, 'main.py')) && python(folder) !== undefined;
const python = (folder: string): string | undefined =>
  [
    ...['.venv/bin/python', 'venv/bin/python', '.venv/Scripts/python.exe', 'venv/Scripts/python.exe'],
    '../python_embeded/python.exe', // the portable ComfyUI for Windows, spelled like that
  ]
    .map((p) => join(folder, p))
    .find((p) => existsSync(p));

/** A ComfyUI in the home folder or at the top of a connected disk. */
export function findComfy(): string | undefined {
  let disks: string[] = [];
  try {
    disks = readdirSync('/Volumes').map((d) => join('/Volumes', d));
  } catch {
    // Not a Mac.
  }
  return [homedir(), ...disks].map((d) => join(d, 'ComfyUI')).find(isComfy);
}

/** The folder with the models: ComfyUI's own, or `AI-Models/comfyui` next to it. */
function modelsOf(
  folder: string,
  needed: readonly (readonly [keyof typeof FOLDERS, string])[],
  problem: 'pic.noModel' | 'snd.noModel'
): string {
  let missing = '';
  for (const root of [join(dirname(folder), 'AI-Models', 'comfyui'), join(folder, 'models')]) {
    const lost = needed.find(([kind, name]) => !FOLDERS[kind].some((sub) => existsSync(join(root, sub, name))));
    if (lost === undefined) return root;
    missing ||= lost[1];
  }
  throw new PlainError(problem, { name: basename(missing) });
}

async function macFree(): Promise<number | undefined> {
  if (platform() !== 'darwin') return undefined; // a graphics card has its own memory
  return promisify(execFile)('vm_stat').then(
    (r) => parseVmStat(r.stdout),
    () => undefined
  );
}
const freePort = (): Promise<number> =>
  new Promise((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

/** One ComfyUI and one picture at a time. */
export class PictureStudio {
  private running: { readonly child: ChildProcess; readonly url: string } | undefined;
  private line: Promise<unknown> = Promise.resolve();
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly options: StudioOptions) {}

  get on(): boolean {
    return this.options.settings().on;
  }
  /** Another computer makes them. */
  get there(): boolean {
    return this.options.settings().code !== undefined;
  }

  /** The picture or sound as a file. They wait for each other. */
  make(job: PictureJob, signal: AbortSignal, onStep: (step: number, steps: number) => void): Promise<Buffer> {
    const { code } = this.options.settings();
    if (code !== undefined) return makeThere(code, job, signal, onStep);
    const run = this.line.then(() =>
      (job.sound?.kind === 'voice' ? this.speak : this.run).call(this, job, signal, onStep)
    );
    this.line = run.catch(() => undefined);
    // A picture that still waits stops at once too.
    const stopped = new Promise<never>((_, stop) => {
      const end = (): void => stop(new Error('stopped'));
      if (signal.aborted) end();
      else signal.addEventListener('abort', end, { once: true });
    });
    return Promise.race([run, stopped]);
  }

  close(): void {
    clearTimeout(this.idle);
    this.running?.child.kill('SIGKILL'); // it holds nothing that must be saved
    this.running = undefined;
    rmSync(this.path('pid'), { force: true });
  }

  private path(name: string): string {
    return join(this.options.dir, name);
  }

  /** The voice needs no ComfyUI, and little memory. */
  private async speak(job: PictureJob, signal: AbortSignal, onStep: (n: number, of: number) => void): Promise<Buffer> {
    signal.throwIfAborted();
    const folder = this.options.settings().folder;
    // Not on every connected disk: UAS runs the program that it finds.
    const voice = findVoice([...(folder === undefined ? [] : [dirname(folder)]), homedir()]);
    if (voice === undefined) throw new PlainError('snd.noVoice');
    if (!job.force) await this.checkMemory(signal, NEEDS_BYTES.voice);
    mkdirSync(this.path('out'), { recursive: true, mode: 0o700 });
    const files = { out: this.path('out/voice.wav'), log: this.path('voice.log') };
    try {
      return await speak(voice, { text: job.prompt, seed: job.seed, ...files }, signal, onStep);
    } catch {
      signal.throwIfAborted();
      throw new PlainError('snd.failed', {}, this.logEnd('voice.log'));
    } finally {
      rmSync(files.out, { force: true });
    }
  }

  private async run(job: PictureJob, signal: AbortSignal, onStep: (n: number, of: number) => void): Promise<Buffer> {
    signal.throwIfAborted();
    clearTimeout(this.idle);
    // To stop a picture is to stop ComfyUI: one step can take a minute, and this gives the memory back now.
    const stop = (): void => this.close();
    signal.addEventListener('abort', stop, { once: true });
    let kept = false;
    try {
      const at = this.find(job);
      mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
      for (const d of ['in', 'out', 'temp', 'user']) mkdirSync(this.path(d), { recursive: true });
      const url = this.running?.url ?? (await this.start(at, job, signal));
      const image = await this.paint(url, job, signal, onStep);
      kept = job.keep;
      return image;
    } finally {
      signal.removeEventListener('abort', stop);
      if (kept) this.idle = setTimeout(() => this.close(), this.options.idleMs ?? IDLE_MS).unref();
      else this.close();
      for (const d of ['in', 'out', 'temp']) rmSync(this.path(d), { recursive: true, force: true });
    }
  }

  /** ComfyUI and the models of this job, or what the user must do first. */
  private find(job: PictureJob): { readonly folder: string; readonly models: string } {
    const folder = this.options.settings().folder ?? findComfy();
    if (folder === undefined) throw new PlainError('pic.noComfy');
    const disk = /^\/Volumes\/([^/]+)/.exec(folder);
    if (disk !== null && !existsSync(disk[0])) throw new PlainError('pic.noDisk', { name: disk[1]! });
    if (!isComfy(folder)) throw new PlainError('pic.noComfy');
    const models = modelsOf(
      folder,
      job.sound !== undefined
        ? [['checkpoints', FILES.song]]
        : job.source === undefined
          ? [
              ['diffusion_models', FILES.make],
              ['text_encoders', FILES.makeText],
              ['vae', FILES.makeVae],
            ]
          : [
              ['diffusion_models', FILES.change],
              ['loras', FILES.changeFast],
              ['text_encoders', FILES.changeText],
              ['vae', FILES.changeVae],
            ],
      job.sound !== undefined ? 'snd.noModel' : 'pic.noModel'
    );
    return { folder, models };
  }

  private async start(
    { folder, models }: { readonly folder: string; readonly models: string },
    { force, sound }: PictureJob,
    signal: AbortSignal
  ): Promise<string> {
    this.endOld();
    if (!force) await this.checkMemory(signal, sound !== undefined ? NEEDS_BYTES.song : NEEDS_BYTES.picture);

    // JSON is YAML too. A list of folders is one per line there.
    const folders = Object.fromEntries(Object.entries(FOLDERS).map(([kind, subs]) => [kind, subs.join('\n')]));
    writeFileSync(this.path('paths.yaml'), JSON.stringify({ uas: { base_path: models, ...folders } }));
    const port = await freePort();
    const log = openSync(this.path('comfy.log'), 'w', 0o600);
    // No keys of UAS in its environment.
    const { PATH, HOME, TMPDIR, LANG, SYSTEMROOT, USERPROFILE, TEMP, TMP } = process.env;
    const child = spawn(
      python(folder)!,
      [
        'main.py',
        ...['--listen', '127.0.0.1', '--port', String(port)],
        ...['--extra-model-paths-config', this.path('paths.yaml')],
        ...['--input-directory', this.path('in'), '--output-directory', this.path('out')],
        ...['--temp-directory', this.path('temp'), '--user-directory', this.path('user')],
        ...['--database-url', 'sqlite:///:memory:'],
        ...['--disable-all-custom-nodes', '--whitelist-custom-nodes', 'ComfyUI-GGUF'],
        ...['--offline', '--disable-metadata', '--disable-auto-launch'],
      ],
      {
        cwd: folder,
        stdio: ['ignore', log, log],
        windowsHide: true,
        env: { PATH, HOME, TMPDIR, LANG, SYSTEMROOT, USERPROFILE, TEMP, TMP, PYTHONDONTWRITEBYTECODE: '1' },
      }
    );
    closeSync(log);
    const url = `http://127.0.0.1:${port}`;
    const running = { child, url };
    this.running = running;
    const gone = (): void => {
      if (this.running === running) this.running = undefined;
    };
    child.once('exit', gone).once('error', gone);
    if (child.pid !== undefined) writeFileSync(this.path('pid'), String(child.pid));
    for (const end = Date.now() + START_MS; Date.now() < end; await sleep(300, undefined, { signal })) {
      if (this.running !== running) break;
      const up = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(3000) }).then(
        (r) => r.ok,
        () => false
      );
      if (up) return url;
    }
    signal.throwIfAborted();
    throw new PlainError(sound !== undefined ? 'snd.failed' : 'pic.failed', {}, this.logEnd());
  }

  /** UAS was killed before: its ComfyUI may still be there and hold the memory. Windows ends it with UAS. */
  private endOld(): void {
    try {
      const pid = Number(readFileSync(this.path('pid'), 'utf8'));
      const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
      if (pid > 1 && command.includes(this.path('paths.yaml'))) process.kill(pid, 'SIGKILL');
    } catch {
      // There is none.
    }
  }

  /** A chat model that was just unloaded gives its memory back within some seconds. */
  private async checkMemory(signal: AbortSignal, need: number): Promise<void> {
    for (let i = 0; ; i++) {
      const free = await (this.options.freeBytes ?? macFree)();
      if (free === undefined || free >= need) return;
      if (i === 4) throw new PlainError('pic.memory', { free: Math.floor(free / 1e9), need: need / 1e9 });
      await sleep(this.options.freeBytes === undefined ? 1000 : 1, undefined, { signal });
    }
  }

  private async paint(
    url: string,
    job: PictureJob,
    signal: AbortSignal,
    onStep: (step: number, steps: number) => void
  ): Promise<Buffer> {
    const lost = (details?: string): PlainError =>
      new PlainError(job.sound !== undefined ? 'snd.failed' : 'pic.failed', {}, details ?? this.logEnd());
    const id = randomUUID();
    let source: string | undefined;
    if (job.source !== undefined) {
      source = `${id}.png`; // ComfyUI looks at the content, not at the name
      writeFileSync(join(this.path('in'), source), job.source, { mode: 0o600 });
    }
    // Only for the progress. The result comes from the history, so a lost socket loses nothing.
    const socket = new WebSocket(`${url.replace('http', 'ws')}/ws?clientId=${id}`);
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('message', (e) => {
      if (typeof e.data !== 'string') return;
      try {
        const { type, data } = JSON.parse(e.data) as { type: string; data: Record<string, unknown> };
        if (type === 'progress' && data['prompt_id'] === id && data['node'] === 'paint')
          onStep(Number(data['value']), Number(data['max']));
      } catch {
        // Not a message for us.
      }
    });
    try {
      const sent = await fetch(`${url}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: recipe(job, source), prompt_id: id, client_id: id }),
        signal,
      });
      if (!sent.ok) throw lost((await sent.text()).slice(0, 1000));
      for (;;) {
        await sleep(500, undefined, { signal });
        if (this.running === undefined) throw lost();
        const history = (await fetch(`${url}/history/${id}`, { signal }).then(
          (r) => r.json(),
          () => ({}) // busy: ask again. When it is gone, the check above ends this.
        )) as Record<
          string,
          { status?: { status_str?: string }; outputs?: Record<string, { images?: unknown[]; audio?: unknown[] }> }
        >;
        const done = history[id];
        if (done === undefined) continue;
        const saved = done.outputs?.['save'];
        const image = (saved?.images ?? saved?.audio)?.[0] as { filename: string; subfolder: string } | undefined;
        if (done.status?.status_str !== 'success' || image === undefined) throw lost();
        const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: 'output' });
        const file = await fetch(`${url}/view?${query.toString()}`, { signal });
        if (!file.ok) throw lost();
        return Buffer.from(await file.arrayBuffer());
      }
    } finally {
      socket.close();
    }
  }

  private logEnd(name = 'comfy.log'): string {
    try {
      return readFileSync(this.path(name), 'utf8').trim().split('\n').slice(-6).join('\n').slice(-1000);
    } catch {
      return '';
    }
  }
}
