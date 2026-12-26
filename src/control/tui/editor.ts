/** The input box as plain data: every key gives a new state. No screen here, so it is easy to test. */
export interface Editor {
  readonly text: string;
  readonly cursor: number;
}
export const empty: Editor = { text: '', cursor: 0 };
export const at = (text: string, cursor = text.length): Editor => ({
  text,
  cursor: Math.max(0, Math.min(cursor, text.length)),
});

/** Step over a whole character, also an emoji. */
const prev = (s: string, i: number): number => i - ([...s.slice(0, i)].at(-1)?.length ?? 0);
const next = (s: string, i: number): number => i + ([...s.slice(i)][0]?.length ?? 0);
const lineStart = (s: string, i: number): number => s.lastIndexOf('\n', i - 1) + 1;
const lineEnd = (s: string, i: number): number => (s.indexOf('\n', i) === -1 ? s.length : s.indexOf('\n', i));

export type Edit =
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'backspace'
  | 'delete'
  | 'wordLeft'
  | 'wordRight'
  | 'deleteWord'
  | 'deleteToStart'
  | 'deleteToEnd'
  | 'up'
  | 'down';

export function insert(e: Editor, more: string): Editor {
  const clean = more
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\p{Cc}]/gu, (c) => (c === '\n' ? c : ''));
  return at(e.text.slice(0, e.cursor) + clean + e.text.slice(e.cursor), e.cursor + clean.length);
}

/** `undefined`: the key does nothing here (up on the first line opens the history). */
export function edit(e: Editor, key: Edit): Editor | undefined {
  const { text, cursor } = e;
  const cut = (from: number, to: number): Editor => at(text.slice(0, from) + text.slice(to), from);
  const left = (): number => {
    const m = /\S+\s*$/.exec(text.slice(0, cursor));
    return m === null ? 0 : m.index;
  };
  switch (key) {
    case 'left':
      return at(text, prev(text, cursor));
    case 'right':
      return at(text, next(text, cursor));
    case 'home':
      return at(text, lineStart(text, cursor));
    case 'end':
      return at(text, lineEnd(text, cursor));
    case 'backspace':
      return cut(prev(text, cursor), cursor);
    case 'delete':
      return cut(cursor, next(text, cursor));
    case 'wordLeft':
      return at(text, left());
    case 'wordRight':
      return at(text, cursor + (/^\s*\S+/.exec(text.slice(cursor))?.[0].length ?? 0));
    case 'deleteWord':
      return cut(left(), cursor);
    case 'deleteToStart':
      return cut(lineStart(text, cursor), cursor);
    case 'deleteToEnd':
      return cut(cursor, lineEnd(text, cursor));
    case 'up':
    case 'down': {
      const start = lineStart(text, cursor);
      const column = cursor - start;
      if (key === 'up') {
        if (start === 0) return undefined;
        const above = lineStart(text, start - 1);
        return at(text, Math.min(above + column, start - 1));
      }
      const end = lineEnd(text, cursor);
      if (end === text.length) return undefined;
      return at(text, Math.min(end + 1 + column, lineEnd(text, end + 1)));
    }
  }
}

/** What the `/` or `@` menu should look for, and which part of the text its choice replaces. */
export function menuFor(
  e: Editor
): { readonly kind: '/' | '@'; readonly query: string; readonly from: number } | undefined {
  const before = e.text.slice(0, e.cursor);
  const slash = /^\/([\w.:-]*)$/.exec(before);
  if (slash !== null) return { kind: '/', query: slash[1]!, from: 0 };
  const file = /(?:^|\s)@([^\s"@]*)$/.exec(before);
  return file === null ? undefined : { kind: '@', query: file[1]!, from: before.length - file[1]!.length - 1 };
}

export function complete(e: Editor, from: number, word: string): Editor {
  const value = word.startsWith('@') && word.includes(' ') ? `@"${word.slice(1)}"` : word;
  // A folder stays open, to go on into it.
  const gap = value.endsWith('/') ? '' : ' ';
  return at(e.text.slice(0, from) + value + gap + e.text.slice(e.cursor), from + value.length + gap.length);
}

/** Best match first: starts with it, then contains it. */
export function rank<T>(items: readonly T[], query: string, name: (item: T) => string): T[] {
  const q = query.toLowerCase();
  const score = (item: T): number => {
    const n = name(item).toLowerCase();
    return n.startsWith(q) ? 0 : n.includes(q) ? 1 : 2;
  };
  return items.filter((i) => score(i) < 2).sort((a, b) => score(a) - score(b));
}
