import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { KEY_PRESETS } from '../../../src/intelligence/providers/presets';
import { ProviderLogo } from './ProviderLogo';

afterEach(cleanup);

const tile = (id: string): HTMLElement =>
  render(<ProviderLogo id={id} name={`${id} name`} />).container.querySelector<HTMLElement>('.provider-logo')!;

it('has a logo for every provider that UAS knows', () => {
  const others = ['anthropic', 'openai', 'gemini', 'claude', 'chatgpt', 'gemini-plan', 'copilot', 'supergrok'];
  const plans = ['mistral-plan', 'glm-plan', 'qwen-plan', 'ollama', 'nim', 'uas', 'lmstudio'];
  const clouds = ['bedrock', 'azure', 'vertex', 'vertex-claude'];
  const planned = ['foundry-claude', 'aws-claude', 'google-claude', 'bedrock-openai'];
  for (const id of [...KEY_PRESETS.map((p) => p.id), ...others, ...plans, ...clouds, ...planned])
    expect(tile(id).querySelector('i')?.style.maskImage, id).toMatch(/^url\(/);
});

it('shows nothing without a logo and a name', () => {
  expect(render(<ProviderLogo id="my-server" />).container).toBeEmptyDOMElement();
});

it('shows the first letter of a provider the user made', () => {
  expect(tile('my-server')).toHaveTextContent(/^m$/);
  // Not a file, but every object has it.
  expect(tile('constructor')).toHaveTextContent(/^c$/);
});
