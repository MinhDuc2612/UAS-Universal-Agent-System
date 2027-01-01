/**
 * UAS — Anthropic provider adapter (IN-002).
 *
 * Implements `ProviderAdapter` over the Anthropic Messages API
 * (`/v1/messages`): chat, streaming (SSE), and tool calling.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key is only ever sent in the
 *   `x-api-key` header — never logged.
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
  readJson,
  inlineImage,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  brokenOff,
  callSignal,
  streamSignal,
  TurnMemory,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile, knownModels } from './capabilities.js';
import { effortsFor, type Efforts } from './effort.js';
import { EFFORT } from './interface.js';
import { safeParse } from './openai.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

const ANTHROPIC_VERSION = '2023-06-01';
/** A cache mark: the prompt up to here is kept 5 minutes, and a hit costs a tenth of the input price. */
const EPHEMERAL = { type: 'ephemeral' } as const;

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** `input_tokens` counts only the part not in the cache: add the cached parts back, so the prompt size stays true. */
function toUsage(u: AnthropicUsage): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} {
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (u.input_tokens ?? 0) + read + write,
    outputTokens: u.output_tokens ?? 0,
    ...(read > 0 ? { cacheReadTokens: read } : {}),
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
  };
}
export const DEFAULT_BASE_URL = 'https://api.anthropic.com';

export interface AnthropicOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to an `x-api-key` API-key auth built from `apiKey`.
   */
  auth?: ProviderAuth;
  /**
   * API key (from config/secrets). Back-compat shorthand for
   * `auth: new ApiKeyAuth(key, 'x-api-key')`. Never logged.
   */
  apiKey?: string;
  /** API base URL. Defaults to `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** A known Anthropic model id (offline capability table). */
export const KNOWN_ANTHROPIC_MODELS: readonly UasId[] = [
  'claude-opus-4-1',
  'claude-sonnet-4-5',
  'claude-3-5-haiku-20241022',
];

interface AnthropicModelsResponse {
  /** `capabilities.effort` is `{ supported, low: { supported }, …, max: { supported } }`. */
  data: Array<{ id: string; display_name?: string; capabilities?: { effort?: Record<string, unknown> } }>;
}

/** A model's effort levels: the live model list when it says them, else the table. */
function claudeEfforts(id: string, live: Record<string, unknown> | undefined): Efforts | undefined {
  const known = effortsFor('anthropic', id);
  if (live === undefined) return known;
  const on = (v: unknown): boolean => typeof v === 'object' && v !== null && 'supported' in v && v.supported === true;
  const efforts = Object.entries(live).flatMap(([level, v]) =>
    level !== 'supported' && EFFORT.test(level) && on(v) ? [level] : []
  );
  if (live['supported'] !== true || efforts.length === 0) return undefined;
  const fallback = known?.defaultEffort ?? 'high';
  return { efforts, ...(efforts.includes(fallback) ? { defaultEffort: fallback } : {}) };
}

interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | AnthropicContentBlock[];
  cache_control?: typeof EPHEMERAL;
  is_error?: boolean;
  source?: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
}

interface AnthropicMessage {
  role: string;
  content: string | AnthropicContentBlock[];
}

interface AnthropicResponse {
  id: string;
  type: string;
  role: string;
  content: AnthropicContentBlock[];
  stop_reason: string | null;
  usage: AnthropicUsage;
}

interface AnthropicStreamEvent {
  type: string;
  index?: number;
  content_block?: AnthropicContentBlock;
  delta?: { type: string; text?: string; partial_json?: string; thinking?: string; signature?: string };
  message?: AnthropicResponse;
  error?: { type: string; message: string };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = 'anthropic';
  readonly name = 'Anthropic';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private readonly thoughtful = new TurnMemory<AnthropicContentBlock[]>('anthropic');
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('anthropic', KNOWN_ANTHROPIC_MODELS);

  constructor(options: AnthropicOptions) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey, 'x-api-key') : new NoAuth());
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
      const res = await this.fetch(`${this.baseUrl}/v1/models`, {
        headers: { 'anthropic-version': ANTHROPIC_VERSION, ...this.auth.headers() },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<AnthropicModelsResponse>(res);
      const models = (data.data ?? []).map((m) =>
        this.toModelInfo(m.id, m.display_name, claudeEfforts(m.id, m.capabilities?.effort))
      );
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  private toModelInfo(id: string, displayName?: string, efforts?: Efforts): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: displayName ?? id,
      capabilities: profile.capabilities,
      pictures: 'no', // the Messages API answers with text only
      ...efforts,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<AnthropicResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const { signal, alive, end } = streamSignal(request.signal, this.timeoutMs);
    const body = { ...this.buildBody(request), stream: true };
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/messages`, {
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

    // Accumulate the response from SSE deltas.
    let stopReason: ChatResponse['stopReason'] | undefined;
    const blocks = new Map<number, AnthropicContentBlock>();
    const json = new Map<number, string>();
    let usage = toUsage({});

    try {
      for await (const frame of sseFrames(res.body)) {
        alive();
        let ev: AnthropicStreamEvent;
        try {
          ev = JSON.parse(frame.data) as AnthropicStreamEvent;
        } catch {
          continue;
        }
        const index = ev.index ?? 0;
        switch (ev.type) {
          case 'content_block_start': {
            const block = ev.content_block;
            if (block === undefined) break;
            blocks.set(index, { ...block });
            if (block.type === 'tool_use') yield { type: 'toolCallStart', id: block.id ?? '', name: block.name ?? '' };
            break;
          }
          case 'content_block_delta': {
            const delta = ev.delta;
            const block = blocks.get(index) ?? { type: 'text' };
            blocks.set(index, block);
            if (delta?.type === 'text_delta' && delta.text) {
              block.text = (block.text ?? '') + delta.text;
              yield { type: 'textDelta', text: delta.text };
            } else if (delta?.type === 'thinking_delta' && delta.thinking) {
              block.thinking = (block.thinking ?? '') + delta.thinking;
              yield { type: 'thinkingDelta', text: delta.thinking };
            } else if (delta?.type === 'signature_delta' && delta.signature) {
              block.signature = delta.signature;
            } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
              json.set(index, (json.get(index) ?? '') + delta.partial_json);
              yield { type: 'toolCallDelta', id: block.id ?? '', inputJsonDelta: delta.partial_json };
            }
            break;
          }
          case 'message_delta': {
            const delta = ev.delta as { stop_reason?: string | null } | undefined;
            if (delta?.stop_reason) stopReason = mapStopReason(delta.stop_reason);
            const u = ev.message?.usage ?? (ev as { usage?: { output_tokens?: number } }).usage;
            if (u?.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
            break;
          }
          case 'message_start': {
            const u = ev.message?.usage;
            if (u) usage = toUsage(u);
            break;
          }
          case 'error': {
            yield {
              type: 'error',
              error: { code: 'server', message: ev.error?.message ?? 'stream error', retryable: true },
            };
            return;
          }
          case 'message_stop':
            stopReason ??= 'end';
            break;
          default:
            break;
        }
      }
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    } finally {
      end();
    }
    if (stopReason === undefined) {
      yield { type: 'error', error: brokenOff() };
      return;
    }

    const sent = [...blocks].map(([index, b]) =>
      b.type === 'tool_use' ? { ...b, input: safeParse(json.get(index) ?? '') } : b
    );
    yield {
      type: 'done',
      response: {
        model: request.model,
        content: this.contentOf(request.model, sent),
        stopReason,
        usage,
        raw: { id: 'stream' },
      },
    };
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...this.auth.headers(),
      'anthropic-version': ANTHROPIC_VERSION,
    };
  }

  private buildBody(request: ChatRequest): Record<string, unknown> {
    // Anthropic takes the system prompt as a top-level field, not a message.
    const systemMessages = request.messages.filter((m) => m.role === 'system');
    const messages = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => this.toAnthropicMessage(m, request.model))
      // Claude refuses an empty message, and one empty answer would then block the whole chat.
      .filter((m) => m.content.length > 0);
    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: request.maxTokens ?? maxOutput(request.model),
    };
    const systemText = systemMessages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (systemText.length > 0) body.system = systemText;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.stopSequences && request.stopSequences.length > 0) body.stop_sequences = request.stopSequences;
    // Effort is GA and sits in `output_config`; thinking stays as the model's default.
    if (request.effort !== undefined) body.output_config = { effort: request.effort };
    if (request.tools && request.tools.length > 0) {
      // The tool list is the same on every call: one mark on its end caches all of it.
      body.tools = request.tools.map((t, i, all) =>
        i === all.length - 1 ? { ...toAnthropicTool(t), cache_control: EPHEMERAL } : toAnthropicTool(t)
      );
    }
    // After a tool result the turn goes on, and the next call sends all of this again: cache it.
    // Not after a user message: that call can be the only one, and a cache write costs 1.25 times.
    const last = messages.at(-1);
    if (request.messages.at(-1)?.role === 'tool' && last !== undefined && Array.isArray(last.content)) {
      const end = last.content.at(-1);
      if (end !== undefined) last.content = [...last.content.slice(0, -1), { ...end, cache_control: EPHEMERAL }];
    }
    return body;
  }

  private toAnthropicMessage(message: ChatMessage, model: UasId): AnthropicMessage {
    if (message.role === 'tool') {
      const blocks: AnthropicContentBlock[] = message.content.map((b) =>
        b.type === 'toolResult'
          ? {
              type: 'tool_result',
              tool_use_id: b.toolCallId,
              content: b.content,
              ...(b.isError ? { is_error: true } : {}),
            }
          : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
      );
      return { role: 'user', content: blocks };
    }
    if (message.role === 'assistant') {
      // With thinking, Claude wants the whole turn back as it was.
      const blocks: AnthropicContentBlock[] =
        this.thoughtful.of(model, message) ??
        message.content
          .filter((b) => b.type !== 'text' || b.text.trim() !== '')
          .map((b) =>
            b.type === 'toolCall'
              ? { type: 'tool_use', id: b.id, name: b.name, input: b.input }
              : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
          );
      return { role: 'assistant', content: blocks };
    }
    // user
    const blocks: AnthropicContentBlock[] = message.content.map((b) => {
      if (b.type !== 'image') return { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) };
      // A local image is sent as data (Anthropic takes no data: URL); a web image as its URL.
      const img = inlineImage(b.url);
      return {
        type: 'image',
        source: img ? { type: 'base64', media_type: img.mimeType, data: img.data } : { type: 'url', url: b.url },
      };
    });
    return { role: 'user', content: blocks };
  }

  /** What UAS shows of an answer. Its thinking is kept aside, to send it back. */
  private contentOf(model: UasId, sent: readonly AnthropicContentBlock[]): ContentBlock[] {
    const content = sent.flatMap((b): ContentBlock[] => {
      if (b.type === 'tool_use')
        return [
          { type: 'toolCall', id: b.id ?? '', name: b.name ?? '', input: (b.input ?? {}) as Record<string, unknown> },
        ];
      return b.type === 'text' && b.text ? [{ type: 'text', text: b.text }] : [];
    });
    const thought = sent.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
    const whole = sent.filter((b) => b.type !== 'text' || (b.text ?? '').trim() !== '');
    this.thoughtful.keep(model, content, thought ? whole : undefined);
    return content;
  }

  private toResponse(model: UasId, data: AnthropicResponse): ChatResponse {
    return {
      model,
      content: this.contentOf(model, data.content),
      stopReason: mapStopReason(data.stop_reason),
      usage: toUsage(data.usage),
      raw: data,
    };
  }
}

/** The API wants a limit. Too low cuts long files; higher than the model takes is refused (only the old ones take less). */
function maxOutput(model: UasId): number {
  if (/claude-3-5/.test(model)) return 8_192;
  return /claude-(3-(?!7)|2|instant)/.test(model) ? 4_096 : 32_000;
}

function toAnthropicTool(tool: ToolDefinition): AnthropicTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters as unknown as Record<string, unknown>,
  };
}

function mapStopReason(reason: string | null): ChatResponse['stopReason'] {
  switch (reason) {
    case 'tool_use':
      return 'toolCall';
    case 'max_tokens':
      return 'maxTokens';
    case 'refusal':
      return 'refusal';
    case 'end_turn':
    case 'stop_sequence':
    case null:
      return 'end';
    default:
      return 'end';
  }
}
