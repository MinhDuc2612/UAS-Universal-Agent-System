import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { ComponentProps } from 'react';

export type ModelSelectorProps = ComponentProps<typeof Popover>;

export const ModelSelector = (props: ModelSelectorProps) => <Popover {...props} />;

export type ModelSelectorTriggerProps = ComponentProps<typeof PopoverTrigger>;

export const ModelSelectorTrigger = (props: ModelSelectorTriggerProps) => <PopoverTrigger {...props} />;

export type ModelSelectorContentProps = ComponentProps<typeof PopoverContent> & {
  title: string;
};

export const ModelSelectorContent = ({ className, children, title, ...props }: ModelSelectorContentProps) => (
  <PopoverContent
    aria-describedby={undefined}
    className={cn('w-80 max-w-[calc(100vw-2rem)] p-0', className)}
    {...props}
  >
    <PopoverTitle className="sr-only">{title}</PopoverTitle>
    <Command label={title} className="**:data-[slot=command-input-wrapper]:h-auto">
      {children}
    </Command>
  </PopoverContent>
);

export {
  CommandEmpty as ModelSelectorEmpty,
  CommandGroup as ModelSelectorGroup,
  CommandInput as ModelSelectorInput,
  CommandList as ModelSelectorList,
  CommandItem as ModelSelectorItem,
};
