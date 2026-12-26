import { describe, expect, it } from 'vitest';
import { effortsFor } from '../../src/intelligence/providers/effort.js';

describe('effort levels by model name', () => {
  it.each([
    ['anthropic', 'claude-opus-5-6', 'low medium high xhigh max', 'medium'],
    ['anthropic', 'claude-fable-5-2', 'low medium high xhigh max', 'high'],
    ['anthropic', 'us.anthropic.claude-opus-4-6-v1:0', 'low medium high max', 'high'],
    ['anthropic', 'anthropic/claude-opus-4.5', 'low medium high', 'high'],
    ['openai', 'gpt-5.5', 'none low medium high xhigh', 'medium'],
    ['openai', 'openai/gpt-5-mini', 'minimal low medium high', 'medium'],
    ['openai', 'o3', 'low medium high', 'medium'],
    ['gemini', 'models/gemini-3-pro-preview', 'low high', 'high'],
    ['gemini', 'gemini-2.5-flash', 'off on', 'on'],
    ['gemini', 'gemini-2.5-flash-lite', 'off on', 'off'],
    // Open models: thinking turns off or on through the chat template (NIM, vLLM, llama.cpp).
    ['open', 'qwen/qwen4-35b-a3b', 'off on', 'on'],
    ['open', 'Local/Qwen4ABL', 'off on', 'on'],
    ['open', '/models/Qwen4-35B-A3B-abliterated-Q4_0-00001-of-00002.gguf', 'off on', 'on'],
    ['open', 'qwen3-32b', 'off on', 'on'],
    ['open', 'thinkingmachines/inkling-2-mini', 'low medium high', 'medium'],
  ] as const)('%s %s', (family, model, efforts, defaultEffort) => {
    expect(effortsFor(family, model)).toEqual({ efforts: efforts.split(' '), defaultEffort });
  });
  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['anthropic', 'claude-haiku-4-5'],
    ['openai', 'gpt-4o'],
    ['openai', 'gpt-4.1'],
    ['open', 'qwen/qwen3-235b-a22b-instruct-2507'],
    ['open', 'qwen/qwen3-235b-a22b-thinking-2507'],
    ['open', 'qwen2.5-coder-32b'],
    ['open', 'z-ai/glm-5.3-flash'],
    ['open', 'minimaxai/minimax-m3.1-flash'],
    ['gemini', 'gemini-2.5-pro'],
    ['gemini', 'text-embedding-004'],
  ] as const)('no levels for %s %s: it cannot reason, or cannot turn it off', (family, model) => {
    expect(effortsFor(family, model)).toBeUndefined();
  });
});
