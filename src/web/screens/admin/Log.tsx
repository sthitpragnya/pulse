import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { Failure } from '../../api.ts';
import { Failed, LoadError, Loading } from '../../components/ui.tsx';
import { capital } from '../../format.ts';
import { useAction, useLoad } from '../../hooks.ts';

type Page<E> = { entries: E[]; next: string | null };

/** Takes the focus over from the button that brought the last page and is gone now. */
function End() {
  const end = useRef<HTMLParagraphElement>(null);
  useEffect(() => end.current!.focus({ preventScroll: true }), []);
  return <p className="mut" ref={end} tabIndex={-1}>That is everything.</p>;
}

/** A log, newest first and page by page. `read` gets the last answer's `next`; `by` is what it is filtered by. */
export function Log<E>({ read, by, lost, what, more: label, none, children }: {
  read: (after?: string, signal?: AbortSignal) => Promise<Page<E>>; by?: string; lost: (e: Failure) => void;
  what: string; more: string; none: string; children: (entries: E[]) => ReactNode;
}) {
  const { data: first, error, again } = useLoad((signal) => read(undefined, signal), [by], lost);
  const [older, setOlder] = useState<Page<E> & { to: Page<E> }>();
  const action = useAction((e) => (e.code === 'forbidden' ? lost(e) : again()));
  if (error) return <LoadError what={capital(what)} again={again} />;
  if (!first) return <Loading what={what} />;
  if (!first.entries.length) return <div className="tint"><strong>{none}</strong></div>;
  const rest = older?.to === first ? older : undefined; // a first page read again starts the list again
  const next = rest ? rest.next : first.next;
  const show = () =>
    action.run(async () => {
      const page = await read(next!);
      setOlder({ to: first, entries: [...rest?.entries ?? [], ...page.entries], next: page.next });
    });
  return (
    <>
      {children([...first.entries, ...rest?.entries ?? []])}
      <Failed error={action.error} />
      {next ? <div><button type="button" className="bt2" aria-disabled={action.busy} onClick={show}>{label}</button></div> : rest && <End />}
    </>
  );
}
