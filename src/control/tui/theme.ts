/** Colors of the terminal: black, grey and white, as the logo and the dark app. Red, amber and green only say how something is. `NO_COLOR` turns them off. Use: `<Text {...theme.accent}>`. */
const off = process.env['NO_COLOR'] !== undefined && process.env['NO_COLOR'] !== '';
interface Ink {
  readonly color?: string;
  readonly dimColor?: boolean;
}
const color = (value: string): Ink => (off ? {} : { color: value });
const fill = (value: string): { readonly backgroundColor?: string } => (off ? {} : { backgroundColor: value });

export const theme = {
  text: color('#f4f4f5'),
  muted: off ? { dimColor: true } : color('#a1a1ab'),
  accent: color('#ffffff'),
  live: color('#d4d4da'),
  ok: color('#5fd6a0'),
  warn: color('#f5b754'),
  err: color('#ff8088'),
  code: color('#d4d4da'),
  /** On a filled chip or row. */
  onFill: off ? {} : color('#111216'),
} as const satisfies Record<string, Ink>;

/** The screen, a panel on it, and what is on top of a panel. */
export const surface = {
  screen: fill('#16171c'),
  panel: fill('#1d1e24'),
  raised: fill('#2a2b33'),
  accent: fill('#f4f4f5'),
  ok: fill('#5fd6a0'),
  warn: fill('#f5b754'),
  err: fill('#ff8088'),
} as const;
export const colored = !off;
/** The fox, by the letter of a pixel in `fox.tsx`. */
export const fox: Readonly<Record<string, string>> = {
  c: '#a9a9b4',
  w: '#ffffff',
  d: '#63636e',
  e: '#111216',
  a: '#ffb63d',
  r: '#ff6f66',
  l: '#454650',
};
