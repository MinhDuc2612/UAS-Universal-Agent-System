import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseArgs, SWITCHES } from '../../src/control/cli/index.js';

it('an on/off flag does not swallow the task after it', () => {
  const args = parseArgs(['--yes', 'fix the bug', '--model', 'm', '--json']);
  expect(args.positionals).toEqual(['fix the bug']);
  expect([...args.flags]).toEqual([
    ['yes', true],
    ['model', 'm'],
    ['json', true],
  ]);
});

it('knows every on/off flag that the commands read', () => {
  const root = join(import.meta.dirname, '../../src/control');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  const code = files.map((f) => readFileSync(join(root, f), 'utf8')).join('\n');
  const names = (re: RegExp): Set<string> => new Set([...code.matchAll(re)].map((m) => m[1]!));
  const texts = names(/flagString\(\w+, '([\w-]+)'/g);
  const switches = [...names(/flagBool\(\w+, '([\w-]+)'/g)];
  expect(switches.length).toBeGreaterThan(20);
  // `--server` and `--status` take a value in other commands.
  expect(switches.filter((n) => !SWITCHES.has(n) && !texts.has(n))).toEqual([]);
  expect([...SWITCHES].filter((n) => texts.has(n))).toEqual([]);
});
