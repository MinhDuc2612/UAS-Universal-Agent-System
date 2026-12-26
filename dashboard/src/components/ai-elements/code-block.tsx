import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
export function CodeBlock({ code, className, ...props }: ComponentProps<'pre'> & { code: string }) {
  return (
    <pre
      className={cn('max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[13px]', className)}
      {...props}
    >
      {code}
    </pre>
  );
}
