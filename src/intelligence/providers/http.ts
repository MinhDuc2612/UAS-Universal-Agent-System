/**
 * UAS — Shared HTTP helpers for provider adapters (M3).
 *
 * Minimal, dependency-free helpers over the platform `fetch` global:
 * JSON response reading, SSE frame parsing (Anthropic/OpenAI), NDJSON line
 * parsing (Ollama), and HTTP-status → `ProviderError` mapping.
 *
 * Adapters accept an injectable `FetchFn` so the test suite runs fully
 * offline (mocked `Response` objects, no live keys, no network).
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessage, ChatRequest, ChatResponse, ContentBlock, ModelInfo, ProviderError } from './interface.js';

/** Minimal fetch init the adapters need (a subset of `RequestInit`). */
export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Injectable fetch. Tests pass a mock; production uses the global `fetch`. */
export type FetchFn = (url: string, init?: FetchInit) => Promise<Response>;

/** Default time limit for one model call. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;

let patient: object | undefined;

/**
 * Node's `fetch` gives up ("fetch failed") when a server sends nothing for 5 minutes, before the
 * time limit above. A slow model that answers in one piece needs longer, so model calls get their
 * own connection pool. Node does not export the pool class; its global pool has it.
 */
function patientPool(): object | undefined {
  if (patient !== undefined) return patient;
  void globalThis.Response; // Node makes the global pool when a fetch class is first used.
  const pool = (globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')] as object | undefined;
  // Another pool (a proxy, a test mock) was set on purpose: leave it.
  if (pool?.constructor.name !== 'Agent') return undefined;
  const Pool = pool.constructor as new (options: object) => object;
  patient = new Pool({ headersTimeout: DEFAULT_TIMEOUT_MS, bodyTimeout: DEFAULT_TIMEOUT_MS });
  return patient;
}

/** Default fetch backed by the platform global. */
export const defaultFetch: FetchFn = (url, init) => {
  const dispatcher = patientPool();
  return fetch(url, { ...init, ...(dispatcher !== undefined ? { dispatcher } : {}) } as RequestInit);
};

/**
 * Signal for one model call: the caller's cancel signal plus a time limit, so
 * a stuck server cannot hang the agent and a cancel stops the call at once.
 */
export function callSignal(cancel: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const limit = AbortSignal.timeout(timeoutMs);
  return cancel === undefined ? limit : AbortSignal.any([cancel, limit]);
}

/**
 * The same for a stream, but the limit is the wait for the next piece: a slow model that still writes is
 * not stuck. Call `alive` for each piece.
 */
export function streamSignal(
  cancel: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; alive: () => void; end: () => void } {
  const idle = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const end = (): void => clearTimeout(timer);
  const alive = (): void => {
    end();
    timer = setTimeout(
      () => idle.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      timeoutMs
    );
    timer.unref();
  };
  alive();
  return { signal: cancel === undefined ? idle.signal : AbortSignal.any([cancel, idle.signal]), alive, end };
}

/** An id for a tool call when the server gives none. New each time: a chat can hold many calls. */
export const newCallId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

/** A stream that stopped before the server said that the answer is complete. */
export const brokenOff = (): ProviderError => ({
  code: 'network',
  message: 'The answer broke off before it was complete',
  retryable: true,
  brokeOff: true,
});

/** Most turns whose extra data is kept. */
const TURNS_KEPT = 500;

/** The hidden data of an answer, by its content, until the agent loop saves it with the message. */
const hiddenData = new WeakMap<readonly ContentBlock[], NonNullable<ChatMessage['hidden']>>();
export const hiddenOf = (content: readonly ContentBlock[]): ChatMessage['hidden'] => hiddenData.get(content);

/**
 * What a provider wants back with an assistant turn but UAS does not show: thinking, signatures. It comes from the
 * saved message (`hidden`). For a caller that keeps only the content, a turn is known by its first tool-call id,
 * else by its text. Only the same model gets it back.
 */
export class TurnMemory<T> {
  private readonly turns = new Map<string, T>();

  /** `kind`: the API that this data belongs to. Two APIs can have a model of the same name. */
  constructor(private readonly kind: string) {}

  private key(model: string, blocks: readonly ContentBlock[]): string | undefined {
    const call = blocks.find((b) => b.type === 'toolCall');
    if (call?.type === 'toolCall') return `${model} tool:${call.id}`;
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    return text === '' ? undefined : `${model} text:${text}`;
  }

  keep(model: string, blocks: readonly ContentBlock[], extra: T | undefined): void {
    const key = this.key(model, blocks);
    if (key === undefined) return;
    this.turns.delete(key);
    if (extra === undefined) return;
    hiddenData.set(blocks, { kind: this.kind, model, data: extra });
    this.turns.set(key, extra);
    if (this.turns.size > TURNS_KEPT) this.turns.delete(this.turns.keys().next().value!);
  }

  of(model: string, { content, hidden }: ChatMessage): T | undefined {
    if (hidden?.kind === this.kind && hidden.model === model) return hidden.data as T;
    const key = this.key(model, content);
    return key === undefined ? undefined : this.turns.get(key);
  }
}

/** The cached part of the prompt, as OpenAI and the servers like it say it. It is part of the prompt tokens. */
export interface CacheDetails {
  readonly cached_tokens?: unknown;
  readonly cache_write_tokens?: unknown;
}
export function cacheUsage(details: CacheDetails | null | undefined): {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} {
  const read = Number(details?.cached_tokens ?? 0);
  const write = Number(details?.cache_write_tokens ?? 0);
  return { ...(read > 0 ? { cacheReadTokens: read } : {}), ...(write > 0 ? { cacheWriteTokens: write } : {}) };
}

/** A `data:<type>;base64,<data>` image URL split into its parts; undefined for a web URL. */
export function inlineImage(url: string): { mimeType: string; data: string } | undefined {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return m ? { mimeType: m[1]!, data: m[2]! } : undefined;
}

/** For a provider that takes only inline images (IN-013). */
export function requireInlineImage(url: string, provider: string): { mimeType: string; data: string } {
  const img = inlineImage(url);
  if (img === undefined) throw new Error(`${provider} takes only inline images (a local file), not a web URL`);
  return img;
}

/** Parse a JSON response body. An empty or cut-off body is a server error, so the router asks once more. */
export async function readJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    const error: ProviderError = {
      code: 'server',
      message: `The provider sent a broken answer (${err.message})`,
      retryable: true,
    };
    throw error;
  }
}

/** One tool message per result, for APIs that take one each: with several in one, all but the first got lost. */
export function oneResultEach(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.flatMap((m) =>
    m.role === 'tool' && m.content.length > 1 ? m.content.map((block) => ({ ...m, content: [block] })) : [m]
  );
}

/** A parsed Server-Sent-Events frame. */
export interface SseFrame {
  event?: string;
  data: string;
}

/**
 * Parse an SSE stream into `{ event, data }` frames. Handles `\r\n` line
 * endings and multi-line `data:` fields (joined with `\n` per the SSE spec).
 */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Not `replace` on each piece: a `\r\n` can be split between two pieces.
      let sep: RegExpExecArray | null;
      while ((sep = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const rawFrame = buffer.slice(0, sep.index);
        buffer = buffer.slice(sep.index + sep[0].length);
        const frame = parseSseFrame(rawFrame);
        if (frame) yield frame;
      }
    }
    const trailing = parseSseFrame(buffer);
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

function parseSseFrame(raw: string): SseFrame | undefined {
  let event: string | undefined;
  const dataParts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataParts.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataParts.length === 0 && event === undefined) return undefined;
  return { ...(event !== undefined ? { event } : {}), data: dataParts.join('\n') };
}

/** Parse an NDJSON stream (one JSON value per line) into parsed values. */
export async function* ndjson<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) yield JSON.parse(line) as T;
      }
    }
    const last = buffer.trim();
    if (last.length > 0) yield JSON.parse(last) as T;
  } finally {
    reader.releaseLock();
  }
}

/** Map an HTTP status code to a structured `ProviderError` code. */
function statusToCode(status: number): ProviderError['code'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'modelNotFound';
  if (status === 408) return 'network';
  if (status === 429 || status === 402) return 'rateLimit'; // 402: no credit left
  if (status >= 500) return 'server';
  if (status >= 400) return 'invalidRequest';
  return 'unknown';
}

/** Build a structured `ProviderError` from a non-OK response (reads the body). */
export async function toProviderError(res: Response): Promise<ProviderError> {
  const code = statusToCode(res.status);
  let message = `HTTP ${res.status}`;
  let raw: unknown;
  try {
    raw = await res.json();
    // Ollama sends the reason as plain text in `error`.
    const err = raw as { error?: { message?: string } | string; message?: string };
    message = (typeof err?.error === 'string' ? err.error : err?.error?.message) ?? err?.message ?? message;
  } catch {
    // Non-JSON body: keep the status-based message.
  }
  return { code, message, retryable: canRetry(code, res.status), raw };
}

const canRetry = (code: ProviderError['code'], status: number): boolean =>
  (code === 'rateLimit' && status !== 402) || code === 'server' || code === 'network';

/** An `error` inside an answer that began as HTTP 200. Its `code` is often an HTTP status. */
export function errorInAnswer(error: unknown): ProviderError {
  const { code: status, message } = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
  };
  const code = typeof status === 'number' && status >= 400 ? statusToCode(status) : 'server';
  const text = typeof error === 'string' ? error : typeof message === 'string' ? message : JSON.stringify(error);
  return {
    code,
    message: `The model server sent no answer: ${text}`,
    retryable: canRetry(code, typeof status === 'number' ? status : 500),
    raw: error,
  };
}

/** The connection broke: asking again often works. */
const BROKE: ReadonlySet<string> = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const NO_CONNECTION: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

/** Coerce an unknown thrown value into a `ProviderError`. */
export function toProviderErrorFromUnknown(err: unknown): ProviderError {
  if (isProviderError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  const reasons = [err, err instanceof Error ? err.cause : undefined].map(
    (e) => (e ?? {}) as { name?: unknown; code?: unknown }
  );
  // No connection in time: the question was never sent, so asking again is safe.
  if (reasons.some((e) => e.code === 'ETIMEDOUT' || e.code === 'UND_ERR_CONNECT_TIMEOUT'))
    return { code: 'network', message, retryable: true };
  if (reasons.some((e) => e.name === 'TimeoutError' || /^UND_ERR_.*_TIMEOUT$/.test(String(e.code))))
    return { code: 'network', message, retryable: false, timedOut: true };
  // No connection, or one that broke: `fetch` puts the reason in `cause`.
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
  if (typeof cause === 'string' && BROKE.has(cause))
    return { code: 'network', message, retryable: true, brokeOff: true };
  if (typeof cause === 'string' && NO_CONNECTION.has(cause)) return { code: 'network', message, retryable: false };
  return { code: 'unknown', message, retryable: false };
}

function isProviderError(value: unknown): value is ProviderError {
  return typeof value === 'object' && value !== null && 'code' in value && 'retryable' in value && 'message' in value;
}

// ── pictures ──────────────────────────────────────────────────────────

/** The words of a picture request, and the picture to change. */
export function pictureJob(request: ChatRequest): {
  prompt: string;
  source?: Extract<ContentBlock, { type: 'image' }>;
} {
  const content = request.messages.at(-1)?.content ?? [];
  const source = content.find((b) => b.type === 'image');
  const prompt = content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  return { prompt, ...(source?.type === 'image' ? { source } : {}) };
}

/** What a model list says about pictures (OpenRouter's `architecture.output_modalities`). */
export function saysPictures(entry: unknown): Pick<ModelInfo, 'pictures'> {
  type Listed = { architecture?: { output_modalities?: unknown }; output_modalities?: unknown } | null;
  const out = (entry as Listed)?.architecture?.output_modalities ?? (entry as Listed)?.output_modalities;
  if (!Array.isArray(out)) return {};
  return { pictures: !out.includes('image') ? 'no' : out.includes('text') ? 'yes' : 'only' };
}

/**
 * A provider refused a picture request. The model cannot do it: an answer without a picture. The rules of the
 * provider forbid this picture: a refusal with its words. Anything else (key, credit, network) is thrown.
 */
export function withoutPicture(model: string, status: number, error: ProviderError): ChatResponse {
  const trouble = /api.?key|billing|credit|quota|balance|payment|location|verif/i.test(error.message);
  if (trouble || ![400, 404, 405, 415, 422, 501].includes(status)) throw error;
  const refused = /safety|moderation|polic(y|ies)|violat/i.test(error.message);
  return {
    model,
    content: refused ? [{ type: 'text', text: error.message }] : [],
    stopReason: refused ? 'refusal' : 'end',
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}
