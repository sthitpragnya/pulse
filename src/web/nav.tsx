// Moving between pages, and what has to outlive a page: a link's token and an invitation on its way through sign-in.
import { type ComponentProps, useEffect, useSyncExternalStore } from 'react';

type State = { next?: string; note?: string };

let moved = false;
/** The next heading drawn takes the focus: a new page starts there, and so does one whose controls went away. */
export const focusHeading = () => void (moved = true);
export function takeFocus(heading: HTMLElement) {
  if (moved) heading.focus({ preventScroll: true });
  moved = false;
}

const subscribe = (change: () => void) => {
  let at = location.pathname;
  const listen = () => {
    if (location.pathname !== at) focusHeading();
    at = location.pathname;
    change();
  };
  addEventListener('popstate', listen);
  return () => removeEventListener('popstate', listen);
};
export const usePath = () => useSyncExternalStore(subscribe, () => location.pathname);
export const pageState = () => (history.state ?? {}) as State;

export function go(to: string, { replace = false, ...state }: State & { replace?: boolean } = {}) {
  history[replace ? 'replaceState' : 'pushState'](state, '', to);
  scrollTo(0, 0);
  dispatchEvent(new PopStateEvent('popstate'));
}

export function Link({ to, ...props }: { to: string } & Omit<ComponentProps<'a'>, 'href' | 'onClick'>) {
  return (
    <a
      {...props}
      href={to}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // a new tab or window, as anywhere
        e.preventDefault();
        go(to);
      }}
    />
  );
}

export function Redirect({ to, next }: { to: string; next?: string }) {
  useEffect(() => go(to, { replace: true, ...(next && { next }) }), []);
  return null;
}

/** Takes `#name=...` out of the address, so that it is not left in the history or copied along. */
export function takeHash(name: string): string | null {
  const value = new URLSearchParams(location.hash.slice(1)).get(name);
  if (location.hash) history.replaceState(history.state, '', location.pathname);
  return value;
}

/** The token of this page's link. Kept for this tab only, so that a reload or a Google sign-in does not lose it. */
export function pageToken(): string | null {
  const key = `token ${location.pathname}`;
  const token = takeHash('token');
  if (token) sessionStorage.setItem(key, token);
  return token ?? sessionStorage.getItem(key);
}
export const dropToken = () => sessionStorage.removeItem(`token ${location.pathname}`);

/** Set while somebody signs in to accept an invitation. */
export const joining = {
  start: () => sessionStorage.setItem('joining', '1'),
  now: () => sessionStorage.getItem('joining') !== null,
  end: () => sessionStorage.removeItem('joining'),
};

const tabs = new BroadcastChannel('pulse');
/** All tabs share one session: the others must drop what they show when it changes. */
export const sessionChanged = () => tabs.postMessage('session');
export const onSessionChanged = (then: () => void) => {
  tabs.addEventListener('message', then);
  return () => tabs.removeEventListener('message', then);
};
