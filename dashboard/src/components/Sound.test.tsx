import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Picture as Data } from '../../../src/control/chat/contract';
import { api } from '../api/client';
import type { PictureActions } from './Picture';
import { Sound } from './Sound';

const song = { kind: 'song', lyrics: 'Rain on me', seconds: 30 } as const;
const made: Data = { id: 's1', state: 'done', prompt: 'warm folk', shape: 'square', seed: 7, sound: song };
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

it('a song has a player, its lyrics, Again and Save', async () => {
  const a = actions();
  render(<Sound sound={made} actions={a} />);
  expect(await screen.findByLabelText('warm folk')).toHaveAttribute('src', 'blob:x');
  expect(screen.getByText('Rain on me')).toBeInTheDocument();
  expect(screen.getByText('Song made by ACE-Step on this computer')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Again' }));
  expect(a.onMake).toHaveBeenCalledWith({ prompt: 'warm folk', sound: song, text: 'Again' });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(a.onSave).toHaveBeenCalledWith('s1');
});

it('shows how far a voice is, with Stop; and too little memory can be answered with yes', () => {
  const a = actions();
  const voice: Data = { ...made, sound: { kind: 'voice' }, state: 'making', step: 1, steps: 3 };
  const { rerender } = render(<Sound sound={voice} actions={a} />);
  expect(screen.getByRole('status')).toHaveTextContent('Making the voice…');
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '1');
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(a.onStop).toHaveBeenCalled();
  rerender(<Sound sound={{ ...made, state: 'failed', problem: 'Too little memory', memory: true }} actions={a} />);
  fireEvent.click(screen.getByRole('button', { name: 'Make it anyway' }));
  expect(a.onMake).toHaveBeenCalledWith(expect.objectContaining({ sound: song, seed: 7, confirm: true }));
});
