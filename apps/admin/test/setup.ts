import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// Portal pages are `React.lazy` chunks (router/portals.tsx): the first test of a file that renders
// one waits for Vite to transform that page's module graph, which takes over the default 1 s
// `findBy*` / `waitFor` timeout on a loaded CI runner. Later renders hit the module cache.
configure({ asyncUtilTimeout: 5000 });

// Vitest runs without globals, so Testing Library's auto-cleanup is not registered.
afterEach(() => {
  cleanup();
});

// jsdom has no ResizeObserver; Radix primitives (Checkbox, Switch) measure with it.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub;
