import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
window.addEventListener('popstate', notify);

/** Set while a voiceover is being made, so a click cannot lose it. */
let guard: string | null = null;
export function setLeaveGuard(message: string | null): void { guard = message; }
window.addEventListener('beforeunload', event => { if (guard) event.preventDefault(); });

export function navigate(href: string): void {
  if (guard && !window.confirm(guard)) return;
  window.history.pushState(null, '', href);
  window.scrollTo(0, 0);
  notify();
}
export function useLocation(): string {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => window.location.pathname + window.location.search,
  );
}
/** Stands in for next/link, which the original pages use. */
export default function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const click = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={click} {...rest} />;
}
