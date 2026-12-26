import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import { Prompt } from '../../src/control/cli/prompt.js';

it('accepts pasted keys without rendering them, even in prior frames', async () => {
  const answer = vi.fn();
  const ui = render(createElement(Prompt, { label: 'Key', secret: true, answer }));
  try {
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('Key'));
    ui.stdin.write('private-value');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('*'));
    ui.stdin.write('\r');
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith('private-value'));
    expect(ui.frames.join('')).not.toContain('private-value');
  } finally {
    ui.unmount();
  }
});

it('filters a long list as you type and shows ten rows at most', async () => {
  const answer = vi.fn();
  const choices = Array.from({ length: 300 }, (_, i) => 'model-' + i);
  const ui = render(createElement(Prompt, { label: 'Model', choices, answer }));
  try {
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('› model-0'));
    expect(ui.lastFrame()!.match(/model-/g)).toHaveLength(10);
    ui.stdin.write('L-29');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('› model-29'));
    expect(ui.lastFrame()!.match(/model-/g)).toHaveLength(10);
    ui.stdin.write('8');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('› model-298'));
    ui.stdin.write('zzz');
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('model-'));
    ui.stdin.write('\r');
    expect(answer).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) ui.stdin.write('\u007f');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('› model-298'));
    ui.stdin.write('\r');
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith('model-298'));
  } finally {
    ui.unmount();
  }
});

it('shows all of a safety card: long lines wrap, and PgDn goes to the end', async () => {
  const lines = [...Array.from({ length: 40 }, (_, i) => `part-${i}`), `runs ${'x'.repeat(100)}END`];
  const ui = render(
    createElement(Prompt, { label: '2/4  Add it?', choices: ['Add', 'Cancel'], lines, answer: vi.fn() })
  );
  try {
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('part-0'));
    expect(ui.lastFrame()).toMatch(/2\/4[\s\S]*Add it\?[\s\S]*› Add/);
    for (let i = 0; i < 10; i++) ui.stdin.write('\u001b[6~');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('END'));
    expect(ui.lastFrame()).toContain('› Add');
  } finally {
    ui.unmount();
  }
});
