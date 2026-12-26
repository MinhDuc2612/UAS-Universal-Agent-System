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
import type { ChatRequest, ChatResponse, ContentBlock, ModelInfo, ProviderError } from './interface.js';

/** Minimal fetch init the adapters need (a subset of `RequestInit`). */
export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Injectable fetch. Tests pass a mock; production uses the global `fetch`. */
export type FetchFn = (url: string, init?: FetchInit) => Promise<Response>;

/** Default fetch backed by the platform global. */
export const defaultFetch: FetchFn = (url, init) => fetch(url, init);

/** Default time limit for one model call. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/**
 * Signal for one model call: the caller's cancel signal plus a time limit, so
 * a stuck server cannot hang the agent and a cancel stops the call at once.
 * ponytail: total-time limit; switch to an idle timer if long local streams hit it.
 */
export function callSignal(cancel: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const limit = AbortSignal.timeout(timeoutMs);
  return cancel === undefined ? limit : AbortSignal.any([cancel, limit]);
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

/** Parse a JSON response body. */
export async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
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
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const rawFrame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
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
  for (const line of raw.split('\n')) {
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
    const err = raw as { error?: { message?: string }; message?: string };
    message = err?.error?.message ?? err?.message ?? message;
  } catch {
    // Non-JSON body: keep the status-based message.
  }
  return {
    code,
    message,
    retryable: (code === 'rateLimit' && res.status !== 402) || code === 'server' || code === 'network',
    raw,
  };
}

const NO_CONNECTION: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'UND_ERR_SOCKET',
]);

/** Coerce an unknown thrown value into a `ProviderError`. */
export function toProviderErrorFromUnknown(err: unknown): ProviderError {
  if (isProviderError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  const timeout = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    const code = 'code' in value ? value.code : undefined;
    return (
      ('name' in value && value.name === 'TimeoutError') ||
      code === 'ETIMEDOUT' ||
      (typeof code === 'string' && /^UND_ERR_.*_TIMEOUT$/.test(code))
    );
  };
  if (timeout(err) || (err instanceof Error && timeout(err.cause))) {
    return { code: 'network', message, retryable: true };
  }
  // No connection, or one that broke: `fetch` puts the reason in `cause`.
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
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
