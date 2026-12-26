import { describe, expect, it } from 'vitest';
import type { ChatMessage, ContentBlock } from '../../../src/intelligence/providers/interface.js';
import {
  CONTEXT_PROFILES,
  ContextManager,
  clipToolOutput,
  blockTokens,
  estimateTokens,
  messageTokens,
} from '../../../src/runtime/context-manager.js';

function textMsg(role: 'user' | 'assistant', text: string): ChatMessage {
  return { role, content: [{ type: 'text', text }] };
}

describe('token estimation (RT-003)', () => {
  it('estimates ≈ chars/4', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });

  it('counts content blocks', () => {
    const block: ContentBlock = { type: 'text', text: 'x'.repeat(400) };
    expect(blockTokens(block)).toBe(100);
    expect(blockTokens({ type: 'image', url: 'u', mimeType: 'image/png' })).toBe(1000);
  });

  it('counts a message as the sum of its blocks', () => {
    const msg: ChatMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'a'.repeat(400) },
        { type: 'text', text: 'b'.repeat(400) },
      ],
    };
    expect(messageTokens(msg)).toBe(200);
  });
});

describe('context manager (RT-003)', () => {
  it('prepends the profile system prompt', () => {
    const cm = new ContextManager({ profile: 'dev', maxTokens: 1000 });
    const msgs = cm.messages();
    expect(msgs[0]?.role).toBe('system');
    expect(msgs[0]?.content[0]).toMatchObject({ type: 'text' });
  });

  it('appends messages and reports total tokens', () => {
    const cm = new ContextManager({ maxTokens: 10_000 });
    cm.append(textMsg('user', 'a'.repeat(400)));
    cm.append(textMsg('assistant', 'b'.repeat(400)));
    // system prompt + 2 messages of 100 tokens each
    expect(cm.totalTokens()).toBeGreaterThan(200);
  });

  it('compacts when the budget threshold is crossed', () => {
    const cm = new ContextManager({ maxTokens: 1000, compactionThreshold: 0.5, keepRecent: 2 });
    // Add enough messages to cross 500 tokens.
    for (let i = 0; i < 10; i++) {
      cm.append(textMsg(i % 2 === 0 ? 'user' : 'assistant', `msg ${i} ` + 'x'.repeat(300)));
    }
    // After compaction, history is summary + the first task + keepRecent (2), and what came after.
    const history = cm.messages().slice(1);
    expect(history.length).toBeLessThan(6);
    expect(JSON.stringify(history[1])).toContain('msg 0 ');
    expect(JSON.stringify(history.at(-1))).toContain('msg 9 ');
    expect(history[0]?.content[0]).toMatchObject({ type: 'text' });
    const first = history[0]?.content[0] as { type: 'text'; text: string };
    expect(first.text).toContain('Context compacted');
  });

  it('stays under budget after compaction', () => {
    const cm = new ContextManager({ maxTokens: 1000, compactionThreshold: 0.5, keepRecent: 1 });
    for (let i = 0; i < 30; i++) {
      cm.append(textMsg(i % 2 === 0 ? 'user' : 'assistant', 'y'.repeat(400)));
    }
    expect(cm.totalTokens()).toBeLessThan(1000);
  });

  it('keeps the first and the newest request word for word, however often it compacts', () => {
    const cm = new ContextManager({ maxTokens: 2000, compactionThreshold: 0.5, keepRecent: 2 });
    const task = `Build the parser. ${'detail '.repeat(40)}END-OF-TASK`;
    const next = `Now go on. ${'more '.repeat(40)}END-OF-NEXT`;
    const work = (): void => {
      for (let i = 0; i < 30; i++) cm.append(textMsg('assistant', 'z'.repeat(400)));
    };
    cm.append(textMsg('user', task));
    work();
    cm.append(textMsg('user', next));
    work();
    const texts = cm.messages().map((m) => (m.content[0] as { text: string }).text);
    expect(texts.filter((t) => t === task)).toHaveLength(1);
    expect(texts.filter((t) => t === next)).toHaveLength(1);
    expect(texts.indexOf(task)).toBeLessThan(texts.indexOf(next));
    expect(texts.filter((t) => t.startsWith('[Context compacted]'))).toHaveLength(1);
    expect(cm.totalTokens()).toBeLessThan(2000);
  });

  it('cuts the middle of a request that is too big for the budget, so compacting still helps', () => {
    const cm = new ContextManager({ maxTokens: 2000, compactionThreshold: 0.5, keepRecent: 1 });
    cm.append(textMsg('user', `START${'q'.repeat(20_000)}FINISH`));
    cm.append(textMsg('assistant', 'ok'));
    const text = JSON.stringify(cm.messages().slice(1));
    expect(text).toContain('START');
    expect(text).toContain('FINISH');
    expect(cm.totalTokens()).toBeLessThan(1000);
  });

  it('exposes selectable profiles (SE-007)', () => {
    expect(Object.keys(CONTEXT_PROFILES)).toEqual(['dev', 'research', 'review']);
    const dev = new ContextManager({ profile: 'dev' });
    const research = new ContextManager({ profile: 'research' });
    expect(dev.budget).toBe(CONTEXT_PROFILES.dev.maxTokens);
    expect(research.budget).toBe(CONTEXT_PROFILES.research.maxTokens);
    expect(dev.systemPromptText).not.toBe(research.systemPromptText);
  });
});

describe('clipToolOutput', () => {
  it('keeps short output and cuts the middle of long output, saying how much is gone', () => {
    expect(clipToolOutput('small')).toBe('small');
    const long = `HEAD${'x'.repeat(100_000)}TAIL`;
    const cut = clipToolOutput(long, 1_000);
    expect(cut.length).toBeLessThan(1_200);
    expect(cut.startsWith('HEAD')).toBe(true);
    expect(cut.endsWith('TAIL')).toBe(true);
    expect(cut).toMatch(/99,\d{3} characters cut/);
  });
});
