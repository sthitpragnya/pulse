// The one way to the server: sends what the contract takes, and parses every answer with the contract's schema.
import type { z } from 'zod';
import type { ErrorCode } from '../contracts/access.ts';
import { api, apiError } from '../contracts/api.ts';

type Api = typeof api;
export type Route = keyof Api;
export type Reply<R extends Route> = z.output<Api[R]['response']>;

export class Failure extends Error {
  readonly code: ErrorCode;
  /** The server's own words, safe to show. */
  readonly shown: string | undefined;
  constructor(code: ErrorCode, shown?: string) {
    super(shown ?? code);
    this.code = code;
    this.shown = shown;
  }
}
export const asFailure = (error: unknown) => (error instanceof Failure ? error : new Failure('internal'));
/** The thing is gone, or the right to it: whatever was loaded must go too. */
export const isLost = (error: Failure | undefined) => error?.code === 'not_found' || error?.code === 'forbidden';

/** `lost` is called when the session has ended; main.tsx sets it while somebody is signed in. */
export const session = { lost: () => {} };
/** Here a 401 is an answer to show, not a session that ended. */
const ANSWERS_401: Route[] = ['GET /api/me', 'POST /auth/login', 'POST /auth/accept-invite'];

/** Given up, these can simply be tried again. */
const ONLY_ANSWER: Route[] = ['POST /api/ask', 'POST /api/admin/preview', 'POST /api/admin/connections/:id/test'];

export async function call<R extends Route>(
  route: R,
  send: z.input<Api[R]['request']>,
  { path = {}, signal }: { path?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Reply<R>> {
  const [method, pattern] = route.split(' ') as [string, string];
  let url = pattern.replace(/:(\w+)/g, (_, key) => encodeURIComponent(path[key]!));
  const init: RequestInit = { method, cache: 'no-store' };
  if (method === 'GET') {
    const query = new URLSearchParams(Object.entries(send as Record<string, string>).filter(([, v]) => v !== undefined));
    if (query.size) url += `?${query}`;
  } else {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(send);
  }
  let response: Response;
  let body: unknown;
  const stop = new AbortController();
  const abort = () => stop.abort();
  let late = false;
  const limit = setTimeout(() => { late = true; abort(); }, method === 'GET' ? 30_000 : 90_000); // Ask may take 60 s, a preview 30
  signal?.addEventListener('abort', abort);
  try {
    signal?.throwIfAborted();
    response = await fetch(url, { ...init, signal: stop.signal });
    body = await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new Failure('internal', late && method !== 'GET' && !ONLY_ANSWER.includes(route) ? 'No answer came. It may have gone through: check before you try again.' : undefined);
  } finally {
    clearTimeout(limit);
    signal?.removeEventListener('abort', abort);
  }
  signal?.throwIfAborted();
  if (!response.ok) {
    const { data } = apiError.safeParse(body);
    if (data?.error === 'unauthenticated' && !ANSWERS_401.includes(route)) {
      session.lost();
      return new Promise<never>(() => {}); // the page that asked is on its way out
    }
    throw new Failure(data?.error ?? 'internal', data?.message);
  }
  const parsed = api[route].response.safeParse(body);
  if (!parsed.success) throw new Failure('internal');
  return parsed.data as Reply<R>;
}

const WORDS: Record<ErrorCode, string> = {
  invalid: 'That can’t be saved as it is. Check what you entered.',
  unauthenticated: 'Please sign in again.',
  forbidden: 'Your access has changed, so nothing was saved.',
  not_found: 'That is no longer there, so nothing was saved.',
  conflict: 'Someone else changed this at the same time. Please try again.',
  last_admin: 'This is the only admin. Make someone else an admin first.',
  rate_limited: 'Too many tries. Wait 15 minutes, then try again.',
  internal: 'Something went wrong. Please try again.',
};
/** The server's words, or the screen's own for a code, or the usual ones. */
export const words = (error: Failure, own: Partial<Record<ErrorCode, string>> = {}) =>
  error.shown ?? own[error.code] ?? WORDS[error.code];
