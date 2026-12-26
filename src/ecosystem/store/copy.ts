/**
 * Copy a folder without holding up the service: other chats keep running while
 * a big project is copied. On a Mac (and Btrfs) a copy is an instant clone.
 */
import { constants } from 'node:fs';
import { cp } from 'node:fs/promises';

export interface CopyOptions {
  /** Copy what a link points to, not the link. */
  readonly dereference?: boolean;
  readonly skip?: (path: string) => boolean;
}

export const copyTree = (from: string, to: string, options: CopyOptions = {}): Promise<void> =>
  cp(from, to, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    ...(options.dereference === true ? { dereference: true } : { verbatimSymlinks: true }),
    ...(options.skip !== undefined ? { filter: (path: string) => !options.skip!(path) } : {}),
  });
