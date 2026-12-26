import '@testing-library/jest-dom/vitest';

// jsdom has no layout observer or scrolling. Radix, cmdk and stick-to-bottom use these browser APIs.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};
