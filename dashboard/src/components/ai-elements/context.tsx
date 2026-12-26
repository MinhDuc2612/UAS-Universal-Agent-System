import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { useT } from '@/i18n';
import type { ReactNode } from 'react';
export function Context({ pct, children, onOpen }: { pct: number; onOpen: () => void; children: ReactNode }) {
  const t = useT();
  const label = t('chat.memory', { pct });
  return (
    <HoverCard
      openDelay={150}
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <HoverCardTrigger asChild>
        <button type="button" className="grid size-8 place-items-center" aria-label={label}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" strokeWidth="2" aria-hidden>
            <circle cx="10" cy="10" r="8" stroke="var(--border-strong)" />
            <circle
              cx="10"
              cy="10"
              r="8"
              transform="rotate(-90 10 10)"
              stroke="var(--muted-foreground)"
              pathLength="100"
              strokeDasharray={Math.max(0, Math.min(100, pct)) + ' 100'}
            />
          </svg>
        </button>
      </HoverCardTrigger>
      <HoverCardContent className="grid gap-1 text-sm">
        <span>{label}</span>
        {children}
      </HoverCardContent>
    </HoverCard>
  );
}
