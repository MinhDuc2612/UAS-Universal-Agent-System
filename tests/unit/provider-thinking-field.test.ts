import { expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResponse } from '../../src/intelligence/providers/interface.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';

const call = { index: 0, id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } };
const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'go' }] };

for (const field of ['reasoning', 'reasoning_content'] as const) {
  for (const stream of [false, true]) {
    it(`gives the model its thinking back in the field it came in: ${field}${stream ? ', streamed' : ''}`, async () => {
      const sent: string[] = [];
      const whole = { choices: [{ message: { content: null, [field]: 'I pick 7', tool_calls: [call] } }] };
      const parts = [{ [field]: 'I pick' }, { [field]: ' 7' }, { tool_calls: [call] }]
        .map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
        .concat('data: [DONE]\n\n')
        .join('');
      const fetch = vi.fn(async (_url: string, init?: { body?: string }) => {
        sent.push(init?.body ?? '');
        return new Response(init?.body?.includes('"stream":true') ? parts : JSON.stringify(whole));
      });
      const adapter = new OpenAIAdapter({ apiKey: 'test', fetch });

      let answer: ChatResponse | undefined;
      let shown = '';
      if (!stream) answer = await adapter.chat({ model: 'm', messages: [user] });
      else
        for await (const e of adapter.chatStream({ model: 'm', messages: [user] })) {
          if (e.type === 'thinkingDelta') shown += e.text;
          if (e.type === 'done') answer = e.response;
        }
      if (stream) expect(shown).toBe('I pick 7');

      const result: ChatMessage = { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'c1', content: 'ok' }] };
      await adapter.chat({ model: 'm', messages: [user, { role: 'assistant', content: answer!.content }, result] });
      const body = JSON.parse(sent[1]!) as { messages: Array<Record<string, unknown>> };
      expect(body.messages[1]![field]).toBe('I pick 7');
    });
  }
}
