import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import type { ToolState } from './types';

export const Tool = ({ state, className, ...props }: ComponentProps<typeof Collapsible> & { state: ToolState }) => (
  <Collapsible
    data-tool-state={state}
    className={cn('min-w-0 overflow-hidden rounded-xl border bg-card text-sm', className)}
    {...props}
  />
);
export const ToolHeader = ({ children, ...props }: ComponentProps<typeof CollapsibleTrigger>) => (
  <CollapsibleTrigger
    className="group flex w-full items-center gap-2 px-4 py-3 text-start font-medium hover:bg-muted"
    {...props}
  >
    {children}
    <ChevronDown className="ms-auto group-data-[state=open]:rotate-180" />
  </CollapsibleTrigger>
);
export const ToolContent = ({ className, ...props }: ComponentProps<typeof CollapsibleContent>) => (
  <CollapsibleContent className={cn('border-t p-4', className)} {...props} />
);
