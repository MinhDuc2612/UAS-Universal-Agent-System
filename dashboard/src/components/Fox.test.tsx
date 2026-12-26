import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatView } from '../../../src/control/chat/contract';
import { ChatFox } from './Fox';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('sleeps after 5 quiet minutes, and a key wakes it up', () => {
  render(<ChatFox chat={{ id: 'c', turns: [], approvals: [] } as unknown as ChatView} />);
  const mood = () => document.querySelector('.fox')!.getAttribute('data-mood');
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  wait(4 * 60_000);
  act(() => void window.dispatchEvent(new Event('keydown')));
  wait(4 * 60_000);
  expect(mood()).toBe('ready');
  wait(60_000);
  expect(mood()).toBe('sleep');
  act(() => void window.dispatchEvent(new Event('keydown')));
  expect(mood()).toBe('ready');
});
