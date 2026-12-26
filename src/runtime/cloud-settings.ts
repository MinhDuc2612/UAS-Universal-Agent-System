import { z } from 'zod';

export const CLOUDS = {
  bedrock: ['Claude on Amazon Bedrock', 'anthropic'],
  'vertex-claude': ['Claude on Google Vertex AI', 'anthropic'],
  azure: ['OpenAI on Azure', 'openai'],
  vertex: ['Gemini on Google Vertex AI', 'google'],
} as const;
export const PLANNED_CLOUDS = {
  'foundry-claude': ['Claude in Microsoft Foundry', 'anthropic', 'azure'],
  'aws-claude': ['Claude Platform on AWS', 'anthropic', 'bedrock'],
  'google-claude': ['Claude on Google Cloud (Anthropic managed)', 'anthropic', 'vertex-claude'],
  'bedrock-openai': ['OpenAI models on Amazon Bedrock', 'openai', 'azure'],
} as const;
export type CloudId = keyof typeof CLOUDS;
export const isCloud = (id: string): id is CloudId => Object.hasOwn(CLOUDS, id);
export const cloudIds = Object.keys(CLOUDS) as CloudId[];
const models = z
  .array(
    z
      .string()
      .regex(/^[A-Za-z0-9._@-]{1,128}$/)
      .refine((m) => m !== '.' && m !== '..')
  )
  .max(512);
const vertex = z
  .object({
    project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    location: z.string().regex(/^[a-z0-9-]{2,30}$/),
    models,
  })
  .partial()
  .strict();
const azure = z
  .object({
    endpoint: z
      .string()
      .regex(
        /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure|services\.ai\.azure|cognitiveservices\.azure)\.com\/?$/
      ),
    models,
    api: z.enum(['chat', 'responses']),
    scope: z.string().regex(/^https:\/\/[a-z0-9.-]+\/\.default$/),
  })
  .partial()
  .strict();
const bedrock = z
  .object({
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/),
    profile: z.string().regex(/^[A-Za-z0-9_.+@][A-Za-z0-9_.+@-]{0,63}$/),
    models: z.array(z.string().regex(/^[A-Za-z0-9._:@/-]{1,128}$/)).max(512),
    baseUrl: z.string(),
  })
  .partial()
  .strict();
export type CloudFields = z.infer<typeof azure> & z.infer<typeof vertex> & z.infer<typeof bedrock>;
export function cloudFields(id: CloudId, input: unknown): CloudFields {
  const schema = id === 'bedrock' ? bedrock : id === 'azure' ? azure : vertex;
  const result = schema.safeParse(input);
  if (!result.success) throw new Error('Invalid cloud settings');
  const fields: CloudFields = result.data;
  if (fields.baseUrl !== undefined) {
    const { region, baseUrl } = fields;
    if (
      !region ||
      ![
        'https://bedrock-mantle.' + region + '.api.aws/anthropic',
        'https://bedrock-runtime.' + region + '.amazonaws.com/anthropic',
      ].includes(baseUrl)
    )
      throw new Error('Invalid Bedrock endpoint for region');
  }
  return fields;
}
export function configuredCloud(id: CloudId, input: unknown): CloudFields {
  const fields = { ...((input ?? {}) as Record<string, unknown>) };
  for (const name of ['enabled', 'apiKeyEnv', 'apiKeyRuntime']) delete fields[name];
  return cloudFields(id, fields);
}
export function cloudProblem(id: CloudId, f: CloudFields, key: boolean): string | undefined {
  const missing =
    id === 'bedrock'
      ? !f.region && 'region'
      : id === 'azure'
        ? !f.endpoint && 'endpoint'
        : !(id === 'vertex' && key) && !f.project && 'project';
  if (missing) return 'Set ' + missing + ' first';
  if (!f.models?.length) return 'Set models first';
  return undefined;
}
export function cloudLogin(id: CloudId, f: CloudFields): string {
  return id === 'azure'
    ? 'az login'
    : id === 'bedrock'
      ? 'aws sso login' + (f.profile ? ' --profile ' + f.profile : '')
      : 'gcloud auth login';
}
