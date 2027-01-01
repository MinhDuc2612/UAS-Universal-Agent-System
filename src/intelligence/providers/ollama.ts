/**
 * UAS — Ollama provider adapter (IN-005).
 *
 * Implements `ProviderAdapter` over the Ollama HTTP API (`/api/chat`,
 * `/api/tags`). Local-first: works offline against a local Ollama server,
 * and model discovery hits `/api/tags` (cached for offline use).
 *
 * - No API key required (local server); defaults to `NoAuth`, but accepts a
 *   `ProviderAuth` (IN-014) for completeness (e.g. a remote Ollama behind a
 *   proxy that wants a header).
 * - An injectable `fetch` keeps the test suite fully offline.
 * - Capabilities are declared per model (IN-008), never assumed.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  StreamEvent,
  ToolDefinition,
  UasId,
} from './interface.js';
import {
  defaultFetch,
  ndjson,
  oneResultEach,
  readJson,
  requireInlineImage,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  brokenOff,
  callSignal,
  errorInAnswer,
  newCallId,
  streamSignal,
  TurnMemory,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile } from './capabilities.js';
import type { Efforts } from './effort.js';
import { EFFORT } from './interface.js';
import { NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

export interface OllamaOptions {
  /**
   * Pluggable auth (IN-014). Defaults to `NoAuth` (local server). Accepts a
   * custom auth for completeness (e.g. a proxied remote Ollama).
   */
  auth?: ProviderAuth;
  /** Ollama server base URL. Defaults to `http://127.0.0.1:11434`. */
  baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Ollama's own names for models that it runs in its cloud: `kimi-k3:cloud`, `gpt-oss:120b-cloud`. */
const OLLAMA_CLOUD = /"model":"[^"]*[:-]cloud"/i;

/** Whether a request to an Ollama on this computer goes on to a cloud. A model made from a cloud model can have any name. */
export async function goesToCloud(url: string, body: string, fetch: FetchFn): Promise<boolean> {
  if (OLLAMA_CLOUD.test(body)) return true;
  if (!url.endsWith('/api/chat')) return false;
  try {
    const { model } = JSON.parse(body) as { model?: string };
    const res = await fetch(url.replace(/chat$/, 'tags'), { signal: AbortSignal.timeout(5_000) });
    const { models } = await readJson<OllamaTagsResponse>(res);
    return models.some((m) => (m.name === model || m.name === `${model}:latest`) && !!m.remote_host);
  } catch {
    return false; // no list: only the name can tell
  }
}

interface OllamaTag {
  name: string;
  /** The cloud that runs it. */
  remote_host?: string;
  size?: number;
  details?: { family?: string; parameter_size?: string };
  /** e.g. `['completion', 'tools', 'thinking']` */
  capabilities?: string[];
}

/** `/api/show`: `values` holds `false` (off), `true` (on) and level words. */
interface OllamaShow {
  thinking?: { values?: unknown[]; default?: unknown };
}

const level = (v: unknown): string | undefined =>
  v === false ? 'off' : v === true ? 'on' : typeof v === 'string' && EFFORT.test(v) ? v : undefined;

interface OllamaTagsResponse {
  models: OllamaTag[];
}

interface OllamaMessage {
  role: string;
  content: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  thinking?: string;
  /** Base64 images (no data: prefix), for vision models. */
  images?: string[];
}

interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  stream: boolean;
  options?: Record<string, unknown>;
  tools?: { type: 'function'; function: ToolDefinition }[];
  /** `false`, `true`, or a level word. */
  think?: boolean | string;
}

interface OllamaChatResponse {
  model: string;
  message: OllamaMessage;
  done: boolean;
  done_reason?: string;
  error?: unknown;
  prompt_eval_count?: number;
  eval_count?: number;
}

type OllamaStreamChunk = OllamaChatResponse;

export class OllamaAdapter implements ProviderAdapter {
  readonly id = 'ollama';
  readonly name = 'Ollama';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private readonly thinkingOf = new TurnMemory<string>('ollama');
  /** The context size asked for, per model. It only grows: each change makes Ollama load the model again. */
  private readonly room = new Map<string, number>();
  listError: unknown;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = [];

  constructor(options: OllamaOptions = {}) {
    this.auth = options.auth ?? new NoAuth();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OllamaTagsResponse>(res);
      const models = await Promise.all(
        data.models.map(async (m) => ({
          ...this.toModelInfo(m.name, m.capabilities?.includes('thinking') ? await this.thinking(m.name) : undefined),
          ...(m.remote_host ? { remote: true } : {}),
        }))
      );
      this.modelCache = models;
      this.listError = undefined;
      return models;
    } catch (err) {
      // Offline: fall back to the cache (local-first guarantee).
      this.listError = err;
      return this.modelCache;
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = this.buildBody(request, false);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<OllamaChatResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const { signal, alive, end } = streamSignal(request.signal, this.timeoutMs);
    const body = this.buildBody(request, true);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }
    if (!res.ok) {
      yield { type: 'error', error: await toProviderError(res) };
      return;
    }
    if (res.body === null) {
      yield { type: 'error', error: { code: 'unknown', message: 'Empty stream body', retryable: false } };
      return;
    }

    let content = '';
    let thinking = '';
    let seen: Partial<OllamaStreamChunk> = {};
    let last: Partial<OllamaStreamChunk> | undefined;
    const tool_calls: NonNullable<OllamaMessage['tool_calls']> = [];
    try {
      for await (const chunk of ndjson<OllamaStreamChunk>(res.body)) {
        alive();
        if (chunk.error !== undefined) {
          yield { type: 'error', error: errorInAnswer(chunk.error) };
          return;
        }
        if (chunk.message?.thinking) {
          thinking += chunk.message.thinking;
          yield { type: 'thinkingDelta', text: chunk.message.thinking };
        }
        if (chunk.message?.content) {
          content += chunk.message.content;
          yield { type: 'textDelta', text: chunk.message.content };
        }
        tool_calls.push(...(chunk.message?.tool_calls ?? []));
        seen = { ...seen, ...chunk };
        if (chunk.done) last = seen;
      }
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    } finally {
      end();
    }
    if (last === undefined) {
      yield { type: 'error', error: brokenOff() };
      return;
    }
    const message = { role: 'assistant', content, thinking, tool_calls };
    const response = this.toResponse(request.model, { model: request.model, done: true, ...last, message });
    for (const b of response.content)
      if (b.type === 'toolCall') yield { type: 'toolCallStart', id: b.id, name: b.name };
    yield { type: 'done', response: { ...response, raw: { id: 'stream' } } };
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  private buildBody(request: ChatRequest, stream: boolean): OllamaChatRequest {
    const body: OllamaChatRequest = {
      model: request.model,
      messages: oneResultEach(request.messages).map((m) => this.toOllamaMessage(m, request.model)),
      stream,
    };
    const options: Record<string, unknown> = {};
    if (request.temperature !== undefined) options.temperature = request.temperature;
    if (request.maxTokens !== undefined) options.num_predict = request.maxTokens;
    const room = this.roomFor(request);
    if (room !== undefined) options.num_ctx = room;
    if (Object.keys(options).length > 0) body.options = options;
    if (request.tools && request.tools.length > 0)
      body.tools = request.tools.map((t) => ({ type: 'function', function: t }));
    if (request.effort !== undefined)
      body.think = request.effort === 'off' ? false : request.effort === 'on' ? true : request.effort;
    return body;
  }

  /**
   * Ollama cuts the start of a prompt that is longer than its context, and says nothing: the model then does
   * not know its task. Its default can be only 4096 tokens, so ask for more when the prompt needs it.
   */
  private roomFor(request: ChatRequest): number | undefined {
    if (/[:-]cloud$/.test(request.model)) return undefined; // runs at ollama.com, with its full context
    const images = request.messages.flatMap((m) => m.content).filter((b) => b.type === 'image');
    const letters = JSON.stringify([request.messages, request.tools ?? []]).length;
    const inline = images.reduce((n, b) => n + (b.type === 'image' ? b.url.length : 0), 0);
    // ponytail: about 3 letters per token, 1000 per picture; Ollama itself lowers it to the most the model takes.
    const need = (letters - inline) / 3 + images.length * 1_000 + Math.min(request.maxTokens ?? 2_048, 8_192);
    let room = this.room.get(request.model) ?? 4_096;
    while (room < need) room *= 2;
    if (room === 4_096) return undefined;
    this.room.set(request.model, room);
    return room;
  }

  /** A thinking model's levels, from `/api/show`. An Ollama too old to list them gets off and on. */
  private async thinking(name: string): Promise<Efforts | undefined> {
    const onOff: Efforts = { efforts: ['off', 'on'] };
    try {
      const res = await this.fetch(`${this.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return onOff;
      const { thinking } = await readJson<OllamaShow>(res);
      if (thinking?.values === undefined) return onOff;
      const efforts = thinking.values.flatMap((v) => level(v) ?? []);
      // `[false]` alone: it cannot think.
      if (efforts.length < 2) return undefined;
      const fallback = level(thinking.default);
      return { efforts, ...(fallback !== undefined && efforts.includes(fallback) ? { defaultEffort: fallback } : {}) };
    } catch {
      return onOff;
    }
  }

  private toOllamaMessage(message: ChatMessage, model: UasId): OllamaMessage {
    if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter((b): b is Extract<ContentBlock, { type: 'toolCall' }> => b.type === 'toolCall')
        .map((b) => ({ function: { name: b.name, arguments: b.input } }));
      const out: OllamaMessage = {
        role: 'assistant',
        content: message.content
          .filter((b) => b.type === 'text')
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join(''),
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      const thinking = this.thinkingOf.of(model, message);
      if (thinking !== undefined) out.thinking = thinking;
      return out;
    }
    if (message.role === 'tool') {
      const first = message.content[0];
      return { role: 'tool', content: first?.type === 'toolResult' ? first.content : '' };
    }
    // system / user: the text, plus images for vision models (IN-013).
    const out: OllamaMessage = {
      role: message.role,
      content: message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    };
    const images = message.content.flatMap((b) =>
      b.type === 'image' ? [requireInlineImage(b.url, 'Ollama').data] : []
    );
    if (images.length > 0) out.images = images;
    return out;
  }

  private toResponse(model: UasId, data: OllamaChatResponse): ChatResponse {
    if (data.message === undefined) throw errorInAnswer(data.error ?? data);
    const content: ContentBlock[] = [];
    if (data.message.content) content.push({ type: 'text', text: data.message.content });
    for (const tc of data.message.tool_calls ?? []) {
      content.push({
        type: 'toolCall',
        id: newCallId('ollama'),
        name: tc.function?.name ?? '',
        input: tc.function?.arguments ?? {},
      });
    }
    this.thinkingOf.keep(model, content, data.message.thinking || undefined);
    return {
      model,
      content,
      stopReason:
        data.done_reason === 'length' ? 'maxTokens' : (data.message.tool_calls?.length ?? 0) > 0 ? 'toolCall' : 'end',
      usage: { inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 },
      raw: data,
    };
  }

  private toModelInfo(name: string, efforts?: Efforts): ModelInfo {
    const profile = detectProfile(this.id, name);
    return {
      id: name,
      name,
      capabilities: profile.capabilities,
      ...efforts,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
    };
  }
}
