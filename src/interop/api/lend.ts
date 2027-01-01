/**
 * UAS — Lend a model to another program of the same person, such as UAS Chord.
 *
 *   POST /api/v1/models/chat   { model, messages, tools? } → SSE of `StreamEvent`
 *
 * One plain model call inside the budget: no tool runs here and no chat is kept. The other
 * program never sees a key or a plan sign-in. It ends with a `done` or an `error` event.
 */
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ChatRequest, StreamEvent } from '../../intelligence/providers/interface.js';
import { toProviderErrorFromUnknown } from '../../intelligence/providers/http.js';
import type { InferenceEngine } from '../../runtime/agent-loop.js';

/** Pictures travel inside the messages. */
export const MAX_LEND_BYTES = 32 * 1024 * 1024;

const Block = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  // Only a picture that is in the message: UAS fetches no address for another program.
  z.object({ type: z.literal('image'), url: z.string().startsWith('data:image/'), mimeType: z.string() }),
  z.object({
    type: z.literal('toolCall'),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('toolResult'),
    toolCallId: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
  }),
]);

export const LendSchema = z.strictObject({
  model: z.string().min(1).max(500),
  messages: z
    .array(z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.array(Block) }))
    .min(1),
  tools: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string(),
        parameters: z.looseObject({ type: z.literal('object') }),
      })
    )
    .optional(),
});

export async function lend(
  res: ServerResponse,
  engine: InferenceEngine,
  asked: z.infer<typeof LendSchema>
): Promise<void> {
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const send = (event: StreamEvent): void => {
    // `raw` is the provider's own answer. It stays here.
    const clean = JSON.stringify(event, (key, value: unknown) => (key === 'raw' ? undefined : value));
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${clean}\n\n`);
  };
  const alive = setInterval(() => void res.write(': \n\n'), 20_000).unref();
  const request = { ...asked, signal: gone.signal } as ChatRequest;
  try {
    if (engine.chatStream !== undefined) for await (const event of engine.chatStream(request)) send(event);
    else send({ type: 'done', response: await engine.chat(request) });
  } catch (err) {
    send({ type: 'error', error: toProviderErrorFromUnknown(err) });
  } finally {
    clearInterval(alive);
    res.end();
  }
}
