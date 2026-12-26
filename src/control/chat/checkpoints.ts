/**
 * Undo for a chat: before a turn changes a file, the old file is kept in
 * `<home>/checkpoints/<chat>/<turn>/`. Files that a shell command changes are
 * not seen here, so they cannot be undone.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from '../../security/signature.js';

const MAX_AGE_MS = 30 * 86_400_000;
const MAX_BYTES = 500_000_000;

interface Saved {
  readonly path: string;
  /** The copy's file name. Missing: the file did not exist. */
  readonly copy?: string;
  /** What the turn left behind, to see later changes by someone else. */
  after?: string;
}
const isFolder = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const read = (path: string): Buffer | undefined =>
  existsSync(path) && !isFolder(path) ? readFileSync(path) : undefined;
const mark = (path: string): string => {
  const now = read(path);
  return now === undefined ? 'none' : sha256(now);
};

export class Checkpoints {
  constructor(private readonly root: string) {}

  private dir(chat: string, turn: string): string {
    return join(this.root, chat, turn);
  }
  private list(chat: string, turn: string): Saved[] {
    try {
      return JSON.parse(readFileSync(join(this.dir(chat, turn), 'files.json'), 'utf8')) as Saved[];
    } catch {
      return [];
    }
  }
  private write(chat: string, turn: string, files: readonly Saved[]): void {
    writeFileSync(join(this.dir(chat, turn), 'files.json'), JSON.stringify(files), { mode: 0o600 });
  }

  /** Keep the file as it is now. Only the first time in a turn. */
  save(chat: string, turn: string, path: string): void {
    const files = this.list(chat, turn);
    if (files.some((f) => f.path === path)) return;
    const dir = this.dir(chat, turn);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = existsSync(path) && statSync(path).isFile() ? readFileSync(path) : undefined;
    const copy = String(1 + Math.max(-1, ...files.map((f) => Number(f.copy ?? -1))));
    if (now !== undefined) writeFileSync(join(dir, copy), now, { mode: 0o600 });
    this.write(chat, turn, [...files, { path, ...(now !== undefined ? { copy } : {}) }]);
  }

  /** A write was refused or failed: a file that is still as it was is not ours to undo. */
  dropSame(chat: string, turn: string, path: string): void {
    const files = this.list(chat, turn);
    const f = files.find((x) => x.path === path);
    if (f === undefined) return;
    const same =
      f.copy === undefined
        ? !existsSync(path)
        : existsSync(path) &&
          statSync(path).isFile() &&
          readFileSync(path).equals(readFileSync(join(this.dir(chat, turn), f.copy)));
    if (same)
      this.write(
        chat,
        turn,
        files.filter((x) => x !== f)
      );
  }

  /** The turn is over: remember how it left its files. */
  close(chat: string, turn: string): void {
    const files = this.list(chat, turn);
    if (files.length > 0)
      this.write(
        chat,
        turn,
        files.map((f) => ({ ...f, after: mark(f.path) }))
      );
  }

  /** The file before the turn, for the diff. */
  before(chat: string, turn: string, path: string): string | undefined {
    const f = this.list(chat, turn).find((x) => x.path === path);
    return f?.copy === undefined ? undefined : readFileSync(join(this.dir(chat, turn), f.copy), 'utf8');
  }

  /** Paths where a folder stands now. Undo never deletes a folder, so it cannot put the file back. */
  folders(chat: string, turns: readonly string[]): string[] {
    return [...new Set(turns.flatMap((turn) => this.list(chat, turn).map((f) => f.path)))].filter(isFolder);
  }

  /** Files that someone changed after the last of these turns, or may have: a killed turn left no mark. */
  conflicts(chat: string, turns: readonly string[]): string[] {
    const last = new Map<string, string | undefined>();
    for (const turn of turns) for (const f of this.list(chat, turn)) last.set(f.path, f.after);
    return [...last].filter(([path, after]) => mark(path) !== after).map(([path]) => path);
  }

  /** Put back every file as it was before the first of `turns` (oldest first). Returns the paths. */
  restore(chat: string, turns: readonly string[]): string[] {
    const done = new Set<string>();
    for (const turn of [...turns].reverse())
      for (const f of this.list(chat, turn)) {
        if (f.copy === undefined) rmSync(f.path, { force: true });
        else {
          mkdirSync(dirname(f.path), { recursive: true });
          writeFileSync(f.path, readFileSync(join(this.dir(chat, turn), f.copy)));
        }
        done.add(f.path);
      }
    return [...done];
  }

  /** A copy of the chat can undo the same turns. */
  copy(from: string, to: string, turn: string): void {
    if (existsSync(this.dir(from, turn))) cpSync(this.dir(from, turn), this.dir(to, turn), { recursive: true });
  }

  remove(chat: string): void {
    rmSync(join(this.root, chat), { recursive: true, force: true });
  }

  /** Delete copies older than 30 days, and the oldest ones when all of them pass 500 MB. */
  prune(now = Date.now(), maxBytes = MAX_BYTES): void {
    if (!existsSync(this.root)) return;
    // Folders only: Finder leaves a `.DS_Store` in each folder that it shows.
    const folders = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : []));
    const turns = folders(this.root).flatMap((chat) =>
      folders(join(this.root, chat)).map((turn) => {
        const dir = join(this.root, chat, turn);
        const bytes = readdirSync(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
        return { dir, bytes, at: statSync(dir).mtimeMs };
      })
    );
    let total = turns.reduce((n, t) => n + t.bytes, 0);
    for (const t of turns.sort((a, b) => a.at - b.at)) {
      if (now - t.at <= MAX_AGE_MS && total <= maxBytes) continue;
      rmSync(t.dir, { recursive: true, force: true });
      total -= t.bytes;
    }
  }
}
