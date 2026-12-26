import { useEffect, useState } from 'react';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';
import { useT } from '@/i18n';

// The stream discards thinking on the first text delta. Keep it only while this turn is mounted.
export function Reasoning({ thinking }: { thinking: string | undefined }) {
  const t = useT();
  const [record, setRecord] = useState<{ start: number; text: string; seconds?: number }>();
  useEffect(() => {
    const now = Date.now();
    setRecord((old) =>
      thinking
        ? { start: old?.start ?? now, text: thinking }
        : old && old.seconds === undefined
          ? { ...old, seconds: Math.round((now - old.start) / 1000) }
          : old
    );
  }, [thinking]);
  if (!record) return null;
  return (
    <Collapsible
      key={record.seconds === undefined ? 'live' : 'done'}
      defaultOpen={record.seconds === undefined}
      className="text-sm text-muted-foreground"
    >
      <CollapsibleTrigger>
        {record.seconds === undefined ? t('chat.thinking') : t('chat.thought', { s: record.seconds })}
      </CollapsibleTrigger>
      <CollapsibleContent className="whitespace-pre-wrap border-s ps-3">{record.text}</CollapsibleContent>
    </Collapsible>
  );
}
