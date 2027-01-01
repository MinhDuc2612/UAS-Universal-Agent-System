/**
 * UAS — a new version of the installed app, from the computer that shares its pictures. Only the code that came
 * inside the installer counts (`first/share.txt`): who made the installer may also bring the next one. A code that
 * somebody pasted in Settings never brings a program.
 */
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadedFromEnvFile } from '../infrastructure/config/env-file.js';
import { compareVersions } from '../infrastructure/updates.js';
import { UAS_VERSION } from '../runtime/factory.js';
import { readCode } from './chat/share.js';
import { newestIn, VERSION } from './installers.js';
import { renameSync } from '../infrastructure/files.js';

export const INSTALLER =
  process.platform === 'win32' ? `UAS-windows-${process.arch}.exe` : `UAS-mac-${process.arch}.dmg`;
const STALL_MS = 60_000;
const MAX_BYTES = 1e9;

/**
 * Close UAS, install, open UAS. install.sh changes the old app only when the new one is complete, so the app
 * that opens at the end is always a whole one. $1 app, $2 installer.
 */
const MAC = `uas="$1/Contents/Resources/uas"
"$uas/node/bin/node" "$uas/dist/src/control/cli/main.js" stop --force >/dev/null
pkill -f "^$1/Contents/MacOS/"
for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "^$1/Contents/MacOS/" >/dev/null || break; sleep 1; done
UAS_FILE="$2" UAS_APPS="$(dirname "$1")" sh "$uas/install.sh" || echo "The new version could not be installed."
open "$1"`;

/** Spawns the program that installs. It lives on when UAS stops. */
export type Launch = (program: string, args: readonly string[], log: string) => void;

export class AppUpdate {
  private readonly dir: string;

  constructor(
    /** The folder `uas` inside the app. */
    private readonly root: string,
    /** `~/.uas` */
    home: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly launch: Launch = launchIt
  ) {
    this.dir = join(home, 'app-update');
  }

  /** The code that came with the installer. */
  private get code(): string | undefined {
    const file = join(this.root, 'first', 'share.txt');
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
  }
  get on(): boolean {
    return this.code !== undefined;
  }

  /** The version that the other computer has, when it is newer than this one. */
  async newest(): Promise<string | undefined> {
    const res = await this.ask('HEAD', AbortSignal.timeout(20_000));
    if (res.status === 404) return undefined; // it has none
    if (!res.ok) throw new Error(`The other computer: HTTP ${res.status}`);
    const version = versionOf(res);
    return compareVersions(version, UAS_VERSION) > 0 ? version : undefined;
  }

  /** The newest one that is here already. */
  ready(): string | undefined {
    return newestIn(this.dir, INSTALLER, UAS_VERSION);
  }

  /** Get `version`, whole or not at all. */
  async download(version: string): Promise<void> {
    if (this.ready() === version) return;
    this.clean();
    const stalled = new AbortController();
    let timer = setTimeout(() => stalled.abort(new Error('The download stopped.')), STALL_MS);
    const part = join(this.dir, 'part');
    try {
      const res = await this.ask('GET', stalled.signal);
      const size = Number(res.headers.get('content-length'));
      if (!res.ok || res.body === null || versionOf(res) !== version || !(size > 0 && size <= MAX_BYTES))
        throw new Error(`The other computer: HTTP ${res.status}`);
      mkdirSync(join(this.dir, version), { recursive: true, mode: 0o700 });
      let got = 0;
      await pipeline(
        Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        async function* (parts: AsyncIterable<Buffer>) {
          for await (const bytes of parts) {
            clearTimeout(timer);
            timer = setTimeout(() => stalled.abort(new Error('The download stopped.')), STALL_MS);
            got += bytes.length;
            if (got > size) throw new Error('The file is too long.');
            yield bytes;
          }
        },
        createWriteStream(part, { mode: 0o600 })
      );
      if (got !== size) throw new Error('The file is not complete.');
      renameSync(part, join(this.dir, version, INSTALLER));
      this.clean(); // the one before
    } finally {
      clearTimeout(timer);
    }
  }

  /** What went wrong with the version that is ready: this UAS is still the old one. */
  failed(): string | undefined {
    const version = this.ready();
    if (version === undefined || this.tried() !== version) return undefined;
    const log = join(this.dir, 'log.txt');
    return (existsSync(log) ? readFileSync(log, 'utf8').trim() : '') || `UAS ${version} was not installed.`;
  }
  private tried(): string | undefined {
    const file = join(this.dir, 'tried.txt');
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  /** Install what is ready. The program that does it stops this UAS and opens the new one. */
  install(): void {
    const version = this.ready();
    if (version === undefined) throw new Error('There is no new version here.');
    const file = join(this.dir, version, INSTALLER);
    const log = join(this.dir, 'log.txt');
    const windows = process.platform === 'win32';
    const app = resolve(this.root, '..', '..', '..');
    if (!windows) {
      // Opened from the disk image, or a user who may not change this folder.
      if (basename(app) !== 'UAS.app') throw new Error('Drag UAS to Applications first.');
      accessSync(dirname(app), constants.W_OK);
    }
    writeFileSync(join(this.dir, 'tried.txt'), version, { mode: 0o600 });
    // Windows: the window goes first, so that it does not start UAS again. /P shows how it goes, /R opens the new UAS.
    if (windows) this.launch('cmd.exe', ['/d', '/s', '/c', `"taskkill /F /IM uas-desktop.exe & "${file}" /P /R"`], log);
    else this.launch('/bin/sh', ['-c', MAC, 'sh', app, file], log);
  }

  /** Remove downloads that are not newer than this UAS. */
  clean(): void {
    const keep = this.ready();
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir))
      if (name !== keep && !(keep !== undefined && /\.txt$/.test(name)))
        rmSync(join(this.dir, name), { recursive: true, force: true, maxRetries: 3 });
  }

  private ask(method: 'GET' | 'HEAD', signal: AbortSignal): Promise<Response> {
    const { url, pass } = readCode(this.code ?? '');
    const headers = { authorization: `Bearer ${pass}` };
    return this.fetcher(`${url}/app/${INSTALLER}`, { method, headers, signal, redirect: 'error' });
  }
}

function versionOf(res: Response): string {
  const version = res.headers.get('x-uas-version') ?? '';
  if (!VERSION.test(version)) throw new Error('The other computer gave no version.');
  return version;
}

function launchIt(program: string, args: readonly string[], log: string): void {
  // The new UAS reads its keys itself. With these it would think that they come from the shell.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('UAS_') && !loadedFromEnvFile.has(name))
  );
  const out = openSync(log, 'w', 0o600);
  try {
    const child = spawn(program, args, {
      cwd: dirname(log), // not the folder of the app: Windows could not replace it
      detached: true,
      env,
      stdio: ['ignore', out, out],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    closeSync(out);
  }
}
