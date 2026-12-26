/**
 * UAS — OpenAI Responses API adapter for the ChatGPT plan ("Sign in with ChatGPT").
 *
 * `POST /v1/responses` with the plan's access token. Plan rules (developers.openai.com/siwc,
 * read 2026-12-18): always `store: false` and `stream: true`; never `temperature`, `top_p`,
 * `max_output_tokens`, `user` or `previous_response_id`; the system prompt goes in `instructions`.
 * `chat()` collects the stream.
 */
import type { ProviderAuth } from './auth.js';
import { detectProfile } from './capabilities.js';
import {
  callSignal,
  DEFAULT_TIMEOUT_MS,
  defaultFetch,
  readJson,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
} from './http.js';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  UasId,
} from './interface.js';
import { EFFORT } from './interface.js';
import { apiRoot, DEFAULT_BASE_URL, safeParse } from './openai.js';

export interface OpenAIResponsesOptions {
  readonly auth: ProviderAuth;
  /** Default `https://api.openai.com`. */
  readonly baseUrl?: string;
  readonly fetch?: FetchFn;
  readonly timeoutMs?: number;
}

type InputItem = Record<string, unknown>;

interface ResponsesEvent {
  type: string;
  delta?: string;
  item_id?: string;
  arguments?: string;
  code?: string;
  message?: string;
  item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string };
  response?: {
    id?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      output_tokens_details?: { reasoning_tokens?: number };
    };
    incomplete_details?: { reason?: string };
    error?: { code?: string; message?: string };
  };
}

/** Plan errors with their own message (codes from OpenAI's errors page). */
const PLAN_ERRORS: Readonly<Record<string, Omit<ProviderError, 'raw'>>> = {
  subscription_sharing_usage_limit_exceeded: {
    code: 'rateLimit',
    retryable: false,
    usageUrl: 'https://chatgpt.com/settings/usage',
    message: 'ChatGPT plan limit reached. See https://chatgpt.com/settings/usage',
  },
  subscription_sharing_usage_unavailable: {
    code: 'server',
    retryable: true,
    message: 'ChatGPT usage check failed. Try again later.',
  },
  subscription_sharing_user_not_eligible: {
    code: 'auth',
    retryable: false,
    message: 'This ChatGPT account cannot use its plan in other apps.',
  },
};

/** ` (a, b)` from the parts that are set, or ''. */
function details(parts: readonly (string | null | undefined)[]): string {
  const list = parts.filter((p): p is string => typeof p === 'string' && p !== '');
  return list.length > 0 ? ` (${list.join(', ')})` : '';
}

async function httpError(res: Response): Promise<ProviderError> {
  const generic = await toProviderError(res.clone());
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: unknown } };
  const code = typeof body.error?.code === 'string' ? body.error.code : '';
  const requestId = res.headers.get('x-request-id');
  const known = PLAN_ERRORS[code];
  return known !== undefined
    ? { ...known, message: `${known.message}${details([`HTTP ${res.status}`, code, requestId])}` }
    : { ...generic, message: `${generic.message}${details([code, requestId])}` };
}

function eventError(error: { code?: string; message?: string } | undefined): ProviderError {
  const code = error?.code ?? '';
  const known = PLAN_ERRORS[code];
  if (known !== undefined) return { ...known, message: `${known.message}${details([code])}` };
  return { code: 'server', retryable: false, message: `${error?.message ?? 'The response failed'}${details([code])}` };
}

/** UAS messages → Responses `instructions` (system text) + `input` items. */
export function toResponsesInput(messages: readonly ChatMessage[]): { instructions?: string; input: InputItem[] } {
  const system: string[] = [];
  const input: InputItem[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      for (const b of message.content) if (b.type === 'text') system.push(b.text);
    } else if (message.role === 'tool') {
      for (const b of message.content) {
        if (b.type === 'toolResult')
          input.push({ type: 'function_call_output', call_id: b.toolCallId, output: b.content });
      }
    } else if (message.role === 'assistant') {
      const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      if (text !== '') input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      for (const b of message.content) {
        if (b.type === 'toolCall') {
          input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
        }
      }
    } else {
      input.push({
        type: 'message',
        role: 'user',
        content: message.content.map((b) =>
          b.type === 'image'
            ? { type: 'input_image', image_url: b.url }
            : { type: 'input_text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
        ),
      });
    }
  }
  return { ...(system.length > 0 ? { instructions: system.join('\n\n') } : {}), input };
}

export class OpenAIResponsesAdapter implements ProviderAdapter {
  readonly id = 'openai-responses';
  readonly name = 'OpenAI Responses';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private models: readonly ModelInfo[] = [];

  constructor(options: OpenAIResponsesOptions) {
    this.auth = options.auth;
    this.baseUrl = apiRoot(options.baseUrl ?? DEFAULT_BASE_URL);
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  listError: unknown;

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, {
        headers: this.auth.headers(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      type Listed = {
        id?: string;
        slug?: string;
        display_name?: string;
        visibility?: string;
        context_window?: number;
        supported_reasoning_levels?: Array<{ effort?: unknown }>;
        default_reasoning_level?: unknown;
      };
      // The ChatGPT plan answers `{ models: [{ slug }] }`; the API shape is `{ data: [{ id }] }`.
      const data = await readJson<{ data?: Listed[]; models?: Listed[] }>(res);
      this.models = (data.data ?? data.models ?? []).flatMap((m) => {
        const id = m.id ?? m.slug;
        if (id === undefined || (m.visibility !== undefined && m.visibility !== 'list')) return [];
        const profile = detectProfile('openai', id);
        const maxContextTokens = profile.maxContextTokens ?? m.context_window;
        const efforts = (m.supported_reasoning_levels ?? []).flatMap((l) =>
          typeof l.effort === 'string' && EFFORT.test(l.effort) ? [l.effort] : []
        );
        const fallback = m.default_reasoning_level;
        return [
          {
            id,
            name: m.display_name ?? id,
            capabilities: profile.capabilities,
            // Asked 2026-12-25: "The tool 'image_generation' is not supported" with a ChatGPT plan.
            pictures: 'no' as const,
            ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
            ...(efforts.length > 0 ? { efforts } : {}),
            ...(typeof fallback === 'string' && efforts.includes(fallback) ? { defaultEffort: fallback } : {}),
          },
        ];
      });
      this.listError = undefined;
    } catch (err) {
      // Not signed in or offline: keep the last list.
      this.listError = err;
    }
    return this.models;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    for await (const event of this.chatStream(request)) {
      if (event.type === 'done') return event.response;
      if (event.type === 'error') throw event.error;
    }
    throw toProviderErrorFromUnknown(new Error('The ChatGPT stream gave no result'));
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...this.auth.headers() },
        body: JSON.stringify(this.body(request)),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }
    if (!res.ok) {
      yield { type: 'error', error: await httpError(res) };
      return;
    }
    if (res.body === null) {
      yield { type: 'error', error: { code: 'unknown', message: 'Empty stream body', retryable: false } };
      return;
    }

    let text = '';
    const calls = new Map<string, { id: UasId; name: string; json: string }>(); // by output item id
    try {
      for await (const frame of sseFrames(res.body)) {
        let event: ResponsesEvent;
        try {
          event = JSON.parse(frame.data) as ResponsesEvent;
        } catch {
          continue;
        }
        switch (event.type) {
          case 'response.output_text.delta':
            if (event.delta) {
              text += event.delta;
              yield { type: 'textDelta', text: event.delta };
            }
            break;
          case 'response.output_item.added':
            if (event.item?.type === 'function_call') {
              const call = { id: event.item.call_id ?? '', name: event.item.name ?? '', json: '' };
              calls.set(event.item.id ?? call.id, call);
              yield { type: 'toolCallStart', id: call.id, name: call.name };
            }
            break;
          case 'response.function_call_arguments.delta': {
            const call = calls.get(event.item_id ?? '');
            if (call !== undefined && event.delta) {
              call.json += event.delta;
              yield { type: 'toolCallDelta', id: call.id, inputJsonDelta: event.delta };
            }
            break;
          }
          case 'response.function_call_arguments.done': {
            const call = calls.get(event.item_id ?? '');
            if (call !== undefined && typeof event.arguments === 'string') call.json = event.arguments;
            break;
          }
          case 'response.output_item.done': {
            const call = calls.get(event.item?.id ?? '');
            if (call !== undefined && typeof event.item?.arguments === 'string') call.json = event.item.arguments;
            break;
          }
          case 'response.completed':
          case 'response.incomplete': {
            const content: ContentBlock[] = [];
            if (text !== '') content.push({ type: 'text', text });
            for (const call of calls.values()) {
              content.push({ type: 'toolCall', id: call.id, name: call.name, input: safeParse(call.json) });
            }
            const reason = event.response?.incomplete_details?.reason;
            const stopReason: ChatResponse['stopReason'] =
              event.type === 'response.incomplete'
                ? reason === 'content_filter'
                  ? 'refusal'
                  : 'maxTokens'
                : calls.size > 0
                  ? 'toolCall'
                  : 'end';
            const thought = event.response?.usage?.output_tokens_details?.reasoning_tokens;
            const usage = {
              inputTokens: event.response?.usage?.input_tokens ?? 0,
              outputTokens: event.response?.usage?.output_tokens ?? 0,
              ...(typeof thought === 'number' ? { reasoningTokens: thought } : {}),
            };
            yield {
              type: 'done',
              response: {
                model: request.model,
                content,
                stopReason,
                usage,
                raw: { id: event.response?.id ?? 'stream' },
              },
            };
            return;
          }
          case 'response.failed':
            yield { type: 'error', error: eventError(event.response?.error) };
            return;
          case 'error':
            yield {
              type: 'error',
              error: eventError({
                ...(event.code !== undefined ? { code: event.code } : {}),
                ...(event.message !== undefined ? { message: event.message } : {}),
              }),
            };
            return;
        }
      }
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }
    yield {
      type: 'error',
      error: { code: 'network', message: 'The ChatGPT stream ended before the response was complete', retryable: true },
    };
  }

  private body(request: ChatRequest): Record<string, unknown> {
    const { instructions, input } = toResponsesInput(request.messages);
    return {
      model: request.model,
      ...(instructions !== undefined ? { instructions } : {}),
      input,
      ...(request.tools !== undefined && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              type: 'function',
              name: t.name,
              description: t.description,
              parameters: t.parameters,
              strict: false,
            })),
          }
        : {}),
      ...(request.effort !== undefined ? { reasoning: { effort: request.effort } } : {}),
      store: false,
      stream: true,
    };
  }
}
