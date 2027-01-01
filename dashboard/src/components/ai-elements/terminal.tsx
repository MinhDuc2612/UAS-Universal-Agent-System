import Anser from 'anser';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { copyText } from '../../copy';
import { useT } from '@/i18n';
export function Terminal({ output, isStreaming = false }: { output: string; isStreaming?: boolean }) {
  const t = useT();
  const [copied, setCopied] = useState<string>();
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2 text-muted-foreground">
        {isStreaming && <span role="status">{t('state.running')}</span>}
        <Button
          type="button"
          className="ms-auto"
          variant="ghost"
          size="sm"
          disabled={!output}
          onClick={async () => {
            try {
              await copyText(output);
              setCopied(output);
            } catch {
              setCopied(undefined);
            }
          }}
        >
          {t(copied === output ? 'providersView.copied' : 'chat.copy')}
        </Button>
      </div>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[13px]">
        {/* Text stays React children, so tool output is never parsed as HTML. */}
        {Anser.ansiToJson(output, { use_classes: false, remove_empty: true }).map((part, i) => (
          <span
            key={i}
            style={{
              color: part.fg ? `rgb(${part.fg})` : undefined,
              backgroundColor: part.bg ? `rgb(${part.bg})` : undefined,
              fontWeight: part.decorations.includes('bold') ? 'bold' : undefined,
            }}
          >
            {part.content}
          </span>
        ))}
      </pre>
    </div>
  );
}
