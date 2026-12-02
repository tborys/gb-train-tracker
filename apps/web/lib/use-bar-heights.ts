import { useCallback } from 'react';

/**
 * Publishes the heights of the app's top bar (title, paused banner) and bottom
 * bar (search, attribution) as --top-h and --bottom-h, so the phone bottom
 * sheet always fits between them and never covers either.
 */
export function useBarHeights() {
  return useCallback((app: HTMLElement | null) => {
    if (!app) return;
    const bars = () => [app.querySelector<HTMLElement>(':scope > .top'), app.querySelector<HTMLElement>(':scope > .bottom')] as const;
    const update = () => {
      const [top, bottom] = bars();
      app.style.setProperty('--top-h', `${top?.offsetHeight ?? 0}px`);
      app.style.setProperty('--bottom-h', `${bottom?.offsetHeight ?? 0}px`);
    };
    const ro = new ResizeObserver(update);
    for (const el of bars()) if (el) ro.observe(el);
    update();
    return () => ro.disconnect();
  }, []);
}
