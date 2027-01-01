import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { nativePath, posixShell, program } from '../../../src/security/programs.js';

it('Windows gets a real bash, never the one of WSL', () => {
  const git = join('C:\\Program Files', 'Git', 'bin', 'bash.exe');
  const env = { ProgramFiles: 'C:\\Program Files' };
  expect(posixShell('darwin')).toBe('/bin/sh');
  expect(posixShell('win32', env, (path) => path === git)).toBe(git);
  expect(posixShell('win32', { ...env, UAS_BASH: 'D:\\bash.exe' }, () => true)).toBe('D:\\bash.exe');
  expect(() => posixShell('win32', env, () => false)).toThrow(/Git for Windows/);
});

it('finds Git in a folder of its own through PATH, but takes no other bash from there', () => {
  const own = join('D:\\Tools', 'Git');
  const git = [join(own, 'cmd', 'git.exe'), join(own, 'bin', 'bash.exe')];
  const wsl = join('C:\\Windows', 'System32');
  const env = { PATH: ['', wsl, join(own, 'cmd')].join(';') };
  const on = (files: string[]) => posixShell('win32', env, (path) => files.includes(path));
  expect(on([join(wsl, 'bash.exe'), ...git])).toBe(git[1]);
  expect(() => on([join(wsl, 'bash.exe'), git[1]!])).toThrow(/Git for Windows/); // no git.exe there
});

it('npx starts without a shell on Windows', () => {
  expect(program('npx', ['-y', 'a b'], 'linux')).toEqual(['npx', ['-y', 'a b']]);
  expect(program('uvx', ['x'], 'win32')).toEqual(['uvx', ['x']]);
  const [node, args] = program('npx', ['-y', 'a b'], 'win32');
  expect(node).toBe(process.execPath);
  expect(args[0]).toMatch(/npx-cli\.js$/);
  expect(args.slice(1)).toEqual(['-y', 'a b']);
});

it('a path of Git Bash is a path of Windows', () => {
  expect(nativePath('/c/Users/bố', 'win32')).toBe('C:/Users/bố');
  expect(nativePath('/d', 'win32')).toBe('D:/');
  expect(nativePath('/tmp/a', 'win32')).toBe(`${tmpdir().replaceAll('\\', '/')}/a`);
  for (const path of ['/code/a', '/tmpx/a', 'c/a', 'C:/a', '//c/a']) expect(nativePath(path, 'win32')).toBe(path);
  expect(nativePath('/c/a', 'linux')).toBe('/c/a');
});
