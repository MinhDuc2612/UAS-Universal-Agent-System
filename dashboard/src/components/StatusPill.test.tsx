import '@testing-library/jest-dom/vitest';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusPill } from '../components/StatusPill';
import { footerMode } from '../footerMode';

describe('StatusPill', () => {
  it('renders the connected state', () => {
    render(<StatusPill state="connected" />);
    expect(screen.getByRole('status')).toHaveTextContent('Live');
  });

  it('renders the disconnected state', () => {
    render(<StatusPill state="disconnected" />);
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
  });

  it('renders the connecting state', () => {
    render(<StatusPill state="connecting" />);
    expect(screen.getByRole('status')).toHaveTextContent('Connecting');
  });
});

describe('footerMode (v3 rule 8)', () => {
  it('is disconnected when the API is unreachable', () => {
    expect(footerMode('disconnected', ['ollama'])).toBe('disconnected');
    expect(footerMode('connecting', [])).toBe('disconnected');
  });

  it('is local-only when no provider is remote', () => {
    expect(footerMode('connected', [])).toBe('local-only');
  });

  it('is hybrid when the server reports any remote provider', () => {
    expect(footerMode('connected', ['anthropic'])).toBe('hybrid');
    expect(footerMode('connected', ['ollama'])).toBe('hybrid'); // Ollama on another machine
  });
});
