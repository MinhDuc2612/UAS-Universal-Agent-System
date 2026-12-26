import type { AutoChange } from '../../ecosystem/store/contract.js';
import type { ServerResponse } from 'node:http';
import { detectHardware } from '../../infrastructure/resource-cost/hardware.js';
import type { UasRuntime } from '../../runtime/factory.js';
import type { ApprovalEvent } from './approvals.js';
import type { ChatSummary, LimitRow } from '../../control/chat/contract.js';

export class ServiceEvents {
  private readonly clients = new Set<ServerResponse>();
  private timer: NodeJS.Timeout | undefined;
  private sampling = false;

  listen(res: ServerResponse) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.write(': connected\n\n');
    this.clients.add(res);
    this.timer ??= setInterval(() => void this.sample(), 5000).unref();
    res.once('close', () => {
      this.clients.delete(res);
      if (!this.clients.size) this.close();
    });
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const res of this.clients) res.end();
    this.clients.clear();
  }

  private send(type: string, data: object) {
    for (const res of this.clients) {
      if (!res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')) res.end();
    }
  }

  private async sample() {
    if (this.sampling || !this.clients.size) return;
    this.sampling = true;
    try {
      const { cpu, memory, gpus } = await detectHardware();
      this.send('resource.sample', {
        cpu: cpu.load1,
        ram: memory.totalBytes - memory.freeBytes,
        gpu: gpus.map((g) => ({ percent: g.utilizationPct, usedBytes: g.usedBytes })),
      });
    } catch {
      /* A failed hardware probe can retry at the next interval. */
    } finally {
      this.sampling = false;
    }
  }

  approval(event: ApprovalEvent) {
    const item = event.type === 'approval' ? event.approval : event;
    this.send(event.type === 'approval' ? 'approval.requested' : 'approval.resolved', {
      id: item.id,
      taskId: item.taskId,
    });
  }

  /** A chat changed. The feed is for the owner only; the title has no secrets (the engine scrubs it). */
  chat(chat: ChatSummary) {
    if (!this.clients.size) return;
    this.send('chat.status', {
      chatId: chat.id,
      title: chat.title,
      model: chat.model,
      mode: chat.mode,
      status: chat.state,
      contextPct: chat.contextPct,
      costUsd: chat.costUsd,
    });
  }

  chatRemoved(chatId: string) {
    this.send('chat.removed', { chatId });
  }

  /** UAS added or removed something in the Store by itself. */
  store(change: AutoChange) {
    this.send('store.auto', { store: change });
  }

  /** A plan or the budget is at 80% or 95%. */
  limit(limit: LimitRow) {
    this.send('limit.warning', { limit });
  }

  status(
    task: { id: string; iteration: number; ok?: boolean; modelLabel: string },
    runtime: UasRuntime,
    state: 'working' | 'waiting' | 'idle'
  ) {
    if (!this.clients.size) return;
    const { used, limits } = runtime.usage();
    this.send('chat.status', {
      taskId: task.id,
      title: 'Chat ' + task.id.slice(-6),
      model: task.modelLabel,
      status: state,
      progress: task.iteration,
      costUsd: used.costUsd,
    });
    this.send('limit.updated', {
      calls: used.calls,
      tokens: used.totalTokens,
      costUsd: used.costUsd,
      maxTokens: limits.maxTotalTokens,
      maxCostUsd: limits.maxCostUsd,
    });
    if (state === 'idle') this.send(task.ok ? 'task.done' : 'task.failed', { taskId: task.id });
  }
}
