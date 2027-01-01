import uas from '../assets/uas-mark.png';

/** Logos in the app itself, by file name. The page draws them in one colour, like the Store. */
const LOGOS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../assets/providers/*.svg', { eager: true, query: '?url', import: 'default' })
  ).map(([path, url]) => [path.replace(/^.*\/|\.\w+$/g, ''), url])
);
/** Provider ids that are not the name of their logo. */
const LOGO_OF: Readonly<Record<string, string>> = {
  chatgpt: 'openai',
  'gemini-plan': 'gemini',
  copilot: 'githubcopilot',
  hf: 'huggingface',
  supergrok: 'xai',
  'kimi-code': 'kimi',
  'mistral-plan': 'mistral',
  'glm-plan': 'zai',
  'qwen-plan': 'qwen',
  vertex: 'vertexai',
  'vertex-claude': 'vertexai',
  'google-claude': 'vertexai',
  'foundry-claude': 'azure',
  'aws-claude': 'bedrock',
  'bedrock-openai': 'bedrock',
};

/** The logo of a provider, or the first letter of `name`: a provider the user made has no logo. No `name`: nothing. */
export function ProviderLogo({ id, name }: { id: string; name?: string }) {
  const logo = id === 'nim' || id === 'uas' ? uas : LOGOS[LOGO_OF[id] ?? id];
  if (logo === undefined && name === undefined) return null;
  return (
    <span className="provider-logo" aria-hidden="true">
      {logo === undefined ? [...(name ?? '')][0] : <i style={{ maskImage: `url("${logo}")` }} />}
    </span>
  );
}
