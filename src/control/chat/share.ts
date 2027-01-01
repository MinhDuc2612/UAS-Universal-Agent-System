/**
 * UAS — Pictures, voices and songs for another computer. The computer with ComfyUI listens on its Tailscale
 * address only, not on the Wi-Fi. Did its owner turn on Tailscale Funnel for this port? Then Tailscale brings the
 * questions from the internet, and the other computer needs no Tailscale. It takes two kinds of questions, "make
 * this" and "give me the newest UAS app", with a pass.
 * It gives no chats, no files of the owner and no commands. The other UAS sends its job here and shows the result in its own chat.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { say } from '../messages/index.js';
import { PlainError, type PlainBody } from '../messages/plain.js';
import { newestIn } from '../installers.js';
import { PICTURE_SHAPES } from './contract.js';
import type { PictureJob } from './pictures.js';

export const SHARE_PORT = 8791;
/** In `.env`: the pass of the computer that shares, and the code that the other one got. */
export const SHARE_PASS = 'UAS_SHARE_PASS';
export const SHARE_CODE = 'UAS_SHARE_CODE';
const BEAT_MS = 10_000;
/** A photo of 20 MB, as base64. */
const MAX_BODY = 28_000_000;
/** The longest song as WAV would have 35 MB. */
const MAX_LINE = 80_000_000;

export const SoundSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('voice') }),
  z.object({
    kind: z.literal('song'),
    lyrics: z.string().max(4000).optional(),
    seconds: z.number().optional(),
    bpm: z.number().optional(),
    language: z.string().max(10).optional(),
  }),
]);
const JobSchema = z.object({
  prompt: z.string().trim().min(1).max(4000),
  shape: z.enum(PICTURE_SHAPES),
  big: z.boolean(),
  seed: z.number().int().nonnegative(),
  sound: SoundSchema.optional(),
  source: z.base64().optional(),
});
type Make = (job: PictureJob, signal: AbortSignal, onStep: (step: number, steps: number) => void) => Promise<Buffer>;
/** One line of the answer. An empty line says: still here. */
type Line = { step: number; steps: number } | { file: string } | { problem: PlainBody };

/** The address of this computer in Tailscale: 100.64.0.0/10. */
export function tailnetAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .map((i) => i.address)
    .find((a) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(a));
}
const MAC_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
/** The part of `tailscale funnel status --json` that UAS reads. */
const FunnelSchema = z.object({
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })) })),
  AllowFunnel: z.record(z.string(), z.boolean()),
});
/** `https://mac.tail1234.ts.net`, when Funnel brings the internet to this port. */
export function funnelUrl(status: string, port: number): string | undefined {
  try {
    const { Web, AllowFunnel } = FunnelSchema.parse(JSON.parse(status));
    const mine = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    const at = Object.keys(Web).find(
      (k) => AllowFunnel[k] === true && mine.includes(Web[k]!.Handlers['/']?.Proxy ?? '')
    );
    return at === undefined ? undefined : new URL(`https://${at}`).origin;
  } catch {
    return undefined; // Funnel was never used
  }
}
const askFunnel = (port: number): Promise<string | undefined> =>
  new Promise((done) => {
    const env = { ...process.env, TAILSCALE_BE_CLI: '1' }; // the Mac app is its own command
    execFile(
      existsSync(MAC_CLI) ? MAC_CLI : 'tailscale',
      ['funnel', 'status', '--json'],
      { env, timeout: 5000, windowsHide: true },
      (err, out) => done(err === null ? funnelUrl(out, port) : undefined)
    );
  });
export const newPass = (): string => randomBytes(24).toString('base64url');

/** `http://100.64.1.2:8791/#pass`, or `https://mac.tail1234.ts.net/#pass`. */
export function readCode(code: string): { readonly url: string; readonly host: string; readonly pass: string } {
  try {
    const { protocol, origin, hostname, hash } = new URL(code.trim());
    if (/^https?:$/.test(protocol) && /^#[\w-]{20,100}$/.test(hash))
      return { url: origin, host: hostname, pass: hash.slice(1) };
  } catch {
    // Not an address.
  }
  throw new PlainError('share.badCode');
}

/** Ask the other computer to make it. */
export async function makeThere(
  code: string,
  { prompt, shape, big, seed, sound, source }: PictureJob,
  signal: AbortSignal,
  onStep: (step: number, steps: number) => void
): Promise<Buffer> {
  const { url, pass } = readCode(code);
  const lost = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const alive = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => lost.abort(), 4 * BEAT_MS);
  };
  alive();
  try {
    const res = await fetch(`${url}/make`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pass}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, shape, big, seed, sound, source: source?.toString('base64') }),
      signal: AbortSignal.any([signal, lost.signal]),
      redirect: 'error',
    });
    if (res.status === 401) throw new PlainError('share.oldCode');
    if (!res.ok || res.body === null) throw new PlainError('share.off', {}, `HTTP ${res.status}`);
    let rest = '';
    const text = new TextDecoder();
    for await (const part of res.body) {
      alive();
      rest += text.decode(part as Uint8Array, { stream: true });
      if (rest.length > MAX_LINE) break;
      if (!rest.includes('\n')) continue;
      const lines = rest.split('\n');
      rest = lines.pop()!;
      for (const line of lines.filter((l) => l !== '')) {
        const got = JSON.parse(line) as Line;
        if ('file' in got) return Buffer.from(got.file, 'base64');
        if ('problem' in got)
          throw new PlainError('share.says', {
            problem: say(got.problem.key, got.problem.values) || got.problem.error,
          });
        onStep(Number(got.step), Number(got.steps));
      }
    }
    throw new PlainError('share.off', {}, 'the answer ended early');
  } catch (err) {
    signal.throwIfAborted();
    throw err instanceof PlainError ? err : new PlainError('share.off', {}, String(err));
  } finally {
    clearTimeout(timer);
    lost.abort(); // nothing more is read
  }
}

/** The side that has ComfyUI. */
export class PictureShare {
  private server: Server | undefined;
  private at: string | undefined;
  private web: string | undefined;
  private closed = false;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly options: {
      /** Undefined: do not share. */
      readonly pass: () => string | undefined;
      readonly make: Make;
      /** Installers for the other computer, a folder for each version: `0.5.5/UAS-mac-arm64.dmg`. */
      readonly installers?: string;
      /** For tests. */
      readonly address?: () => string | undefined;
      readonly funnel?: (port: number) => Promise<string | undefined>;
      readonly port?: number;
    }
  ) {
    // Tailscale can start after UAS, and its address can change.
    this.timer = setInterval(() => void this.check(), 10_000).unref();
    void this.check();
  }

  /** What the other person pastes. Undefined: Tailscale is not there, or sharing is off. */
  get code(): string | undefined {
    const pass = this.options.pass();
    if (this.at === undefined || pass === undefined) return undefined;
    return `${this.web ?? `http://${this.at}:${this.port}`}/#${pass}`;
  }

  /** Open or close the door, as the settings and Tailscale are now. */
  async check(): Promise<void> {
    const wanted = (): string | undefined =>
      this.options.pass() === undefined ? undefined : (this.options.address ?? tailnetAddress)();
    const web = wanted() === undefined ? undefined : await (this.options.funnel ?? askFunnel)(this.port);
    if (this.closed) return;
    this.web = web;
    // Funnel asks at 127.0.0.1.
    const want = wanted() !== undefined && web !== undefined ? '127.0.0.1' : wanted();
    if (want === this.at) return;
    this.shut();
    if (want === undefined) return;
    this.at = want;
    const server = createServer((req, res) => {
      const given = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${this.options.pass() ?? newPass()}`);
      const known = given.length === expected.length && timingSafeEqual(given, expected);
      const app = /^\/app\/(UAS-(?:mac|windows)-(?:arm64|x64)\.(?:dmg|exe))$/.exec(req.url ?? '')?.[1];
      if (known && app !== undefined && (req.method === 'GET' || req.method === 'HEAD'))
        return this.give(app, req.method === 'HEAD', res);
      if (!known || req.method !== 'POST' || req.url !== '/make') {
        res.writeHead(known ? 404 : 401, { connection: 'close' }).end();
        return;
      }
      const parts: Buffer[] = [];
      let size = 0;
      req.on('data', (part: Buffer) => {
        size += part.length;
        if (size > MAX_BODY) req.destroy();
        else parts.push(part);
      });
      req.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        } catch {
          // The check below refuses it.
        }
        const job = JobSchema.safeParse(body);
        if (!job.success) return void res.writeHead(400).end();
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const send = (line: Line): void => void res.write(`${JSON.stringify(line)}\n`);
        const beat = setInterval(() => res.write('\n'), BEAT_MS);
        const gone = new AbortController();
        res.on('close', () => {
          clearInterval(beat);
          gone.abort(); // Stop, or the other computer is away
        });
        const { source, ...rest } = job.data;
        // `force` is for the person at this computer. Nothing stays in the memory for the next one.
        const mine = { ...rest, force: false, keep: false };
        this.options
          .make(
            { ...mine, source: source === undefined ? undefined : Buffer.from(source, 'base64') },
            gone.signal,
            (step, steps) => send({ step, steps })
          )
          .then(
            (file) => send({ file: file.toString('base64') }),
            (err: unknown) => {
              const { key, values } = err instanceof PlainError ? err : new PlainError('pic.failed');
              // Without the details: they can name folders of this computer.
              const problem = new PlainError(key, values).body();
              send({ problem });
            }
          )
          .finally(() => res.end());
      });
    });
    server.on('error', () => {
      if (this.server === server) this.shut(); // the address is gone, or the port is taken: the next check tries again
    });
    this.server = server.listen(this.port, want);
  }

  /** The newest installer, or only its version. */
  private give(file: string, onlySay: boolean, res: ServerResponse): void {
    const dir = this.options.installers;
    const version = dir === undefined ? undefined : newestIn(dir, file);
    if (dir === undefined || version === undefined) return void res.writeHead(404, { connection: 'close' }).end();
    const path = join(dir, version, file);
    res.writeHead(200, { 'x-uas-version': version, 'content-length': statSync(path).size });
    if (onlySay) return void res.end();
    const from = createReadStream(path).on('error', () => res.destroy());
    res.on('close', () => from.destroy());
    from.pipe(res);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.shut();
  }

  private get port(): number {
    return this.options.port ?? SHARE_PORT;
  }
  private shut(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = this.at = undefined;
  }
}
