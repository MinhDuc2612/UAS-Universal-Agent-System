import * as fs from 'node:fs';
import { join } from 'node:path';

/** Antivirus and search open each new file for a moment, and Windows does not replace a file that is open. */
const TRIES = process.platform === 'win32' ? 150 : 0;
const IN_USE = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** `renameSync` that waits up to three seconds for the other program. */
export function renameSync(from: string, to: string): void {
  for (let left = TRIES; ; left--) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      if (left === 0 || !IN_USE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/**
 * Deletes a folder that UAS needs no more. Windows keeps a file that another program has open: that file stays, and
 * the work goes on, because nothing points to it now.
 */
export function dropSync(path: string): void {
  try {
    fs.rmSync(path, { recursive: true, force: true, maxRetries: TRIES === 0 ? 0 : 3 });
  } catch (error) {
    if (TRIES === 0 || !IN_USE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

/**
 * Copies a folder of plain files, over what is there. Not with `cpSync`: on Windows the one of Node.js 22 cannot read
 * names like `Bố`. It copies to a wrong place, or ends UAS with no message.
 */
export function copyFolderSync(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) copyFolderSync(source, target);
    else fs.copyFileSync(source, target);
  }
}
