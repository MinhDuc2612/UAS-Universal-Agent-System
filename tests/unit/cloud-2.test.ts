import { it, expect } from 'vitest';
import { cloudFields, cloudProblem, type CloudId } from '../../src/runtime/cloud-settings.js';
import { providerRows } from '../../src/runtime/provider-settings.js';
import { isBuiltinId } from '../../src/runtime/factory.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
it('shows four off cloud rows, planned locks, key sources and commands without running a CLI', async () => {
  const rows = (await providerRows(UasConfigSchema.parse({}), { env: { AZURE_OPENAI_API_KEY: 'test-value' } })).filter(
    (r) => r.way === 'cloud'
  );
  expect(rows.filter((r) => r.locked)).toHaveLength(4);
  expect(rows.every((r) => !r.enabled && isBuiltinId(r.id))).toBe(true);
  expect(rows.filter((r) => !r.locked).map((r) => [r.group, r.id, r.credential])).toEqual([
    ['anthropic', 'bedrock', 'cloud-cli'],
    ['anthropic', 'vertex-claude', 'cloud-cli'],
    ['openai', 'azure', 'shell'],
    ['google', 'vertex', 'cloud-cli'],
  ]);
  expect(rows.find((r) => r.id === 'bedrock')).toMatchObject({
    keyEnv: 'AWS_BEARER_TOKEN_BEDROCK',
    signIn: { command: 'aws sso login', check: true },
  });
  expect(JSON.stringify(rows)).not.toContain('test-value');
});
it('rejects unsafe destinations and CLI parameters, validates complete settings separately', () => {
  for (const [id, fields] of [
    ['bedrock', { profile: '-x' }],
    ['bedrock', { region: 'us-east-1', baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic' }],
    ['bedrock', { region: 'bad' }],
    ['vertex', { project: '-proj' }],
    ['vertex', { models: ['..'] }],
    ['vertex-claude', { models: ['a/b'] }],
    ['azure', { scope: '--foo' }],
    ['azure', { endpoint: 'https://a.openai.azure.com.evil.test' }],
    ['azure', { endpoint: 'https://x@y.openai.azure.com' }],
    ['azure', { apiKey: 'secret' }],
  ] as const)
    expect(() => cloudFields(id as CloudId, fields)).toThrow();
  expect(cloudProblem('vertex', { models: ['gemini'] }, false)).toContain('project');
  expect(cloudProblem('vertex', { models: ['gemini'] }, true)).toBeUndefined();
  expect(
    cloudProblem(
      'azure',
      cloudFields('azure', { endpoint: 'https://r.openai.azure.com', models: ['deployment'] }),
      false
    )
  ).toBeUndefined();
});
