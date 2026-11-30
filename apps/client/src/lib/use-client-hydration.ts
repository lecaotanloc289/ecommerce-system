'use client';

import * as React from 'react';

/**
 * Fills state that only the browser knows: Web Storage, the address bar, the visitor's clock.
 * Pages are prerendered, so the HTML and the hydration render keep the state's initial value;
 * once mounted, `apply(read())` runs and the returned flag turns true — React's two-pass render
 * for client-only content
 * (react.dev/reference/react-dom/client/hydrateRoot#handling-different-client-and-server-content).
 *
 * Both run once, from an effect (never during render), so `read` may have side effects; the
 * functions passed on the first render are the ones used.
 */
export function useClientHydration<T>(apply: (value: T) => void, read: () => T): boolean {
  const [isHydrated, setIsHydrated] = React.useState(false);
  const applyRef = React.useRef(apply);
  const readRef = React.useRef(read);

  React.useEffect(() => {
    applyRef.current(readRef.current());
    setIsHydrated(true);
  }, []);

  return isHydrated;
}
