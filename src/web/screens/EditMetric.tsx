import { useState } from 'react';
import { asFailure, call, Failure, isLost, type Reply, words } from '../api.ts';
import type { Me } from '../components/Shell.tsx';
import { Confirm, Failed, Field, Form, LoadError, Loading, People, Submit } from '../components/ui.tsx';
import { nameOf } from '../format.ts';
import { useAction, useLoad } from '../hooks.ts';
import type { Shown } from './Metric.tsx';

type Person = Reply<'GET /api/metrics/:id'>['owners'][number];
type Step = [what: string, () => Promise<unknown>];

/** What an owner may change: the description, the other names and the owners (PRD 3). */
export function EditMetric({ metric, owners: now, me, done, lost, close }: {
  metric: Shown; owners: Person[]; me: Me; done: (said: string, here: boolean) => void; lost: (e: Failure) => void; close: () => void;
}) {
  // As it was when the form opened: only what differs from that was changed here (R106).
  const [{ m, owners }] = useState({ m: metric, owners: now });
  const path = { id: m.id };
  const candidates = useLoad((signal) => call('GET /api/metrics/:id/owner-candidates', {}, { path, signal }), [], lost);
  const others = (candidates.data ?? candidates.kept)?.people;
  const people = [...owners, ...(others ?? []).filter((p) => !owners.some((o) => o.id === p.id))]; // an owner removed meanwhile is in both
  const action = useAction(lost);
  const [leaving, setLeaving] = useState<[Step[], string[]]>();
  const myId = me.person.id;

  // Each step can be sent again without harm, so after a failure the same button finishes the work.
  const save = (steps: Step[], removed: string[]) =>
    action.run(async () => {
      for (const [i, [, step]] of steps.entries()) {
        await step().catch((e) => {
          const failure = asFailure(e);
          if (i === 0) throw failure;
          const names = (some: Step[]) => some.map(([what]) => what).join(', ');
          const why = words(failure, { not_found: 'That person is no longer there.', forbidden: 'Your access has changed.' });
          throw new Failure(failure.code, `Saved: ${names(steps.slice(0, i))}. Not saved: ${names(steps.slice(i))}. ${why}`);
        });
      }
      const after = removed.length ? await call('GET /api/metrics/:id', {}, { path }).catch((e) => {
        if (isLost(asFailure(e))) throw e;
      }) : undefined;
      const still = (after?.owners ?? []).filter((p) => removed.includes(p.id)).map(nameOf);
      done(
        `${steps.length ? 'Changes saved.' : 'Nothing was changed.'}${still.length ? ` Still an owner through a group or label, which an admin can change on Access: ${still.join(', ')}.` : ''}`,
        action.here(),
      );
    });
  const send = (fields: Record<string, string>, form: FormData) => {
    const chosen = form.getAll('owner') as string[];
    const removed = owners.map((o) => o.id).filter((id) => !chosen.includes(id));
    // Oneself last: after that the rest would be refused.
    removed.sort((a, b) => Number(a === myId) - Number(b === myId));
    const name = (id: string) => nameOf(people.find((p) => p.id === id)!);
    const description = fields.description!.trim();
    const synonyms = fields.synonyms!.split(',').map((s) => s.trim()).filter(Boolean);
    const text = {
      ...(description !== m.description.trim() && { description }),
      ...(synonyms.join() !== m.synonyms.join() && { synonyms }),
    };
    const said = [text.description !== undefined && 'what it means', text.synonyms && 'other names'].filter(Boolean).join(', ');
    const steps: Step[] = [
      ...(said ? [[said, () => call('PATCH /api/metrics/:id', text, { path })] as Step] : []),
      ...chosen.filter((id) => !owners.some((o) => o.id === id)).map((personId): Step =>
        [`${name(personId)} as an owner`, () => call('PUT /api/metrics/:id/owners/:personId', {}, { path: { ...path, personId } })]),
      ...removed.map((personId): Step =>
        [`${name(personId)} no longer an owner`, () => call('DELETE /api/metrics/:id/owners/:personId', {}, { path: { ...path, personId } })]),
    ];
    if (owners.length && !chosen.length) void action.run(() => Promise.reject(new Failure('conflict', 'A metric needs at least one owner.')));
    else if (removed.includes(myId)) setLeaving([steps, removed]);
    else void save(steps, removed);
  };
  return (
    <section className="tint" aria-label="Edit metric">
      <Form send={send}>
        <label className="f">
          What it means
          <textarea name="description" rows={3} maxLength={2000} defaultValue={m.description} autoFocus />
        </label>
        <Field
          label="Other names people use"
          name="synonyms"
          defaultValue={m.synonyms.join(', ')}
          hint="Search and Ask understand these. Separate them with commas."
        />
        <People legend="Owners" name="owner" people={people} first={owners.map((o) => o.id)}>
          {!others && (candidates.error ? <LoadError what="The other people" again={candidates.again} /> : <Loading what="the other people" />)}
          <p className="mut">Owners can see the numbers and get the alerts.</p>
        </People>
        <Failed error={action.error} own={{ invalid: 'Use at most 50 other names, each up to 100 characters.' }} />
        <div className="acts">
          <Submit action={action}>Save changes</Submit>
          <button type="button" className="bt2" onClick={close}>Cancel</button>
        </div>
      </Form>
      {leaving && (
        <Confirm
          title={`Stop owning ${m.name}?`}
          yes="Stop owning it and save"
          no="Keep owning it"
          onYes={() => { setLeaving(undefined); void save(...leaving); }}
          onNo={() => setLeaving(undefined)}
        >
          <p>You get no more of its owner alerts, and you may lose access to <bdi>{m.name}</bdi>. Another owner or an admin can add you again.</p>
        </Confirm>
      )}
    </section>
  );
}
