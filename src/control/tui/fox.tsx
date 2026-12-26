/** The fox: a small companion that shows what UAS does. It is off until the user turns it on. The words always say the same, so nothing is lost without it. */
import { Box, Text } from 'ink';
import type { Mood } from '../chat/mood.js';
import { colored, fox as paint } from './theme.js';

/** Pixels: c coat, w white, d ears, paws and nose, e eye, a amber, r red, l laptop. A cell of the terminal shows two, one above the other. */
type Layer = readonly [x: number, y: number, rows: readonly string[]];
/** The left half and the middle column; the right half is the same. */
const both = (rows: readonly string[]): string[] => rows.map((r) => r + [...r].slice(0, -1).reverse().join(''));

export const FOX_WIDTH = 29;
export const FOX_ROWS = 14;
export const HEAD_WIDTH = 23;
export const HEAD_ROWS = 10;

const EARS = both([
  '   d        ',
  '   dd       ',
  '   ddd      ',
  '   cddc     ',
  '   cddcc    ',
  '   cdddcc   ',
  '   ccddccccc',
  '   ccccccccc',
]);
const EARS_DOWN = both(
  ['', '', '', '', '     ccccccc', 'cccddccccccc', ' cccdccccccc', '   ccccccccc'].map((r) => r.padEnd(12))
);
const FACE = both([
  '  cccccccccc',
  '  cccccccccc',
  '  cccccccccc',
  '  wwwwcccccc',
  '  wwwwwwcccc',
  '   wwwwwwccc',
  '    wwwwwwcc',
  '      wwwwcc',
  '       wwwwc',
  '         wdd',
  '          dd',
]);
const EYES: Readonly<Record<Mood, readonly string[]>> = {
  ready: ['', ' e         e ', ' e         e '],
  working: ['', '', ' e         e '],
  ask: ['aaa       aaa', 'aea       aea', 'aaa       aaa'],
  done: [' e         e ', 'e e       e e'],
  problem: ['  e       e  ', 'ee         ee', '', ' e         e '],
  sleep: ['', '', 'eee       eee'],
};
const head = (mood: Mood, y = 0): Layer[] => [
  [0, y, mood === 'problem' ? EARS_DOWN : EARS],
  [0, y + 8, FACE],
  [5, y + (mood === 'problem' ? 7 : 8), EYES[mood]],
  ...(mood === 'problem' ? ([[10, y + 17, ['rrr', 'rrr']]] as const) : []),
];

const BODY: Layer = [
  0,
  16,
  both([
    '      cccccc',
    '      cccccc',
    '     ccccccw',
    '     ccccwww',
    '    cccccwww',
    '    ccccccww',
    '    cccccccw',
    '    ccccccc ',
    '    ccccccc ',
    '    ccccccc ',
    '     dddddd ',
    '     dddddd ',
  ]),
];
const TAIL = [
  '      w   ',
  '      ww  ',
  '     wwww ',
  '     wwwww',
  '     wwwww',
  '     wwwww',
  '     cwwww',
  '    cccccw',
  '   cccccc ',
  ' cccccccc ',
  'cccccccc  ',
  'ccccccc   ',
  'ccccc     ',
];
const LAPTOP = both([
  '   lllllllll',
  '  lldddlllll',
  '  llllllllll',
  '  lllllllllw',
  '  llllllllwl',
  '  lllllllwww',
  '  llllllllll',
  '  llllllllll',
]);
const POSES: Readonly<Record<Mood, readonly Layer[]>> = {
  ready: [[19, 13, TAIL], BODY, ...head('ready')],
  working: [[19, 13, TAIL], BODY, ...head('working'), [0, 20, LAPTOP]],
  ask: [
    [19, 13, TAIL],
    BODY,
    [0, 12, ['dd', 'ddd', 'dddd', ' cccccc', '  cccccc', '   ccccc', '    cccc', '     ccc']],
    ...head('ask'),
  ],
  done: [
    [19, 8, TAIL.slice(0, 9)],
    [19, 17, [' cccccc', 'cccccc ', 'ccccc  ', 'ccccc  ', 'cccc   ', 'ccc    ']],
    BODY,
    ...head('done'),
  ],
  problem: [[19, 23, ['   cc', ' cccccwww', 'cccccccwww', 'cccccccwww', 'ccccccwww']], BODY, ...head('problem')],
  sleep: [
    [
      11,
      13,
      [
        '     ccccccc',
        '   ccccccccccc',
        '  ccccccccccccc',
        ' ccccccccccccccc',
        ' cccccccccccccccc',
        'cccccccccccccccccc',
        'cccccccccccccccccc',
        'cccccccccccccccccc',
        'cccccccccccccccccc',
        'cccccc        cccc',
        '      wwwccccc  cc',
        '    wwwwwcccccccc',
        '   wwwwwwccccccccc',
        '   wwwwwwccccccccc',
        '    wwwwwcccccccc',
      ],
    ],
    ...head('sleep', 9),
  ],
};

/** Puts the layers on each other: a space lets you see what is under it. */
export function pixels(mood: Mood, only?: 'head'): string[] {
  const [width, height] = only === 'head' ? [HEAD_WIDTH, HEAD_ROWS * 2] : [FOX_WIDTH, FOX_ROWS * 2];
  const grid = Array.from({ length: height }, () => Array<string>(width).fill(' '));
  for (const [x, y, rows] of only === 'head' ? head(mood) : POSES[mood])
    rows.forEach((row, j) =>
      [...row].forEach((p, i) => {
        if (p !== ' ' && x + i < width && y + j < height) grid[y + j]![x + i] = p;
      })
    );
  return grid.map((r) => r.join(''));
}

/** The picture. It needs colors: without them, use the face. */
export function Fox({ mood, only }: { mood: Mood; only?: 'head' }) {
  const rows = pixels(mood, only);
  return (
    <Box flexDirection="column" flexShrink={0} width={rows[0]!.length} aria-hidden>
      {Array.from({ length: rows.length / 2 }, (_, y) => (
        <Text key={y}>
          {[...rows[y * 2]!].map((top, x) => {
            const low = rows[y * 2 + 1]![x]!;
            if (top === ' ' && low === ' ') return ' ';
            return (
              <Text
                key={x}
                color={paint[top === ' ' ? low : top]!}
                {...(top !== ' ' && low !== ' ' ? { backgroundColor: paint[low]! } : {})}
              >
                {top === ' ' ? '▄' : '▀'}
              </Text>
            );
          })}
        </Text>
      ))}
    </Box>
  );
}

const FACES: Readonly<Record<Mood, string>> = {
  ready: '• •',
  working: '• •',
  ask: 'o o',
  done: '^ ^',
  problem: 'x x',
  sleep: '- -',
};
/** One line, for a small window. */
export function FoxFace({ mood }: { mood: Mood }) {
  const eyes = mood === 'ask' ? paint['a'] : mood === 'problem' ? paint['r'] : paint['w'];
  const ear = colored ? { color: paint['c']! } : {};
  return (
    <Text aria-hidden>
      <Text {...ear}>◣</Text>
      <Text {...(colored ? { color: eyes! } : {})}>{FACES[mood]}</Text>
      <Text {...ear}>◢</Text>
    </Text>
  );
}
