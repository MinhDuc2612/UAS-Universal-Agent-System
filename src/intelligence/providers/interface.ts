/**
 * UAS — Provider adapter interface (IN-001, public SDK).
 *
 * Model-agnostic contract that every model provider adapter (Anthropic,
 * OpenAI-compatible, Ollama, custom endpoints) must implement. Third parties
 * can implement and register an adapter without core changes.
 *
 * Capabilities are declared, never assumed (IN-008): callers must check
 * `ModelInfo.capabilities` before relying on tool calling, streaming,
 * structured output, or multimodal input.
 */
import type { UasId } from '../../types/index.js';

export type { UasId };

/** Declared capabilities of a model (IN-008). */
export interface ModelCapabilities {
  /** Model can emit tool calls and accept tool results. */
  toolCalling: boolean;
  /** Provider supports token streaming. */
  streaming: boolean;
  /** Model accepts images (or other non-text) input. */
  multimodal: boolean;
  /** Provider supports constrained/structured output. */
  structuredOutput: boolean;
}

/** Static description of a model exposed by a provider. */
/** An effort level id as providers name them (`low`, `xhigh`): checked before it goes into a request. */
export const EFFORT = /^[a-z]{1,20}$/;

export interface ModelInfo {
  /** Provider-scoped model id (e.g. `claude-sonnet-4-5`, `llama3.1:8b`). */
  readonly id: UasId;
  /** Human-readable name. */
  readonly name: string;
  readonly capabilities: ModelCapabilities;
  /** Maximum context window in tokens, when known. */
  readonly maxContextTokens?: number;
  /** Maximum output tokens, when known. */
  readonly maxOutputTokens?: number;
  /** The provider that serves the model (set by `ModelRouter.listModels`). */
  readonly provider?: UasId;
  /** It runs in a cloud, although its provider is on this computer (Ollama cloud models). */
  readonly remote?: boolean;
  /** Reasoning effort levels the model takes, fastest first, when the provider lists them. */
  readonly efforts?: readonly string[];
  /** The level the provider uses when none is sent. */
  readonly defaultEffort?: string;
  /** Whether it makes pictures (`only`: it does nothing else). Absent: the provider does not say. */
  readonly pictures?: 'no' | 'yes' | 'only';
}

/** The shape of a picture to make. */
export type PictureShape = 'square' | 'wide' | 'tall';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** A single content block in a message. */
export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly url: string; readonly mimeType: string }
  | { readonly type: 'toolCall'; readonly id: UasId; readonly name: string; readonly input: Record<string, unknown> }
  | { readonly type: 'toolResult'; readonly toolCallId: UasId; readonly content: string; readonly isError?: boolean };

export interface ChatMessage {
  readonly role: Role;
  readonly content: readonly ContentBlock[];
  /**
   * What the provider wants back with this assistant turn, but no screen shows: thinking, signatures. It is saved
   * with the chat. `kind` is the API it belongs to; only the same API and model get it back.
   */
  readonly hidden?: { readonly kind: string; readonly model: UasId; readonly data: unknown };
}

/** JSON Schema (subset) describing a tool parameter object. */
export interface ToolParameterSchema {
  readonly type: 'object';
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
}

/** Tool definition passed to the model. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameterSchema;
}

export interface ChatRequest {
  readonly model: UasId;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolDefinition[];
  /** Sampling temperature. */
  readonly temperature?: number;
  /** Max output tokens. */
  readonly maxTokens?: number;
  /** Reasoning effort, one of the model's `efforts`. Adapters that cannot send it leave it out. */
  readonly effort?: string;
  /**
   * The answer must be a picture: an `image` block. With an image in the last message, change that one.
   * A model that cannot do it answers without a picture. An error means trouble (key, credit, network), not "cannot".
   */
  readonly picture?: PictureShape;
  /** Stop sequences. */
  readonly stopSequences?: readonly string[];
  /** Optional request id for tracing/observability. */
  readonly requestId?: UasId;
  /** Cancels the call. Adapters also apply their own time limit. */
  readonly signal?: AbortSignal;
}

export interface UsageStats {
  /** The whole prompt, cached parts included. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Part of `outputTokens` that the model thought, when the provider says it. */
  readonly reasoningTokens?: number;
  /** Part of `inputTokens` read from the provider's prompt cache (cheaper). */
  readonly cacheReadTokens?: number;
  /** Part of `inputTokens` written to the cache (billed at 1.25 times). */
  readonly cacheWriteTokens?: number;
  /** What the provider says this call cost. It wins over the price table. */
  readonly costUsd?: number;
}

/** One assistant turn: text and/or tool calls. */
export interface ChatResponse {
  readonly model: UasId;
  readonly content: readonly ContentBlock[];
  readonly stopReason: 'end' | 'toolCall' | 'maxTokens' | 'refusal' | 'error';
  readonly usage: UsageStats;
  /** Provider-specific metadata (opaque). */
  readonly raw?: unknown;
}

/** Incremental stream event. */
export type StreamEvent =
  | { readonly type: 'textDelta'; readonly text: string }
  /** What a reasoning model thinks before it answers. It is not part of the answer. */
  | { readonly type: 'thinkingDelta'; readonly text: string }
  | { readonly type: 'toolCallStart'; readonly id: UasId; readonly name: string }
  | { readonly type: 'toolCallDelta'; readonly id: UasId; readonly inputJsonDelta: string }
  | { readonly type: 'done'; readonly response: ChatResponse }
  | { readonly type: 'error'; readonly error: ProviderError };

/** Structured provider error. */
export interface ProviderError {
  readonly code:
    'auth' | 'rateLimit' | 'invalidRequest' | 'modelNotFound' | 'noProvider' | 'server' | 'network' | 'unknown';
  readonly message: string;
  readonly retryable: boolean;
  /** The connection broke in the middle: not a busy provider. */
  readonly brokeOff?: true;
  /** The question was sent, but no answer came in time. The provider can still bill it: do not ask again by yourself. */
  readonly timedOut?: true;
  /** Set only when a plan's own usage limit is reached: where the user sees their usage. */
  readonly usageUrl?: string;
  readonly raw?: unknown;
}

/**
 * Public provider adapter contract (IN-001).
 *
 * Implementations must be stateless with respect to requests: all
 * conversation state lives in the caller's messages.
 */
export interface ProviderAdapter {
  /** Stable provider id (e.g. `anthropic`, `openai`, `ollama`). */
  readonly id: UasId;
  /** Human-readable provider name. */
  readonly name: string;
  /**
   * `flat`: a subscription plan (IN-015) — usage counts against the plan's
   * quota, not money, so the router records $0. Default: metered.
   */
  readonly billing?: 'metered' | 'flat';
  /** Price per 1M tokens for a model, when the provider publishes it (OpenRouter). Config `prices` win. */
  price?(model: UasId):
    | {
        readonly inputPerMTokens: number;
        readonly outputPerMTokens: number;
        readonly cachedInputPerMTokens?: number | undefined;
      }
    | undefined;
  /**
   * List models exposed by this provider. May hit the network for
   * discovery; local-first adapters (Ollama) must also work offline.
   */
  listModels(): Promise<readonly ModelInfo[]>;
  /** Why the last `listModels` could not ask the provider. It then gave the list it had, or an empty one. */
  readonly listError?: unknown;
  /** Single non-streaming completion. */
  chat(request: ChatRequest): Promise<ChatResponse>;
  /** Streaming completion. Must end with a `done` or `error` event. */
  chatStream(request: ChatRequest): AsyncIterable<StreamEvent>;
}
