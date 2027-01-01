/**
 * How UAS starts the programs of other people on Windows.
 *
 * UAS reads commands by the rules of a POSIX shell (the safe list, key files). `cmd` reads quotes in another
 * way, so a command could look safe and do something else. That is why Windows needs a real `bash` too.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep, toNamespacedPath } from 'node:path';

/** `sh` of the system. On Windows: Git Bash, from the UAS installer or from Git for Windows. */
export function posixShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync
): string {
  if (platform !== 'win32') return '/bin/sh';
  // Never a bare `bash`: that can be the one of WSL, which sees other files.
  const found = [
    env.UAS_BASH,
    join(dirname(process.execPath), '..', 'git', 'bin', 'bash.exe'), // the installer: uas/node, uas/git
    ...[env.ProgramFiles, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].map(
      (dir) => dir && join(dir, 'Git', 'bin', 'bash.exe')
    ),
    // Git in a folder of its own: PATH has its `cmd` folder, with `git.exe`.
    ...(env.PATH ?? '')
      .split(';')
      .filter((dir) => dir !== '' && exists(join(dir, 'git.exe')))
      .map((dir) => join(dirname(dir), 'bin', 'bash.exe')),
  ].find((path) => path && exists(path));
  if (!found) throw new Error('UAS needs Git for Windows to run commands. Get it from https://git-scm.com');
  return found;
}

/** The script that a program from `npm install -g` starts: on Windows that is a `.cmd` file, with the script in it. */
function npmScript(command: string): string | undefined {
  if (/[\\/]|\.exe$/i.test(command)) return undefined;
  const name = command.replace(/\.cmd$/i, '');
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '' || existsSync(join(dir, `${name}.exe`))) return undefined;
    const file = join(dir, `${name}.cmd`);
    if (!existsSync(file)) continue;
    const script = /"%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"/.exec(readFileSync(file, 'utf8'))?.[1];
    return script === undefined ? undefined : join(dir, script);
  }
  return undefined;
}

/** Programs from npm are scripts on Windows, and Node.js does not start those without a shell. */
export function program(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): [string, string[]] {
  const name = /^(npx|npm)(\.cmd)?$/i.exec(command)?.[1]?.toLowerCase();
  if (platform !== 'win32') return [command, [...args]];
  if (name === undefined) {
    const script = npmScript(command);
    return script === undefined ? [command, [...args]] : [process.execPath, [script, ...args]];
  }
  return [process.execPath, [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`), ...args]];
}

/** Windows starts no program in a folder whose path has more than 258 letters, except when it is written this way. */
export const workFolder = (path: string): string =>
  process.platform === 'win32' && path.length > 250 ? toNamespacedPath(path) : path;

/**
 * A program that cannot start in its folder (too long, or a file) is an `error` of the child, and on Windows also
 * one of each pipe. An `error` that nobody hears ends UAS with all its chats.
 */
export function heard<T extends Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr'>>(child: T): T {
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.on('error', () => undefined);
  return child;
}

/** The commands of Git Bash that carry a mark in their environment, each with what it started. */
const END_MARKED = `for p in $(grep -lF "UAS_RUN=$1" /proc/[0-9]*/environ 2>/dev/null); do
  taskkill /pid "$(cat "\${p%environ}winpid")" /T /F; done`;

/**
 * Ends a command on Windows and all it started. Windows has no process groups. `taskkill /T` follows the
 * parents, but the programs of Git Bash (`sleep`, `tail`, `sh`) lose theirs: those are found by `mark`, which
 * the command got as `UAS_RUN`. A shell that is just starting a program hides it for a moment, so UAS looks
 * again when the shell is gone.
 */
export function endOnWindows(pid: number, mark: string): void {
  endMarked(mark, () =>
    endTreeOnWindows(pid, () => endMarked(mark, () => void setTimeout(() => endMarked(mark, () => undefined), 1000)))
  );
}
function endMarked(mark: string, then: () => void): void {
  const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
  spawn(posixShell(), ['-c', END_MARKED, 'uas', mark], { windowsHide: true, stdio: 'ignore', env })
    .once('error', then)
    .once('exit', then);
}

/** Ends a program on Windows and all it started, as far as `taskkill` can follow the parents. */
export function endTreeOnWindows(pid: number, then: () => void = () => undefined): void {
  const tree = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  spawn(tree, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    .once('error', then)
    .once('exit', then);
}

/** Git Bash writes `C:\\x` as `/c/x` and the temp folder as `/tmp`, and models copy that into the file tools. */
export const nativePath = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32'
    ? path
        .replace(/^\/tmp(?=\/|$)/, () => tmpdir().replaceAll('\\', '/'))
        .replace(/^\/([a-z])(?:\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:/`)
    : path;

/** A path with `/`, as models, `git` and the pages of UAS write it. */
export const slashes = (path: string): string => path.split(sep).join('/');
