import { useState, type ReactNode } from 'react';
import { PanelLeft, Search, SquarePen } from 'lucide-react';
import type { ChatSummary } from '../../../../src/control/chat/contract';
import { useT } from '@/i18n';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import RunCheck from '../RunCheck';
import { mac } from '../Shortcuts';
import logo from '@/assets/uas-logo.png';
import logoOnDark from '@/assets/uas-logo-on-dark.png';

interface Props {
  dark: boolean;
  menu: ReactNode;
  footer: ReactNode;
  live: boolean;
  chats: readonly ChatSummary[] | undefined;
  active: string | undefined;
  open: (id: string) => void;
  create: () => void;
  search: () => void;
  all: () => void;
  drawer: boolean;
  setDrawer: (open: boolean) => void;
  returnFocus: () => void;
}
export function Sidebar({
  dark,
  menu,
  footer,
  live,
  chats,
  active,
  open,
  create,
  search,
  all,
  drawer,
  setDrawer,
  returnFocus,
}: Props) {
  const t = useT();
  const [compact, setCompact] = useState(() => {
    try {
      return localStorage.getItem('uas-sidebar') === 'collapsed';
    } catch {
      return false;
    }
  });
  const toggle = () => {
    if (drawer) return setDrawer(false);
    setCompact(!compact);
    try {
      localStorage.setItem('uas-sidebar', compact ? 'expanded' : 'collapsed');
    } catch {
      /* Storage may be blocked. */
    }
  };
  const recent = chats
    ?.filter((c) => c.title)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
    .slice(0, 2);
  const sidebar = (
    <aside
      className="sidebar"
      data-compact={compact && !drawer}
      onClick={(event) => {
        if (drawer && (event.target as Element).closest('button')) setDrawer(false);
      }}
    >
      <div className="side-brand">
        <img src={dark ? logoOnDark : logo} alt="UAS" height="24" />
        <button
          title={t('nav.sidebar')}
          aria-label={t('nav.sidebar')}
          aria-expanded={!compact || drawer}
          onClick={toggle}
        >
          <PanelLeft />
        </button>
      </div>
      {chats && (
        <div className="side-tools">
          <button disabled={!live} onClick={create} title={t('chat.new')} aria-label={'+ ' + t('chat.new')}>
            <SquarePen />
            <span>{t('chat.new')}</span>
          </button>
          <button onClick={search} title={t('store.search')} aria-label={t('chat.everything')}>
            <Search />
            <span>{t('store.search')}</span>
            <kbd dir="ltr">{mac ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
        </div>
      )}
      {menu}
      {recent && (
        <section className="recents" aria-label={t('nav.recent')}>
          <h2>{t('nav.recent')}</h2>
          {recent.map((c) => (
            <button
              key={c.id}
              title={c.title}
              onClick={() => open(c.id)}
              aria-current={active === c.id ? 'true' : undefined}
            >
              <span dir="auto">{c.title}</span>
              {c.state !== 'idle' && <RunCheck status={c.state === 'working' ? 'running' : 'queued'} />}
            </button>
          ))}
          <button onClick={all}>{t('memoryView.showAll')}</button>
        </section>
      )}
      {footer}
    </aside>
  );
  return drawer ? (
    <Sheet open onOpenChange={setDrawer}>
      <SheetContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
        side={document.documentElement.dir === 'rtl' ? 'right' : 'left'}
        className="w-[272px] p-0"
        showCloseButton={false}
        aria-describedby={undefined}
      >
        <SheetTitle className="sr-only">{t('nav.primary')}</SheetTitle>
        {sidebar}
      </SheetContent>
    </Sheet>
  ) : (
    sidebar
  );
}
