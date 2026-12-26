import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Picture as Data } from '../../../src/control/chat/contract';
import { api } from '../api/client';
import { Picture, type PictureActions } from './Picture';

const made: Data = { id: 'p1', state: 'done', prompt: 'a fox', shape: 'wide', seed: 7 };
const actions = (): PictureActions => ({
  chatId: 'c1',
  busy: false,
  onMake: vi.fn(),
  onStop: vi.fn(),
  onSave: vi.fn(),
});
beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  api.chatPicture = vi.fn().mockResolvedValue(new Blob());
});
afterEach(cleanup);

it('Again takes a new seed, Better keeps it, Change starts from this picture', async () => {
  const a = actions();
  render(<Picture picture={made} actions={a} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Again' }));
  expect(a.onMake).toHaveBeenLastCalledWith({ prompt: 'a fox', shape: 'wide', text: 'Again' });
  fireEvent.click(screen.getByRole('button', { name: 'Better' }));
  expect(a.onMake).toHaveBeenLastCalledWith({ prompt: 'a fox', shape: 'wide', seed: 7, big: true, text: 'Better' });
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  fireEvent.change(screen.getByRole('textbox', { name: /6 minutes/ }), { target: { value: ' red sky ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  expect(a.onMake).toHaveBeenLastCalledWith({ prompt: 'red sky', text: 'red sky', from: 'p1' });
});

it('too little memory: the button says yes to it, and the same picture is made', () => {
  const a = actions();
  const failed: Data = { ...made, state: 'failed', problem: 'Too little memory', memory: true, big: true };
  render(<Picture picture={failed} actions={a} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Too little memory');
  fireEvent.click(screen.getByRole('button', { name: 'Make it anyway' }));
  expect(a.onMake).toHaveBeenCalledWith(expect.objectContaining({ seed: 7, big: true, confirm: true }));
});

it('shows progress and Stop, and says it when the file is gone', async () => {
  const a = actions();
  const { rerender } = render(<Picture picture={{ ...made, state: 'making', step: 1, steps: 4 }} actions={a} />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '1');
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(a.onStop).toHaveBeenCalled();
  api.chatPicture = vi.fn().mockRejectedValue(new Error('404'));
  rerender(<Picture picture={made} actions={a} />);
  expect(await screen.findByText('This picture is gone.')).toBeVisible();
});

it('says who made it: "Better" is only for this computer', async () => {
  const { rerender } = render(<Picture picture={{ ...made, note: 'No credit.' }} actions={actions()} />);
  expect(await screen.findByText('No credit. Made by Qwen-Image on this computer')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Better' })).toBeVisible();
  rerender(<Picture picture={{ ...made, by: 'zorblax-9' }} actions={actions()} />);
  expect(screen.getByText('Made by zorblax-9')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Better' })).toBeNull();
  cleanup();
  render(<Picture picture={{ ...made, state: 'making', by: 'zorblax-9' }} actions={actions()} />);
  expect(screen.getByText('Making the picture…')).toBeVisible();
});

it('the user knows better: one last try by the chosen model, from a picture or a problem', async () => {
  const a = actions();
  const { rerender } = render(<Picture picture={{ ...made, cannot: 'zorblax-9' }} actions={a} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try zorblax-9' }));
  expect(a.onMake).toHaveBeenLastCalledWith({ prompt: 'a fox', shape: 'wide', own: true, text: 'Try zorblax-9' });
  rerender(<Picture picture={{ ...made, state: 'failed', problem: 'No.', cannot: 'zorblax-9' }} actions={a} />);
  expect(screen.getByRole('button', { name: 'Try zorblax-9' })).toBeVisible();
  rerender(<Picture picture={{ ...made, state: 'failed', problem: 'I tried again.' }} actions={a} />);
  expect(screen.queryByRole('button', { name: /Try/ })).toBeNull();
});

it('blocked by the online service: it asks in words, and the user types the answer', () => {
  render(
    <Picture picture={{ ...made, state: 'failed', problem: 'Use this one?', refused: true }} actions={actions()} />
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Use this one?');
  expect(screen.queryByRole('button')).toBeNull();
});
