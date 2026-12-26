import { expect, it } from 'vitest';
import { createElement } from 'react';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
it('renders an Ink frame without a real terminal', () => {
  const frame = render(createElement(Text, null, 'Ready'));
  try {
    expect(frame.lastFrame()).toBe('Ready');
  } finally {
    frame.unmount();
  }
});
