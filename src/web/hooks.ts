import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { asFailure, type Failure, isLost } from './api.ts';

/**
 * What the last look at the account found (R105). `account` changes with each look that found the same person: what they see
 * is then read again too. After `failed` nothing may be shown, and only `look`, at the account first, can end that.
 */
export const Checked = createContext<{ account?: unknown; failed?: Failure | undefined; look?: () => void }>({});

/** What is being loaded now. */
export const loading = new Set<AbortController>();
const SOON = 2000;

/**
 * Loads when mounted, when `deps` change and when the account was checked. An answer that is no longer wanted is dropped,
 * and a failure drops whatever was loaded before, though while something is shown it is tried once more first. `kept` still
 * has it for a form in use, unless the right to it is gone. `lost` hears about a 403 or 404 too, where that concerns more
 * than this part.
 */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[], lost?: (error: Failure) => void) {
  const [state, setState] = useState<{ data?: T; kept?: T; error?: Failure }>({});
  const { account, failed, look } = useContext(Checked);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (failed) return setState(({ data, kept = data }) => ({ error: failed, ...(kept !== undefined && { kept }) }));
    const stop = new AbortController();
    loading.add(stop);
    const again = async (e: unknown) => {
      const error = asFailure(e);
      if (state.data === undefined || isLost(error) || error.code === 'unauthenticated') throw error;
      await new Promise((soon) => setTimeout(soon, SOON)); // a lost request or a network that is just waking up
      stop.signal.throwIfAborted();
      return load(stop.signal);
    };
    load(stop.signal).finally(() => loading.delete(stop)).catch(again).then(
      (data) => stop.signal.aborted || setState({ data }),
      (e) => {
        if (stop.signal.aborted) return;
        const error = asFailure(e);
        setState(({ data, kept = data }) => ({ error, ...(!isLost(error) && kept !== undefined && { kept }) }));
        if (isLost(error)) lost?.(error);
      },
    );
    return () => {
      loading.delete(stop);
      stop.abort();
    };
  }, [...deps, account, failed, turn]);
  const refresh = () => (failed && look ? look() : setTurn((n) => n + 1));
  return {
    ...state,
    /** Loads again behind what is shown. */
    refresh,
    /** Drops what is shown, then loads again. */
    again: () => {
      setState({});
      refresh();
    },
    /** After a failure: loads again and leaves `kept`. */
    retry: () => {
      setState(({ kept }) => (kept === undefined ? {} : { kept }));
      refresh();
    },
    fail: (error: Failure) => setState({ error }),
  };
}

/**
 * One change at a time. `lost` hears about a 403 or 404 instead of `error`. `here` tells whether the part that asked is still
 * on the screen: a late answer must not move somebody who has gone on to something else.
 */
export function useAction(lost?: (error: Failure) => void) {
  const [error, setError] = useState<Failure>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const run = async (change: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await change();
    } catch (e) {
      const failure = asFailure(e);
      if (lost && isLost(failure)) lost(failure);
      else setError(failure);
    }
    running.current = false;
    setBusy(false);
  };
  return { error, busy, run, here: () => mounted.current };
}
export type Action = ReturnType<typeof useAction>;

/** The width of an element in pixels, 0 before it is known. */
export function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const seen = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    seen.observe(ref.current!);
    return () => seen.disconnect();
  }, []);
  return [ref, width] as const;
}
