import type { MessageKey } from '../i18n';

const BASE = 'https://github.com/MinhDuc2612/UAS---Universal-Agent-System/blob/main/docs/guides';

/** The short guides, in the order a new user needs them. */
export const GUIDES: readonly { readonly label: MessageKey; readonly url: string }[] = [
  { label: 'help.start', url: `${BASE}/start-here.md` },
  { label: 'help.chat', url: `${BASE}/chat.md` },
  { label: 'help.add', url: `${BASE}/add-a-skill.md` },
  { label: 'help.mcp', url: `${BASE}/add-an-mcp-server.md` },
  { label: 'help.modes', url: `${BASE}/approval-modes.md` },
  { label: 'agents.run', url: `${BASE}/agents.md` },
  { label: 'help.notch', url: `${BASE}/notch.md` },
  { label: 'help.fix', url: `${BASE}/fix-problems.md` },
];
