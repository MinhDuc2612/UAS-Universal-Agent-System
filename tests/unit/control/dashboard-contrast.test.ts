/**
 * CC-010 a11y: every colour the app uses for text has at least 4.5:1 contrast on
 * every background, in the light and dark app and in the black notch (WCAG 2.2 AA, 1.4.3). The
 * colours are read from the CSS itself, so a new `color: var(--x)` is checked too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync('dashboard/src/styles.css', 'utf8');
const SCOPES = { app: ':root', dark: '.dark', notch: '.notch' } as const;
const blockOf = (name: keyof typeof SCOPES): string => styles.split(SCOPES[name] + ' {')[1]?.split('}')[0] ?? '';
const colours = (name: keyof typeof SCOPES) =>
  Object.fromEntries([...blockOf(name).matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]));

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const files = readdirSync('dashboard/src', { recursive: true, encoding: 'utf8' });
function source(ext: string) {
  return files
    .filter((f) => f.endsWith(ext))
    .map((f) => readFileSync('dashboard/src/' + f, 'utf8'))
    .join('\n');
}
const css = source('.css');
const TEXT = new Set(['foreground', 'muted-foreground', 'faint', 'ok', 'warn', 'destructive']);
for (const match of css.matchAll(/^\s*color: var\(--([\w-]+)\)/gm)) {
  if (!['primary-foreground', 'card'].includes(match[1]!)) TEXT.add(match[1]!);
}

describe('CC-010 a11y: text contrast', () => {
  it.each(['app', 'dark', 'notch'] as const)('every text colour has 4.5:1 on every background (%s)', (name) => {
    const t = colours(name);
    expect(TEXT.size).toBeGreaterThan(3);
    expect([...TEXT].filter((token) => t[token] === undefined)).toEqual([]);
    const pairs: Array<[string, string]> = [
      ...[...TEXT].flatMap((fg) => ['background', 'sidebar', 'card', 'muted'].map((bg): [string, string] => [fg, bg])),
      ['primary-foreground', 'primary'],
      ['card', 'foreground'],
      ['primary-foreground', 'warn'],
    ];
    const low = pairs
      .map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: Math.round(contrast(t[fg]!, t[bg]!) * 100) / 100 }))
      .filter((p) => p.ratio < 4.5);
    expect(low).toEqual([]);
  });

  it('sets color-scheme, so scrollbars and form controls fit', () => {
    expect(blockOf('app')).toContain('color-scheme: light;');
    expect(blockOf('dark')).toContain('color-scheme: dark;');
    expect(blockOf('notch')).toContain('color-scheme: dark;');
  });

  it('has no gradient, no glass and no blur, and only the floating shadow', () => {
    expect(css).not.toMatch(/gradient\(|backdrop-filter|blur\(|(?:box|text)-shadow:(?!\s*var\(--shadow-float\))/);
    expect(source('.tsx')).not.toMatch(
      /gradient|backdrop-blur|\bblur-|(?:^|[\s'":])(?:drop-)?shadow(?!-float\b|-\[var\(--shadow-float\)\])(?:-|\b)|(?:box|text)Shadow:(?!\s*['"]var\(--shadow-float\))/m
    );
  });
});
