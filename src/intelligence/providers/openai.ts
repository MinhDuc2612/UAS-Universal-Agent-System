/**
 * UAS — OpenAI + OpenAI-compatible provider adapter (IN-003).
 *
 * Implements `ProviderAdapter` over the OpenAI Chat Completions API
 * (`/v1/chat/completions`). Works against OpenAI and any OpenAI-compatible
 * endpoint (custom `baseUrl`), with optional auth and model mapping.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key (when present) is sent only in
 *   the `Authorization` header.
 * - An injectable `fetch` keeps the test suite fully offline.
 * - Capabilities are declared per model (IN-008), never assumed.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  PictureShape,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  ToolDefinition,
  UasId,
} from './interface.js';
import {
  defaultFetch,
  inlineImage,
  pictureJob,
  readJson,
  saysPictures,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  callSignal,
  DEFAULT_TIMEOUT_MS,
  withoutPicture,
} from './http.js';
import { createHash } from 'node:crypto';
import { effortsFor } from './effort.js';
import { detectProfile, knownModels } from './capabilities.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'https://api.openai.com';

export interface OpenAIOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to a Bearer API-key auth built from `apiKey` (or `NoAuth` if absent).
   */
  auth?: ProviderAuth;
  /** API key (from config/secrets). Back-compat shorthand. Optional for local/self-hosted endpoints. */
  apiKey?: string;
  /** API base URL (OpenAI or any compatible endpoint). */
  baseUrl?: string;
  /** Map a UAS model id to a provider model id before sending. */
  modelMap?: Partial<Record<UasId, UasId>>;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Ask for token usage in streams (`stream_options.include_usage`): cost, memory and speed need it. Default: yes. */
  streamUsage?: boolean;
  /** Mistral (spec R6): tool-call ids of 9 letters/digits, and `content: null` beside tool calls. */
  strictToolCalls?: boolean;
}

/** A known OpenAI model id (offline capability table). */
export const KNOWN_OPENAI_MODELS: readonly UasId[] = ['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo'];

interface OpenAIContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

interface OpenAIMessage {
  role: string;
  content: string | OpenAIContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  /** Pictures the model made (OpenRouter and gateways like it). */
  images?: unknown;
}

/** The sizes every OpenAI picture model takes. */
const PICTURE_SIZES = { square: '1024x1024', wide: '1536x1024', tall: '1024x1536' } as const;
const PICTURE_RATIOS = { square: '1:1', wide: '16:9', tall: '9:16' } as const;

/** The pictures of an answer. ponytail: only pictures sent inside it; a link would need a download from anywhere. */
function picturesIn(images: unknown): ContentBlock[] {
  if (!Array.isArray(images)) return [];
  return images.flatMap((i: { image_url?: { url?: unknown } } | null): ContentBlock[] => {
    const url = i?.image_url?.url;
    const mimeType = typeof url === 'string' ? inlineImage(url)?.mimeType : undefined;
    return mimeType !== undefined ? [{ type: 'image', url: url as string, mimeType }] : [];
  });
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** The server root: OpenAI-style URLs are often given with `/v1`, which the adapters add themselves. */
export function apiRoot(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}
/**
 * The API base: kept when it ends in a version (`/v1`, `/v4`), else `/v1` is added.
 * `https://api.openai.com` → `…/v1`; Z.ai's `…/api/paas/v4` stays (spec: the `/v1` path fix).
 */
export function apiBase(url: string): string {
  const trimmed = url.replace(/\/+$/, '');
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** Tool-call arguments as JSON text: a string as sent, an object (Z.ai's reference shows one) as JSON. */
function argsText(args: unknown): string {
  if (typeof args === 'string') return args;
  return args === undefined || args === null ? '' : JSON.stringify(args);
}
/** Most reasoning texts kept for echoing back (spec §2.2). */
const REASONING_LIMIT = 500;

/** The key an assistant turn is known by: its first tool-call id, else its text. */
function reasoningKey(blocks: readonly ContentBlock[]): string | undefined {
  const call = blocks.find((b) => b.type === 'toolCall');
  if (call?.type === 'toolCall') return `tool:${call.id}`;
  const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
  return text === '' ? undefined : `text:${text}`;
}

/** Mistral wants ids of 9 letters/digits; any other id maps to one, the same on every turn. */
function strictId(id: string): string {
  return /^[a-zA-Z0-9]{9}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 9);
}

interface OpenAIChatResponse {
  id: string;
  model: string;
  choices: Array<{
    message: OpenAIMessage;
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; cost?: unknown };
}

interface OpenAIStreamChunk {
  id: string;
  model: string;
  choices?: Array<{
    delta: {
      reasoning_content?: string;
      images?: unknown;
      role?: string;
      content?: string;
      tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: unknown } }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
}

interface OpenAIModelsResponse {
  data: Array<{ id: string }>;
}

export class OpenAIAdapter implements ProviderAdapter {
  readonly id = 'openai';
  readonly name = 'OpenAI';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly modelMap: Partial<Record<UasId, UasId>>;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private streamUsage: boolean;
  private readonly strictToolCalls: boolean;
  /**
   * Thinking models (Kimi, DeepSeek, MiniMax) want their `reasoning_content` back on the assistant
   * turn before tool results. Only text the server sent is kept and echoed; it is never logged.
   * ponytail: in memory, at most REASONING_LIMIT entries, lost on restart or settings reload (spec R4);
   * upgrade path: a `reasoning` block in the SDK `ContentBlock` type.
   */
  private readonly reasoning = new Map<string, string>();

  listError: unknown;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('openai', KNOWN_OPENAI_MODELS);

  constructor(options: OpenAIOptions = {}) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey) : new NoAuth());
    this.baseUrl = apiBase(options.baseUrl ?? DEFAULT_BASE_URL);
    this.modelMap = options.modelMap ?? {};
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.streamUsage = options.streamUsage ?? true;
    this.strictToolCalls = options.strictToolCalls ?? false;
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/models`, {
        headers: this.auth.headers(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OpenAIModelsResponse>(res);
      const models = (data.data ?? []).map((m) => ({ ...this.toModelInfo(m.id), ...saysPictures(m) }));
      this.modelCache = models;
      this.listError = undefined;
      return models;
    } catch (err) {
      // Offline: fall back to the cache (local-first guarantee).
      this.listError = err;
      return this.modelCache;
    }
  }

  private toModelInfo(id: string): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: id,
      capabilities: profile.capabilities,
      ...(effortsFor('openai', id) ?? effortsFor('open', id)),
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (request.picture !== undefined) return this.makePicture(request, request.picture);
    const body = this.buildBody(request, false);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<OpenAIChatResponse>(res);
    return this.toResponse(request.model, data);
  }

  /** The picture way first; a chat model that answers with pictures has no such way, so then the chat way. */
  private async makePicture(request: ChatRequest, shape: PictureShape): Promise<ChatResponse> {
    const { prompt, source } = pictureJob(request);
    const model = this.resolvedModel(request.model);
    const made = await this.askPicture(
      source === undefined ? '/images/generations' : '/images/edits',
      { model, prompt, ...(source !== undefined ? { images: [{ image_url: source.url }] } : {}) },
      { response_format: 'b64_json', ...(source === undefined ? { size: PICTURE_SIZES[shape] } : {}) },
      request.signal
    );
    if (made.ok) {
      type Made = { data?: Array<{ b64_json?: unknown }>; usage?: { input_tokens?: number; output_tokens?: number } };
      const { data, usage } = made.json as Made;
      const file = Array.isArray(data) ? data[0]?.b64_json : undefined;
      if (typeof file === 'string')
        return {
          model: request.model,
          content: [{ type: 'image', url: `data:image/png;base64,${file}`, mimeType: 'image/png' }],
          stopReason: 'end',
          usage: { inputTokens: usage?.input_tokens ?? 0, outputTokens: usage?.output_tokens ?? 0 },
        };
    } else if (made.status !== 403) {
      // 403: many gateways lock what they do not have. The chat way says if the key is the problem.
      const answer = withoutPicture(request.model, made.status, made.error);
      if (answer.stopReason === 'refusal') return answer;
    } else if (/verif/i.test(made.error.message)) throw made.error;

    let answer: ChatResponse | undefined;
    for (const modalities of [['image', 'text'], ['image']]) {
      // A model that makes only pictures would paint the instructions too: it gets the user's words alone.
      const messages = modalities.length === 1 ? request.messages.slice(-1) : request.messages;
      const chat = await this.askPicture(
        '/chat/completions',
        { ...this.buildBody({ ...request, messages }, false), modalities },
        source === undefined ? { image_config: { aspect_ratio: PICTURE_RATIOS[shape] } } : {},
        request.signal
      );
      if (chat.ok) {
        const data = chat.json as OpenAIChatResponse;
        const response = this.toResponse(request.model, data);
        const cost = data.usage?.cost;
        return typeof cost === 'number' ? { ...response, usage: { ...response.usage, costUsd: cost } } : response;
      }
      answer = withoutPicture(request.model, chat.status, chat.error);
      if (answer.stopReason === 'refusal') break;
    }
    return answer!;
  }

  /** One picture request. Services differ in the `extra` fields: one that a service names in its error is left out. */
  private async askPicture(
    path: string,
    body: Record<string, unknown>,
    extra: Record<string, unknown>,
    signal: AbortSignal | undefined
  ): Promise<{ ok: true; json: unknown } | { ok: false; status: number; error: ProviderError }> {
    const more = { ...extra };
    for (;;) {
      let res: Response;
      try {
        res = await this.fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ ...body, ...more }),
          signal: callSignal(signal, this.timeoutMs),
        });
      } catch (err) {
        throw toProviderErrorFromUnknown(err);
      }
      // A web server may answer an unknown address with a page.
      if (res.ok) return { ok: true, json: (await res.json().catch(() => ({}))) as unknown };
      const error = await toProviderError(res);
      const named = Object.keys(more).find((key) => error.message.includes(key));
      if (named === undefined || (res.status !== 400 && res.status !== 422))
        return { ok: false, status: res.status, error };
      delete more[named];
    }
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    let res: Response;
    for (;;) {
      try {
        res = await this.fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(this.buildBody(request, true)),
          signal: callSignal(request.signal, this.timeoutMs),
        });
      } catch (err) {
        yield { type: 'error', error: toProviderErrorFromUnknown(err) };
        return;
      }
      if (res.ok) break;
      const error = await toProviderError(res);
      // A server that does not know the field: an answer without numbers is better than no answer.
      if (this.streamUsage && [400, 422].includes(res.status) && error.message.includes('stream_options')) {
        this.streamUsage = false;
        continue;
      }
      yield { type: 'error', error };
      return;
    }
    if (res.body === null) {
      yield { type: 'error', error: { code: 'unknown', message: 'Empty stream body', retryable: false } };
      return;
    }

    let text = '';
    let reasoning = '';
    let stopReason: ChatResponse['stopReason'] = 'end';
    const toolCalls = new Map<number, { id: UasId; name: string; json: string }>();
    const pictures: ContentBlock[] = [];
    const usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number } = {
      inputTokens: 0,
      outputTokens: 0,
    };

    try {
      for await (const frame of sseFrames(res.body)) {
        if (frame.data === '[DONE]') break;
        let chunk: OpenAIStreamChunk;
        try {
          chunk = JSON.parse(frame.data) as OpenAIStreamChunk;
        } catch {
          continue;
        }
        if (chunk.usage) {
          usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
          usage.outputTokens = chunk.usage.completion_tokens ?? 0;
          const thought = chunk.usage.completion_tokens_details?.reasoning_tokens;
          if (typeof thought === 'number') usage.reasoningTokens = thought;
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta;
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
          reasoning += delta.reasoning_content;
          yield { type: 'thinkingDelta', text: delta.reasoning_content };
        }

        if (delta.content) {
          text += delta.content;
          yield { type: 'textDelta', text: delta.content };
        }
        pictures.push(...picturesIn(delta.images));
        for (const tc of delta.tool_calls ?? []) {
          const entry = toolCalls.get(tc.index) ?? { id: '', name: '', json: '' };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) {
            if (entry.name === '') {
              entry.name = tc.function.name;
              yield { type: 'toolCallStart', id: entry.id, name: entry.name };
            }
          }
          const args = argsText(tc.function?.arguments);
          if (args !== '') {
            entry.json += args;
            yield { type: 'toolCallDelta', id: entry.id, inputJsonDelta: args };
          }

          toolCalls.set(tc.index, entry);
        }
        if (choice.finish_reason) stopReason = mapFinishReason(choice.finish_reason);
      }
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }

    const content: ContentBlock[] = [];
    if (text.length > 0) content.push({ type: 'text', text });
    content.push(...pictures);
    for (const tc of toolCalls.values()) {
      content.push({ type: 'toolCall', id: tc.id, name: tc.name, input: safeParse(tc.json) });
    }
    this.remember(content, reasoning);
    yield { type: 'done', response: { model: request.model, content, stopReason, usage, raw: { id: 'stream' } } };
  }

  /** Keep the reasoning the server sent for this answer, oldest out first. */
  private remember(content: readonly ContentBlock[], reasoning: string): void {
    const key = reasoningKey(content);
    if (key === undefined) return;
    this.reasoning.delete(key);
    if (reasoning === '') return;
    this.reasoning.set(key, reasoning);
    if (this.reasoning.size > REASONING_LIMIT) this.reasoning.delete(this.reasoning.keys().next().value!);
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  private resolvedModel(model: UasId): UasId {
    return this.modelMap[model] ?? model;
  }

  private buildBody(request: ChatRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.resolvedModel(request.model),
      messages: joinUsers(request.messages).map((m) => this.toOpenAIMessage(m)),
      stream,
    };
    if (stream && this.streamUsage) body.stream_options = { include_usage: true };
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.stopSequences && request.stopSequences.length > 0) body.stop = request.stopSequences;
    if (request.effort === 'off' || request.effort === 'on') {
      // Open models switch thinking in their chat template: Qwen reads `enable_thinking`, GLM and DeepSeek `thinking`.
      const on = request.effort === 'on';
      body.chat_template_kwargs = { enable_thinking: on, thinking: on };
    } else if (request.effort !== undefined) {
      // Chat Completions takes `reasoning_effort` (the Responses API takes `reasoning.effort`).
      body.reasoning_effort = request.effort;
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(toOpenAITool);
    }
    return body;
  }

  private toOpenAIMessage(message: ChatMessage): OpenAIMessage {
    if (message.role === 'assistant') {
      const toolCalls: OpenAIToolCall[] = [];
      const parts: OpenAIContentPart[] = [];
      for (const b of message.content) {
        if (b.type === 'toolCall')
          toolCalls.push({
            id: this.strictToolCalls ? strictId(b.id) : b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input) },
          });
        else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      }
      const text = parts.map((p) => p.text ?? '').join('');
      const out: OpenAIMessage = {
        role: 'assistant',
        content: text !== '' ? text : this.strictToolCalls && toolCalls.length > 0 ? null : '',
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      const key = reasoningKey(message.content);
      const reasoning = key === undefined ? undefined : this.reasoning.get(key);
      if (reasoning !== undefined) out.reasoning_content = reasoning;
      return out;
    }
    if (message.role === 'tool') {
      const first = message.content[0];
      const content =
        first?.type === 'toolResult'
          ? first.content
          : message.content.map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join('');
      const out: OpenAIMessage = { role: 'tool', content };
      if (first?.type === 'toolResult')
        out.tool_call_id = this.strictToolCalls ? strictId(first.toolCallId) : first.toolCallId;
      return out;
    }
    // system / user
    const hasImage = message.content.some((b) => b.type === 'image');
    if (!hasImage) {
      return {
        role: message.role,
        content: message.content.map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join(''),
      };
    }
    const parts: OpenAIContentPart[] = message.content.map((b) =>
      b.type === 'image'
        ? { type: 'image_url', image_url: { url: b.url } }
        : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
    );
    return { role: message.role, content: parts };
  }

  private toResponse(model: UasId, data: OpenAIChatResponse): ChatResponse {
    // Some servers (LM Studio) answer a wrong path with HTTP 200 and `{ error }`.
    if (!Array.isArray(data.choices)) {
      const detail = (data as { error?: unknown }).error ?? data;
      throw toProviderErrorFromUnknown(
        new Error(`The model server sent no answer: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
      );
    }
    const choice = data.choices[0];
    const message = choice?.message;
    const content: ContentBlock[] = [];
    if (message) {
      if (typeof message.content === 'string' && message.content.length > 0) {
        content.push({ type: 'text', text: message.content });
      }
      content.push(...picturesIn(message.images));
      for (const tc of message.tool_calls ?? []) {
        content.push({
          type: 'toolCall',
          id: tc.id,
          name: tc.function.name,
          input: safeParse(argsText(tc.function.arguments)),
        });
      }
      this.remember(content, typeof message.reasoning_content === 'string' ? message.reasoning_content : '');
    }
    return {
      model,
      content,
      stopReason: mapFinishReason(choice?.finish_reason ?? null),
      usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 },
      raw: data,
    };
  }
}

/**
 * Two user messages in a row become one: after a failed answer, or a summary and the next message. Many local
 * models refuse them ("roles must alternate"), and then the chat can never go on.
 */
function joinUsers(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const last = out.at(-1);
    if (m.role === 'user' && last?.role === 'user')
      out[out.length - 1] = { ...last, content: [...last.content, { type: 'text', text: '\n\n' }, ...m.content] };
    else out.push(m);
  }
  return out;
}

function toOpenAITool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function mapFinishReason(reason: string | null): ChatResponse['stopReason'] {
  switch (reason) {
    case 'tool_calls':
      return 'toolCall';
    case 'length':
      return 'maxTokens';
    case 'content_filter':
      return 'refusal';
    case 'stop':
    case null:
      return 'end';
    default:
      return 'end';
  }
}

export function safeParse(json: string): Record<string, unknown> {
  if (json.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { raw: json };
  }
}
