/**
 * UAS — effort levels by model name, for providers whose model list does not say them.
 * From the providers' docs, checked 2026-12-24. `off` and `on` are thinking that can only be
 * turned off or on: the chat page names that dropdown "Thinking mode".
 * ponytail: a table by name, so a new model gets no dropdown until it has a row here.
 */
import type { ModelInfo } from './interface.js';

/** `open`: open models on a plain OpenAI-style endpoint (NVIDIA NIM, vLLM, SGLang, llama.cpp), not OpenRouter. */
export type Family = 'anthropic' | 'openai' | 'gemini' | 'open';
export type Efforts = { readonly efforts: readonly string[] } & Pick<ModelInfo, 'defaultEffort'>;

const levels = (list: string, defaultEffort: string): Efforts => ({ efforts: list.split(' '), defaultEffort });
const FIVE = 'low medium high xhigh max';

/** First match wins. Claude names may come with a cloud prefix or a version suffix. */
const TABLE: Record<Family, ReadonlyArray<readonly [RegExp, Efforts]>> = {
  anthropic: [
    [/claude-(opus-5-[56]|sonnet-5-6|haiku-5-5)/, levels(FIVE, 'medium')],
    [/claude-(fable|mythos|opus-5|opus-4-[78]|sonnet-5)/, levels(FIVE, 'high')],
    [/claude-(opus|sonnet)-4-6/, levels('low medium high max', 'high')],
    [/claude-opus-4-5/, levels('low medium high', 'high')],
  ],
  openai: [
    [/^gpt-6\.[23]-(astra|sol)/, levels(FIVE, 'medium')],
    [/^gpt-6(\.1)?-(terra|luna)/, levels(`none ${FIVE}`, 'medium')],
    [/^gpt-5\.5/, levels('none low medium high xhigh', 'medium')],
    [/^gpt-5\.2/, levels('none low medium high xhigh', 'none')],
    [/^gpt-5\.1/, levels('none low medium high', 'none')],
    [/^gpt-5(-(mini|nano))?(-\d|$)/, levels('minimal low medium high', 'medium')],
    [/^(o[134]|gpt-oss)(-|$)/, levels('low medium high', 'medium')],
  ],
  open: [
    // Checked live 2026-12-24 on NVIDIA NIM and llama.cpp. Qwen turns thinking off or on through
    // `chat_template_kwargs`; its `-instruct` and `-thinking` builds cannot switch, so they get none.
    [/^qwen[34](?!.*-(instruct|thinking)(-|\.|$))/, levels('off on', 'on')],
    // Inkling takes `reasoning_effort` (low ~150, medium ~340, high ~410 reasoning tokens) and cannot turn it off.
    [/^inkling/, levels('low medium high', 'medium')],
    // Not here: GLM 5.3 on NIM thinks the same with every switch, so a menu would do nothing.
  ],
  gemini: [
    [/^gemini-(4-argon|3\.8-flash|3\.1-pro)/, levels('low medium high', 'high')],
    [/^gemini-3\.1-flash-lite-image/, levels('minimal high', 'high')],
    [/^gemini-3(\.[56])?-flash/, levels('minimal low medium high', 'high')],
    [/^gemini-3-pro/, levels('low high', 'high')],
    // Gemini 2.5 thinks by budget: only off or on. 2.5 Pro cannot turn it off, so it gets none.
    [/^gemini-2\.5-flash-lite/, levels('off on', 'off')],
    [/^gemini-2\.5-flash/, levels('off on', 'on')],
  ],
};

/** The effort levels of a model, or `undefined` when it cannot reason or is not known. */
export function effortsFor(family: Family, model: string): Efforts | undefined {
  const name = model.toLowerCase();
  // `us.anthropic.claude-opus-4-6-v1:0`, `anthropic/claude-opus-4.6`, `openai/gpt-5.2`, `models/gemini-3-pro`.
  const bare = family === 'anthropic' ? name.replaceAll('.', '-') : name.slice(name.lastIndexOf('/') + 1);
  return TABLE[family].find(([pattern]) => pattern.test(bare))?.[1];
}

/** True when a known model has the level `effort` (any family: a model id names its family). */
export const hasEffort = (model: string, effort: string): boolean =>
  (Object.keys(TABLE) as Family[]).some((family) => effortsFor(family, model)?.efforts.includes(effort) === true);
