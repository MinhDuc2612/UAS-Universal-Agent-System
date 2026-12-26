/**
 * UAS — Agent loop (RT-001).
 *
 * The independent, headless agent loop: inference → parse tool calls → execute
 * → append → repeat until the model stops requesting tools or the iteration
 * cap is hit. It owns the full loop (no editor dependency) and composes the
 * M3 provider layer, the RT-002 tool executor, the RT-003 context manager, the
 * RT-005 session store, and the RT-012 task lifecycle.
 *
 * Security: every tool call passes through the executor's permission + sandbox
 * boundary. The loop is bounded by `maxIterations` (no unbounded loops) and the
 * context stays under budget via the context manager.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ProviderError,
  StreamEvent,
  ToolDefinition,
  UasId,
  UsageStats,
} from '../intelligence/providers/interface.js';
import { clipToolOutput, type ContextManager } from './context-manager.js';
import type { SessionStore } from './state.js';
import type { TaskLifecycle } from './task-lifecycle.js';
import { failureOf, type Executor } from './tool-executor.js';
import { costOf } from '../intelligence/providers/router.js';
import { toProviderErrorFromUnknown } from '../intelligence/providers/http.js';
import { debug, short } from '../infrastructure/debug.js';

/** Minimal inference contract satisfied by `ProviderAdapter` and `ModelRouter`. */
export interface InferenceEngine {
  chat(request: ChatRequest): Promise<ChatResponse>;
  chatStream?(request: ChatRequest): AsyncIterable<StreamEvent>;
}

export interface AgentLoopOptions {
  /** The inference engine (a provider adapter or the model router). */
  readonly provider: InferenceEngine;
  /** Tool executor (RT-002). Accepts any `Executor` (e.g. a tracing wrapper). */
  readonly executor: Executor;
  /** Context manager (RT-003). */
  readonly context: ContextManager;
  /** Model id to request. */
  readonly model: UasId;
  /** Hard cap on loop iterations (default 20). Prevents unbounded loops. */
  readonly maxIterations?: number | undefined;
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
  /** Reasoning effort for every request of the run. */
  readonly effort?: string | undefined;
  /** Optional session store for persistence (RT-005). */
  readonly session?: SessionStore | undefined;
  /** Session id to persist to (created on demand when a store is given). */
  readonly sessionId?: UasId | undefined;
  /** Optional task lifecycle to drive (RT-012). */
  readonly task?: TaskLifecycle | undefined;
  /** Task id to drive (created on demand when a lifecycle is given). */
  readonly taskId?: UasId | undefined;
  /** Live text of the answer, piece by piece. With it, the provider is asked to stream. */
  readonly onText?: ((delta: string) => void) | undefined;
  /** The model put a picture in its answer. Without this, the picture stays in the messages. */
  readonly onPicture?: ((picture: Extract<ContentBlock, { type: 'image' }>) => void) | undefined;
  /** The model refuses tools: run without them, and say this instead. Not set: that is an error. */
  readonly noTools?: string | undefined;
  /** What a reasoning model thinks before it answers. */
  readonly onThinking?: ((delta: string) => void) | undefined;
  /** Per-iteration callback (tracing/observability hook). */
  readonly onIteration?: ((info: IterationInfo) => void) | undefined;
  /**
   * Cancellation signal. Checked before each provider call and each tool call;
   * an aborted run ends with `stopReason: 'cancelled'` (pending tool calls get
   * a "Cancelled" result so the persisted history stays well-formed).
   */
  readonly signal?: AbortSignal | undefined;
}

export interface IterationInfo {
  readonly iteration: number;
  readonly toolCalls: readonly string[];
  readonly usage: UsageStats;
  /** Assistant text produced in this iteration (may be empty). */
  readonly text: string;
  readonly costUsd: number;
  readonly pace?: Pace | undefined;
}

/** Why the loop stopped. */
export type AgentStopReason = 'end' | 'maxIterations' | 'error' | 'cancelled';

export interface AgentResult {
  ok: boolean;
  /** The final assistant text. */
  finalText: string;
  /** Number of provider calls made. */
  iterations: number;
  /** Aggregated usage across all calls. */
  usage: UsageStats;
  stopReason: AgentStopReason;
  /** Present when the loop ended in error. */
  error?: string | undefined;
  /** The model has no tools, so it ran with the `noTools` text instead. */
  toolless?: boolean | undefined;
  /** The provider's own error, for a message with the right next step. */
  problem?: ProviderError | undefined;
  /** The session id used (when persistence was enabled). */
  sessionId?: UasId | undefined;
  /** The task id used (when a lifecycle was driven). */
  taskId?: UasId | undefined;
  /** RT-008: what happened to the run's isolated worktree (when `worktree: true`). */
  worktree?: { id: string; branch: string; merged: boolean; commit?: string; blocked?: string } | undefined;
}

/** Stands in the messages for a picture that the model sent. The chat keeps the file. */
export const PICTURE_NOTE = '[picture]';
/** "…does not support tools", "No endpoints found that support tool use", "tools param requires --jinja". */
const refusesTools = (message: string): boolean =>
  /tool|function.?call/i.test(message) &&
  /support|enabled|jinja/i.test(message) &&
  /\bnot?\b|n't|requires/i.test(message);
/** Models that refused tools, so that each run does not ask again. */
const toollessModels = new Set<string>();
/** The messages with one more instruction. */
function withNote(messages: readonly ChatMessage[], note: string): readonly ChatMessage[] {
  if (note === '') return messages;
  const text = { type: 'text' as const, text: note };
  const [first, ...rest] = messages;
  return first?.role === 'system'
    ? [{ ...first, content: [...first.content, text] }, ...rest]
    : [{ role: 'system', content: [text] }, ...messages];
}

/** Tokens that came after the first piece, and the time they took: without the wait for the model to start. */
export interface Pace {
  readonly tokens: number;
  readonly ms: number;
}
/** Shorter than this, the pieces came at once: the time says nothing about the model. */
const MIN_PACE_MS = 50;
/** `first`: the first piece of any kind. `answer`: the first piece that is not a thought. */
export function paceOf(usage: UsageStats, first?: number, answer?: number, last?: number): Pace | undefined {
  // Many services hide the thoughts but count them. So leave them out when their number is known.
  const thought = usage.reasoningTokens;
  const start = thought === undefined ? first : answer;
  if (start === undefined || last === undefined) return undefined;
  const [tokens, ms] = [usage.outputTokens - (thought ?? 0) - 1, last - start];
  return tokens > 0 && ms >= MIN_PACE_MS ? { tokens, ms } : undefined;
}

/** One model call. With `onText` the answer streams; a provider that cannot stream answers in one piece. */
export async function infer(
  provider: InferenceEngine,
  request: ChatRequest,
  onText: ((delta: string) => void) | undefined,
  onThinking?: (delta: string) => void
): Promise<ChatResponse & { readonly pace?: Pace | undefined }> {
  if (onText === undefined) return provider.chat(request);
  if (provider.chatStream === undefined) {
    const response = await provider.chat(request);
    const text = extractText(response.content);
    if (text !== '') onText(text);
    return response;
  }
  let first: number | undefined;
  let answer: number | undefined;
  let last: number | undefined;
  for await (const event of provider.chatStream(request)) {
    if (event.type !== 'done') {
      last = performance.now();
      first ??= last;
      if (event.type !== 'thinkingDelta') answer ??= last;
    }
    if (event.type === 'textDelta') onText(event.text);
    else if (event.type === 'thinkingDelta') onThinking?.(event.text);
    else if (event.type === 'error') throw event.error;
    else if (event.type === 'done')
      return { ...event.response, pace: paceOf(event.response.usage, first, answer, last) };
  }
  throw new Error('The answer ended too early');
}

function extractText(content: readonly ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function extractToolCalls(content: readonly ContentBlock[]): Extract<ContentBlock, { type: 'toolCall' }>[] {
  return content.filter((b): b is Extract<ContentBlock, { type: 'toolCall' }> => b.type === 'toolCall');
}

/**
 * The independent agent loop (RT-001).
 */
export class AgentLoop {
  constructor(private readonly options: AgentLoopOptions) {}

  /**
   * Run the loop on a task prompt until the model stops requesting tools, the
   * iteration cap is hit, or an error occurs.
   */
  async run(task: string, images: readonly ContentBlock[] = []): Promise<AgentResult> {
    const { provider, executor, context, model } = this.options;
    const maxIterations = this.options.maxIterations ?? 20;

    // Persistence + lifecycle setup.
    let sessionId: UasId | undefined;
    if (this.options.session !== undefined) {
      sessionId =
        this.options.sessionId ??
        this.options.session.createSession({
          model,
          provenance: { agentId: 'agent-loop', model },
        }).id;
    }
    let taskId: UasId | undefined;
    if (this.options.task !== undefined) {
      taskId = this.options.taskId ?? this.options.task.createTask(task).id;
      this.options.task.assign(taskId, 'agent-loop');
      this.options.task.start(taskId);
    }

    // Seed the context with the task.
    const userMessage: ChatMessage = { role: 'user', content: [{ type: 'text', text: task }, ...images] };
    context.append(userMessage);
    if (sessionId !== undefined) this.options.session?.appendMessage(sessionId, userMessage);

    const tools: ToolDefinition[] = executor.definitions();
    let inputTokens = 0;
    let outputTokens = 0;
    let iterations = 0;
    let finalText = '';
    const { noTools } = this.options;
    let toolless = noTools !== undefined && toollessModels.has(model);

    try {
      for (let i = 1; i <= maxIterations; i++) {
        if (this.aborted()) {
          return this.finish({
            ok: false,
            finalText,
            iterations,
            usage: { inputTokens, outputTokens },
            stopReason: 'cancelled',
            error: 'Cancelled',
            sessionId,
            taskId,
          });
        }
        iterations = i;
        const request: ChatRequest = {
          model,
          messages: toolless ? withNote(context.messages(), noTools!) : context.messages(),
          ...(tools.length > 0 && !toolless ? { tools } : {}),
          ...(this.options.temperature !== undefined ? { temperature: this.options.temperature } : {}),
          ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
          ...(this.options.effort !== undefined ? { effort: this.options.effort } : {}),
          ...(this.options.signal !== undefined ? { signal: this.options.signal } : {}),
        };

        let response: Awaited<ReturnType<typeof infer>>;
        const started = Date.now();
        let partial = '';
        try {
          response = await infer(
            provider,
            request,
            this.options.onText &&
              ((d) => {
                partial += d;
                this.options.onText?.(d);
              }),
            this.options.onThinking
          );
        } catch (err) {
          const refused = noTools !== undefined && tools.length > 0 && !toolless && partial === '';
          if (refused && !this.aborted() && refusesTools(toProviderErrorFromUnknown(err).message)) {
            toolless = true;
            toollessModels.add(model);
            i -= 1;
            continue;
          }
          // Stopped or broken in the middle: what the user already read stays in the chat.
          if (partial !== '' && sessionId !== undefined)
            this.options.session?.appendMessage(sessionId, {
              role: 'assistant',
              content: [{ type: 'text', text: partial }],
            });
          if (this.aborted()) {
            return this.finish({
              ok: false,
              finalText: partial,
              iterations,
              usage: { inputTokens, outputTokens },
              stopReason: 'cancelled',
              error: 'Cancelled',
              sessionId,
              taskId,
            });
          }
          debug(
            'provider',
            `${model} failed ${Date.now() - started}ms: ${short(toProviderErrorFromUnknown(err).message)}`
          );
          return this.finish({
            ok: false,
            finalText,
            iterations,
            usage: { inputTokens, outputTokens },
            stopReason: 'error',
            error: `Provider error: ${toProviderErrorFromUnknown(err).message}`,
            problem: toProviderErrorFromUnknown(err),
            sessionId,
            taskId,
            task,
          });
        }

        debug(
          'provider',
          `${model} ${response.stopReason} ${Date.now() - started}ms in=${response.usage.inputTokens} out=${response.usage.outputTokens}`
        );
        inputTokens += response.usage.inputTokens;
        outputTokens += response.usage.outputTokens;

        const { onPicture } = this.options;
        const pictures = onPicture ? response.content.flatMap((b) => (b.type === 'image' ? [b] : [])) : [];
        for (const picture of pictures) onPicture!(picture);
        const content = response.content.filter((b) => pictures.length === 0 || b.type !== 'image');
        if (content.length === 0 && pictures.length > 0) content.push({ type: 'text', text: PICTURE_NOTE });
        const assistantMessage: ChatMessage = { role: 'assistant', content };
        context.append(assistantMessage);
        if (sessionId !== undefined) this.options.session?.appendMessage(sessionId, assistantMessage);
        finalText = extractText(response.content);

        const toolCalls = extractToolCalls(response.content);
        this.options.onIteration?.({
          iteration: i,
          toolCalls: toolCalls.map((t) => t.name),
          usage: response.usage,
          text: finalText,
          costUsd: costOf(response),
          pace: response.pace,
        });

        // No tool calls → the model is done.
        if (toolCalls.length === 0 || response.stopReason === 'end') {
          const result = this.finish({
            ok: true,
            finalText,
            iterations,
            usage: { inputTokens, outputTokens },
            stopReason: 'end',
            sessionId,
            taskId,
          });
          return toolless ? { ...result, toolless } : result;
        }

        // Execute each tool call and append the results.
        const resultBlocks: ContentBlock[] = [];
        for (const call of toolCalls) {
          const result = this.aborted()
            ? { ok: false, output: '', error: 'Cancelled' }
            : await untilAborted(
                executor.execute(call.name, call.input, this.options.signal),
                this.options.signal
              ).catch(
                // A tool that throws must not end the run with its call unanswered: the session
                // could never resume (providers refuse a tool call with no result after it).
                (err: unknown) => ({
                  ok: false,
                  output: '',
                  error: `Tool failed: ${err instanceof Error ? err.message : String(err)}`,
                })
              );
          resultBlocks.push({
            type: 'toolResult',
            toolCallId: call.id,
            content: clipToolOutput(result.ok ? result.output : `Error: ${failureOf(result)}`),
            ...(result.ok ? {} : { isError: true }),
          });
        }
        const toolMessage: ChatMessage = { role: 'tool', content: resultBlocks };
        context.append(toolMessage);
        if (sessionId !== undefined) this.options.session?.appendMessage(sessionId, toolMessage);
      }

      // Iteration cap reached.
      return this.finish({
        ok: false,
        finalText,
        iterations,
        usage: { inputTokens, outputTokens },
        stopReason: 'maxIterations',
        error: `Reached max iterations (${maxIterations})`,
        sessionId,
        taskId,
      });
    } catch (err) {
      return this.finish({
        ok: false,
        finalText,
        iterations,
        usage: { inputTokens, outputTokens },
        stopReason: 'error',
        error: toProviderErrorFromUnknown(err).message,
        sessionId,
        taskId,
      });
    }
  }

  /** Read through a method so TS does not narrow the signal across awaits. */
  private aborted(): boolean {
    return this.options.signal?.aborted === true;
  }

  private finish(params: {
    ok: boolean;
    finalText: string;
    iterations: number;
    usage: UsageStats;
    stopReason: AgentStopReason;
    error?: string | undefined;
    problem?: ProviderError | undefined;
    sessionId?: UasId | undefined;
    taskId?: UasId | undefined;
    task?: string | undefined;
  }): AgentResult {
    // Drive the task lifecycle to a terminal state.
    if (this.options.task !== undefined && params.taskId !== undefined) {
      const lifecycle = this.options.task;
      const id = params.taskId;
      try {
        if (params.ok) {
          const current = lifecycle.getTask(id).state;
          if (current === 'executing') lifecycle.verify(id);
          if (lifecycle.getTask(id).state === 'verifying') lifecycle.complete(id, params.finalText);
        } else if (params.stopReason === 'cancelled') {
          lifecycle.cancel(id, 'cancelled');
        } else {
          const current = lifecycle.getTask(id).state;
          if (current === 'executing' || current === 'verifying') lifecycle.fail(id, params.error ?? 'unknown');
        }
      } catch {
        // Lifecycle is best-effort; the loop result is authoritative.
      }
    }
    const result: AgentResult = {
      ok: params.ok,
      finalText: params.finalText,
      iterations: params.iterations,
      usage: params.usage,
      stopReason: params.stopReason,
      sessionId: params.sessionId,
      taskId: params.taskId,
    };
    if (params.error !== undefined) result.error = params.error;
    if (params.problem !== undefined) result.problem = params.problem;
    return result;
  }
}

/**
 * SG-016: an aborted run must not wait for a tool that ignores the signal.
 * The tool result becomes "Cancelled" at once; a cooperative tool (bash) is
 * also killed through the same signal.
 */
function untilAborted(
  work: Promise<{ ok: boolean; output: string; error?: string }>,
  signal: AbortSignal | undefined
): Promise<{ ok: boolean; output: string; error?: string }> {
  if (signal === undefined) return work;
  return new Promise((resolveResult, rejectResult) => {
    const onAbort = (): void => resolveResult({ ok: false, output: '', error: 'Cancelled' });
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (r) => {
        signal.removeEventListener('abort', onAbort);
        resolveResult(r);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectResult(err);
      }
    );
  });
}
