import { Queue, QueueItem, QueueSection } from './ai-elements/queue';
import RunCheck from './RunCheck';
import { ArrowUp, Square, Plus, Check, ChevronDown, Image } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorTrigger,
  ModelSelectorEmpty,
} from './ai-elements/model-selector';
import { Context } from './ai-elements/context';
import { Button } from './ui/button';
import type { ModelInfo, CostInfo } from '../api/types';
import { ProviderLogo } from './ProviderLogo';
import { providerLabel } from './status';
import { MODES, modeText } from '../../../src/control/modes';
import type { ChatSummary } from '../../../src/control/chat/contract';
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import type { SlashCommand } from '../../../src/control/chat/contract';
import { complete, menuFor, rank } from '../../../src/control/tui/editor';
import { api } from '../api/client';
import { useT, type MessageKey } from '../i18n';
import { composing } from '../lib/utils';

interface Props {
  chat: ChatSummary;
  models: readonly ModelInfo[];
  cost: string;
  onModel: (id: string) => void;
  onEffort: (effort: string) => void;
  /** The model menu opened: what UAS knows about the models may be new. */
  onModelMenu: () => void;
  onMode: (mode: string) => void;
  onAddModel: () => void;
  onParallel: () => void;
  commands: readonly SlashCommand[];
  running: boolean;
  disabled: boolean;
  /** Text to start with: an example, or a message that could not be sent. Without `files`, the files stay. */
  draft: { text: string; files?: readonly { path: string; name: string }[]; n: number };
  onSend: (text: string, files: readonly string[]) => void;
  onStop: () => void;
  onProblem: (error: unknown) => void;
}

const base64 = (file: File): Promise<string> =>
  new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => fail(reader.error ?? new Error('unreadable file'));
    reader.readAsDataURL(file);
  });

/** What is typed and attached but not sent, per chat: it stays when you look at another chat or page. */
export const unsent = new Map<string, { text: string; files: readonly { path: string; name: string }[] }>();

/** The input box: Enter sends, Shift+Enter is a new line, `/` and `@` open a menu, files can be dropped or pasted. */
export function Composer({
  chat,
  models,
  cost,
  onModel,
  onEffort,
  onModelMenu,
  onMode,
  onAddModel,
  onParallel,
  commands,
  running,
  disabled,
  draft,
  onSend,
  onStop,
  onProblem,
}: Props) {
  const t = useT();
  const { id: chatId, cwd } = chat;
  const [attach, setAttach] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [usage, setUsage] = useState<CostInfo['used']>();
  const groups = new Map<string, Set<string>>();
  const logoOf = new Map<string, string>();
  for (const { provider, id } of models) {
    const label = provider ? providerLabel(provider) : t('nav.models');
    if (!groups.has(label)) groups.set(label, new Set());
    groups.get(label)!.add(id);
    if (provider) logoOf.set(label, provider);
  }
  // The same match the server makes: the full id, or a bare name typed with /model.
  const current = models.find((m) => m.id === chat.model) ?? models.find((m) => m.id.endsWith(`/${chat.model}`));
  const painters = new Set(models.filter((m) => m.makesPictures === true).map((m) => m.id));
  const efforts = current?.efforts ?? [];
  // Thinking that can only be off or on is a mode, not an effort.
  const effortLabel = t(
    efforts.length === 2 && efforts.includes('off') && efforts.includes('on') ? 'chat.thinkingMode' : 'chat.effort'
  );
  // A level of another model is not sent, so show what the model will use.
  const effort = chat.effort !== undefined && efforts.includes(chat.effort) ? chat.effort : current?.defaultEffort;
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(unsent.get(chatId)?.text ?? draft.text);
  const [cursor, setCursor] = useState(0);
  const [index, setIndex] = useState(0);
  const [closed, setClosed] = useState(false);
  const [found, setFound] = useState<readonly string[]>([]);
  const [files, setFiles] = useState(unsent.get(chatId)?.files ?? []);
  const [over, setOver] = useState(false);
  /** Enter during an answer: the message waits for its end. */
  const [queued, setQueued] = useState(false);

  const shown = useRef(draft);
  useEffect(() => {
    box.current?.focus();
    if (shown.current === draft) return;
    shown.current = draft;
    setText(draft.text);
    setCursor(draft.text.length);
    if (draft.files !== undefined) setFiles(draft.files);
  }, [draft]);
  useEffect(() => void unsent.set(chatId, { text, files }), [chatId, text, files]);
  // The box grows with the text.
  useEffect(() => {
    const el = box.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const menu = closed ? undefined : menuFor({ text, cursor });
  const query = menu?.kind === '@' ? menu.query : undefined;
  useEffect(() => {
    if (query === undefined) return setFound([]);
    let active = true;
    const timer = setTimeout(() => {
      api.chatFiles(cwd, query).then(
        (r) => active && setFound(r.files),
        () => undefined
      );
    }, 80);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [cwd, query]);
  const rows =
    menu?.kind === '/'
      ? rank(commands, menu.query, (c) => c.name).map((c) => ({
          value: `/${c.name}`,
          hint: c.kind === 'builtin' ? t(c.description as MessageKey) : c.description,
        }))
      : menu?.kind === '@'
        ? found.map((f) => ({ value: `@${f}`, hint: '' }))
        : [];

  const change = (value: string, at: number): void => {
    setText(value);
    setCursor(at);
    setIndex(0);
    setClosed(false);
  };
  const choose = (value: string): void => {
    if (menu === undefined) return;
    const next = complete({ text, cursor }, menu.from, value);
    change(next.text, next.cursor);
    box.current?.focus();
    requestAnimationFrame(() => box.current?.setSelectionRange(next.cursor, next.cursor));
  };
  const send = (value = text): void => {
    if (disabled || (value.trim() === '' && files.length === 0)) return;
    if (running) return setQueued(true);
    setQueued(false);
    onSend(
      value,
      files.map((f) => f.path)
    );
    change('', 0);
    setFiles([]);
  };
  useEffect(() => {
    if (queued && !running) send();
  });
  const add = async (list: Iterable<File>): Promise<void> => {
    try {
      for (const file of list) {
        const { path } = await api.chatUpload(chatId, file.name || 'image.png', await base64(file));
        setFiles((f) => [...f, { path, name: file.name || 'image.png' }]);
      }
    } catch (e) {
      onProblem(e);
    }
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (composing(e)) return; // Vietnamese, Japanese and other input methods use Enter themselves.
    if (rows.length > 0) {
      const row = rows[index];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        return setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        return setClosed(true);
      }
      if (row !== undefined && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && row.value !== text))) {
        e.preventDefault();
        const command = commands.find((c) => `/${c.name}` === row.value);
        if (e.key === 'Enter' && command?.kind === 'builtin') return send(row.value);
        return choose(row.value);
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && running) {
      e.preventDefault();
      setQueued(false);
      onStop();
    }
  };

  return (
    <>
      {queued && (
        <Queue role="status">
          <h3 className="px-3 pt-2 font-medium">{t('run.queued')}</h3>
          <QueueSection>
            <QueueItem>
              <RunCheck status="queued" />
              <span className="min-w-0 flex-1 truncate" dir="auto">
                {text || files.map((f) => f.name).join(', ')}
              </span>
              <span>{t('chat.queued')}</span>
            </QueueItem>
          </QueueSection>
        </Queue>
      )}
      <div
        className={over ? 'composer over' : 'composer'}
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setOver(false);
          void add(e.dataTransfer.files);
        }}
      >
        {rows.length > 0 && (
          <ul
            className="composer-menu"
            id="composer-menu"
            role="listbox"
            aria-label={t(menu?.kind === '/' ? 'chat.cmd.help' : 'chat.addFile')}
          >
            {rows.slice(0, 40).map((r, i) => (
              <li
                key={r.value}
                id={`composer-${i}`}
                role="option"
                aria-selected={i === index}
                ref={(el) => {
                  if (i === index) el?.scrollIntoView?.({ block: 'nearest' });
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(r.value);
                }}
              >
                <span className="mono">{r.value}</span>
                <span className="sub" dir="auto">
                  {r.hint}
                </span>
              </li>
            ))}
          </ul>
        )}
        {files.length > 0 && (
          <ul className="composer-files">
            {files.map((f) => (
              <li key={f.path} className="chip">
                {f.name}{' '}
                <button
                  className="link-btn"
                  aria-label={`${t('store.remove')}: ${f.name}`}
                  onClick={() => setFiles(files.filter((x) => x.path !== f.path))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={box}
          rows={2}
          dir={text ? 'auto' : undefined}
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls="composer-menu"
          aria-autocomplete="list"
          aria-activedescendant={rows.length > 0 ? `composer-${index}` : undefined}
          aria-label={t('chat.placeholder')}
          placeholder={over ? t('chat.dropHere') : t('chat.placeholder')}
          value={text}
          disabled={disabled}
          onChange={(e) => change(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(e: ClipboardEvent) => {
            if (e.clipboardData.files.length === 0) return;
            e.preventDefault();
            void add(e.clipboardData.files);
          }}
        />
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files !== null) void add([...e.target.files]);
            e.target.value = '';
          }}
        />

        <div className="composer-controls">
          <Popover open={attach} onOpenChange={setAttach}>
            <PopoverTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={disabled}
                aria-label={t('chat.addFile')}
                title={t('chat.addFile')}
              >
                <Plus />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-auto flex-col items-start p-1" align="start" side="top">
              <Button
                variant="ghost"
                onClick={() => {
                  setAttach(false);
                  picker.current?.click();
                }}
              >
                {t('chat.addFile')}
              </Button>
              {chat.parent === undefined && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setAttach(false);
                    onParallel();
                  }}
                >
                  {t('agents.run')}
                </Button>
              )}
            </PopoverContent>
          </Popover>
          <select
            id="chat-mode"
            aria-label={t('setup.approvals')}
            title={t(modeText(chat.mode).hint)}
            value={chat.mode}
            disabled={disabled}
            onChange={(e) => onMode(e.target.value)}
          >
            {MODES.map((m) => (
              <option key={m} title={t(modeText(m).hint)} value={m}>
                {t(modeText(m).label)}
              </option>
            ))}
          </select>
          <ModelSelector
            open={selecting}
            onOpenChange={(open) => {
              setSelecting(open);
              if (open) onModelMenu();
            }}
          >
            <ModelSelectorTrigger asChild>
              <button
                id="chat-model"
                role="combobox"
                aria-label={t('setup.model')}
                aria-expanded={selecting}
                aria-haspopup="listbox"
                disabled={disabled}
              >
                {current?.provider && <ProviderLogo id={current.provider} />}
                <span className="truncate">{chat.model || t('setup.model')}</span>
                <ChevronDown />
              </button>
            </ModelSelectorTrigger>
            <ModelSelectorContent title={t('store.search')} side="top" align="end">
              <ModelSelectorInput aria-label={t('store.search')} placeholder={t('store.search')} />
              <ModelSelectorList>
                <ModelSelectorEmpty>{t('store.none')}</ModelSelectorEmpty>
                {Array.from(groups, ([provider, ids]) => (
                  <ModelSelectorGroup
                    key={provider}
                    heading={
                      <span className="flex items-center gap-2">
                        {logoOf.has(provider) && <ProviderLogo id={logoOf.get(provider)!} />}
                        {provider}
                      </span>
                    }
                  >
                    {[...ids].map((id) => (
                      <ModelSelectorItem
                        key={id}
                        keywords={[provider]}
                        value={provider + ' ' + id}
                        onSelect={() => {
                          setSelecting(false);
                          onModel(id);
                        }}
                      >
                        <span className="min-w-0 truncate" title={id}>
                          {id}
                        </span>
                        {painters.has(id) && <Image role="img" aria-label={t('pic.makes')} />}
                        {chat.model === id && <Check className="ms-auto" />}
                      </ModelSelectorItem>
                    ))}
                  </ModelSelectorGroup>
                ))}
              </ModelSelectorList>
              <Button
                variant="ghost"
                className="w-full justify-start border-t"
                onClick={() => {
                  setSelecting(false);
                  onAddModel();
                }}
              >
                {t('chat.addModel')}
              </Button>
            </ModelSelectorContent>
          </ModelSelector>
          {efforts.length > 0 && (
            <select
              id="chat-effort"
              aria-label={effortLabel}
              title={effortLabel}
              value={effort ?? ''}
              disabled={disabled}
              onChange={(e) => onEffort(e.target.value)}
            >
              {effort === undefined && <option value="" disabled />}
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          )}
          <Context
            pct={chat.contextPct}
            onOpen={() => {
              void api.cost().then(
                (r) => setUsage(r.used),
                () => setUsage(undefined)
              );
            }}
          >
            <span>{t('chat.cost', { cost })}</span>
            {usage && (
              <span>
                {t('costCard.spentSinceStart')} ·{' '}
                {t('costCard.tokenBreakdown', { input: usage.inputTokens, output: usage.outputTokens })}
              </span>
            )}
          </Context>
          <button
            className="send"
            type="button"
            aria-label={t(running ? 'chat.stop' : 'chat.send')}
            title={t(running ? 'chat.stop' : 'chat.send')}
            disabled={!running && (disabled || (!text.trim() && !files.length))}
            onClick={() => (running ? onStop() : send())}
          >
            {running ? <Square /> : <ArrowUp />}
          </button>
        </div>
      </div>
    </>
  );
}
