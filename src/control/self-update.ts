/**
 * UAS — the Update button (Settings › Basics).
 *
 * A git folder: build the newest main in `.uas/update`, and only when that build works, and no task runs, put
 * it in place and start UAS again. Until then the UAS that runs is not touched. A folder with own changes, or
 * on another branch, is left alone. The app: when its installer brought the code of a computer that shares, get the
 * new version there and install it (`app-update.ts`). Otherwise only say where the new installer is.
 */
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubSecrets } from '../infrastructure/observability/scrub.js';
import { compareVersions } from '../infrastructure/updates.js';
import { UAS_VERSION } from '../runtime/factory.js';
import { minimalEnv } from '../security/sandbox.js';
import { AppUpdate, INSTALLER, type Launch } from './app-update.js';
import type { UpdateState } from './chat/contract.js';
import { renameSync } from '../infrastructure/files.js';

const RELEASES = 'https://api.github.com/repos/MinhDuc2612/UAS---Universal-Agent-System/releases/latest';
const DOWNLOADS = 'https://github.com/MinhDuc2612/UAS---Universal-Agent-System/releases/download/';
const MAIN = join('dist', 'src', 'control', 'cli', 'main.js');
/** What a build makes. They move together. */
const BUILT = ['node_modules', join('dashboard', 'node_modules'), 'dist', join('dashboard', 'dist')];

/** What git and npm need to know about this computer. */
const PASSED = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'TMPDIR',
  'TEMP',
  'SSH_AUTH_SOCK',
  'HTTPS_PROXY',
];

export interface SelfUpdateOptions {
  /** The folder with UAS's package.json. */
  readonly root?: string;
  /** Tasks that run now. An update waits for them. */
  readonly active: () => number;
  /** Start the new UAS. It stops this one. */
  readonly restart?: (main: string) => void;
  readonly fetcher?: typeof fetch;
  /** `~/.uas`: a new version of the app waits there. */
  readonly home?: string;
  /** For tests: start the program that installs the app. */
  readonly launch?: Launch;
  readonly waitMs?: number;
}

export class SelfUpdate {
  private readonly root: string;
  private readonly kind: UpdateState['kind'];
  private state: Pick<UpdateState, 'phase' | 'found' | 'error'> = { phase: 'idle' };
  private timer: NodeJS.Timeout | undefined;
  /** Undefined: this app has no other computer to ask. */
  private readonly app: AppUpdate | undefined;

  constructor(private readonly options: SelfUpdateOptions) {
    this.root = options.root ?? fileURLToPath(new URL('../../..', import.meta.url));
    this.kind = existsSync(join(this.root, '.git'))
      ? 'git'
      : existsSync(join(this.root, 'node', 'bin', 'node')) || existsSync(join(this.root, 'node', 'node.exe'))
        ? 'app'
        : 'none';
    if (this.kind === 'app' && options.home !== undefined) {
      const app = new AppUpdate(this.root, options.home, options.fetcher, options.launch);
      if (app.on) this.app = app;
    }
  }

  /** What the page shows. It never uses the network. */
  async info(): Promise<UpdateState> {
    const commit = this.kind === 'git' ? await this.git('log', '-1', '--format=%h, %cs').catch(() => '') : '';
    return {
      kind: this.kind,
      version: commit === '' ? UAS_VERSION : `${UAS_VERSION} (${commit})`,
      pid: process.pid,
      ...this.state,
    };
  }

  async check(): Promise<UpdateState> {
    if (this.state.phase !== 'working' && this.state.phase !== 'waiting') {
      try {
        this.state = { phase: 'idle', found: this.kind === 'app' ? await this.newestApp() : await this.newestMain() };
      } catch (err) {
        this.state = { phase: 'idle', error: { key: 'msg.network', details: short(err) } };
      }
    }
    return this.info();
  }

  /**
   * The app, without a click: get the new version now, and install it at the next start. A version that did not
   * work is not tried again by itself.
   */
  async auto(start: boolean): Promise<void> {
    const app = this.app;
    if (app === undefined || this.state.phase !== 'idle') return;
    const failed = app.failed();
    const ready = app.ready();
    if (ready !== undefined) this.state = { phase: 'idle', found: { changes: 1, notes: [`UAS ${ready}`] } };
    if (failed !== undefined) this.state = { ...this.state, error: { key: 'update.failed', details: failed } };
    else if (start && ready !== undefined) return void (await this.start());
    try {
      app.clean();
      const version = await app.newest();
      if (version === undefined) return;
      await app.download(version);
      if (version !== ready && this.state.phase === 'idle')
        this.state = { phase: 'idle', found: { changes: 1, notes: [`UAS ${version}`] } };
    } catch {
      // The other computer is off: the next hour asks again. "Check for updates" says it.
    }
  }

  /** Build and install what the last check found. It answers at once; `info` tells how it goes. */
  async start(): Promise<UpdateState> {
    const found = this.state.found;
    if (
      this.state.phase === 'idle' &&
      this.kind === 'git' &&
      found?.commit !== undefined &&
      found.blocked === undefined
    ) {
      this.state = { phase: 'working', found };
      void this.build(found.commit).then(
        () =>
          this.finish(
            () => this.install(found.commit!),
            () => (this.options.restart ?? restart)(join(this.root, MAIN))
          ),
        (err: unknown) => this.fail(err)
      );
    } else if (this.state.phase === 'idle' && this.app !== undefined && found !== undefined && found.changes > 0) {
      const { app } = this;
      this.state = { phase: 'working', found };
      void (async () => {
        const version = app.ready() ?? (await app.newest());
        if (version !== undefined) await app.download(version);
      })().then(
        () => {
          // The installer stops this UAS. Still here after some minutes? Then it did not work.
          let since: number | undefined;
          this.finish(
            () => app.install(),
            () => {
              since ??= Date.now();
              if (Date.now() - since > (this.options.waitMs ?? 3000) * 100) throw new Error(app.failed());
            }
          );
        },
        (err: unknown) => this.fail(err)
      );
    }
    return this.info();
  }

  close(): void {
    clearTimeout(this.timer);
  }

  private async newestMain(): Promise<NonNullable<UpdateState['found']>> {
    await this.git('fetch', '--quiet', 'origin', 'main');
    const commit = await this.git('rev-parse', 'FETCH_HEAD');
    const changes = Number(await this.git('rev-list', '--count', '--no-merges', `HEAD..${commit}`));
    if (changes === 0) return { changes };
    const notes = (await this.git('log', '--no-merges', '--format=%s', '-5', `HEAD..${commit}`)).split('\n');
    const blocked = await this.blocked(commit);
    return { changes, commit, notes, ...(blocked ? { blocked } : {}) };
  }

  /** Why this folder must not be changed by a button. */
  private async blocked(commit: string): Promise<'update.branch' | 'update.changed' | undefined> {
    if ((await this.git('branch', '--show-current')) !== 'main') return 'update.branch';
    const own = await this.git('rev-list', '--count', `${commit}..HEAD`);
    const edited = await this.git('status', '--porcelain', '--untracked-files=no');
    return own !== '0' || edited !== '' ? 'update.changed' : undefined;
  }

  private async newestApp(): Promise<NonNullable<UpdateState['found']>> {
    if (this.app !== undefined) {
      const version = await this.app.newest();
      return version === undefined ? { changes: 0 } : { changes: 1, notes: [`UAS ${version}`] };
    }
    const res = await (this.options.fetcher ?? fetch)(RELEASES, {
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'uas' },
    });
    if (res.status === 404) return { changes: 0 }; // no release yet
    if (!res.ok) throw new Error(`GitHub: HTTP ${res.status}`);
    const { tag_name: tag, assets } = (await res.json()) as {
      tag_name?: unknown;
      assets?: { browser_download_url?: unknown }[];
    };
    const version = /^v(\d+\.\d+\.\d+)$/.exec(String(tag))?.[1];
    const url = assets
      ?.map((a) => String(a.browser_download_url))
      .find((u) => u.startsWith(DOWNLOADS) && u.endsWith(INSTALLER));
    if (version === undefined || url === undefined || compareVersions(version, UAS_VERSION) <= 0) return { changes: 0 };
    return { changes: 1, notes: [`UAS ${version}`], url };
  }

  private get work(): string {
    return join(this.root, '.uas', 'update');
  }

  private async clean(): Promise<void> {
    await rm(this.work, { recursive: true, force: true });
    await this.git('worktree', 'prune');
  }

  private async build(commit: string): Promise<void> {
    await this.clean();
    mkdirSync(dirname(this.work), { recursive: true });
    await this.git('worktree', 'add', '--quiet', '--detach', this.work, commit);
    // `--include=dev`: the build tools, also when NODE_ENV is production.
    await run('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], this.work);
    await run('npm', ['run', 'compile'], this.work);
    await run(process.execPath, [join(this.work, MAIN), '--version'], this.work);
  }

  /** Wait until no task runs, then put the new version in place and start it. */
  private finish(install: () => void | Promise<void>, start = (): void => {}): void {
    this.state = { ...this.state, phase: 'waiting' };
    const wait = this.options.waitMs ?? 3000;
    let installed = false;
    const look = async (): Promise<void> => {
      if (this.options.active() === 0) {
        if (!installed) await install();
        installed = true;
        start();
      }
      // Again later: a task may start just now, and then the new UAS leaves this one alone.
      this.timer = setTimeout(
        () => void look().catch((err: unknown) => this.fail(err)),
        installed ? wait * 10 : wait
      ).unref();
    };
    void look().catch((err: unknown) => this.fail(err));
  }

  private async install(commit: string): Promise<void> {
    if ((await this.blocked(commit)) !== undefined) throw new Error('The UAS folder changed during the update.');
    const before = await this.git('rev-parse', 'HEAD');
    const moved: [from: string, to: string][] = [];
    const move = (from: string, to: string): void => {
      if (!existsSync(from)) return;
      renameSync(from, to);
      moved.push([from, to]);
    };
    try {
      // `npm link` made this file a program once. A new file is none until we say so.
      chmodSync(join(this.work, MAIN), 0o755);
      await this.git('merge', '--quiet', '--ff-only', commit);
      for (const part of BUILT) {
        move(join(this.root, part), join(this.work, `${part}.old`));
        move(join(this.work, part), join(this.root, part));
      }
    } catch (err) {
      for (const [from, to] of moved.reverse()) renameSync(to, from);
      await this.git('reset', '--quiet', '--keep', before);
      throw err;
    }
    await this.clean().catch(() => {}); // only the old build: the next update removes it too
  }

  private fail(err: unknown): void {
    clearTimeout(this.timer);
    this.state = { phase: 'idle', error: { key: 'update.failed', details: short(err) } };
    if (this.kind === 'git') void this.clean().catch(() => {});
  }

  private git(...args: string[]): Promise<string> {
    return run('git', args, this.root);
  }
}

function run(program: string, args: readonly string[], cwd: string): Promise<string> {
  // No provider keys for the programs of an update.
  const keep = PASSED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]] as const]));
  const env = minimalEnv({ ...Object.fromEntries(keep), GIT_TERMINAL_PROMPT: '0' });
  return new Promise((done, fail) => {
    execFile(
      program,
      args,
      // npm is a .cmd file on Windows. All arguments are fixed words.
      {
        cwd,
        env,
        timeout: 15 * 60_000,
        maxBuffer: 50_000_000,
        windowsHide: true,
        shell: program === 'npm' && process.platform === 'win32',
      },
      (err, stdout, stderr) =>
        err === null
          ? done(stdout.trim())
          : fail(new Error(`${program} ${args[0]}: ${stderr.trim() || stdout.trim() || err.message}`))
    );
  });
}

function restart(main: string): void {
  const child = spawn(process.execPath, [main, 'serve', '--background'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

/** The last lines, without secrets. */
function short(err: unknown): string {
  return String(scrubSecrets(err instanceof Error ? err.message : String(err))).slice(-600);
}
