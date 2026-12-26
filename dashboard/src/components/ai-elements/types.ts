import type { ChatItem } from '../../../../src/control/chat/contract';
export type ToolState = 'pending' | 'running' | 'waiting' | 'done' | 'error' | 'denied';
export type ToolItem = Extract<ChatItem, { type: 'tool' }>;
export function toolState(item: ToolItem): Extract<ToolState, 'running' | 'done' | 'error'> {
  return item.ok === undefined ? 'running' : item.ok ? 'done' : 'error';
}
