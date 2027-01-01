/** Files that go with a message: `@path` in the text, or dropped into the chat. */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ContentBlock } from '../../intelligence/providers/interface.js';
import { secretFile } from '../../security/approval-mode.js';
import { ChatError } from './error.js';
import { encodingOf, textOf } from '../../infrastructure/text-file.js';
import { slashes } from '../../security/programs.js';

const FILE_MAX = 256_000;
const TOTAL_MAX = 1_000_000;
const FOLDER_FILES = 20;
const FOLDER_NAMES = 300;
const IMAGE_MAX = 10_000_000;
const IMAGES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv']);

export interface Attached {
  /** The text for the model, after the user's words. */
  readonly text: string;
  readonly names: readonly string[];
  readonly images: readonly ContentBlock[];
}

/** `@src/a.ts` or `@"my file.txt"`. A word that is no file here (`@someone`) stays plain text. */
export function mentioned(text: string, cwd: string): string[] {
  return [...text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s"]+))/g)]
    .map((m) => m[1] ?? m[2]!.replace(/[,;:!?)\].]+$/, ''))
    .filter((p) => p !== '' && existsSync(isAbsolute(p) ? p : join(cwd, p)));
}

/** In a folder, what we may not read is left out: the home folder of a Mac has such parts. */
const tryRead = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};
const textIn = (path: string): string | undefined => {
  const data = readFileSync(path);
  return encodingOf(data) === 'utf8' && data.subarray(0, 8000).includes(0) ? undefined : textOf(data);
};
function filesIn(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const e of tryRead(() => readdirSync(at, { withFileTypes: true })) ?? []) {
      if (out.length >= FOLDER_NAMES || SKIP.has(e.name) || e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(join(at, e.name));
      else if (e.isFile()) out.push(join(at, e.name));
    }
  };
  walk(dir);
  return out;
}

/**
 * Read the files. `uploads` is the folder of files dropped into this chat: the
 * only place outside the project that can be read here.
 */
export function attach(
  cwd: string,
  paths: readonly string[],
  options: { readonly uploads?: string; readonly big?: boolean } = {}
): Attached {
  // `uploads` first: when the chat works in the home folder, it is inside `.uas`, and that folder is refused below.
  const roots = [...(options.uploads !== undefined ? [options.uploads] : []), cwd]
    .filter((r) => existsSync(r))
    .map((r) => realpathSync.native(r)); // `native`: Windows has short names too, and `ID_RSA~1` hides `id_rsa.key`
  const parts: string[] = [];
  const names: string[] = [];
  const images: ContentBlock[] = [];
  let total = 0;
  const add = (name: string, body: string): void => {
    total += body.length;
    if (total > TOTAL_MAX && options.big !== true) throw new ChatError('big', 'msg.filesBig');
    parts.push(`<file path="${name.replace(/["<>\n]/g, '_')}">\n${body}\n</file>`);
  };
  for (const p of new Set(paths)) {
    const full = resolve(cwd, p);
    if (!existsSync(full)) throw new ChatError('file', 'msg.noFile', { name: p });
    const real = realpathSync.native(full);
    const root = roots.find((r) => real === r || real.startsWith(r + sep));
    if (root === undefined) throw new ChatError('file', 'msg.outside', { name: p });
    const name = slashes(relative(root, real)) || '.';
    if (secretFile.test(name)) throw new ChatError('file', 'msg.holdsKeys', { name: p });
    names.push(name);
    const stat = statSync(real);
    if (stat.isDirectory()) {
      const all = filesIn(real).filter((f) => !secretFile.test(slashes(relative(root, f))));
      add(name, `Files:\n${all.map((f) => slashes(relative(real, f))).join('\n')}`);
      let taken = 0;
      for (const f of all) {
        if (taken >= FOLDER_FILES || statSync(f).size > FILE_MAX) continue;
        const body = tryRead(() => textIn(f));
        if (body === undefined) continue;
        add(slashes(relative(root, f)), body);
        taken++;
      }
      continue;
    }
    const mimeType = IMAGES[extname(real).toLowerCase()];
    if (mimeType !== undefined) {
      if (stat.size > IMAGE_MAX) throw new ChatError('file', 'msg.fileBig', { name: p, limit: '10 MB' });
      images.push({ type: 'image', url: `data:${mimeType};base64,${readFileSync(real).toString('base64')}`, mimeType });
      continue;
    }
    if (stat.size > FILE_MAX) throw new ChatError('file', 'msg.fileBig', { name: p, limit: '256 KB' });
    const body = textIn(real);
    if (body === undefined) throw new ChatError('file', 'msg.notText', { name: p });
    add(name, body);
  }
  return { text: parts.join('\n\n'), names, images };
}
