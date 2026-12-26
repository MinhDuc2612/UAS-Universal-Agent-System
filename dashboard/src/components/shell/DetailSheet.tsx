import type { ReactNode } from 'react';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';

/** Keep the list operable while inspecting another row or editing a memory. */
export function DetailSheet({
  open,
  title,
  onClose,
  children,
  className = 'panel',
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  if (!open) return null;
  return (
    <Sheet
      modal={false}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="max-w-[420px] overflow-y-auto dark:border-strong"
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <aside className={className} aria-label={title}>
          {children}
        </aside>
      </SheetContent>
    </Sheet>
  );
}
