/**
 * UAS — Sandbox (SG-002).
 *
 * Executes shell commands inside an isolated boundary with file access scoped
 * to an allowed root. The design is **escape-proof by default**:
 *
 * - The default backend is `NullSandbox`, which is *unavailable* and refuses to
 *   run anything. A sandbox only executes commands when a real isolation
 *   backend (Docker or macOS seatbelt) is explicitly configured.
 * - The allowed root is **realpath'd** at construction, so a root that lives
 *   under a symlinked directory (e.g. macOS `TMPDIR`) cannot cause legitimate
 *   files to be rejected or escapes to go undetected.
 * - File scoping is enforced *before* delegation: any path that resolves
 *   outside the allowed root (including via `..` or a symlinked directory)
 *   is rejected. For not-yet-existing paths the deepest existing ancestor is
 *   realpath'd and must itself be within the root.
 * - Commands run with a **minimal, secret-free environment**: the full host
 *   environment (which may contain API keys and tokens) is never passed
 *   through — only a `PATH` baseline plus caller-provided vars.
 *
 * Backends are pluggable. The actual process spawning is isolated behind
 * `SandboxBackend.run` so the policy (scoping, escape detection, default-deny)
 * is fully testable without a Docker daemon or a macOS host.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { endOnWindows, heard, posixShell, nativePath, workFolder } from './programs.js';

/**
 * Build a minimal, secret-free environment for sandboxed commands. The full
 * host environment is deliberately NOT spread in, so API keys, tokens, and
 * other secrets never reach a sandboxed process. Only a `PATH` baseline and
 * the caller's explicit vars are provided.
 */
/** The docker CLI's own settings: which daemon and context it talks to. */
const DOCKER_CLI_ENV = [
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
];

export function minimalEnv(extra?: Record<string, string>): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(extra ?? {}) };
}

/** Result of a sandboxed command execution. */
export interface SandboxResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  /** Working directory (must be within the allowed root). */
  cwd?: string;
  /** Environment variables to pass through. */
  env?: Record<string, string>;
  /** Timeout in milliseconds. */
  timeoutMs?: number;
  /** Reading tools (`cat`, `grep`, ...) may not open a file that holds keys: the command does not name one. */
  hideSecrets?: boolean;
  /** Abort (kill switch, cancelled run): the process is killed. */
  signal?: AbortSignal;
}

/** A pluggable isolation backend. */
export interface SandboxBackend {
  readonly name: string;
  /** True when the backend can run commands. */
  isAvailable(): boolean;
  /** `false`: it runs commands, but does not keep them inside the project. */
  readonly isolates?: boolean;
  /** True when `RunOptions.hideSecrets` works for this command. If not, UAS asks first (`mayOpenSecret`). */
  hidesSecrets?(command: string): boolean;
  /**
   * Run a command inside the isolation boundary. `root` is the allowed file
   * root; the backend MUST not expose files outside it.
   */
  run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult>;
}

/**
 * The default, escape-proof backend. It is never available, so `Sandbox.run`
 * refuses to execute. Use it (or no backend) to guarantee no command runs
 * unless real isolation is configured.
 */
export class NullSandbox implements SandboxBackend {
  readonly name = 'null';
  isAvailable(): boolean {
    return false;
  }
  async run(): Promise<SandboxResult> {
    throw new Error('Sandbox unavailable: no isolation backend configured (default-deny).');
  }
}

/**
 * Default container image, pinned by tag and digest: `latest` changes under
 * us, a digest cannot. Bump both together.
 */
export const DEFAULT_SANDBOX_IMAGE =
  'alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc';

/**
 * Files that hold keys. The approval modes and the seatbelt rule share it, so only plain groups.
 * `.uas`, `.ssh`, ... count with everything in them.
 */
export const SECRET_NAMES =
  '(\\.env(\\..*)?|\\.npmrc|\\.netrc|id_(rsa|dsa|ecdsa|ed25519)|\\.(uas|ssh|aws|gnupg)(/.*)?|[^/]*\\.(pem|key))';
/** Tools that print or copy any file. A program such as `node` is not here: it reads its own `.env`. */
const READERS =
  'cat|bat|tac|nl|head|tail|less|more|[a-z]*grep|rg|ag|ack|sed|[a-z]*awk|cut|sort|uniq|strings|xxd|od|hexdump|base64|diff|cmp|comm|paste|fold|rev|jq|dd|cp|ditto|rsync|tar|bsdtar|zip|gzip';

/**
 * `.env` / `.env.*` hold secrets. The write tool asks before it changes one;
 * a shell command cannot ask, so a sandboxed command may never write them.
 */
const SECRET_FILE = /^\.env(\.[^/]*)?$/;

/** Existing secret files under `dir` (skips node_modules and .git). */
function existingSecretFiles(dir: string, depth = 4): string[] {
  // ponytail: depth 4 for Docker read-only mounts; seatbelt blocks any depth.
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isFile() && SECRET_FILE.test(e.name)) return [path];
    if (e.isDirectory() && depth > 0 && e.name !== 'node_modules' && e.name !== '.git') {
      return existingSecretFiles(path, depth - 1);
    }
    return [];
  });
}

/**
 * Docker backend: runs the command in a disposable container with only the
 * allowed root bind-mounted. The command construction is exposed via
 * `buildCommand` for testing.
 */
export class DockerSandbox implements SandboxBackend {
  readonly name = 'docker';
  constructor(private readonly image: string = DEFAULT_SANDBOX_IMAGE) {}

  isAvailable(): boolean {
    // Availability is checked lazily by the caller; here we report the intent.
    return true;
  }

  /** Build the `docker run` argv for a command. Exposed for testing. */
  buildCommand(command: string, options: RunOptions & { root: string; name?: string }): string[] {
    const root = resolve(options.root);
    const cwd = options.cwd ? resolve(root, options.cwd) : root;
    const argv = [
      'run',
      ...(options.name !== undefined ? ['--name', options.name] : []),
      '--rm',
      '--init',
      '--network',
      'none',
      // No Linux capabilities, no setuid privilege gain, no fork bomb.
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '256',
      '--memory',
      '512m',
      '--cpus',
      '1',
      '-v',
      `${root}:${root}:rw`,
    ];
    // Secret files stay read-only inside the writable root (see SECRET_FILE).
    for (const file of existingSecretFiles(root)) argv.push('-v', `${file}:${file}:ro`);
    argv.push('-w', cwd);
    // Explicit env vars are passed into the container as `-e` flags (bug 10:
    // the env option was previously ignored). The host environment is never
    // forwarded, so no API keys leak into the container.
    for (const [key, value] of Object.entries(options.env ?? {})) {
      argv.push('-e', `${key}=${value}`);
    }
    argv.push(this.image, 'sh', '-c', command);
    if (options.timeoutMs) {
      argv.splice(1, 0, '--stop-timeout', String(Math.ceil(options.timeoutMs / 1000)));
    }
    return argv;
  }

  async run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult> {
    // A known name, so a timed-out or aborted run can remove its container:
    // killing the docker CLI alone leaves the container running.
    const name = `uas-sandbox-${randomUUID()}`;
    const argv = this.buildCommand(command, { ...options, name });
    // Only the docker CLI's own settings (which daemon, which context); the
    // container environment is set via `-e` flags (minimal, secret-free).
    const env = minimalEnv(
      Object.fromEntries(DOCKER_CLI_ENV.flatMap((k) => (process.env[k] !== undefined ? [[k, process.env[k]!]] : [])))
    );
    const result = await runShell(['docker', ...argv], {
      env,
      timeoutMs: options.timeoutMs ?? SANDBOX_TIMEOUT_MS,
      signal: options.signal,
    }).catch((err: unknown) => ({ stdout: '', stderr: String(err), exitCode: 1 }));
    if (result.exitCode === 124 || options.signal?.aborted === true)
      await new Promise((done) =>
        execFile('docker', ['rm', '-f', name], { env, timeout: 30_000, windowsHide: true }, done)
      );
    return result;
  }
}

/** A path in a seatbelt rule. A `"` would end the rule, so `.` (any character) stands for it: it can only block more. */
const pathRe = (path: string): string => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('"', '.');
/** `RunOptions.hideSecrets` as a seatbelt rule. */
const hideRule = (root: string): string =>
  `(deny file-read-data (require-all (regex #"^${pathRe(root)}/(.*/)?${SECRET_NAMES}$") (process-path-regex #"/(${READERS})$")))`;

/**
 * What git, Python and nvm keep in the home folder. In full auto a command may read AND change these: the user
 * chose that (docs/guides/approval-modes.md, "You are responsible"). Such a change stays after the command, and
 * it also works outside the sandbox (a git alias, a changed Node). So: only these, never the home folder. A link is not followed: a command
 * could change it to point at a key file.
 */
export const homeTools = (home = homedir()): string[] =>
  ['.nvm', 'Library/Python', '.gitconfig', '.gitconfig.lock', '.config/git'].map((p) =>
    join(existsSync(home) ? realpathSync(home) : home, p)
  );

/** Apple's `mktemp` ignores `TMPDIR` and takes the shared folder of all apps, which stays closed. */
const MKTEMP = `#!/bin/sh
case "$*" in
  */*) ;;
  *-t* | *-dt*) set -- -p "$TMPDIR" "$@" ;;
  *XX*) ;;
  *) set -- -p "$TMPDIR" "$@" ;;
esac
exec /usr/bin/mktemp "$@"
`;
/**
 * The PATH in the seatbelt sandbox. `/usr/bin/git` and `/usr/bin/python3` only look up the real tool, and they
 * write a cache to the shared temp folder for that, which the sandbox blocks: the real tools go first.
 */
function sandboxPath(temp: string): string {
  const bin = join(temp, '.bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'mktemp'), MKTEMP, { mode: 0o755 });
  let developer = '/Library/Developer/CommandLineTools';
  try {
    developer = realpathSync('/var/select/developer_dir');
  } catch {
    // Never chosen: the default place.
  }
  const path = minimalEnv()
    ['PATH']!.split(':')
    .flatMap((p) => (p === '/usr/bin' ? [`${developer}/usr/bin`, p] : [p]));
  return [bin, ...path].join(':');
}

/**
 * macOS seatbelt backend: runs the command under `sandbox-exec` with a profile
 * that confines file writes to the allowed root. The profile construction is
 * exposed via `buildProfile` for testing.
 */
export class SeatbeltSandbox implements SandboxBackend {
  readonly name = 'seatbelt';
  /**
   * `toolPaths`: more read-only tool folders, e.g. a Node installed in the home folder (EV-001).
   * `editable`: tool files and folders that a command may also change (`homeTools`).
   * `gitDir`: the project's `.git`, for a command in a separate copy (worktree) of the project.
   */
  constructor(
    private readonly toolPaths: readonly string[] = [],
    private readonly editable: readonly string[] = [],
    private readonly gitDir?: string
  ) {}

  isAvailable(): boolean {
    return process.platform === 'darwin';
  }
  hidesSecrets(): boolean {
    return true;
  }

  /**
   * Build a seatbelt profile string confining file access to `root`.
   * Default is **deny**; reads and writes are allowed only under the root
   * plus a small set of essential system paths (binaries, dynamic libraries,
   * system configuration). This prevents reading arbitrary host files such as
   * `~/.ssh` (bug 8), which the previous `(allow default)` profile permitted.
   *
   * Checked by really running commands on macOS (tests/unit/sandbox.test.ts):
   * - `/` itself must be readable or every process aborts at start (exit 134);
   * - `system-fsctl` has no `*` form — `system-fsctl*` made sandbox-exec
   *   reject the whole profile, so no command ever ran;
   * - only the `/private/var` parts tools need are readable, not
   *   `/private/var/folders` (every app's temp files and caches);
   * - `/opt` (Homebrew) and Xcode are read-only tool locations;
   * - the clipboard service is blocked.
   */
  buildProfile(root: string, hideSecrets = false, temp?: string): string {
    const safe = (p: string) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const systemPaths = [
      '/usr',
      '/bin',
      '/sbin',
      '/System',
      '/Library',
      '/dev',
      '/private/etc',
      '/private/var/select',
      '/private/var/db/timezone',
      '/opt',
      '/Applications/Xcode.app',
    ];
    const git = this.gitDir !== undefined && existsSync(this.gitDir) ? realpathSync(this.gitDir) : undefined;
    const own = [root, ...this.editable, ...(git !== undefined ? [git] : []), ...(temp !== undefined ? [temp] : [])];
    const readAllows = [...own, ...systemPaths, ...this.toolPaths].map(
      (p) => `(allow file-read* (subpath "${safe(p)}") (literal "${safe(p)}"))`
    );
    // The parent folders' own metadata, not their contents: Node's module loader lstats each one.
    const parents = (p: string): string[] => (dirname(p) === p ? [] : [dirname(p), ...parents(dirname(p))]);
    const metaAllows = [...new Set([...own, ...this.toolPaths, '/Applications/Xcode.app'].flatMap(parents))]
      .filter((p) => p !== '/')
      .map((p) => `(allow file-read-metadata (literal "${safe(p)}"))`);
    const writeAllows = [...own, '/dev/null', '/dev/tty', '/dev/zero'].map(
      (p) => `(allow file-write* (subpath "${safe(p)}") (literal "${safe(p)}"))`
    );
    // Later rules win: no writing `.env` / `.env.*` anywhere under the root.
    const rootRe = pathRe(root);
    const secretDeny = `(deny file-write* (regex #"^${rootRe}/(.*/)?\\.env(\\.[^/]*)?$"))`;
    return [
      '(version 1)',
      '(deny default)',
      '(allow process-exec*)',
      '(allow process-fork)',
      '(allow signal (target self))',
      '(allow sysctl-read)',
      '(allow system-fsctl)',
      '(allow system-socket)',
      '(allow mach-lookup)',
      '(deny mach-lookup (global-name "com.apple.pasteboard.1"))',
      // `/var` is a link: Apple's `git` and `python3` go through it to find Xcode.
      '(allow file-read* (literal "/") (literal "/var") (literal "/tmp") (literal "/etc"))',
      '(allow pseudo-tty)',
      '(allow file-ioctl (literal "/dev/null"))',
      ...readAllows,
      ...metaAllows,
      ...writeAllows,
      secretDeny,
      // Git runs the programs that hooks and config name, later and outside the sandbox. The links between the
      // copy and `.git` say where those are. A commit changes none of them.
      ...(git !== undefined
        ? [
            `(deny file-write* (literal "${safe(root)}") (literal "${safe(join(root, '.git'))}"))`,
            `(deny file-write* (regex #"^${pathRe(git)}(/worktrees(/[^/]*)?|/modules)?$"))`,
            `(deny file-write* (regex #"^${pathRe(git)}/((worktrees/[^/]*|modules/.*)/)?(config|config\\.worktree|commondir|gitdir|hooks|hooks/.*)$"))`,
          ]
        : []),
      // A glob or `grep -r` opens files that nobody named. Only the sandbox sees which ones.
      ...(hideSecrets ? [hideRule(root)] : []),
      '(deny network*)',
    ].join('\n');
  }

  async run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult> {
    // A temp folder of its own: the shared one holds the files of every app.
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'uas-sandbox-')));
    const profile = this.buildProfile(resolve(options.root), options.hideSecrets, temp);
    const cwd = options.cwd ? resolve(options.root, options.cwd) : resolve(options.root);
    try {
      return await runShell(['sandbox-exec', '-p', profile, 'sh', '-c', command], {
        cwd,
        // Minimal, secret-free environment (bug 9): the full host env — which
        // may contain API keys — is never passed to the sandboxed command.
        env: minimalEnv({
          TMPDIR: temp,
          PATH: sandboxPath(temp),
          ...(this.editable.length > 0 ? { HOME: homedir() } : {}),
          ...options.env,
        }),
        timeoutMs: options.timeoutMs ?? SANDBOX_TIMEOUT_MS,
        signal: options.signal,
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

/** Names of environment variables that can hold a key. They never reach a command. (`SSH_AUTH_SOCK` is only a path.) */
const SECRET_NAME = /key|token|secret|password|passwd|credential|auth|cookie|session|^UAS_SHARE_/i;

/**
 * A chat's own shell: the command runs as the user, on this computer, because
 * the user said yes to it or it is on the short safe list. It does not isolate,
 * so nothing may use it without that decision (`decideMode`).
 */
export class HostShell implements SandboxBackend {
  readonly name = 'host';
  readonly isolates = false;

  /** Only `rg` alone: a build may start a sandbox of its own, and macOS does not allow one in another. */
  hidesSecrets(command: string): boolean {
    return process.platform === 'darwin' && /^rg [^;&|`$()\n]*$/.test(command);
  }

  isAvailable(): boolean {
    return true;
  }

  async run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult> {
    const windows = process.platform === 'win32';
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name === 'SSH_AUTH_SOCK' || !SECRET_NAME.test(name))
    );
    const mark = randomUUID();
    // Windows programs write in an old code page, without most Vietnamese letters. 65001 is UTF-8. The window of
    // this command is its own and hidden, so nothing else changes.
    const shell = [posixShell(), '-c', windows ? `chcp.com 65001 >/dev/null 2>&1\n${command}` : command];
    if (options.hideSecrets === true && this.hidesSecrets(command))
      shell.unshift('sandbox-exec', '-p', `(version 1)(allow default)${hideRule(realpathSync(options.root))}`);
    return runShell(shell, {
      cwd: options.cwd ? resolve(options.root, nativePath(options.cwd)) : resolve(options.root),
      env: { ...env, ...options.env, ...(windows ? { PYTHONUTF8: '1', UAS_RUN: mark } : {}) },
      timeoutMs: options.timeoutMs ?? HOST_TIMEOUT_MS,
      signal: options.signal,
      ...(windows ? { stop: (pid: number) => endOnWindows(pid, mark) } : {}),
    });
  }
}

/**
 * Run one command and give its output. It gets no keyboard input, the newest output is kept when there is
 * too much, and the time limit is said in the result.
 */
function runShell(
  argv: readonly string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal: AbortSignal | undefined;
    stop?: (pid: number) => void;
  }
): Promise<SandboxResult> {
  const child = spawn(argv[0]!, argv.slice(1), {
    ...(options.cwd !== undefined ? { cwd: workFolder(options.cwd) } : {}),
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own group, so a stop also ends what the command started.
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  heard(child);
  const kill = (): void => {
    try {
      if (child.pid === undefined) return;
      if (options.stop !== undefined) options.stop(child.pid);
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      // It is gone already.
    }
  };
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const)
    child[name].setEncoding('utf8').on('data', (text: string) => {
      // The newest output says most: keep the end when there is too much.
      out[name] = (out[name] + text).slice(-MAX_OUTPUT);
    });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, options.timeoutMs);
  options.signal?.addEventListener('abort', kill, { once: true });
  if (options.signal?.aborted === true) kill();
  return new Promise((done, fail) => {
    const finish = (code: number | null): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      const note = timedOut
        ? `\nStopped: it took longer than ${options.timeoutMs / 1000} seconds. Give a higher timeoutMs if it needs more.`
        : '';
      done({ stdout: out.stdout, stderr: out.stderr + note, exitCode: timedOut ? 124 : (code ?? 1) });
    };
    child.once('error', (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      fail(err);
    });
    child.once('close', finish);
    // `server &`: the shell is done, but the server holds the output open. Do not wait for it, and let it live.
    child.once('exit', (code) =>
      setTimeout(() => {
        for (const name of ['stdout', 'stderr'] as const) (child[name] as unknown as { unref?(): void }).unref?.();
        finish(code);
      }, BACKGROUND_WAIT_MS).unref()
    );
  });
}
const HOST_TIMEOUT_MS = 120_000;
/** In a sandbox nobody waits at the screen, and builds are slow. But no command may hang for ever. */
const SANDBOX_TIMEOUT_MS = 10 * 60_000;
/** How long the last output may take after the shell itself is done. */
const BACKGROUND_WAIT_MS = 500;
const MAX_OUTPUT = 1_000_000;

const SECRET_ENTRY = new RegExp(`^${SECRET_NAMES}$`, 'i');
/** Is there a key file or key folder under `root`? A project too big to look at quickly counts as yes. */
function hasSecretEntry(root: string, hidden: boolean): boolean {
  const dirs = [root];
  let left = 20_000;
  for (let dir = dirs.pop(); dir !== undefined; dir = dirs.pop()) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // The command cannot open it either.
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || (!hidden && e.name.startsWith('.'))) continue;
      if (SECRET_ENTRY.test(e.name) || --left < 0) return true;
      if (e.isDirectory()) dirs.push(join(dir, e.name));
    }
  }
  return false;
}
const word = (names: string): RegExp => new RegExp(`(?:^|[\\s;&|(<\`'"/])(?:${names})(?:\\.exe)?(?=[\\s<]|$)`, 'i');
/** `READERS`, the tools that hand files to them, and the ones of Windows. */
const READS = word(`${READERS}|xargs|type|findstr|copy|xcopy|robocopy|get-content|gc|select-string|sls`);
/** Tools that open whole folders by themselves, or a switch for that. */
const DEEP = new RegExp(
  `${word('rg|ag|ack|find|fd|xargs|tar|bsdtar|zip|rsync|ditto|xcopy|robocopy').source}|\\s(?:-\\w*r|--recursive|--directories|/s\\b)`,
  'i'
);

export interface SandboxOptions {
  /** Isolation backend. Defaults to `NullSandbox` (escape-proof). */
  backend?: SandboxBackend;
  /** The allowed file root. All file access is confined to this directory. */
  root: string;
  /** SE-011 strict mode: cap every command at this many ms. */
  maxTimeoutMs?: number;
  /** SE-011 strict mode: pass no extra environment variables. */
  noEnv?: boolean;
}

/**
 * The sandbox facade. Enforces file scoping and delegates to the configured
 * isolation backend. With the default `NullSandbox`, `run` always refuses.
 */
export class Sandbox {
  private readonly backend: SandboxBackend;
  private readonly root: string;
  private readonly maxTimeoutMs: number | undefined;
  private readonly noEnv: boolean;

  constructor(options: SandboxOptions) {
    this.backend = options.backend ?? new NullSandbox();
    this.maxTimeoutMs = options.maxTimeoutMs;
    this.noEnv = options.noEnv ?? false;
    // Realpath the root so a root that lives under a symlinked directory (e.g.
    // macOS `TMPDIR`) is canonical. Every escape check below compares against
    // this real root, so both false rejections and symlink escapes are caught
    // (bug 1). `native`: on Windows it also turns short names (`RUNNER~1`) into the real ones.
    this.root = this.canonicalRoot(options.root);
  }

  private canonicalRoot(root: string): string {
    const resolved = resolve(root);
    try {
      return realpathSync.native(resolved);
    } catch {
      // The root may not exist yet; fall back to the resolved (unrealpath'd)
      // path. Escape checks remain valid because the root is then its own
      // canonical form.
      return resolved;
    }
  }

  get backendName(): string {
    return this.backend.name;
  }

  isAvailable(): boolean {
    return this.backend.isAvailable();
  }

  /**
   * Could a reading tool open a key file that this command does not name? Only asked where the system cannot
   * block it (not on macOS), so it looks at the words and at the project, and says yes in doubt.
   */
  mayOpenSecret(command: string): boolean {
    if (this.backend.hidesSecrets?.(command) === true) return false;
    const cmd = command.replaceAll(this.root, '.').replaceAll('/dev/null', '');
    if (!READS.test(cmd)) return false;
    const pattern = /[*?[\]{}`~\\]|\$[\w{(]|%\w+%/.test(cmd);
    if (!pattern && !DEEP.test(cmd)) return false;
    // Outside the project: nobody knows what is there.
    if (/(?:^|[\s"'=])(?:~|\/|\.\.|[a-z]:)|`|\$[\w{(]|%\w+%/i.test(cmd)) return true;
    // `rg` alone does not open hidden files.
    const hidden = pattern || !/^rg\s/.test(cmd) || /\s(?:--hidden|--unrestricted|--no-ignore|-\w*[u.])/.test(cmd);
    return hasSecretEntry(this.root, hidden);
  }

  /**
   * Resolve a path and ensure it stays within the allowed root. Rejects paths
   * that escape via `..` or that do not exist (for existing-target checks).
   * Returns the resolved absolute path.
   */
  resolveWithinRoot(written: string): string {
    const path = nativePath(written);
    const candidate = isAbsolute(path) ? path : resolve(this.root, path);
    const resolved = resolve(candidate);
    // Authoritative check: follow symlinks up to the deepest existing ancestor
    // and ensure its real location is within the (realpath'd) root. This single
    // check catches `..` escapes, a symlinked directory inside the root that
    // points outside it (bug 2), and a root reached via a symlinked directory
    // (bug 1) — without the false rejections a pure textual prefix check would
    // cause for paths expressed through a symlink alias of the root.
    const realAncestor = this.realpathDeepestAncestor(resolved);
    if (realAncestor !== this.root && !realAncestor.startsWith(this.root.endsWith(sep) ? this.root : this.root + sep)) {
      throw new Error(`Path escapes sandbox root: ${path}`);
    }
    return resolved;
  }

  /**
   * Follow symlinks up to the deepest existing ancestor of `path` and return
   * its real (canonical) location. If `path` itself exists this is
   * `realpath(path)`; otherwise the existing ancestor is realpath'd and the
   * remaining (not-yet-existing) segments are re-appended.
   */
  private realpathDeepestAncestor(path: string): string {
    let dir = path;
    const trailing: string[] = [];
    while (!existsSync(dir)) {
      const parent = dirname(dir);
      if (parent === dir) break; // reached the filesystem root
      trailing.unshift(basename(dir));
      dir = parent;
    }
    let real: string;
    try {
      real = realpathSync.native(dir);
    } catch {
      real = dir;
    }
    return trailing.length > 0 ? join(real, ...trailing) : real;
  }

  /**
   * Resolve an existing path, verifying it stays within the allowed root
   * (including via symlinks — see {@link resolveWithinRoot}), and return its
   * canonical real location.
   */
  resolveExistingWithinRoot(path: string): string {
    const resolved = this.resolveWithinRoot(path);
    if (!existsSync(resolved)) {
      throw new Error(`Path does not exist: ${path}`);
    }
    try {
      return realpathSync.native(resolved);
    } catch {
      throw new Error(`Cannot resolve real path: ${path}`);
    }
  }

  /**
   * Run a command inside the isolation boundary. Refuses if the backend is not
   * available (escape-proof default).
   */
  async run(command: string, options: RunOptions = {}): Promise<SandboxResult> {
    if (!this.backend.isAvailable()) {
      throw new Error(`Sandbox backend "${this.backend.name}" is not available; refusing to run (default-deny).`);
    }
    if (options.cwd) {
      this.resolveWithinRoot(options.cwd);
    }
    const { env, timeoutMs, ...rest } = options;
    const cap = this.maxTimeoutMs;
    const limit = cap !== undefined ? Math.min(timeoutMs ?? cap, cap) : timeoutMs;
    return this.backend.run(command, {
      ...rest,
      ...(limit !== undefined ? { timeoutMs: limit } : {}),
      ...(env !== undefined && !this.noEnv ? { env } : {}),
      root: this.root,
    });
  }
}
