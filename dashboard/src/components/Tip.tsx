import { useId, useState } from 'react';
import { useT, type MessageKey } from '../i18n';

/** The hard words of UAS, each in one short line. */
const TERMS = {
  skill: 'term.skill',
  agent: 'term.agent',
  command: 'term.command',
  hook: 'term.hook',
  plugin: 'term.plugin',
  mcp: 'term.mcp',
  rule: 'term.rule',
  workflow: 'term.workflow',
  context: 'term.context',
  model: 'term.model',
  provider: 'term.provider',
  worktree: 'term.worktree',
  sandbox: 'term.sandbox',
  signature: 'term.signature',
  token: 'term.token',
  key: 'term.key',
  policy: 'term.policy',
  audit: 'term.audit',
  routing: 'term.routing',
  budget: 'term.budget',
  memory: 'term.memory',
  session: 'term.session',
  compact: 'term.compact',
  diff: 'term.diff',
  local: 'term.local',
  service: 'term.service',
  marketplace: 'term.marketplace',
  mode: 'term.mode',
  trace: 'term.trace',
} as const satisfies Record<string, MessageKey>;
export type Term = keyof typeof TERMS;
export const isTerm = (name: string): name is Term => Object.hasOwn(TERMS, name);

/** A small "?" beside a hard word. A click or Enter shows what it means; Esc or leaving hides it. */
export function Tip({ term }: { term: Term }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <span className="tip">
      <button
        type="button"
        aria-label={t('tip.what')}
        aria-expanded={open}
        aria-controls={id}
        onClick={(e) => {
          e.preventDefault(); // Inside a label or a summary, it must do nothing else.
          setOpen(!open);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !open) return;
          e.stopPropagation();
          setOpen(false);
        }}
      >
        ?
      </button>
      <span id={id} aria-live="polite" className={open ? 'tip-text' : undefined}>
        {open && t(TERMS[term])}
      </span>
    </span>
  );
}
