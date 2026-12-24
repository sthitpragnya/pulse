// What the admin screens have in common.
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react';
import { call, type Failure, type Reply, words } from '../../api.ts';
import { Alert, Confirm, Failed, Head, Kept, Say } from '../../components/ui.tsx';
import { LEVEL, listed, nameOf } from '../../format.ts';
import { useAction, useLoad } from '../../hooks.ts';
import type { ScreenProps } from '../../main.tsx';
import { focusHeading, pageState } from '../../nav.tsx';

export type Person = Reply<'GET /api/admin/people'>['people'][number];
export type Group = Reply<'GET /api/admin/groups'>['groups'][number];
export type Grant = Reply<'GET /api/admin/grants'>['grants'][number];
export type AdminMetric = Reply<'GET /api/admin/metrics'>['metrics'][number];
export type Connection = Reply<'GET /api/admin/connections'>['connections'][number];
type Own = Parameters<typeof words>[1];
type Question = Omit<ComponentProps<typeof Confirm>, 'onYes' | 'onNo'> & { then: () => void; onNo?: () => void };
/** `about` is what the question says will happen, to tell whether that is still so. */
export type Asked = Omit<Question, 'then' | 'onNo'> & { about: unknown };

export const whenDenied = (reload: ScreenProps['reload']) => (error: Failure) => {
  if (error.code !== 'forbidden') return;
  focusHeading();
  reload.again();
};
/**
 * An admin page: what it loads, its changes one at a time, and the one message about the last of them. Whoever stopped
 * being an admin loses the whole page, since the account is read again from the start.
 */
export function useAdmin<T>({ reload }: Pick<ScreenProps, 'reload'>, load: (signal?: AbortSignal) => Promise<T>) {
  const denied = whenDenied(reload);
  const page = useLoad(load, [], denied);
  const [note, setNote] = useState<ReactNode>(() => {
    const said = pageState().note; // what the form that led here has saved
    if (said) history.replaceState(null, '');
    return said && <Say>{said}</Say>;
  });
  const [own, setOwn] = useState<Own>();
  const [question, setQuestion] = useState<Question>();
  /** Also for a form with an action of its own. */
  const lost = (error: Failure) => {
    if (error.code === 'forbidden') return denied(error);
    setNote(<Alert>{words(error)}</Alert>);
    page.refresh();
  };
  const action = useAction(lost);
  const acted = useRef(false);
  useEffect(() => {
    // The control that was pressed may be gone with its row.
    if (acted.current && document.activeElement === document.body) document.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
    acted.current = false;
  }, [page.data]);
  /** Nothing starts and nothing is asked while a change, or the reading before a question, is still running. */
  const waits = () => {
    if (action.busy) setNote(<p role="status">One moment, the last change is not finished yet.</p>);
    return action.busy;
  };
  const ask = (q: Question) => void (waits() || setQuestion(q));
  /** Makes a change, says what `change` returns, and reads the page again. `own` are words for what can go wrong. */
  const run = async (change: () => Promise<ReactNode>, own?: Own) => {
    if (waits()) return;
    setNote(undefined);
    setOwn(own);
    return action.run(async () => {
      const said = await change();
      acted.current = true;
      setNote(said);
      page.refresh();
    });
  };
  /**
   * Asks before a change, by what `prepare` reads. After each yes it reads again, so that only what was agreed to is done, to
   * what is there by then (R110).
   */
  const settle = (prepare: () => Promise<{ questions: Asked[]; save: () => Promise<ReactNode> }>, own?: Own, agreed: string[] = []) =>
    run(async () => {
      const { questions, save } = await prepare();
      const key = (q: Asked) => JSON.stringify([q.title, q.about]);
      const next = questions.find((q) => !agreed.includes(key(q)));
      if (!next) return save();
      const again = agreed.some((q) => JSON.parse(q)[0] === next.title);
      setQuestion({
        ...next,
        children: <>{again && <p><strong>This changed while you were deciding. Please look again.</strong></p>}{next.children}</>,
        then: () => settle(prepare, own, [...agreed, key(next)]),
        // A key pressed twice can close it unseen.
        onNo: () => setNote(<p role="status">Nothing was changed.</p>),
      });
      return undefined;
    }, own);
  return {
    page, lost, denied, action, run, ask, settle,
    say: setNote,
    message: <div className="note">{action.error ? <Failed error={action.error} own={own} /> : note}</div>,
    dialog: question && (
      <Confirm key={question.title} {...question} onYes={() => { setQuestion(undefined); question.then(); }} onNo={() => { setQuestion(undefined); question.onNo?.(); }} />
    ),
  };
}

/** The heading at once, and below it the page when it has loaded. A form in use stays while its page cannot be read. */
export function Loaded<T>({ admin: { page, dialog }, what, children, about, ...head }: Omit<ComponentProps<typeof Head>, 'children'> & {
  admin: { page: ReturnType<typeof useLoad<T>>; dialog: ReactNode }; what: string; about?: ReactNode; children: (data: T) => ReactNode;
}) {
  const shown = page.data ?? page.kept;
  return (
    <>
      <Head {...head}>{page.data === undefined && page.kept !== undefined ? undefined : about}</Head>
      <Kept load={page} what={what}>{shown !== undefined && children(shown)}</Kept>
      {dialog}
    </>
  );
}

/** A small button in a row, whose full name says which row. */
export const Act = ({ name, children, onClick }: { name: string; children: string; onClick: () => void }) => (
  <button type="button" className="bt2 sm" aria-label={name} onClick={onClick}>{children}</button>
);
/**
 * A list as it is sent: what was ticked and unticked here, on what it is by now, so that two admins do not undo each other.
 * Nothing when it was not changed (R106).
 */
export function merged<K extends string>(key: K, first: string[], chosen: string[], now = first): { [P in K]?: string[] } {
  if (first.length === chosen.length && first.every((id) => chosen.includes(id))) return {};
  const kept = now.filter((id) => chosen.includes(id) || !first.includes(id));
  return { [key]: [...new Set([...kept, ...chosen.filter((id) => !first.includes(id))])] } as { [P in K]?: string[] };
}
export const None = () => <span className="mut">None</span>;
export const FORMER = 'a former member';

/** Everything a grant can name. */
export async function loadGrants(signal?: AbortSignal) {
  const at = signal && { signal };
  const [{ grants }, { people }, { groups }, { labels }, { metrics }] = await Promise.all([
    call('GET /api/admin/grants', {}, at), call('GET /api/admin/people', {}, at), call('GET /api/admin/groups', {}, at),
    call('GET /api/admin/labels', {}, at), call('GET /api/admin/metrics', {}, at),
  ]);
  const named = <X extends { id: string }>(all: X[], name: (x: X) => string) => {
    const names = new Map(all.map((x) => [x.id, name(x)]));
    return (id: string) => names.get(id) ?? '';
  };
  const [person, group, label, metric] = [named(people, nameOf), named(groups, (g) => `${g.name} group`), named(labels, (l) => l.name), named(metrics, (m) => m.name)];
  return {
    grants, people, groups, labels, metrics, label,
    person: (id: string) => person(id) || FORMER,
    who: ({ who }: Grant) => (who.kind === 'person' ? person(who.personId) : who.kind === 'group' ? group(who.groupId) : 'Everyone'),
    what: ({ what }: Grant) => ('metricId' in what ? metric(what.metricId) : label(what.labelId)),
  };
}
export type Grants = Awaited<ReturnType<typeof loadGrants>>;

const reaches = (g: Grant, metricId: string, labelIds: string[]) =>
  'metricId' in g.what ? g.what.metricId === metricId : labelIds.includes(g.what.labelId);

/** Who owns a metric, apart from the people ticked on its own form. With a restricted label a group's grant has no effect. */
export function otherOwners(m: AdminMetric, { grants, who, label }: Grants) {
  const restricted = m.labels.some((l) => l.restricted);
  return grants
    .filter((g) => g.level === 3 && reaches(g, m.id, m.labels.map((l) => l.id)))
    .filter((g) => (g.who.kind === 'person' ? 'labelId' in g.what : !restricted))
    .map((g) => ({ who: who(g), ...('labelId' in g.what && { through: label(g.what.labelId) }) }));
}

/** The grants to groups and to everyone that work again once a metric has only these labels, or none while one is restricted. */
export function regained(m: AdminMetric, labelIds: string[], { grants, labels }: Grants, lifted?: string) {
  if (labels.some((l) => l.restricted && l.id !== lifted && labelIds.includes(l.id))) return [];
  return grants.filter((g) => g.who.kind !== 'person' && reaches(g, m.id, labelIds));
}
/** `back`: each metric with the grants that work again for it. */
export function Regained({ back, all }: { back: { metric: string; grants: Grant[] }[]; all: Grants }) {
  const names = new Map<Grant, string[]>();
  for (const { metric, grants } of back) for (const g of grants) names.set(g, [...names.get(g) ?? [], metric]);
  if (!names.size) return null;
  const shown = [...names].slice(0, 10);
  return (
    <>
      <p>These grants start working again at once:</p>
      <ul className="plain">
        {shown.map(([g, metrics]) => (
          <li key={g.id}><strong>{all.who(g)}</strong>, {LEVEL[g.level]}{'labelId' in g.what && `, through ${all.label(g.what.labelId)}`}, on {listed(metrics)}</li>
        ))}
        {names.size > shown.length && <li>{names.size - shown.length} more</li>}
      </ul>
    </>
  );
}
