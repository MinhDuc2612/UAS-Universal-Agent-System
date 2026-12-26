import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkCommand, higherEffort, lessonIn, notRun } from '../../src/control/chat/checks.js';
import { showReply } from '../../src/control/chat/team.js';
import { SHOTS_DIR, shotsIn } from '../../src/runtime/browser-tool.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'uas-checks-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};

describe('the work check', () => {
  it("finds the project's checks: fast ones first, never npm's empty test", () => {
    const scripts = { test: 'vitest run', lint: 'eslint .', typecheck: 'tsc --noEmit', build: 'vite build' };
    expect(checkCommand(folder({ 'package.json': JSON.stringify({ scripts }) }))).toBe(
      'npm run -s typecheck && npm run -s lint && npm run -s test'
    );
    const empty = { test: 'echo "Error: no test specified" && exit 1' };
    expect(checkCommand(folder({ 'package.json': JSON.stringify({ scripts: empty }) }))).toBeUndefined();
    expect(checkCommand(folder({ 'package.json': '{ not json' }))).toBeUndefined();
    expect(checkCommand(folder({ 'Cargo.toml': '' }))).toBe('cargo test');
    expect(checkCommand(folder({ 'go.mod': '' }))).toBe('go test ./...');
    expect(checkCommand(folder({ 'pyproject.toml': '', 'tests/test_a.py': '' }))).toBe(
      // A Mac has no `python`.
      `${process.platform === 'win32' ? 'python' : 'python3'} -m pytest -q`
    );
    expect(checkCommand(folder({ 'README.md': '' }))).toBeUndefined();
  });

  it('runs only the tests of the changed files when the runner can find them, and nothing for docs', () => {
    const project = (test: string): string =>
      folder({ 'package.json': JSON.stringify({ scripts: { typecheck: 'tsc', test } }) });
    const vitest = project('vitest run');
    expect(checkCommand(vitest, ['src/a.ts', "it's.ts"])).toBe(
      "npm run -s typecheck && npx vitest related --run --passWithNoTests 'src/a.ts' 'it'\\''s.ts'"
    );
    expect(checkCommand(project('jest --ci'), ['src/a.ts'])).toBe(
      "npm run -s typecheck && npm run -s test -- --passWithNoTests --findRelatedTests 'src/a.ts'"
    );
    // A change that can touch every test, an unknown runner, or files outside: all tests.
    expect(checkCommand(vitest, ['src/a.ts', 'package.json'])).toBe('npm run -s typecheck && npm run -s test');
    expect(checkCommand(vitest, ['vite.config.ts'])).toBe('npm run -s typecheck && npm run -s test');
    expect(checkCommand(project('vitest run --config x.ts'), ['src/a.ts'])).toBe(
      'npm run -s typecheck && npm run -s test'
    );
    expect(checkCommand(vitest, ['../other/a.ts'])).toBe('npm run -s typecheck && npm run -s test');
    expect(checkCommand(vitest, ['README.md', 'docs/guide.mdx'])).toBeUndefined();
  });

  it('raises effort one level, from the default when none was chosen, and stops at the top', () => {
    const levels = ['low', 'medium', 'high'];
    expect(higherEffort(levels, 'low', undefined)).toBe('medium');
    expect(higherEffort(levels, undefined, 'medium')).toBe('high');
    expect(higherEffort(levels, undefined, undefined)).toBe('medium');
    expect(higherEffort(levels, 'high', undefined)).toBeUndefined();
    expect(higherEffort(undefined, 'low', undefined)).toBeUndefined();
  });

  it('reads the last lesson line, and tells a refused check from a failed one', () => {
    expect(lessonIn('Fixed.\nLesson: one\nLesson:  two ')).toBe('two');
    expect(lessonIn('Fixed.\nLesson:')).toBeUndefined();
    expect(notRun({ ok: false, output: '', error: 'Action blocked. Review permissions.' })).toBe(true);
    expect(notRun({ ok: false, output: 'FAIL', error: 'exit 1' })).toBe(false);
    // The tool for the check is not installed: nothing was checked, so there is nothing to fix.
    expect(notRun({ ok: false, output: 'exit 127\nstderr:\nsh: vitest: command not found' })).toBe(true);
    expect(notRun({ ok: false, output: 'exit 1\nstderr:\n/usr/bin/python3: No module named pytest\n' })).toBe(true);
    expect(notRun({ ok: false, output: "exit 2\nstdout:\nE   No module named 'mine'" })).toBe(false);
  });

  it('takes screenshots only from the result header, and only from its own folder', () => {
    const shot = join(SHOTS_DIR, 'a.png');
    expect(shotsIn(`url: x\nscreenshot: ${shot}\n\nscreenshot: ${join(SHOTS_DIR, 'b.png')}`)).toEqual([shot]);
    expect(shotsIn('url: x\nscreenshot: /etc/passwd.png\n\ntext')).toEqual([]);
    expect(shotsIn(`screenshot: ${SHOTS_DIR}/../x.png`)).toEqual([]);
  });

  it('shows the judge whether each try passed its checks', () => {
    const reply = { role: 'try-1', text: 'Done.', changes: [] };
    expect(showReply({ ...reply, checks: true })).toContain("The project's checks: passed");
    expect(showReply({ ...reply, checks: false })).toContain("The project's checks: FAILED");
    expect(showReply(reply)).toContain("The project's checks: none ran");
  });
});
