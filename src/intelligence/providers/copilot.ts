import { notePlanUsage } from '../../infrastructure/resource-cost/plan-usage.js';
import { createHash } from 'node:crypto';
import type { SessionEvent } from '@microsoft/copilot-sdk';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  StreamEvent,
} from './interface.js';
import { DEFAULT_TIMEOUT_MS, type FetchFn } from './http.js';
import { EFFORT } from './interface.js';

import { chmodSync, mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { ToolDefinition, ProviderError } from './interface.js';
import type { CopilotClient, CopilotSession } from '@microsoft/copilot-sdk';
import type { AuditLog } from '../../security/audit-log.js';

export const loadSdk = () => import('@microsoft/copilot-sdk');
export type CopilotStatus = { signedIn: boolean; login?: string; locked?: string };
export function copilotEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { COPILOT_TELEMETRY_DISABLED: 'true' };
  for (const name of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'SystemRoot',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'COPILOT_GITHUB_TOKEN',
  ]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Copilot time limit')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export class CopilotRuntime {
  private readonly sessions = new Map<CopilotSession, CopilotClient>();
  private starting: Promise<CopilotClient> | undefined;
  private cached: { status: CopilotStatus; until: number } | undefined;
  private readonly base: string;
  readonly work: string;
  locked: string | undefined;
  constructor(
    home: string,
    readonly audit: Pick<AuditLog, 'record'>,
    private readonly load: typeof loadSdk = loadSdk,
    private readonly version = '0.1.0'
  ) {
    this.base = join(home, 'copilot');
    this.work = join(this.base, 'work');
  }
  toJSON() {
    return '[CopilotRuntime]';
  }
  [inspect.custom]() {
    return this.toJSON();
  }
  start(): Promise<CopilotClient> {
    if (this.locked) return Promise.reject(new Error(this.locked));
    return (this.starting ??= this.launch().catch(() => {
      this.starting = undefined;
      throw new Error(this.locked ?? 'Copilot runtime did not start within 30 s');
    }));
  }
  async available(): Promise<boolean> {
    if (this.locked) return false;
    try {
      await this.load();
      return true;
    } catch {
      this.locked = 'The Copilot SDK is not installed. Run npm install in the UAS folder.';
      return false;
    }
  }
  private async launch() {
    if (!(await this.available())) throw new Error(this.locked);
    const sdk = await this.load();
    for (const dir of [this.base, this.work]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe Copilot directory');
      chmodSync(dir, 0o700);
    }
    const client = new sdk.CopilotClient({
      mode: 'empty',
      runtime: sdk.RuntimeConnection.forSpawnedStdio({
        baseDirectory: this.base,
        workingDirectory: this.work,
        env: copilotEnv(process.env),
        sessionIdleTimeoutSeconds: 1800,
      }),
      network: {
        scope: 'runtime',
        resolveProxy: async ({ url }) => {
          const { protocol, hostname, port } = new URL(url);
          if (
            (protocol === 'https:' || protocol === 'wss:') &&
            !port &&
            ['github.com', 'githubcopilot.com', 'githubusercontent.com'].some(
              (domain) => hostname === domain || hostname.endsWith('.' + domain)
            )
          )
            return undefined;
          this.audit.record({
            action: 'policy.violation',
            target: 'copilot',
            outcome: 'blocked',
            context: { host: hostname },
          });
          throw new Error('Copilot network destination blocked');
        },
      },
      github: { useLoggedInUser: true },
      observability: { logLevel: 'error' },
      clientInfo: { applicationName: 'uas', applicationVersion: this.version },
    });
    try {
      await bounded(client.start(), 30000);
      return client;
    } catch {
      await client.forceStop().catch(() => {});
      this.locked =
        'Copilot runtime could not start within 30 s on ' +
        process.platform +
        '-' +
        process.arch +
        '. Check the installed runtime.';
      throw new Error(this.locked);
    }
  }
  async requireSignedIn(): Promise<void> {
    const status = await this.status();
    if (!status.signedIn)
      throw new Error(status.locked ?? 'Not signed in to GitHub Copilot. Run uas auth login copilot.');
  }
  async status(refresh = false): Promise<CopilotStatus> {
    if (this.locked) return { signedIn: false, locked: this.locked };
    if (!refresh && this.cached && this.cached.until > Date.now()) return this.cached.status;
    try {
      const client = await this.start();
      const result = await bounded(client.getAuthStatus(), 20000);
      const login = result.login;
      const status = {
        signedIn: result.isAuthenticated,
        ...(result.isAuthenticated && login && /^[a-zA-Z0-9-]{1,39}$/.test(login) ? { login } : {}),
      };
      this.cached = { status, until: Date.now() + 300000 };
      return status;
    } catch {
      await this.stop();
      return { signedIn: false, ...(this.locked ? { locked: this.locked } : {}) };
    }
  }
  private quotaAt = 0;
  /** Ask how much of the plan is used, at most every 5 minutes. No answer changes nothing. */
  async noteQuota(): Promise<void> {
    if (Date.now() - this.quotaAt < 300_000) return;
    this.quotaAt = Date.now();
    try {
      const { quotaSnapshots } = await bounded((await this.start()).rpc.account.getQuota({}), 10_000);
      const limited = Object.values(quotaSnapshots).filter((q) => q !== undefined && !q.isUnlimitedEntitlement);
      const tightest = limited.sort((a, b) => a!.remainingPercentage - b!.remainingPercentage)[0];
      if (tightest === undefined) return;
      notePlanUsage({
        id: 'copilot',
        name: 'GitHub Copilot',
        pct: 100 - tightest.remainingPercentage,
        resetsAt: tightest.resetDate,
        usageUrl: COPILOT_USAGE_URL,
      });
    } catch {
      // Older Copilot versions and some accounts do not report it.
    }
  }
  async closeSession(session: CopilotSession): Promise<void> {
    const client = this.sessions.get(session);
    if (!client) return;
    this.sessions.delete(session);
    await bounded(session.disconnect(), 5000).catch(() => {});
    await bounded(client.deleteSession(session.sessionId), 5000).catch(() => {});
  }
  violation(session: CopilotSession, names: string[]): ProviderError {
    if (!this.locked) {
      this.locked =
        'Copilot tool verification failed. UAS locked the row to prevent unauthorized tools. Update UAS or report this.';
      void session.abort().catch(() => {});
      this.audit.record({
        action: 'policy.violation',
        target: 'copilot',
        outcome: 'blocked',
        context: { tools: names.filter((n) => /^[a-zA-Z0-9_.-]{1,128}$/.test(n)) },
      });
    }
    return { code: 'invalidRequest', retryable: false, message: this.locked };
  }
  async session(
    model: string,
    system: string,
    tools: readonly ToolDefinition[],
    effort?: string
  ): Promise<CopilotSession> {
    const client = await this.start();
    const names = new Set(tools.map((t) => t.name));
    if (names.size !== tools.length || [...names].some((n) => !/^[a-zA-Z0-9_.-]{1,128}$/.test(n)))
      throw new Error('Invalid UAS tool names');
    const session = await client.createSession({
      model,
      ...(effort === undefined ? {} : { inference: { reasoningEffort: effort } }),
      workingDirectory: this.work,
      systemMessage: { mode: 'replace', content: system },
      tools: {
        definitions: tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters: { ...parameters },
          overridesBuiltInTool: true,
          skipPermission: true,
          defer: 'never' as const,
        })),
        availableTools: [...names].map((n) => 'custom:' + n),
        excludedTools: ['builtin:*', 'mcp:*'],
        search: { enabled: false },
      },
      agents: { includedBuiltinAgents: [] },
      permissions: {
        onRequest: (r) =>
          r.kind === 'custom-tool' && names.has(r.toolName) && !this.locked
            ? { kind: 'approve-once' }
            : { kind: 'reject', feedback: 'UAS runs tools itself.' },
      },
      interaction: { onAutoModeSwitchRequest: () => 'no' },
      execution: { autopilot: { continuationEnabled: false, maxContinues: 0 } },
      state: { infiniteSessions: { enabled: false } },
      instructions: { skipCustomInstructions: true },
      github: { telemetryEnabled: false },
      events: { streaming: true },
    });
    this.sessions.set(session, client);
    session.on((e) => {
      const bad: string[] = [];
      if (e.type === 'tool.execution_start' || e.type === 'external_tool.requested') {
        if (
          e.agentId ||
          !names.has(e.data.toolName) ||
          ('mcpServerName' in e.data && e.data.mcpServerName !== undefined)
        )
          bad.push(e.data.toolName);
      }
      if (e.type === 'assistant.message')
        for (const call of e.data.toolRequests ?? []) {
          if (e.agentId || !names.has(call.name) || call.mcpServerName !== undefined) bad.push(call.name);
        }
      if (bad.length) {
        this.violation(session, bad);
        void this.closeSession(session);
      }
    });
    let observed: string[] = [];
    try {
      await session.rpc.tools.initializeAndValidate();
      const { tools: actual } = await session.rpc.tools.getCurrentMetadata();
      observed = actual?.map((t) => t.name) ?? [];
      if (
        actual &&
        !this.locked &&
        actual.length === names.size &&
        new Set(observed).size === names.size &&
        actual.every((t) => names.has(t.name) && t.mcpServerName === undefined && t.mcpToolName === undefined)
      )
        return session;
    } catch {
      /* An unreadable inventory is a failed check. */
    }
    const error = this.violation(session, observed);
    await this.closeSession(session);
    throw error;
  }

  async stop() {
    await Promise.all([...this.sessions.keys()].map((s) => this.closeSession(s)));
    const starting = this.starting;
    this.starting = undefined;
    this.cached = undefined;
    const client = await starting?.catch(() => undefined);
    if (!client) return;
    try {
      await bounded(client.stop(), 15000);
    } catch {
      await client.forceStop().catch(() => {});
    }
  }
}

function render(message: ChatMessage): string {
  return message.content
    .map((b) => {
      switch (b.type) {
        case 'text':
          return b.text;
        case 'image':
          return '[image not sent]';
        case 'toolCall':
          return '[tool call ' + b.name + ' ' + JSON.stringify(b.input) + ']';
        case 'toolResult':
          return '[tool result] ' + b.content;
      }
    })
    .join('\n');
}
function replay(history: readonly ChatMessage[]) {
  const rows = history.filter((m) => m.role !== 'system');
  const latest = rows.at(-1)?.role === 'user' ? rows.pop() : undefined;
  const messages = rows.length
    ? [{ prompt: 'Conversation so far:\n' + rows.map((m) => '[' + m.role + '] ' + render(m)).join('\n') }]
    : [];
  messages.push({ prompt: latest ? render(latest) : 'Continue the task. The latest tool results are above.' });
  return messages;
}
export const COPILOT_USAGE_URL = 'https://github.com/settings/billing';
function errorType(err: unknown) {
  const e = err as { errorType?: string; statusCode?: number; errorCode?: string; code?: string } | null;
  if (e?.statusCode === 402 || e?.errorCode === 'quota_exceeded' || e?.errorCode === 'ai_credit_soft_cap_exhausted')
    return 'quota';
  if (e?.errorType) return e.errorType;
  if (e?.statusCode === 401 || e?.errorCode === 'no_account') return 'authentication';
  if (e?.statusCode === 403) return 'authorization';
  if (e?.statusCode === 429) return 'rate_limit';
  if (
    e?.code === 'EPIPE' ||
    e?.code === 'ECONNRESET' ||
    (err instanceof Error &&
      /connection (?:is |was )?(?:closed|disposed)|client (?:is )?disconnected/i.test(err.message))
  )
    return 'connection_closed';
  return 'unknown';
}
// SDK text, arbitrary URLs, and provider identifiers can contain credential material.
export function copilotError(err: unknown): ProviderError {
  switch (errorType(err)) {
    case 'quota':
    case 'session_limits':
      return {
        code: 'rateLimit',
        retryable: false,
        message: 'GitHub Copilot plan limit reached (AI credits). See ' + COPILOT_USAGE_URL,
        usageUrl: COPILOT_USAGE_URL,
      };
    case 'rate_limit':
      return { code: 'rateLimit', retryable: true, message: 'GitHub Copilot rate limit. Try again later.' };
    case 'authentication':
      return {
        code: 'auth',
        retryable: false,
        message: 'Not signed in to GitHub Copilot. Run uas auth login copilot.',
      };
    case 'authorization':
    case 'policy':
      return {
        code: 'invalidRequest',
        retryable: false,
        message: 'Your Copilot plan or organization policy does not allow this.',
      };
    case 'context_limit':
      return { code: 'invalidRequest', retryable: false, message: 'GitHub Copilot context limit reached.' };
    case 'capacity':
      return { code: 'server', retryable: true, message: 'GitHub Copilot has no capacity now. Try again later.' };
    case 'connection_closed':
      return { code: 'network', retryable: true, message: 'GitHub Copilot connection closed.' };
    default:
      return { code: 'unknown', retryable: false, message: 'GitHub Copilot request failed.' };
  }
}

type Live = { session: CopilotSession; signature: string; pending: Map<string, string> };

/** The SDK's model list says the levels; a level that is not a plain word never reaches a request. */
function copilotEfforts(levels: readonly string[] | undefined, fallback: string | undefined) {
  const efforts = (levels ?? []).filter((l) => EFFORT.test(l));
  return {
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(fallback !== undefined && efforts.includes(fallback) ? { defaultEffort: fallback } : {}),
  };
}
/** Only pending tool calls retain a live SDK session. All other turns replay.
 * Copilot does not expose temperature, maxTokens or stopSequences. */
export class CopilotAdapter implements ProviderAdapter {
  readonly id = 'copilot';
  readonly name = 'GitHub Copilot';
  private readonly live = new Set<Live>();
  constructor(private readonly opts: { runtime: CopilotRuntime; gate: FetchFn }) {}
  listError: unknown;
  async listModels(): Promise<ModelInfo[]> {
    const { runtime } = this.opts;
    this.listError = undefined;
    if (!(await runtime.status()).signedIn) return [];
    try {
      const models = await (await runtime.start()).listModels();
      return models
        .filter((m) => !m.policy?.state || m.policy.state === 'enabled')
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
          ...copilotEfforts(m.supportedReasoningEfforts, m.defaultReasoningEffort),
          ...(m.capabilities.limits?.max_context_window_tokens !== undefined
            ? { maxContextTokens: m.capabilities.limits.max_context_window_tokens }
            : {}),
          ...(m.capabilities.limits?.max_output_tokens !== undefined
            ? { maxOutputTokens: m.capabilities.limits.max_output_tokens }
            : {}),
        }));
    } catch (err) {
      this.listError = err;
      return [];
    }
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    for await (const e of this.chatStream(request)) {
      if (e.type === 'error') throw e.error;
      if (e.type === 'done') return e.response;
    }
    throw new Error('Copilot stopped without a response');
  }
  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    yield* this.turn(request, true);
    void this.opts.runtime.noteQuota();
  }
  private async *turn(request: ChatRequest, first: boolean): AsyncGenerator<StreamEvent> {
    const { runtime, gate } = this.opts;
    const deadline = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    let session: CopilotSession | undefined;
    let unsubscribe: (() => void) | undefined;
    let keep = false;
    let continued = false,
      emitted = false;
    let rejectWait!: (reason: unknown) => void;
    const interrupted = new Promise<never>((_, reject) => {
      rejectWait = reject;
    });
    const cancel = () => rejectWait(signal.reason);
    const wait = <T>(work: Promise<T>) => Promise.race([work, interrupted]);
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
      const body = {
        model: request.model,
        tools: request.tools ?? [],
        system: request.messages
          .filter((m) => m.role === 'system')
          .map(render)
          .join('\n'),
        messages: replay(request.messages),
        results: request.messages.at(-1)?.content.filter((b) => b.type === 'toolResult') ?? [],
        effort: request.effort,
      };
      const response = await wait(gate('https://api.githubcopilot.com', { body: JSON.stringify(body) }));
      if (!response.ok) throw new Error('Blocked');
      const { model, tools, system, messages, results, effort } = (await wait(response.json())) as typeof body;
      const signature = createHash('sha256')
        .update(JSON.stringify([model, system, tools, effort]))
        .digest('hex');
      const match =
        first && results.length
          ? [...this.live].find(
              (l) =>
                l.signature === signature &&
                l.pending.size === new Set(results.map((r) => r.toolCallId)).size &&
                l.pending.size === results.length &&
                results.every((r) => l.pending.has(r.toolCallId))
            )
          : undefined;
      if (match) {
        continued = true;
        this.live.delete(match);
        session = match.session;
      } else {
        const opening = runtime.session(model, system, tools, effort);
        void opening.then(
          (s) => {
            if (signal.aborted) void runtime.closeSession(s);
          },
          () => {}
        );
        session = await wait(opening);
      }
      const events: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      unsubscribe = session.on((e) => {
        events.push(e);
        wake?.();
      });
      if (match) {
        for (const result of results) {
          const { success } = await wait(
            session.rpc.tools.handlePendingToolCall({
              requestId: match.pending.get(result.toolCallId)!,
              ...(result.isError ? { error: result.content } : { result: result.content }),
            })
          );
          if (!success) throw new Error('Tool response was rejected');
        }
      } else await wait(session.rpc.sendMessages({ messages }));
      let idle = false,
        check = true,
        text = '',
        deltas = '';
      let stopReason: ChatResponse['stopReason'] = 'end';
      const usage = { inputTokens: 0, outputTokens: 0 };
      const pending = new Map<string, string>();
      const calls: Extract<ContentBlock, { type: 'toolCall' }>[] = [];
      for (;;) {
        if (runtime.locked) throw new Error('Locked');
        signal.throwIfAborted();
        for (const e of events.splice(0)) {
          if (e.type === 'session.error') throw e.data;
          if (e.type === 'external_tool.requested') check = true;
          if (e.type === 'session.idle') {
            idle = true;
            check = true;
          }
          if (e.type === 'assistant.message_delta' && !e.agentId) {
            deltas += e.data.deltaContent;
            emitted = true;
            yield { type: 'textDelta', text: e.data.deltaContent };
          }
          if (e.type === 'assistant.message' && !e.agentId) text += e.data.content;
          if (e.type === 'assistant.usage') {
            usage.inputTokens += e.data.inputTokens ?? 0;
            usage.outputTokens += e.data.outputTokens ?? 0;
            if (e.data.finishReason === 'length') stopReason = 'maxTokens';
            if (e.data.contentFilterTriggered) stopReason = 'refusal';
          }
        }
        if (check && !calls.length) {
          check = false;
          const { items } = await wait(session.rpc.tools.listPendingRequests());
          for (const item of items) {
            const input = item.arguments ?? {};
            if (
              item.agentId ||
              !tools.some((t) => t.name === item.toolName) ||
              !item.toolCallId ||
              !item.requestId ||
              pending.has(item.toolCallId) ||
              typeof input !== 'object' ||
              Array.isArray(input)
            )
              throw runtime.violation(session, [item.toolName]);
            pending.set(item.toolCallId, item.requestId);
            calls.push({ type: 'toolCall', id: item.toolCallId, name: item.toolName, input });
          }
        }
        if (events.length) continue;
        if (idle || calls.length) break;
        await wait(
          new Promise<void>((resolve) => {
            wake = resolve;
          })
        );
      }
      const content: ContentBlock[] = [];
      if (text || deltas) content.push({ type: 'text', text: text || deltas });
      if (calls.length) {
        for (const call of calls) {
          emitted = true;
          yield { type: 'toolCallStart', id: call.id, name: call.name };
          yield { type: 'toolCallDelta', id: call.id, inputJsonDelta: JSON.stringify(call.input) };
        }
        if (this.live.size >= 8) {
          const oldest = [...this.live][0]!;
          this.live.delete(oldest);
          await runtime.closeSession(oldest.session);
        }
        this.live.add({ session, signature, pending });
        keep = true;
        stopReason = 'toolCall';
        content.push(...calls);
      }
      yield { type: 'done', response: { model, usage, stopReason, content } };
    } catch (err) {
      const type = errorType(err);
      const disconnected = type === 'connection_closed';
      if (
        !runtime.locked &&
        !signal.aborted &&
        !emitted &&
        first &&
        (disconnected || (continued && type === 'context_limit'))
      ) {
        unsubscribe?.();
        unsubscribe = undefined;
        signal.removeEventListener('abort', cancel);
        if (session) await runtime.closeSession(session);
        session = undefined;
        if (disconnected) {
          this.live.clear();
          await runtime.stop();
        }
        yield* this.turn(request, false);
        return;
      }
      if (signal.aborted && session) void session.abort().catch(() => {});
      const error: ProviderError = signal.aborted
        ? {
            code: 'network',
            message: deadline.aborted ? 'Copilot timed out' : 'Copilot cancelled',
            retryable: false,
            ...(deadline.aborted ? { timedOut: true as const } : {}),
          }
        : runtime.locked
          ? { code: 'invalidRequest', message: runtime.locked, retryable: false }
          : copilotError(err);
      yield { type: 'error', error };
    } finally {
      unsubscribe?.();
      signal.removeEventListener('abort', cancel);
      if (session && !keep) await runtime.closeSession(session);
    }
  }
}
