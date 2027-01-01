/**
 * UAS — The bridge that carries the phone's requests home. The computer of the
 * owner cannot take calls from the internet, so it asks the UAS site in its own
 * rhythm: about once a second while the phone was recently around, about once
 * per quiet minute otherwise. What came for its code it answers through the
 * same listener as the Tailscale door — on loopback only, so nothing opens to
 * the Wi-Fi — and brings the answer back to the site in small parts.
 *
 * The site never sees the pass: the phone keeps it after the `#`, and it is
 * this computer that checks it. The site knows only the code (which computer)
 * and the relay key (who may pick up and answer), which live in `.env` next to
 * the pass and die with it when the switch turns off.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { PHONE_PASS } from './phone.js';

/** In `.env`: the public code that says which computer a phone link means. */
export const PHONE_RELAY_CODE = 'UAS_PHONE_RELAY_CODE';
/** In `.env`: the secret that lets this computer pick up and answer. */
export const PHONE_RELAY_KEY = 'UAS_PHONE_RELAY_KEY';
/** In `.env`: a relay of one's own, for someone who hosts the site themselves. */
export const RELAY_URL = 'UAS_RELAY_URL';
const DEFAULT_RELAY_URL = 'https://uas-duxora1.vercel.app';
/** The site answers one request within this; the phone waits just as long. */
const PULL_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 85_000;
const PART_TIMEOUT_MS = 15_000;
/** One answer part stays small, and an answer this big is for Tailscale, not the relay. */
const PART_BYTES = 64_000;
const ANSWER_CAP = 4_000_000;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** What tests may say about the bridge, in place of what `.env` says. */
export interface RelayBridgeOptions {
  readonly url?: () => string | undefined;
  readonly code?: () => string | undefined;
  readonly key?: () => string | undefined;
  readonly delays?: { readonly hot: number; readonly idle: number; readonly hotMs: number };
  readonly fetchImpl?: typeof fetch;
}

/** A new public code for the link: long enough that a stranger cannot name it. */
export function newRelayCode(): string {
  return randomBytes(15).toString('base64url');
}
/** A new relay key: only this computer has it. */
export function newRelayKey(): string {
  return randomBytes(24).toString('base64url');
}

/** One request of the phone, as the site hands it over. */
interface RelayRequest {
  readonly id: string;
  readonly m: string;
  readonly p: string;
  readonly h?: Record<string, string>;
  readonly b?: string;
}

export class RelayBridge {
  private readonly fetchImpl: typeof fetch;
  private readonly delays: { readonly hot: number; readonly idle: number; readonly hotMs: number };
  private timer: NodeJS.Timeout | undefined;
  private inner: Server | undefined;
  private innerAt: number | undefined;
  private lastBusy = 0;
  private closed = false;

  constructor(
    private readonly answer: RequestListener,
    /** For tests: where the relay is, in place of `.env`. */
    private readonly options: RelayBridgeOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.delays = options.delays ?? { hot: 1_000, idle: 45_000, hotMs: 10 * 60_000 };
    this.schedule(1_000);
  }

  /** What the phone opens. Undefined: off, or no pass yet. */
  get link(): string | undefined {
    const code = this.code;
    const pass = process.env[PHONE_PASS];
    return code === undefined || pass === undefined ? undefined : `${this.url}/r/${code}/#phone=${pass}`;
  }

  /** Off and on again makes a new code and a new key: nobody keeps the old door. */
  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.inner?.close();
    this.inner = undefined;
  }

  private get url(): string {
    return (this.options.url?.() ?? process.env[RELAY_URL] ?? DEFAULT_RELAY_URL).replace(/\/+$/, '');
  }

  private get code(): string | undefined {
    return this.options.code?.() ?? process.env[PHONE_RELAY_CODE];
  }

  private get key(): string | undefined {
    return this.options.key?.() ?? process.env[PHONE_RELAY_KEY];
  }

  private schedule(delay: number): void {
    if (this.closed) return;
    this.timer = setTimeout(() => void this.turn(), delay);
    this.timer.unref();
  }

  /** One round: ask the site what came, answer it, then come back after the right pause. */
  private async turn(): Promise<void> {
    const code = this.code;
    const key = this.key;
    if (this.closed || code === undefined || key === undefined) {
      this.schedule(10_000); // Off: look again when the switch may have turned on.
      return;
    }
    let busy = false;
    try {
      const requests = await this.pull(code, key);
      busy = requests.length > 0;
      if (busy) this.lastBusy = Date.now();
      for (const request of requests) await this.serve(code, key, request);
    } catch {
      // The site was away for a moment; the next turn tries again.
    }
    const since = Date.now() - this.lastBusy;
    this.schedule(since < this.delays.hotMs ? this.delays.hot : this.delays.idle);
  }

  private async pull(code: string, key: string): Promise<RelayRequest[]> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}/api/relay-pull?c=${code}`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(PULL_TIMEOUT_MS),
      });
    } catch {
      return [];
    }
    if (!response.ok) return [];
    const body = (await response.json().catch(() => ({}))) as { requests?: unknown };
    if (!Array.isArray(body.requests)) return [];
    return body.requests.filter(
      (it): it is RelayRequest =>
        typeof it === 'object' &&
        it !== null &&
        typeof (it as RelayRequest).id === 'string' &&
        (it as RelayRequest).id.length <= 64 &&
        METHODS.has((it as RelayRequest).m) &&
        typeof (it as RelayRequest).p === 'string' &&
        (it as RelayRequest).p.startsWith('/')
    );
  }

  /** One phone request, through the same door as Tailscale, and back in parts. */
  private async serve(code: string, key: string, request: RelayRequest): Promise<void> {
    const id = request.id;
    try {
      const port = await this.loopback();
      const headers: Record<string, string> = {
        // The door checks that a browser page and its host agree; through the
        // site they meet on loopback. The pass is what really lets the phone in.
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'accept-encoding': 'identity',
      };
      for (const name of ['authorization', 'content-type', 'accept'])
        if (typeof request.h?.[name] === 'string') headers[name] = request.h[name];
      const response = await this.fetchImpl(`http://127.0.0.1:${port}${request.p}`, {
        method: request.m,
        headers,
        ...(request.b === undefined ? {} : { body: Buffer.from(request.b, 'base64'), duplex: 'half' as const }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const head: Record<string, string> = {};
      const type = response.headers.get('content-type');
      if (type !== null) head['content-type'] = type;
      const shown = response.headers.get('content-disposition');
      if (shown !== null) head['content-disposition'] = shown;
      await this.part(code, key, id, { i: 0, s: response.status, h: head });
      let total = 0;
      let index = 1;
      if (request.m !== 'HEAD' && response.body !== null) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          total += value.length;
          if (total > ANSWER_CAP) {
            await this.part(code, key, id, { i: index, e: 'too big' });
            return;
          }
          for (let at = 0; at < value.length;) {
            const slice = value.subarray(at, at + PART_BYTES);
            await this.part(code, key, id, { i: index, c: Buffer.from(slice).toString('base64') });
            index++;
            at += slice.length;
          }
        }
      }
      await this.part(code, key, id, { i: index, d: 1 });
    } catch {
      await this.part(code, key, id, { i: 0, e: 'The computer could not answer' }).catch(() => {});
    }
  }

  private async part(code: string, key: string, id: string, part: object): Promise<void> {
    await this.fetchImpl(`${this.url}/api/relay-push`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ c: code, id, part }),
      signal: AbortSignal.timeout(PART_TIMEOUT_MS),
    });
  }

  /** The phone listener, on loopback only. Never on the Wi-Fi. */
  private async loopback(): Promise<number> {
    if (this.innerAt !== undefined) return this.innerAt;
    if (this.inner === undefined) this.inner = createServer((req, res) => this.answer(req, res));
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.inner!.once('error', rejectPromise);
      this.inner!.listen(0, '127.0.0.1', () => resolvePromise());
    });
    this.innerAt = (this.inner.address() as { port: number }).port;
    return this.innerAt;
  }
}
