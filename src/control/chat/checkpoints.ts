/**
 * Undo for a chat: before a turn changes a file, the old file is kept in
 * `<home>/checkpoints/<chat>/<turn>/`. Files that a shell command changes are
 * not seen here, so they cannot be undone.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { copyFolderSync, dropSync } from '../../infrastructure/files.js';
import { textOf } from '../../infrastructure/text-file.js';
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
/** Windows and the Mac know `Note.txt` and `note.txt` as one file, and a model may write both. */
const oneCase = process.platform === 'win32' || process.platform === 'darwin';
const keyOf = (path: string): string => (oneCase ? path.toLowerCase() : path);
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
    if (files.some((f) => keyOf(f.path) === keyOf(path))) return;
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
    const f = files.find((x) => keyOf(x.path) === keyOf(path));
    if (f === undefined) return;
    const unchanged =
      f.copy === undefined
        ? !existsSync(path)
        : existsSync(path) &&
          statSync(path).isFile() &&
          readFileSync(path).equals(readFileSync(join(this.dir(chat, turn), f.copy)));
    if (unchanged)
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
    const f = this.list(chat, turn).find((x) => keyOf(x.path) === keyOf(path));
    return f?.copy === undefined ? undefined : textOf(readFileSync(join(this.dir(chat, turn), f.copy)));
  }

  /** Paths where a folder stands now. Undo never deletes a folder, so it cannot put the file back. */
  folders(chat: string, turns: readonly string[]): string[] {
    return [...new Set(turns.flatMap((turn) => this.list(chat, turn).map((f) => f.path)))].filter(isFolder);
  }

  /** The first file that cannot be put back now. On Windows another program can hold a file that it has open. */
  held(chat: string, turns: readonly string[]): string | undefined {
    for (const f of turns.flatMap((turn) => this.list(chat, turn)))
      try {
        closeSync(openSync(f.path, 'r+'));
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // A file that is only deleted need not be writable.
        if (code === 'EBUSY' || (f.copy !== undefined && (code === 'EPERM' || code === 'EACCES'))) return f.path;
      }
    return undefined;
  }

  /** Files that someone changed after the last of these turns, or may have: a killed turn left no mark. */
  conflicts(chat: string, turns: readonly string[]): string[] {
    const last = new Map<string, Saved>();
    for (const turn of turns) for (const f of this.list(chat, turn)) last.set(keyOf(f.path), f);
    return [...last.values()].filter((f) => mark(f.path) !== f.after).map((f) => f.path);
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
    if (existsSync(this.dir(from, turn))) copyFolderSync(this.dir(from, turn), this.dir(to, turn));
  }

  remove(chat: string): void {
    dropSync(join(this.root, chat));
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
      dropSync(t.dir);
      total -= t.bytes;
    }
  }
}
