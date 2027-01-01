/**
 * UAS — What the user typed into "Add": a catalog name, a GitHub link, a
 * Claude marketplace plugin, or a folder. And the safe download of a repo.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { PlainError } from '../../control/messages/plain.js';
import { REPO, STORE_ID, SUBPATH } from './catalog.js';
import { LONG_PATHS } from '../../engineering/git.js';

/** An expected failure. The message is short, plain and safe to show. */
export class StoreError extends PlainError {}

export type AddSource =
  | { readonly type: 'folder'; readonly path: string; readonly plugin?: string }
  | {
      readonly type: 'github';
      readonly repo: string;
      readonly ref?: string;
      readonly path?: string;
      /** The one plugin to take from a marketplace repo. */
      readonly plugin?: string;
    }
  | { readonly type: 'catalog'; readonly id: string; readonly plugin?: string };

const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9_./-]{1,200}$/;

function github(text: string): AddSource | undefined {
  const m =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s?#]+)(?:\/(?:tree|blob)\/([^/\s?#]+)(?:\/([^?#]*))?)?\/?(?:[?#].*)?$/i.exec(
      text
    );
  const repo = (m?.[1] ?? (/^[^/\s]+\/[^/\s]+$/.test(text) ? text : '')).replace(/\.git$/, '');
  if (!REPO.test(repo)) return undefined;
  const ref = m?.[2] !== undefined ? decodeURIComponent(m[2]) : undefined;
  // A link to one file means the folder that holds it.
  const path = decodeURIComponent(m?.[3] ?? '')
    .replace(/\/+$/, '')
    .replace(/(?:^|\/)[^/]+\.(?:md|json)$/i, '');
  if ((ref !== undefined && !REF.test(ref)) || (path !== '' && !SUBPATH.test(path))) return undefined;
  return { type: 'github', repo, ...(ref !== undefined ? { ref } : {}), ...(path !== '' ? { path } : {}) };
}

/** `cwd` is where a relative folder starts. */
export function parseSource(input: string, cwd: string): AddSource {
  // Finder and the terminal copy a path with quotes around it.
  const text = input.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (text === '' || text.length > 500) throw new StoreError('msg.link');
  if (/^(?:\.{1,2}(?:[/\\]|$)|[/~]|[A-Za-z]:[/\\])/.test(text)) {
    const path = text.startsWith('~') ? join(homedir(), text.slice(1)) : isAbsolute(text) ? text : resolve(cwd, text);
    return { type: 'folder', path };
  }
  const at = /^([A-Za-z0-9][\w.-]{0,63})@(.+)$/.exec(text);
  if (at !== null) {
    const market = parseSource(at[2]!, cwd);
    return { ...market, plugin: at[1]! };
  }
  if (STORE_ID.test(text)) return { type: 'catalog', id: text };
  const found = github(text);
  if (found === undefined) throw new StoreError('msg.link');
  return found;
}

const FETCH_MS = 60_000;
const MAX_BYTES = 200_000_000;

export interface FetchOptions {
  /** Where repos live. Tests use a local `file://` folder. */
  readonly base?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

function sizeOf(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) total += sizeOf(full);
    else total += lstatSync(full, { throwIfNoEntry: false })?.size ?? 0;
  }
  return total;
}

/** Links inside the folder are fine. A link that leaves it could pull in the user's own files. */
export function refuseOutsideLinks(root: string): void {
  const real = realpathSync(root);
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') walk(full);
      } else if (e.isSymbolicLink()) {
        const target = existsSync(full) ? realpathSync(full) : undefined;
        if (target !== undefined && target !== real && !target.startsWith(real + sep))
          throw new StoreError('msg.linksOut', {}, full.slice(root.length + 1));
      }
    }
  };
  walk(real);
}

/**
 * Get one version of a repo into the new folder `dest`, and return its commit.
 * Git runs without a shell, without the user's git settings, and without hooks,
 * filters, submodules or password prompts. Nothing from the repo is run.
 */
export async function fetchRepo(
  repo: string,
  ref: string | undefined,
  dest: string,
  options: FetchOptions = {}
): Promise<string> {
  const base = options.base ?? 'https://github.com/';
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const abort = new AbortController();
  let why: StoreError | undefined;
  const stop = (error: StoreError): void => {
    why ??= error;
    abort.abort();
  };
  const slow = setTimeout(() => stop(new StoreError('msg.slow')), options.timeoutMs ?? FETCH_MS);
  const tooBig = (): void => stop(new StoreError('msg.tooBigRepo', {}, `Limit: ${maxBytes / 1e6} MB`));
  const watch = setInterval(() => {
    try {
      if (sizeOf(dest) > maxBytes) tooBig();
    } catch {
      // Git moves files while we count. The next count is right.
    }
  }, 2000);
  const protocol = base.startsWith('file:') ? 'file' : 'https';
  const git = (...args: string[]): Promise<string> =>
    new Promise((done, fail) => {
      execFile(
        'git',
        [
          ...LONG_PATHS,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'protocol.allow=never',
          '-c',
          `protocol.${protocol}.allow=always`,
          ...args,
        ],
        {
          cwd: dest,
          signal: abort.signal,
          shell: false,
          maxBuffer: 1_000_000,
          windowsHide: true,
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: dest,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            GIT_ASKPASS: 'true',
            GIT_LFS_SKIP_SMUDGE: '1',
            ...(process.env['SystemRoot'] !== undefined ? { SystemRoot: process.env['SystemRoot'] } : {}),
            ...(process.env['HTTPS_PROXY'] !== undefined ? { HTTPS_PROXY: process.env['HTTPS_PROXY'] } : {}),
          },
        },
        (err, stdout, stderr) => {
          if (err === null) return done(stdout.trim());
          if ((err as NodeJS.ErrnoException).code === 'ENOENT')
            return fail(new StoreError('msg.noGit', {}, 'https://git-scm.com/downloads'));
          if (/not found|could not read Username|Authentication failed|does not appear to be a git/i.test(stderr))
            return fail(new StoreError('msg.noRepo', {}, 'It may be private or misspelled.'));
          if (/couldn't find remote ref|not our ref/i.test(stderr)) return fail(new StoreError('msg.noVersion'));
          fail(new StoreError('msg.download', {}, stderr.trim().slice(0, 500)));
        }
      );
    });
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  try {
    await git('init', '--quiet');
    await git(
      'fetch',
      '--quiet',
      '--depth',
      '1',
      '--no-tags',
      '--no-recurse-submodules',
      `${base}${repo}`,
      ref ?? 'HEAD'
    );
    await git('checkout', '--quiet', '--detach', 'FETCH_HEAD');
    const commit = await git('rev-parse', 'HEAD');
    if (sizeOf(dest) > maxBytes) tooBig();
    if (why !== undefined) throw why;
    await rm(join(dest, '.git'), { recursive: true, force: true, maxRetries: 10 });
    refuseOutsideLinks(dest);
    return commit;
  } catch (err) {
    // Windows: a git that was stopped holds its files a moment longer.
    await rm(dest, { recursive: true, force: true, maxRetries: 10 });
    throw why ?? err;
  } finally {
    clearTimeout(slow);
    clearInterval(watch);
  }
}

export function requireFolder(path: string): string {
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new StoreError('msg.noFolder', {}, path);
  return realpathSync(path);
}
