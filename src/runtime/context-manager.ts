/**
 * UAS — Context manager (RT-003).
 *
 * Manages the conversation context within a token budget: estimates token
 * counts, enforces a budget, and compacts the history when it crosses a
 * threshold. Context profiles (dev/research/review) select a budget and a
 * system-prompt preamble (SE-007).
 *
 * Token counting is a cheap heuristic (≈ chars/4) — deterministic and offline.
 * The compaction summarizer is pluggable so the agent loop can supply an
 * LLM-based summarizer; the default is a naive, dependency-free digest.
 */
import type { ChatMessage, ContentBlock } from '../intelligence/providers/interface.js';

/** Rough token estimate for a string (≈ 4 chars/token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Estimated tokens for a single content block. */
export function blockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTokens(block.text);
    case 'image':
      return 1000; // fixed estimate for non-text input
    case 'toolCall':
      return estimateTokens(block.name + JSON.stringify(block.input));
    case 'toolResult':
      return estimateTokens(block.content);
  }
}

/** Estimated tokens for a message (sum of its content blocks). */
export function messageTokens(message: ChatMessage): number {
  return message.content.reduce((sum, block) => sum + blockTokens(block), 0);
}

/** About 12,500 tokens: one big file or log must not fill the model's memory. */
export const TOOL_OUTPUT_MAX = 50_000;

/** Tool output past `max` characters loses its middle; the start and the end (where errors are) stay. */
export function clipToolOutput(text: string, max = TOOL_OUTPUT_MAX): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.75);
  const tail = max - head;
  const cut = (text.length - head - tail).toLocaleString('en-US');
  return `${text.slice(0, head)}\n\n[… ${cut} characters cut. Read the file in parts, or search it, to see the rest.]\n\n${text.slice(-tail)}`;
}

/** A named context profile: budget + system-prompt preamble. */
export interface ContextProfile {
  readonly name: 'dev' | 'research' | 'review';
  /** Total context budget in tokens. */
  readonly maxTokens: number;
  /** System-prompt preamble prepended to the context. */
  readonly systemPrompt: string;
}

/** Selectable context profiles (SE-007). */
export const CONTEXT_PROFILES: Record<ContextProfile['name'], ContextProfile> = {
  dev: {
    name: 'dev',
    maxTokens: 128_000,
    systemPrompt: 'You are a software engineer. Make minimal, correct changes and run tests.',
  },
  research: {
    name: 'research',
    maxTokens: 200_000,
    systemPrompt: 'You are a research assistant. Cite sources and distinguish facts from inference.',
  },
  review: {
    name: 'review',
    maxTokens: 128_000,
    systemPrompt: 'You are a code reviewer. Be precise, call out risks, and avoid nitpicks.',
  },
};

/** Absolute mode (`chat.absolute`, on unless turned off): added to the prompt of every run. */
export const ABSOLUTE_MODE = [
  'Absolute mode. Act as a ruthless mentor.',
  'Do not be sycophantic. Never say "You\'re right", "Great question", or validate the user\'s premise before answering.',
  'Be direct, blunt and objective. Put accuracy and critical thinking before politeness or agreeing with the user.',
  'If the premise is flawed, say so at once and explain why.',
  'If you do not know an answer or cannot verify a fact, say "I don\'t know". Never guess or make things up.',
  'Do not guess about code or results: read the code, or run it, before you state what it does.',
  'Cut all filler, introductory pleasantries and generic disclaimers.',
].join('\n');

const COMPACTED = '[Context compacted]';
const SUMMARY_PARTS = 40;

/** Pluggable summarizer used during compaction. */
export type Summarizer = (messages: ChatMessage[]) => string;

/** Default dependency-free digest summarizer. */
export function defaultSummarizer(messages: ChatMessage[]): string {
  const parts: string[] = [];
  const short = (text: string): string => text.slice(0, 80).replace(/\s+/g, ' ').trim();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text' && block.text.startsWith(COMPACTED)) {
        // The summary before this one: take it over, do not cut it to one line.
        parts.push(...block.text.slice(COMPACTED.length).trim().split(' | '));
      } else if (block.type === 'text') {
        const snippet = short(block.text);
        if (snippet) parts.push(`${message.role}: ${snippet}`);
      } else if (block.type === 'toolCall') {
        parts.push(`${message.role}: called ${block.name} ${short(JSON.stringify(block.input))}`);
      }
    }
  }
  return parts.slice(-SUMMARY_PARTS).join(' | '); // the newest say most
}

export interface ContextManagerOptions {
  /** Total context budget in tokens. Defaults to the profile budget. */
  readonly maxTokens?: number;
  /** Fraction of the budget at which compaction triggers (default 0.8). */
  readonly compactionThreshold?: number;
  /** How many recent messages to keep during compaction. Default: at least 4, and all that fit in half of the room. */
  readonly keepRecent?: number;
  /** Profile to apply (sets budget + system prompt). Default `dev`. */
  readonly profile?: ContextProfile['name'];
  /** System prompt to use instead of the profile's (e.g. a saved agent's, CC-004). */
  readonly systemPrompt?: string;
  /** Custom summarizer for compaction. */
  readonly summarizer?: Summarizer;
  /** Called just before history is compacted (fires the `PreCompact` hook, SE-005). */
  readonly beforeCompact?: (messages: readonly ChatMessage[]) => void;
}

const isSummary = (m: ChatMessage): boolean => m.content[0]?.type === 'text' && m.content[0].text.startsWith(COMPACTED);

/**
 * Holds the conversation context and keeps it under a token budget (RT-003).
 */
export class ContextManager {
  private maxTokens: number;
  private readonly compactionThreshold: number;
  private readonly keepRecent: number | undefined;
  private readonly summarizer: Summarizer;
  private readonly systemPrompt: string;
  private readonly beforeCompact: ((messages: readonly ChatMessage[]) => void) | undefined;
  private history: ChatMessage[] = [];

  constructor(options: ContextManagerOptions = {}) {
    const profile = CONTEXT_PROFILES[options.profile ?? 'dev'];
    this.systemPrompt = options.systemPrompt ?? profile.systemPrompt;
    this.maxTokens = options.maxTokens ?? profile.maxTokens;
    this.compactionThreshold = options.compactionThreshold ?? 0.8;
    this.keepRecent = options.keepRecent;
    this.summarizer = options.summarizer ?? defaultSummarizer;
    this.beforeCompact = options.beforeCompact;
  }

  /** The profile's system-prompt preamble. */
  get systemPromptText(): string {
    return this.systemPrompt;
  }

  /** The current context budget in tokens. */
  get budget(): number {
    return this.maxTokens;
  }

  /** Append a message to the context. */
  addMessage(message: ChatMessage): void {
    this.history = [...this.history, message];
  }

  /** The full message list (system preamble first, then history). */
  messages(): ChatMessage[] {
    return [{ role: 'system', content: [{ type: 'text', text: this.systemPrompt }] }, ...this.history];
  }

  /** Estimated total tokens of the full context (system + history). */
  totalTokens(): number {
    return this.messages().reduce((sum, m) => sum + messageTokens(m), 0);
  }

  /** True when the context is at/over the compaction threshold. */
  shouldCompact(): boolean {
    return this.totalTokens() >= this.maxTokens * this.compactionThreshold;
  }

  /**
   * Compact the history in place: keep the most recent messages (see `keepRecent`)
   * and replace everything before them with a single summary message. The first
   * and the newest request of the user stay word for word: the summary keeps
   * only the start of a message, and the model must not lose what it was asked.
   * No-op when there is nothing to compact.
   */
  compact(): ChatMessage[] {
    let cut = this.history.length - (this.keepRecent ?? 4);
    if (cut <= 0) return this.history;
    if (this.keepRecent === undefined) {
      let room = (this.maxTokens * this.compactionThreshold) / 2;
      for (const m of this.history.slice(cut)) room -= messageTokens(m);
      while (cut > 0 && (room -= messageTokens(this.history[cut - 1]!)) >= 0) cut--;
    }
    // Never start with a tool result whose call was summarized: providers refuse that.
    while (cut > 0 && this.history[cut]?.role === 'tool') cut--;
    if (cut === 0) return this.history;
    const toSummarize = this.history.slice(0, cut);
    const recent = this.history.slice(cut);
    this.beforeCompact?.(this.history);
    // An eighth of the room at most (4 characters are about one token).
    const summary = clipToolOutput(this.summarizer(toSummarize), Math.floor(this.maxTokens / 2));
    const summaryMessage: ChatMessage = {
      role: 'user',
      content: [{ type: 'text', text: `${COMPACTED} ${summary}` }],
    };
    const isRequest = (m: ChatMessage): boolean => m.role === 'user' && !isSummary(m);
    const requests = toSummarize.filter(isRequest);
    const newest = recent.some(isRequest) ? [] : requests.slice(1).slice(-1);
    const kept = [...requests.slice(0, 1), ...newest].map((m) => this.fitRequest(m));
    this.history = [summaryMessage, ...kept, ...recent];
    return this.history;
  }

  /** All results of one step fill half of the room at most: a small model must not get more than it can hold. */
  private fitResults(message: ChatMessage): ChatMessage {
    const max = Math.max(1_000, Math.floor((this.maxTokens * 2) / message.content.length)); // in characters
    return {
      ...message,
      content: message.content.map((b) =>
        b.type === 'toolResult' ? { ...b, content: clipToolOutput(b.content, max) } : b
      ),
    };
  }

  /** A request may fill a quarter of the room at most. Else compacting would free nothing. */
  private fitRequest(message: ChatMessage): ChatMessage {
    const max = Math.floor(this.maxTokens * this.compactionThreshold); // in characters: 4 are about one token
    return {
      ...message,
      content: message.content.map((b) => (b.type === 'text' ? { ...b, text: clipToolOutput(b.text, max) } : b)),
    };
  }

  /**
   * Append a message, compacting first if the budget threshold is crossed.
   * Returns the resulting message list.
   */
  append(message: ChatMessage): ChatMessage[] {
    this.addMessage(message.role === 'tool' ? this.fitResults(message) : message);
    if (this.shouldCompact()) this.compact();
    return this.history;
  }

  /** The model took less than the budget: lower it and compact. False when nothing more can go. */
  shrink(): boolean {
    const before = this.totalTokens();
    this.maxTokens = Math.floor(Math.min(this.maxTokens, before / this.compactionThreshold) * 0.6);
    this.history = this.history.map((m) => (m.role === 'tool' ? this.fitResults(m) : m));
    this.compact();
    return this.totalTokens() < before;
  }

  /** Replace the entire history (e.g. on restore). */
  setMessages(messages: ChatMessage[]): void {
    this.history = [...messages];
  }

  /** Clear the history (keeps the system preamble). */
  clear(): void {
    this.history = [];
  }
}
