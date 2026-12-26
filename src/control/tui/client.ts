/** The terminal chat's side of the service: calls, and one live stream that comes back after a break. */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  readEvents,
  type AgentPlan,
  type ChatEvent,
  type ChatSummary,
  type ChatView,
  type FileChange,
  type SlashCommand,
} from '../chat/contract.js';
import { openService, type Call } from '../cli/client.js';
import type { CliContext } from '../cli/index.js';

export interface ModelRow {
  readonly id: string;
  readonly provider: string;
  readonly context?: number | undefined;
  /** US dollars per million tokens. */
  readonly price?: { readonly in: number; readonly out: number } | undefined;
}
export interface ChatApi {
  list(cwd?: string): Promise<readonly ChatSummary[]>;
  create(input: { cwd: string; model?: string; mode?: string }): Promise<ChatSummary>;
  get(id: string): Promise<ChatView>;
  patch(id: string, change: Record<string, unknown>): Promise<ChatSummary>;
  send(id: string, text: string, confirm?: boolean): Promise<void>;
  stop(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  answer(id: string, approval: string, decision: 'approve' | 'always' | 'deny'): Promise<void>;
  compact(id: string): Promise<void>;
  undo(id: string, turnId: string, confirm?: boolean): Promise<readonly string[]>;
  agents(id: string, plan: AgentPlan): Promise<void>;
  /** What an agent changed. */
  changes(id: string): Promise<readonly FileChange[]>;
  merge(id: string): Promise<readonly string[]>;
  commands(cwd: string): Promise<readonly SlashCommand[]>;
  files(cwd: string, query: string): Promise<readonly string[]>;
  models(): Promise<readonly ModelRow[]>;
  /** Is the fox on? With `on`, turn it on or off. */
  fox(on?: boolean): Promise<boolean>;
  /** Until `signal` ends it. `onLost(true)` when the service is gone, `onLost(false)` when it is back. */
  follow(
    id: string,
    onEvent: (event: ChatEvent) => void,
    onLost: (lost: boolean) => void,
    signal: AbortSignal
  ): Promise<void>;
}

const WAITS = [500, 2000, 5000];

export async function chatClient(ctx: CliContext): Promise<ChatApi> {
  let service = await openService(ctx);
  const call: Call = (...args) => service.call(...args);
  const at = (id: string, rest = ''): string => `chats/${encodeURIComponent(id)}${rest}`;
  return {
    list: async (cwd) =>
      (
        await call<{ chats: ChatSummary[] }>(
          `chats?limit=200${cwd !== undefined ? `&cwd=${encodeURIComponent(cwd)}` : ''}`
        )
      ).chats,
    create: async (input) => (await call<{ chat: ChatSummary }>('chats', 'POST', input)).chat,
    get: async (id) => (await call<{ chat: ChatView }>(at(id))).chat,
    patch: async (id, change) => (await call<{ chat: ChatSummary }>(at(id), 'PATCH', change)).chat,
    send: async (id, text, confirm = false) =>
      void (await call(at(id, '/messages'), 'POST', { text, confirm }, 60_000)),
    remove: async (id) => void (await call(at(id), 'DELETE')),
    stop: async (id) => void (await call(at(id, '/stop'), 'POST', {})),
    answer: async (id, approval, decision) =>
      void (await call(at(id, '/approvals'), 'POST', { id: approval, decision })),
    compact: async (id) => void (await call(at(id, '/compact'), 'POST', {}, 180_000)),
    undo: async (id, turnId, confirm = false) =>
      (await call<{ files: string[] }>(at(id, '/undo'), 'POST', { turnId, confirm })).files,
    agents: async (id, plan) => void (await call(at(id, '/agents'), 'POST', { ...plan }, 120_000)),
    changes: async (id) => (await call<{ changes: FileChange[] }>(at(id, '/changes'))).changes,
    merge: async (id) => (await call<{ files: string[] }>(at(id, '/merge'), 'POST', {}, 120_000)).files,
    commands: async (cwd) =>
      (await call<{ commands: SlashCommand[] }>(`chats/commands?cwd=${encodeURIComponent(cwd)}`)).commands,
    files: async (cwd, q) =>
      (await call<{ files: string[] }>(`chats/files?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}`)).files,
    models: async () => {
      type Raw = { id: string; provider?: string; maxContextTokens?: number };
      type Price = { inputPerMTokens: number; outputPerMTokens: number };
      const r = await call<{ models: Raw[]; prices?: Record<string, Price> }>('models');
      return r.models.map((m) => {
        const p = r.prices?.[m.id];
        return {
          id: m.id,
          provider: m.provider ?? '',
          context: m.maxContextTokens,
          price: p === undefined ? undefined : { in: p.inputPerMTokens, out: p.outputPerMTokens },
        };
      });
    },
    fox: async (on) => {
      if (on === undefined) return (await call<{ fox?: boolean }>('settings/fox')).fox === true;
      await call('settings', 'POST', { fox: on });
      return on;
    },
    async follow(id, onEvent, onLost, signal) {
      let failures = 0;
      while (!signal.aborted) {
        try {
          const res = await fetch(`${service.baseUrl}/api/v1/${at(id, '/stream')}`, {
            headers: { authorization: `Bearer ${service.token}` },
            redirect: 'error',
            signal,
          });
          if (res.status === 404) return; // the chat was deleted
          if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`);
          if (failures > 0) onLost(false);
          failures = 0;
          // Each connection starts with the whole chat, so nothing is missed after a break.
          for await (const event of readEvents(res.body)) {
            onEvent(event);
            // Node can lose the signal of a long answer when it cleans its memory, and would wait forever.
            if (signal.aborted) return;
          }
        } catch {
          // Handled below: a lost connection and an ended one are the same.
        }
        if (signal.aborted) return;
        failures++;
        if (failures === WAITS.length) onLost(true);
        await sleep(WAITS[Math.min(failures, WAITS.length) - 1], undefined, { signal }).catch(() => undefined);
        if (failures < WAITS.length || signal.aborted) continue;
        // It stopped (an update, a crash): start it again. The chat is saved, so it goes on.
        await openService(ctx).then(
          (s) => (service = s),
          () => undefined
        );
      }
    },
  };
}
