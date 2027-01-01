/**
 * UAS — The door for the owner's phone. When the owner turns it on, the same pages and API also answer on the
 * Tailscale address of this computer, not on the Wi-Fi. This door takes only its own pass, never the key of the
 * computer. Off forgets the pass: a phone that has it gets no answer any more.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tailnetAddress } from '../../control/chat/share.js';

export const PHONE_PORT = 8792;
/** In `.env`: the pass of the phone. Not there: the door is closed. */
export const PHONE_PASS = 'UAS_PHONE_TOKEN';

/** The phone uses UAS. It does not stop it, and it does not open the door for others. */
export function phoneMay(method: string, path: string): boolean {
  return !(method === 'POST' && path === '/api/v1/service/stop');
}

export class PhoneDoor {
  private server: Server | undefined;
  private at: string | undefined;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly answer: RequestListener,
    /** For tests. */
    private readonly options: { readonly address?: () => string | undefined; readonly port?: number } = {}
  ) {
    // Tailscale can start after UAS, and its address can change.
    this.timer = setInterval(() => this.check(), 10_000).unref();
    this.check();
  }

  /** What the phone opens. Undefined: off, or Tailscale is not there. */
  get link(): string | undefined {
    const pass = process.env[PHONE_PASS];
    return this.at === undefined || pass === undefined ? undefined : `http://${this.at}:${this.port}/#phone=${pass}`;
  }

  knows(authorization: string | undefined): boolean {
    const pass = process.env[PHONE_PASS];
    if (pass === undefined || pass === '') return false;
    const given = Buffer.from(authorization ?? '');
    const expected = Buffer.from(`Bearer ${pass}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Open or close the door, as the switch and Tailscale are now. */
  check(): void {
    const want = process.env[PHONE_PASS] ? (this.options.address ?? tailnetAddress)() : undefined;
    if (want === this.at) return;
    this.shut();
    if (want === undefined) return;
    this.at = want;
    const server = createServer(this.answer);
    server.on('error', () => {
      if (this.server === server) this.shut(); // the address is gone, or the port is taken: the next check tries again
    });
    this.server = server.listen(this.port, want);
  }

  /** Off and on again: nobody who is in stays in. */
  shut(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = this.at = undefined;
  }

  close(): void {
    clearInterval(this.timer);
    this.shut();
  }

  private get port(): number {
    return this.options.port ?? PHONE_PORT;
  }
}
