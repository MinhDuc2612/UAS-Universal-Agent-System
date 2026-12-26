import { expect, it } from 'vitest';
import { cloudModels } from '../../src/intelligence/providers/cloud.js';

it('cloud models list the effort levels of their maker', () => {
  const levels = (cloud: Parameters<typeof cloudModels>[0], ids: string[]) =>
    cloudModels(cloud, ids).map((m) => [m.id, m.efforts ?? null]);
  expect(levels('bedrock', ['us.anthropic.claude-opus-4-6-v1:0', 'anthropic.claude-3-haiku-20240307-v1:0'])).toEqual([
    ['bedrock/us.anthropic.claude-opus-4-6-v1:0', ['low', 'medium', 'high', 'max']],
    ['bedrock/anthropic.claude-3-haiku-20240307-v1:0', null],
  ]);
  expect(levels('azure', ['gpt-5.1'])).toEqual([['azure/gpt-5.1', ['none', 'low', 'medium', 'high']]]);
  expect(levels('vertex', ['gemini-2.5-flash', 'gemini-2.5-pro'])).toEqual([
    ['vertex/gemini-2.5-flash', ['off', 'on']],
    ['vertex/gemini-2.5-pro', null],
  ]);
});
