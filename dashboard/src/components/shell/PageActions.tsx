import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
export function PageActions({ children }: { children: ReactNode }) {
  const header = document.getElementById('page-actions');
  return header ? createPortal(children, header) : children;
}
