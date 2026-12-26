import { cn } from '@/lib/utils';
import type { ComponentProps } from 'react';
export const Queue = ({ className, ...props }: ComponentProps<'section'>) => (
  <section className={cn('rounded-xl border bg-card text-sm', className)} {...props} />
);
export const QueueSection = ({ className, ...props }: ComponentProps<'ul'>) => (
  <ul className={cn('divide-y', className)} {...props} />
);
export type QueueItemProps = ComponentProps<'li'>;

export const QueueItem = ({ className, ...props }: QueueItemProps) => (
  <li
    className={cn(
      'group flex flex-wrap items-center gap-2 px-3 py-2 text-sm transition-colors hover:bg-muted',
      className
    )}
    {...props}
  />
);
