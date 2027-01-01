/**
 * UAS — Google Gemini provider adapter (IN-004).
 *
 * Implements `ProviderAdapter` over the Gemini REST API
 * (`/v1beta/models/:model:generateContent` + `:streamGenerateContent?alt=sse`):
 * chat, streaming (SSE), and tool calling.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key is only ever sent in the
 *   `x-goog-api-key` header — never logged.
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
  StreamEvent,
  UasId,
} from './interface.js';
import {
  defaultFetch,
  pictureJob,
  readJson,
  requireInlineImage,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  brokenOff,
  callSignal,
  errorInAnswer,
  newCallId,
  streamSignal,
  TurnMemory,
  cacheUsage,
  DEFAULT_TIMEOUT_MS,
  withoutPicture,
} from './http.js';
import { detectProfile, knownModels } from './capabilities.js';
import { effortsFor } from './effort.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';

export interface GeminiOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to an `x-goog-api-key` API-key auth built from `apiKey`.
   */
  auth?: ProviderAuth;
  /**
   * API key (from config/secrets). Back-compat shorthand for
   * `auth: new ApiKeyAuth(key, 'x-goog-api-key')`. Never logged.
   */
  apiKey?: string;
  /** API base URL. Defaults to `https://generativelanguage.googleapis.com`. */
  baseUrl?: string;
  modelsPath?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** A known Gemini model id (offline capability table). */
export const KNOWN_GEMINI_MODELS: readonly UasId[] = ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'];

interface GeminiModelsResponse {
  models?: Array<{ name: string }>;
  nextPageToken?: string;
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  /** True: a sketch of a thinking model, not its answer. */
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?:
    { name: string; response?: Record<string, unknown> } | { name: string; response?: Record<string, unknown> }[];
}

interface GeminiTool {
  functionDeclarations: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
}

interface GeminiRequest {
  contents: Array<{ role: string; parts: GeminiPart[] }>;
  systemInstruction?: { parts: GeminiPart[] };
  tools?: GeminiTool[];
  generationConfig?: Record<string, unknown>;
}

interface GeminiCandidate {
  content?: { role?: string; parts?: GeminiPart[] };
  finishReason?: string;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    /** Part of `promptTokenCount`. */
    cachedContentTokenCount?: number;
  };
  error?: unknown;
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = 'gemini';
  readonly name = 'Google Gemini';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly modelsPath: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  /** Gemini 3 refuses its own tool calls without the signature it gave them. A saved chat has null for "none". */
  private readonly signatures = new TurnMemory<(string | null | undefined)[]>('gemini');
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('gemini', KNOWN_GEMINI_MODELS);

  constructor(options: GeminiOptions = {}) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey, 'x-goog-api-key') : new NoAuth());
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.modelsPath = options.modelsPath ?? '/v1beta/models';
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const ids: string[] = [];
      let pageToken: string | undefined;
      // The Gemini model list is paginated; follow nextPageToken (capped).
      for (let page = 0; page < 10; page += 1) {
        const query = pageToken !== undefined ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
        const res = await this.fetch(`${this.baseUrl}${this.modelsPath}${query}`, {
          headers: { ...this.auth.headers() },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await readJson<GeminiModelsResponse>(res);
        for (const m of data.models ?? []) ids.push(m.name.replace(/^models\//, ''));
        pageToken = data.nextPageToken;
        if (pageToken === undefined) break;
      }
      const models = ids.map((id) => this.toModelInfo(id));
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  private toModelInfo(id: string): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: id,
      capabilities: profile.capabilities,
      ...effortsFor('gemini', id),
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = request.picture !== undefined ? this.pictureBody(request, request.picture) : this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}${this.modelsPath}/${request.model}:generateContent`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) {
      const error = await toProviderError(res);
      if (request.picture === undefined) throw error;
      return withoutPicture(request.model, res.status, error);
    }
    const data = await readJson<GeminiResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const { signal, alive, end } = streamSignal(request.signal, this.timeoutMs);
    const body = this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}${this.modelsPath}/${request.model}:streamGenerateContent?alt=sse`, {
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

    const parts: GeminiPart[] = [];
    let last: GeminiResponse = {};
    let finishReason: string | undefined;
    try {
      for await (const frame of sseFrames(res.body)) {
        alive();
        let data: GeminiResponse;
        try {
          data = JSON.parse(frame.data) as GeminiResponse;
        } catch {
          continue;
        }
        if (data.error !== undefined) {
          yield { type: 'error', error: errorInAnswer(data.error) };
          return;
        }
        const candidate = data.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          parts.push(part);
          if (part.text) yield { type: part.thought === true ? 'thinkingDelta' : 'textDelta', text: part.text };
        }
        finishReason = candidate?.finishReason ?? data.promptFeedback?.blockReason ?? finishReason;
        last = { ...last, ...data };
      }
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    } finally {
      end();
    }
    if (finishReason === undefined) {
      yield { type: 'error', error: brokenOff() };
      return;
    }
    const whole = { ...last, candidates: [{ ...last.candidates?.[0], content: { parts } }] };
    if (last.promptFeedback?.blockReason === undefined) whole.candidates[0]!.finishReason = finishReason;
    const response = this.toResponse(request.model, whole);
    for (const b of response.content)
      if (b.type === 'toolCall') yield { type: 'toolCallStart', id: b.id, name: b.name };
    yield { type: 'done', response: { ...response, raw: { id: 'stream' } } };
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  /** Picture models refuse a system message, so it stays out. */
  private pictureBody(request: ChatRequest, shape: PictureShape): GeminiRequest {
    const aspectRatio = { square: '1:1', wide: '16:9', tall: '9:16' }[shape];
    return {
      contents: request.messages.slice(-1).map((m) => this.toGeminiMessage(m, request)),
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        ...(pictureJob(request).source === undefined ? { imageConfig: { aspectRatio } } : {}),
      },
    };
  }

  private buildBody(request: ChatRequest): GeminiRequest {
    const systemMessages = request.messages.filter((m) => m.role === 'system');
    const body: GeminiRequest = {
      contents: request.messages
        .filter((m) => m.role !== 'system')
        .map((m) => this.toGeminiMessage(m, request))
        // Gemini refuses an empty message, and one empty answer would then block the whole chat.
        .filter((m) => m.parts.length > 0),
    };
    const systemText = systemMessages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (systemText.length > 0) body.systemInstruction = { parts: [{ text: systemText }] };
    const generationConfig: Record<string, unknown> = {};
    if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    // Gemini 3 and later take a level. 2.5 takes a budget: 0 is off, -1 lets the model choose.
    if (request.effort !== undefined)
      generationConfig.thinkingConfig =
        request.effort === 'off' || request.effort === 'on'
          ? { thinkingBudget: request.effort === 'on' ? -1 : 0 }
          : { thinkingLevel: request.effort };
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
    if (request.tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as unknown as Record<string, unknown>,
          })),
        },
      ];
    }
    return body;
  }

  private toGeminiMessage(message: ChatMessage, request: ChatRequest): { role: string; parts: GeminiPart[] } {
    if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      const signatures = this.signatures.of(request.model, message);
      let calls = 0;
      for (const b of message.content) {
        if (b.type === 'toolCall') {
          // A call of another model has no signature. Google's docs give this word for it; Gemini 3 wants one on the first call.
          const none =
            calls === 0 && /gemini-[3-9]/.test(request.model) ? 'skip_thought_signature_validator' : undefined;
          const thoughtSignature = signatures !== undefined ? (signatures[calls] ?? undefined) : none;
          calls += 1;
          parts.push({
            functionCall: { name: b.name, args: b.input },
            ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
          });
        } else if (b.type === 'text' && b.text !== '') parts.push({ text: b.text });
      }
      return { role: 'model', parts };
    }
    if (message.role === 'tool') {
      const nameOf = (id: UasId): string => {
        for (const m of request.messages)
          for (const b of m.content) if (b.type === 'toolCall' && b.id === id) return b.name;
        return id;
      };
      const parts: GeminiPart[] = message.content.map((b) =>
        b.type === 'toolResult'
          ? { functionResponse: { name: nameOf(b.toolCallId), response: { content: b.content } } }
          : { text: b.type === 'text' ? b.text : JSON.stringify(b) }
      );
      return { role: 'user', parts };
    }
    // system / user
    const parts: GeminiPart[] = message.content.map((b) =>
      b.type === 'text'
        ? { text: b.text }
        : b.type === 'image'
          ? { inlineData: requireInlineImage(b.url, 'Gemini') }
          : { text: JSON.stringify(b) }
    );
    return { role: 'user', parts };
  }

  private toResponse(model: UasId, data: GeminiResponse): ChatResponse {
    const candidate = data.candidates?.[0];
    const content: ContentBlock[] = [];
    const signatures: (string | undefined)[] = [];
    for (const part of candidate?.content?.parts ?? []) {
      if (part.text && part.thought !== true) {
        const before = content.at(-1);
        if (before?.type === 'text') content[content.length - 1] = { type: 'text', text: before.text + part.text };
        else content.push({ type: 'text', text: part.text });
      }
      content.push(...pictureIn(part));
      const fc = part.functionCall;
      if (fc) {
        content.push({ type: 'toolCall', id: newCallId('gemini'), name: fc.name, input: fc.args ?? {} });
        signatures.push(part.thoughtSignature);
      }
    }
    this.signatures.keep(model, content, signatures.some((s) => s !== undefined) ? signatures : undefined);
    const blocked = data.promptFeedback?.blockReason !== undefined;
    const stop = mapFinishReason(candidate?.finishReason ?? (blocked ? 'SAFETY' : null));
    const usage = data.usageMetadata;
    const thought = usage?.thoughtsTokenCount;
    return {
      model,
      content,
      // Gemini says `STOP` for a tool call too.
      stopReason: stop === 'end' && content.some((b) => b.type === 'toolCall') ? 'toolCall' : stop,
      usage: {
        inputTokens: usage?.promptTokenCount ?? 0,
        ...cacheUsage({ cached_tokens: usage?.cachedContentTokenCount }),
        // Thinking is billed as output, and Gemini counts it apart.
        outputTokens: (usage?.candidatesTokenCount ?? 0) + (thought ?? 0),
        ...(thought !== undefined ? { reasoningTokens: thought } : {}),
      },
      raw: data,
    };
  }
}

function pictureIn({ inlineData, thought }: GeminiPart): ContentBlock[] {
  if (thought === true || inlineData?.mimeType.startsWith('image/') !== true) return [];
  const { mimeType, data } = inlineData;
  return [{ type: 'image', url: `data:${mimeType};base64,${data}`, mimeType }];
}

function mapFinishReason(reason: string | null | undefined): ChatResponse['stopReason'] {
  switch (reason) {
    case 'MAX_TOKENS':
      return 'maxTokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
    case 'IMAGE_RECITATION':
      return 'refusal';
    case 'MALFORMED_FUNCTION_CALL':
    case 'UNEXPECTED_TOOL_CALL':
      return 'error';
    case 'STOP':
    case null:
    case undefined:
      return 'end';
    default:
      return 'end';
  }
}
