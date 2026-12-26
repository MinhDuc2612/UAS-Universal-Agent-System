import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
export { Button as ConfirmationAction } from '@/components/ui/button';
export const Confirmation = ({ className, ...props }: ComponentProps<'section'>) => (
  <section className={cn('flex min-h-0 flex-col gap-3 p-4', className)} {...props} />
);
export const ConfirmationTitle = ({ className, ...props }: ComponentProps<'div'>) => (
  <div className={cn('flex flex-wrap items-center gap-2 font-medium', className)} {...props} />
);
export const ConfirmationRequest = ({ className, ...props }: ComponentProps<'div'>) => (
  <div className={cn('max-h-[35dvh] min-h-0 overflow-auto', className)} {...props} />
);
export const ConfirmationActions = ({ className, ...props }: ComponentProps<'div'>) => (
  <div className={cn('flex shrink-0 flex-wrap items-center justify-end gap-2', className)} {...props} />
);
