/** A small line diff for the approval card and the change list. */
import type { FileChange } from './contract.js';

const MAX_LINES = 400;
/** Above this many line pairs the middle is shown as "all old lines, then all new lines". */
const MAX_CELLS = 4_000_000;

export function diffFile(path: string, before: string | undefined, after: string | undefined): FileChange {
  const split = (s: string | undefined): string[] =>
    s === undefined || s === '' ? [] : s.replace(/\n$/, '').split('\n');
  const a = split(before);
  const b = split(after);
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(top, a.length - end);
  const y = b.slice(top, b.length - end);

  const middle: string[] = [];
  if (x.length * y.length > MAX_CELLS) middle.push(...x.map((l) => `-${l}`), ...y.map((l) => `+${l}`));
  else {
    // Longest common lines, from the end, then walk forward.
    const w = y.length + 1;
    const len = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        len[i * w + j] =
          x[i] === y[j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push(` ${x[i++]}`);
        j++;
      } else if (i < x.length && (j >= y.length || len[(i + 1) * w + j]! >= len[i * w + j + 1]!))
        middle.push(`-${x[i++]}`);
      else middle.push(`+${y[j++]}`);
    }
  }
  const lines = [
    ...a.slice(Math.max(0, top - 2), top).map((l) => ` ${l}`),
    ...middle,
    ...a.slice(a.length - end, a.length - end + 2).map((l) => ` ${l}`),
  ];
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(` … +${lines.length - MAX_LINES}`);
  return {
    path,
    added: middle.filter((l) => l.startsWith('+')).length,
    removed: middle.filter((l) => l.startsWith('-')).length,
    diff: shown.map((l) => l.slice(0, 500)).join('\n'),
  };
}
