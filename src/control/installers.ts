import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '../infrastructure/updates.js';

export const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/** `dir` has a folder for each version. The newest one with `file`, newer than `than`. */
export function newestIn(dir: string, file: string, than = '0.0.0'): string | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir)
    .filter((name) => VERSION.test(name) && compareVersions(name, than) > 0 && existsSync(join(dir, name, file)))
    .sort(compareVersions)
    .at(-1);
}
