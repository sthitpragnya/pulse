// The small parts every screen is made of.
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { type Failure, words } from '../api.ts';
import { capital, nameOf } from '../format.ts';
import type { Action } from '../hooks.ts';
import { Link, takeFocus, toHeading } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';

const Warn = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 1 15.5 14.5H.5Z" fill="var(--red)" />
    <path d="M8 6v4M8 11.5v1.5" stroke="#fff" strokeWidth="1.6" />
  </svg>
);
const Clock = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="var(--brown)" strokeWidth="2" />
    <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="var(--brown)" strokeWidth="1.6" />
  </svg>
);
export const Fire = ({ children }: { children: ReactNode }) => <span className="fire"><Warn />{children}</span>;
export const Stale = ({ children }: { children: ReactNode }) => <span className="stale"><Clock />{children}</span>;

/** The page's one h1, which also names the browser tab. */
export function Head({ title, children, action, back }: { title: string; children?: ReactNode; action?: ReactNode; back?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title}, Pulse`;
    takeFocus(heading.current!);
  });
  return (
    <header className={back ? 'head long' : 'head'}>
      <div>
        {back}
        <h1 tabIndex={-1} ref={heading}>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {action}
    </header>
  );
}

export const Say = ({ children }: { children: ReactNode }) => <p role="status" className="say">{children}</p>;
export const Loading = ({ what }: { what: string }) => <p role="status">Loading {what}…</p>;
export const Alert = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="bad"><Fire>{''}</Fire>{children}</p>
);
export const LoadError = ({ what, again }: { what: string; again: () => void }) => (
  <>
    <Alert>{what} did not load.</Alert>
    <div>
      <button type="button" className="bt2" onClick={() => { flushSync(again); toHeading(); }}>Try again</button>
    </div>
  </>
);
/**
 * A page that was loaded before. While that cannot be confirmed only what can be typed in stays in view (R105), with what
 * was typed and the focus.
 */
export const Kept = ({ load, title, what, children }: {
  load: { data?: unknown; error?: Failure | undefined; retry: () => void }; /** Unless the page keeps its heading itself. */ title?: string; what: string; children: ReactNode;
}) => (
  <>
    {load.data === undefined && (load.error
      ? <>{title && <Head title={title} />}<LoadError what={capital(what)} again={load.retry} /></>
      : <Loading what={what} />)}
    <div className={load.data === undefined ? 'kept unsure' : 'kept'}>{children}</div>
  </>
);
export const Failed = ({ error, own }: { error: Failure | undefined; own?: Parameters<typeof words>[1] }) =>
  error && <Alert>{words(error, own)}</Alert>;

export const NoAccess = () => (
  <div className="tint">
    <strong>You can’t see any metric yet.</strong> Ask an admin to give you access. Metrics show up here as soon as they do.
  </div>
);
/** The same for a page that does not exist, one for admins, and a metric that is hidden, gone or never was. */
export const NotAvailable = () => (
  <>
    <Head title="Not available">This page is for admins, or does not exist.</Head>
    <div><Link to={paths.explore} className="bt2">Go to Explore</Link></div>
  </>
);

type FieldProps = { label: string; hint?: string; error?: string | undefined } & ComponentProps<'input'>;
export function Field({ label, hint, error, ...input }: FieldProps) {
  const id = useId();
  return (
    <>
      <label className="f">
        {label}
        <input {...input} {...(error && { 'aria-invalid': true, 'aria-describedby': id })} />
        {hint && <small>{hint}</small>}
      </label>
      {error && <p id={id} role="alert"><Fire>{error}</Fire></p>}
    </>
  );
}

/** Where a password is chosen (R84). The server's reason for refusing one stands at the field. */
export const NewPassword = ({ label = 'Password', error }: { label?: string; error: Failure | undefined }) => (
  <Field
    label={label}
    name="password"
    type="password"
    autoComplete="new-password"
    required
    minLength={12}
    maxLength={200}
    hint="At least 12 characters. Use three or more unrelated words."
    error={refusedPassword(error) ? error!.shown : undefined}
  />
);
export const refusedPassword = (error: Failure | undefined) => error?.code === 'invalid' && !!error.shown;

export const TimeZone = ({ zones, value, onChange }: { zones: string[]; value: string; onChange?: (zone: string) => void }) => (
  <label className="f grow">
    Time zone
    <select name="timeZone" defaultValue={value} onChange={(e) => onChange?.(e.target.value)}>
      {zones.map((zone) => <option key={zone}>{zone}</option>)}
    </select>
  </label>
);

/** A submit button that keeps the focus while its form is being sent. */
export const Submit = ({ action, className = 'btn', children }: { action: Action; className?: string; children: ReactNode }) => (
  <button className={className} aria-disabled={action.busy}>{children}</button>
);

type FormProps = Omit<ComponentProps<'form'>, 'onSubmit'> & {
  send: (fields: Record<string, string>, data: FormData, form: HTMLFormElement) => void;
};
export const Form = ({ send, ...form }: FormProps) => (
  <form
    className="col"
    {...form}
    onSubmit={(e) => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      send(Object.fromEntries(data) as Record<string, string>, data, e.currentTarget);
    }}
  />
);

type Person = { id: string; name: string | null; email: string };
const SHORT = 8;
/** Ticks people, as checkboxes called `name`. Those ticked at first or since are always listed, of the others the first who match. */
export function People({ legend, name, people, first, children }: {
  legend: string; name: string; people: Person[]; /** Ids. */ first: string[]; children?: ReactNode;
}) {
  const [q, setQ] = useState('');
  const [ticked, setTicked] = useState(new Map(first.map((id) => [id, true])));
  const typed = q.trim().toLowerCase();
  const others = people.filter((p) => !ticked.has(p.id));
  const found = others.filter((p) => `${p.name ?? ''} ${p.email}`.toLowerCase().includes(typed));
  const listed = new Set(found.slice(0, SHORT));
  return (
    <fieldset className="set">
      <legend>{legend}</legend>
      {(q || others.length > SHORT) && (
        <div className="form">
          <Field
            label="Find a person"
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} // it would send the form around it
          />
        </div>
      )}
      <div className="cks">
        {people.filter((p) => ticked.has(p.id) || listed.has(p)).map((p) => (
          <label className="ck" key={p.id}>
            <input type="checkbox" name={name} value={p.id} checked={!!ticked.get(p.id)} onChange={(e) => setTicked(new Map(ticked).set(p.id, e.target.checked))} />
            <span>{nameOf(p)}{p.name && <><br /><span className="mut">{p.email}</span></>}</span>
          </label>
        ))}
      </div>
      <p role="status" className="mut">
        {q && !found.length ? 'Nobody else matches.' : found.length > SHORT && `${found.length - SHORT} more. Type a name or email to find them.`}
      </p>
      {children}
    </fieldset>
  );
}

/** Asks before something that cannot simply be undone. */
export function Confirm({ title, children, yes, no, onYes, onNo }: {
  title: string; children: ReactNode; yes: string; no: string; onYes: () => void; onNo: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    dialog.current!.showModal();
    safe.current!.focus();
  }, []);
  useEffect(() => {
    // The second press of a double click was meant for what was here before.
    setReady(false);
    const soon = setTimeout(() => setReady(true), 500);
    return () => clearTimeout(soon);
  }, [title]);
  return (
    <dialog ref={dialog} aria-labelledby={id} onClose={(e) => { if (e.currentTarget.returnValue !== 'yes') onNo(); }}>
      <div className="col">
        <h2 id={id}>{title}</h2>
        {children}
        <div className="acts">
          <button type="button" className="red" aria-disabled={!ready} onClick={() => { if (ready) { dialog.current!.close('yes'); onYes(); } }}>{yes}</button>
          <button type="button" className="bt2" ref={safe} onClick={() => dialog.current!.close()}>{no}</button>
        </div>
      </div>
    </dialog>
  );
}
