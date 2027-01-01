import { GeminiAdapter } from './gemini.js';
import { AnthropicAdapter } from './anthropic.js';
import { OpenAIAdapter } from './openai.js';
import { OpenAIResponsesAdapter } from './openai-responses.js';
import type { ProviderAuth } from './auth.js';
import { CLOUDS, type CloudFields, type CloudId } from '../../runtime/cloud-settings.js';
import { detectProfile } from './capabilities.js';
import { effortsFor } from './effort.js';
import { sigv4Fetch } from './sigv4.js';
import { CloudCredential } from './cloud-credential.js';
import { type FetchFn, toProviderErrorFromUnknown } from './http.js';
import type { ProviderAdapter, ProviderError, ChatRequest, ChatResponse, StreamEvent, ModelInfo } from './interface.js';
import { bareModel, withPrefix } from './prefix.js';

// Never expose the provider's raw error body: it may echo authorization headers.
function cloudError(error: unknown): ProviderError {
  const { code, retryable, timedOut } = toProviderErrorFromUnknown(error);
  return {
    code,
    retryable,
    message: 'Cloud request failed (' + code + ')',
    ...(timedOut === true ? { timedOut } : {}),
  };
}
export function cloudModels(cloud: CloudId, models: readonly string[]): ModelInfo[] {
  const maker = CLOUDS[cloud][1];
  const family = maker === 'google' ? 'gemini' : maker;
  return withPrefix(
    cloud,
    models.map((id) => ({
      id,
      name: id,
      capabilities: detectProfile(cloud, id).capabilities,
      ...effortsFor(family, id),
    }))
  );
}
export class CloudProvider implements ProviderAdapter {
  readonly name: string;
  constructor(
    readonly id: CloudId,
    private readonly models: readonly string[],
    private readonly inner: ProviderAdapter,
    private readonly credential?: CloudCredential
  ) {
    this.name = CLOUDS[id][0];
  }
  async listModels(): Promise<ModelInfo[]> {
    return cloudModels(this.id, this.models);
  }
  private request(req: ChatRequest): ChatRequest {
    const model = bareModel(this.id, req.model);
    if (!this.models.includes(model))
      throw {
        code: 'modelNotFound',
        message: 'Model is not configured for ' + this.id,
        retryable: false,
      } satisfies ProviderError;
    return { ...req, model };
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const request = this.request(req);
    for (let attempt = 0; ; attempt++) {
      await this.credential?.get();
      try {
        return await this.inner.chat(request);
      } catch (err) {
        const error = cloudError(err);
        if (!this.credential || attempt || error.code !== 'auth') throw error;
        this.credential.reset();
      }
    }
  }
  async *chatStream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const request = this.request(req);
    let emitted = false;
    for (let attempt = 0; ; attempt++) {
      await this.credential?.get();
      try {
        for await (const event of this.inner.chatStream(request)) {
          if (event.type === 'error') throw event.error;
          emitted = true;
          yield event;
        }
        return;
      } catch (err) {
        const error = cloudError(err);
        if (!this.credential || attempt || emitted || error.code !== 'auth') {
          yield { type: 'error', error };
          return;
        }
        this.credential.reset();
      }
    }
  }
}

export function azureAdapter(fields: CloudFields, auth: ProviderAuth, fetch: FetchFn): ProviderAdapter {
  const baseUrl = fields.endpoint!.replace(/\/$/, '') + '/openai/v1';
  const options = { auth, baseUrl, fetch };
  return fields.api === 'responses' ? new OpenAIResponsesAdapter(options) : new OpenAIAdapter(options);
}

export function vertexHost(location = 'global'): string {
  if (location === 'global') return 'https://aiplatform.googleapis.com';
  if (location === 'us' || location === 'eu') return 'https://aiplatform.' + location + '.rep.googleapis.com';
  return 'https://' + location + '-aiplatform.googleapis.com';
}
export function vertexAdapter(
  id: CloudId,
  fields: CloudFields,
  auth: ProviderAuth,
  fetch: FetchFn,
  express: boolean
): ProviderAdapter {
  const location = fields.location ?? 'global';
  const baseUrl = vertexHost(express ? 'global' : location);
  const root = express ? '/v1' : '/v1/projects/' + fields.project + '/locations/' + location;
  if (id === 'vertex') {
    const modelsPath = root + '/publishers/google/models';
    return new GeminiAdapter({
      auth,
      baseUrl,
      modelsPath,
      fetch: async (url, init) => {
        let res = await fetch(url, init);
        if (!url.endsWith('?alt=sse')) return res;
        if (res.status === 400 && /\balt\b/i.test(await res.clone().text()))
          res = await fetch(url.split('?')[0]!, init);
        if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
          const value: unknown = await res.json();
          const frames = (Array.isArray(value) ? value : [value]).map((v) => 'data: ' + JSON.stringify(v) + '\n\n');
          return new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
        }
        return res;
      },
    });
  }
  const vertexAnthropicFetch: FetchFn = async (url, init) => {
    if (!url.endsWith('/v1/messages') || !init?.body) throw new Error('Unexpected Vertex request');
    const { model, ...body } = JSON.parse(init.body) as Record<string, unknown>;
    const streaming = body.stream === true;
    const target =
      baseUrl +
      root +
      '/publishers/anthropic/models/' +
      String(model) +
      (streaming ? ':streamRawPredict' : ':rawPredict');
    const headers = { ...init.headers };
    delete headers['anthropic-version'];
    body.anthropic_version = 'vertex-2023-10-16';
    const send = () => fetch(target, { ...init, headers, body: JSON.stringify(body) });
    const res = await send();
    if (streaming && res.status === 400 && /\bstream\b/i.test(await res.clone().text())) {
      delete body.stream;
      return send();
    }
    return res;
  };
  return new AnthropicAdapter({ auth, baseUrl, fetch: vertexAnthropicFetch });
}

export function bedrockBase(fields: CloudFields): string {
  return fields.baseUrl ?? 'https://bedrock-mantle.' + fields.region + '.api.aws/anthropic';
}
export function bedrockAdapter(
  fields: CloudFields,
  auth: ProviderAuth,
  guard: (inner: FetchFn) => FetchFn,
  inner: FetchFn
): ProviderAdapter {
  const baseUrl = bedrockBase(fields);
  const service = new URL(baseUrl).hostname.startsWith('bedrock-runtime.') ? 'bedrock' : 'bedrock-mantle';
  const send = auth instanceof CloudCredential ? sigv4Fetch(auth, fields.region!, service, inner) : inner;
  return new AnthropicAdapter({ baseUrl, auth, fetch: guard(send) });
}
