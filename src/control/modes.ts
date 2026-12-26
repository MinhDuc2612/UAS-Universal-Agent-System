/** The approval modes in the order the user sees them, with the keys of their texts. */
export const MODES = ['ask', 'auto-edit', 'auto', 'plan', 'full-auto'] as const;
export type Mode = (typeof MODES)[number];

export const MODE_TEXT = {
  ask: { label: 'setup.ask', hint: 'setup.hint.ask' },
  'auto-edit': { label: 'setup.auto-edit', hint: 'setup.hint.auto-edit' },
  auto: { label: 'setup.auto', hint: 'setup.hint.auto' },
  plan: { label: 'setup.plan', hint: 'setup.hint.plan' },
  'full-auto': { label: 'setup.full-auto', hint: 'setup.hint.full-auto' },
} as const;
export const modeText = (mode: string): (typeof MODE_TEXT)[Mode] => MODE_TEXT[mode as Mode] ?? MODE_TEXT.ask;
