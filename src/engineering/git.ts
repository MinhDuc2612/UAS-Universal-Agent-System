/**
 * UAS — Git operations (SE-008) and per-agent worktrees (RT-008).
 *
 * `GitOps` wraps the git CLI: branch, commit (with provenance trailers,
 * SG-020), diff, merge, rollback (revert), and PRs via the `gh` CLI. Every
 * change is audited (`git.<op>`).
 *
 * `WorktreeManager` gives each agent run its own worktree under
 * `<repo>/.uas/worktrees/<id>` on branch `uas/agent/<id>`. On completion the
 * work is committed there, merged back (through the SG-023 review gate when
 * one is given), and the worktree + branch are removed. A blocked or
 * conflicting merge keeps both for a human to look at.
 */
import { execFile } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AuditLog } from '../security/audit-log.js';
import { heard, workFolder } from '../security/programs.js';
import { trailerBlock, type Provenance } from './provenance.js';
import { ReviewBlocked, type ReviewGate, type ReviewOverride } from './review.js';

const run = promisify(execFile);
/** Without it, Git for Windows stops at 260 letters. */
export const LONG_PATHS = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];

export class GitError extends Error {}

/** Run git in `cwd`; stdout, or a GitError carrying git's own message. */
export async function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const started = run('git', [...LONG_PATHS, ...args], {
      cwd: workFolder(cwd),
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(env !== undefined ? { env } : {}),
    });
    heard(started.child);
    return (await started).stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args[0] ?? ''}: ${(e.stderr || e.message).trim()}`);
  }
}

/**
 * Git refuses to commit when it does not know a name and an email, as on a new computer. Then the
 * commits that UAS makes are signed "UAS". A name that the user set always wins.
 */
async function signed(cwd: string, args: readonly string[]): Promise<string[]> {
  const known = await Promise.all(
    ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((v) =>
      git(cwd, ['var', v]).then(
        () => true,
        () => false
      )
    )
  );
  return known.includes(false) ? ['-c', 'user.name=UAS', '-c', 'user.email=uas@localhost', ...args] : [...args];
}

export class GitOps {
  constructor(
    readonly cwd: string,
    private readonly audit?: AuditLog,
    private readonly actor?: string
  ) {}

  private log(action: string, target: string, context?: Record<string, unknown>): void {
    this.audit?.record({
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      action: `git.${action}`,
      target,
      outcome: 'ok',
      ...(context ? { context } : {}),
    });
  }

  async isRepo(): Promise<boolean> {
    return git(this.cwd, ['rev-parse', '--is-inside-work-tree']).then(
      (o) => o.trim() === 'true',
      () => false
    );
  }

  /** The project's own `.git` folder, also when `cwd` is a worktree of it. */
  async commonDir(): Promise<string> {
    const common = (await git(this.cwd, ['rev-parse', '--git-common-dir'])).trim();
    return isAbsolute(common) ? common : resolve(this.cwd, common);
  }

  async root(): Promise<string> {
    return (await git(this.cwd, ['rev-parse', '--show-toplevel'])).trim();
  }

  async head(): Promise<string> {
    return (await git(this.cwd, ['rev-parse', 'HEAD'])).trim();
  }

  async currentBranch(): Promise<string> {
    return (await git(this.cwd, ['branch', '--show-current'])).trim();
  }

  async branch(name: string, from = 'HEAD'): Promise<void> {
    await git(this.cwd, ['branch', name, from]);
    this.log('branch', name, { from });
  }

  async checkout(ref: string): Promise<void> {
    await git(this.cwd, ['checkout', ref]);
    this.log('checkout', ref);
  }

  /**
   * Stage everything and commit. Provenance is written as git trailers, which
   * rebase, cherry-pick, and merge keep. Undefined when there is nothing to commit.
   */
  async commit(message: string, provenance?: Provenance): Promise<string | undefined> {
    await git(this.cwd, ['add', '-A']);
    if ((await git(this.cwd, ['status', '--porcelain'])).trim() === '') return undefined;
    const args = ['commit', '-q', '-m', message];
    if (provenance) args.push('-m', trailerBlock(provenance));
    await git(this.cwd, await signed(this.cwd, args));
    const sha = await this.head();
    this.log('commit', sha, { message: message.split('\n')[0], ...(provenance ? { provenance } : {}) });
    return sha;
  }

  /** `git diff` of the working tree vs `base` (default HEAD), or `base..head`. */
  async diff(base = 'HEAD', head?: string): Promise<string> {
    return git(this.cwd, head !== undefined ? ['diff', `${base}...${head}`] : ['diff', base]);
  }

  /** Merge `branch` into the current branch (no fast-forward). A conflict is aborted and thrown. */
  async merge(branch: string, message?: string): Promise<string> {
    try {
      const args = ['merge', '--no-ff', '--no-edit', ...(message ? ['-m', message] : []), branch];
      await git(this.cwd, await signed(this.cwd, args));
    } catch (err) {
      await git(this.cwd, ['merge', '--abort']).catch(() => undefined);
      throw err;
    }
    const sha = await this.head();
    this.log('merge', branch, { into: await this.currentBranch(), commit: sha });
    return sha;
  }

  /** Undo a commit with a new revert commit (history is kept). */
  async rollback(commit: string): Promise<string> {
    await git(this.cwd, await signed(this.cwd, ['revert', '--no-edit', commit]));
    const sha = await this.head();
    this.log('rollback', commit, { revert: sha });
    return sha;
  }

  /** Push the current branch and open a PR with the GitHub CLI; returns the PR URL. */
  async pullRequest(title: string, body: string, base?: string): Promise<string> {
    const branch = await this.currentBranch();
    await git(this.cwd, ['push', '-u', 'origin', branch]);
    const args = ['pr', 'create', '--title', title, '--body', body, ...(base ? ['--base', base] : [])];
    const url = (await run('gh', args, { cwd: this.cwd, windowsHide: true })).stdout.trim();
    this.log('pr', url, { branch, ...(base ? { base } : {}) });
    return url;
  }
}

export interface AgentWorktree {
  readonly id: string;
  readonly path: string;
  readonly branch: string;
}

export interface MergeOptions {
  readonly gate?: ReviewGate;
  /** The model that wrote the change (the reviewer must differ). */
  readonly generator?: string;
  readonly actor?: string;
  readonly override?: ReviewOverride;
}

const BRANCH_PREFIX = 'uas/agent/';
const SAFE_ID = /^[A-Za-z0-9._-]+$/;

export class WorktreeManager {
  constructor(
    private readonly repo: GitOps,
    private readonly audit?: AuditLog
  ) {}

  private async dir(): Promise<string> {
    return join(await this.repo.root(), '.uas', 'worktrees');
  }

  /** Keep `.uas/` out of `git add -A` without touching tracked files. */
  private async exclude(): Promise<void> {
    const file = join(await this.repo.commonDir(), 'info', 'exclude');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!text.split('\n').includes('.uas/')) {
      mkdirSync(join(file, '..'), { recursive: true });
      appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}.uas/\n`);
    }
  }

  async create(id: string, from = 'HEAD'): Promise<AgentWorktree> {
    if (!SAFE_ID.test(id)) throw new GitError(`bad worktree id "${id}"`);
    await this.exclude();
    const path = join(await this.dir(), id);
    const branch = `${BRANCH_PREFIX}${id}`;
    // Git makes the branch first and leaves it when the folder is in the way.
    if (existsSync(path) && readdirSync(path).length > 0) throw new GitError(`"${path}" is not empty`);
    await git(this.repo.cwd, ['worktree', 'add', '-q', '-b', branch, path, from]);
    this.audit?.record({ action: 'worktree.create', target: path, outcome: 'ok', context: { branch } });
    return { id, path, branch };
  }

  /**
   * A worktree of the project as it is now, with changes that are not committed yet. The user's own
   * files and index are not touched: the state goes into a commit through a second index.
   */
  async createFromNow(id: string): Promise<AgentWorktree & { readonly base: string }> {
    await this.exclude();
    const root = await this.repo.root();
    const temp = mkdtempSync(join(tmpdir(), 'uas-index-'));
    const who = { NAME: 'UAS', EMAIL: 'uas@localhost' };
    const env = {
      ...process.env,
      GIT_INDEX_FILE: join(temp, 'index'),
      ...Object.fromEntries(
        ['AUTHOR', 'COMMITTER'].flatMap((r) => Object.entries(who).map(([k, v]) => [`GIT_${r}_${k}`, v]))
      ),
    };
    let base: string;
    try {
      const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']).then(
        (o) => o.trim(),
        () => undefined // no commit yet
      );
      if (head !== undefined) await git(root, ['read-tree', head], env);
      await git(root, ['add', '-A'], env);
      const tree = (await git(root, ['write-tree'], env)).trim();
      const parent = head !== undefined ? ['-p', head] : [];
      base = (await git(root, ['commit-tree', tree, ...parent, '-m', 'UAS: the project as it was'], env)).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    return { ...(await this.create(id, base)), base };
  }

  /** The files an agent changed since `base`. */
  async changedFiles(id: string, base: string): Promise<string[]> {
    const wt = await this.get(id);
    if (wt === undefined) return [];
    return (await git(wt.path, ['diff', '--name-only', '--no-renames', '-z', base, wt.branch]))
      .split('\0')
      .filter(Boolean);
  }

  /** One file before and after. `undefined`: it was not there. */
  async fileAt(commit: string, path: string): Promise<string | undefined> {
    return git(await this.repo.root(), ['show', `${commit}:${path}`]).catch(() => undefined);
  }

  /**
   * Put the changes of an agent into the project's files, all or nothing, and commit nothing.
   * `false`: they do not fit any more. `before` runs when they fit, just before the files change.
   */
  async apply(id: string, base: string, before: () => void): Promise<boolean> {
    const wt = await this.get(id);
    if (wt === undefined) throw new GitError(`no agent worktree "${id}"`);
    const root = await this.repo.root();
    const temp = mkdtempSync(join(tmpdir(), 'uas-patch-'));
    try {
      const patch = join(temp, 'changes.patch');
      writeFileSync(patch, await git(wt.path, ['diff', '--binary', '--no-renames', '--no-ext-diff', base, wt.branch]));
      const args = ['apply', '--whitespace=nowarn'];
      const fits = await git(root, [...args, '--check', patch]).then(
        () => true,
        () => false
      );
      if (!fits) return false;
      before();
      await git(root, [...args, patch]);
      this.audit?.record({ action: 'worktree.apply', target: wt.path, outcome: 'ok', context: { branch: wt.branch } });
      return true;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  async get(id: string): Promise<AgentWorktree | undefined> {
    return (await this.list()).find((w) => w.id === id);
  }

  /** Agent worktrees that exist now. */
  async list(): Promise<AgentWorktree[]> {
    const raw = await git(this.repo.cwd, ['worktree', 'list', '--porcelain']);
    const out: AgentWorktree[] = [];
    for (const block of raw.split('\n\n')) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
      if (path && branch?.startsWith(BRANCH_PREFIX)) out.push({ id: branch.slice(BRANCH_PREFIX.length), path, branch });
    }
    return out;
  }

  /** Commit what the agent left in its worktree. */
  async commit(wt: AgentWorktree, message: string, provenance?: Provenance): Promise<string | undefined> {
    const copy = new GitOps(wt.path, this.audit);
    const made = await copy.commit(message, provenance);
    if (made !== undefined) return made;
    // Nothing left to commit, but the model may have committed its work itself. That is work too.
    const own = (await git(this.repo.cwd, ['rev-list', '--count', `HEAD..${wt.branch}`])).trim();
    return own === '0' ? undefined : copy.head();
  }

  /**
   * Merge the agent branch into the main checkout, then remove the worktree.
   * High-risk changes go through the review gate first (SG-023); a rejection
   * throws ReviewBlocked and keeps everything, unless an admin override is given.
   */
  async merge(id: string, options: MergeOptions = {}): Promise<string> {
    const wt = await this.get(id);
    if (!wt) throw new GitError(`no agent worktree "${id}"`);
    if (options.gate) {
      const diff = await this.repo.diff('HEAD', wt.branch);
      const verdict = await options.gate.check(diff, {
        target: wt.branch,
        ...(options.generator !== undefined ? { generator: options.generator } : {}),
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.override !== undefined ? { override: options.override } : {}),
      });
      if (!verdict.allowed) throw new ReviewBlocked(wt.branch, verdict.review?.rationale ?? 'review required');
    }
    const sha = await this.repo.merge(wt.branch, `Merge agent work ${wt.branch}`);
    await this.remove(id);
    return sha;
  }

  async remove(id: string): Promise<void> {
    const wt = await this.get(id);
    if (!wt) return;
    try {
      await git(this.repo.cwd, ['worktree', 'remove', '--force', wt.path]);
    } catch (error) {
      // Windows keeps a folder that a program still uses. Git has forgotten the copy by then: finish the rest.
      if ((await this.get(id)) !== undefined) throw error;
      await rm(wt.path, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    }
    await git(this.repo.cwd, ['branch', '-D', wt.branch]);
    this.audit?.record({ action: 'worktree.remove', target: wt.path, outcome: 'ok', context: { branch: wt.branch } });
  }
}
