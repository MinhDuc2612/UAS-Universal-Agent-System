/**
 * UAS — Subscription token store (IN-015, SG-005 subscription tokens).
 *
 * Sign-in tokens live only in the OS keychain: macOS `security`, Linux
 * `secret-tool` (libsecret). Windows has a size limit in its Credential Manager
 * that sign-ins exceed, so there DPAPI encrypts them for this Windows user, in a
 * file under %LOCALAPPDATA%. The secret goes to the tool on stdin, never in
 * argv (other local users can read argv with `ps`). Tokens are never written
 * to config, memory, traces or logs. On a platform without a keychain the
 * store refuses; it never falls back to a plain file.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { renameSync } from '../infrastructure/files.js';

export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Epoch milliseconds. Unknown → treated as not expiring. */
  readonly expiresAt?: number;
  /** The client id the provider issued (dynamic registration). Refresh and revoke use it. */
  readonly clientId?: string;
}

export interface TokenStore {
  get(id: string): Promise<TokenSet | undefined>;
  set(id: string, tokens: TokenSet): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Process-memory store (tests, or a session that must not persist). */
export class MemoryTokenStore implements TokenStore {
  private readonly tokens = new Map<string, TokenSet>();
  get(id: string): Promise<TokenSet | undefined> {
    return Promise.resolve(this.tokens.get(id));
  }
  set(id: string, tokens: TokenSet): Promise<void> {
    this.tokens.set(id, tokens);
    return Promise.resolve();
  }
  delete(id: string): Promise<void> {
    this.tokens.delete(id);
    return Promise.resolve();
  }
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  stdin?: string,
  options?: { timeoutMs?: number; maxBuffer?: number }
) => Promise<{ code: number; stdout: string }>;

export const runKeychainHelper: CommandRunner = (command, args, stdin, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        shell: false,
        timeout: options?.timeoutMs ?? 20_000,
        maxBuffer: options?.maxBuffer ?? 65536,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) return resolve({ code: 0, stdout });
        if (typeof error.code === 'number' && error.code > 0) return resolve({ code: error.code, stdout: '' });
        // execFile's original error includes stderr and the command line.
        reject(Object.assign(new Error('Command failed'), { code: error.code }));
      }
    );
    child.stdin?.on('error', () => undefined); // EPIPE when a helper exits early
    child.stdin?.end(stdin ?? '');
  });

const SERVICE = 'uas-subscription';

function account(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new Error(`Bad subscription id "${id}"`);
  return id;
}

// base64 keeps the secret free of spaces and quotes for `security -i`.
const encode = (tokens: TokenSet): string => Buffer.from(JSON.stringify(tokens), 'utf8').toString('base64');
function decode(text: string): TokenSet | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as Partial<TokenSet>;
    return typeof parsed.accessToken === 'string' ? (parsed as TokenSet) : undefined;
  } catch {
    return undefined;
  }
}

/** The full path: Windows looks for a bare name in the current folder first, and that can be a strange project. */
export const powershell = (): string =>
  join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** base64 in, base64 out, encrypted or decrypted for this Windows user. */
const dpapi = (way: 'Protect' | 'Unprotect'): string[] => [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; ` +
    `$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ` +
    `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${way}($in, $null, 'CurrentUser'))`,
];

/** The OS keychain (macOS Keychain, Linux Secret Service, Windows DPAPI). */
export class KeychainTokenStore implements TokenStore {
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly run: CommandRunner = runKeychainHelper,
    /** Windows only: the folder of the encrypted files. */
    private readonly dir = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'uas-keys')
  ) {}

  private file(id: string): string {
    return join(this.dir, `${SERVICE}.${account(id)}`);
  }

  async get(id: string): Promise<TokenSet | undefined> {
    if (this.platform === 'win32') {
      if (!existsSync(this.file(id))) return undefined;
      const out = await this.run(powershell(), dpapi('Unprotect'), readFileSync(this.file(id), 'utf8'));
      return out.code === 0 ? decode(out.stdout.trim()) : undefined;
    }
    const out = await this.call(
      ['find-generic-password', '-s', SERVICE, '-a', account(id), '-w'],
      ['lookup', 'service', SERVICE, 'account', account(id)]
    );
    return out.code === 0 ? decode(out.stdout.trim()) : undefined;
  }

  async set(id: string, tokens: TokenSet): Promise<void> {
    const secret = encode(tokens);
    if (this.platform === 'win32') {
      const out = await this.run(powershell(), dpapi('Protect'), secret);
      if (out.code !== 0 || out.stdout.trim() === '')
        throw new Error(`Could not save the "${id}" sign-in with Windows encryption`);
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.file(id)}.${process.pid}.tmp`;
      writeFileSync(tmp, out.stdout.trim());
      renameSync(tmp, this.file(id));
      return;
    }
    const out = await this.call(
      ['-i'],
      ['store', '--label', `UAS ${id}`, 'service', SERVICE, 'account', account(id)],
      this.platform === 'darwin' ? `add-generic-password -U -s ${SERVICE} -a ${account(id)} -w ${secret}\n` : secret
    );
    if (out.code !== 0) throw new Error(`Could not save the "${id}" sign-in in the OS keychain`);
  }

  async delete(id: string): Promise<void> {
    if (this.platform === 'win32') return rmSync(this.file(id), { force: true });
    await this.call(
      ['delete-generic-password', '-s', SERVICE, '-a', account(id)],
      ['clear', 'service', SERVICE, 'account', account(id)]
    );
  }

  private call(macArgs: string[], linuxArgs: string[], stdin?: string): Promise<{ code: number; stdout: string }> {
    if (this.platform === 'darwin') return this.run('security', macArgs, stdin);
    if (this.platform === 'linux') return this.run('secret-tool', linuxArgs, stdin);
    return Promise.reject(
      new Error(`No supported OS keychain on ${this.platform}: subscription sign-in is not available here`)
    );
  }
}
