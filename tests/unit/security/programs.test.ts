import { join } from 'node:path';
import { expect, it } from 'vitest';
import { posixShell, program } from '../../../src/security/programs.js';

it('Windows gets a real bash, never the one of WSL', () => {
  const git = join('C:\\Program Files', 'Git', 'bin', 'bash.exe');
  const env = { ProgramFiles: 'C:\\Program Files' };
  expect(posixShell('darwin')).toBe('/bin/sh');
  expect(posixShell('win32', env, (path) => path === git)).toBe(git);
  expect(posixShell('win32', { ...env, UAS_BASH: 'D:\\bash.exe' }, () => true)).toBe('D:\\bash.exe');
  expect(() => posixShell('win32', env, () => false)).toThrow(/Git for Windows/);
});

it('npx starts without a shell on Windows', () => {
  expect(program('npx', ['-y', 'a b'], 'linux')).toEqual(['npx', ['-y', 'a b']]);
  expect(program('uvx', ['x'], 'win32')).toEqual(['uvx', ['x']]);
  const [node, args] = program('npx', ['-y', 'a b'], 'win32');
  expect(node).toBe(process.execPath);
  expect(args[0]).toMatch(/npx-cli\.js$/);
  expect(args.slice(1)).toEqual(['-y', 'a b']);
});
