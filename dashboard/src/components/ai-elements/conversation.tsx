import { cn } from '@/lib/utils';
import type { ComponentProps } from 'react';
import { StickToBottom } from 'use-stick-to-bottom';
export type ConversationProps = ComponentProps<typeof StickToBottom>;

export const Conversation = ({ className, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn('relative min-h-0 flex-1 overflow-y-hidden', className)}
    initial="instant"
    resize="instant"
    role="log"
    {...props}
  />
);

export type ConversationContentProps = ComponentProps<typeof StickToBottom.Content>;

export const ConversationContent = ({ className, ...props }: ConversationContentProps) => (
  <StickToBottom.Content className={cn('mx-auto flex max-w-[720px] flex-col gap-6 py-6', className)} {...props} />
);
