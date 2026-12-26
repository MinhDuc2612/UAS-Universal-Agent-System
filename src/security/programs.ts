/**
 * How UAS starts the programs of other people on Windows.
 *
 * UAS reads commands by the rules of a POSIX shell (the safe list, key files). `cmd` reads quotes in another
 * way, so a command could look safe and do something else. That is why Windows needs a real `bash` too.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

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
  ].find((path) => path && exists(path));
  if (!found) throw new Error('UAS needs Git for Windows to run commands. Get it from https://git-scm.com');
  return found;
}

/** `npx` and `npm` are scripts on Windows, and Node.js does not start those without a shell. */
export function program(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): [string, string[]] {
  const name = /^(npx|npm)(\.cmd)?$/i.exec(command)?.[1]?.toLowerCase();
  if (platform !== 'win32' || name === undefined) return [command, [...args]];
  return [process.execPath, [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`), ...args]];
}

/** The commands of Git Bash that carry a mark in their environment, each with what it started. */
const END_MARKED = `for p in $(grep -lF "UAS_RUN=$1" /proc/[0-9]*/environ 2>/dev/null); do
  taskkill /pid "$(cat "\${p%environ}winpid")" /T /F; done`;

/**
 * Ends a command on Windows and all it started. Windows has no process groups. `taskkill /T` follows the
 * parents, but the programs of Git Bash (`sleep`, `tail`, `sh`) lose theirs: those are found by `mark`, which
 * the command got as `UAS_RUN`.
 */
export function endOnWindows(pid: number, mark: string): void {
  const tree = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  const quiet = { windowsHide: true, stdio: 'ignore' } as const;
  const endTree = (): void => void spawn(tree, ['/pid', String(pid), '/T', '/F'], quiet).on('error', () => undefined);
  spawn(posixShell(), ['-c', END_MARKED, 'uas', mark], { ...quiet, env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    .on('error', endTree)
    .on('close', endTree);
}

/** A path with `/`, as models, `git` and the pages of UAS write it. */
export const slashes = (path: string): string => path.split(sep).join('/');
