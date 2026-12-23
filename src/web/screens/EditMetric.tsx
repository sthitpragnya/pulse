import { useState } from 'react';
import { call, Failure, type Reply } from '../api.ts';
import type { Me } from '../components/Shell.tsx';
import { Confirm, Failed, Field, Form, LoadError, Loading, Submit } from '../components/ui.tsx';
import { nameOf } from '../format.ts';
import { useAction, useLoad } from '../hooks.ts';
import type { Shown } from './Metric.tsx';

type Person = Reply<'GET /api/metrics/:id'>['owners'][number];
type Changes = { description: string; synonyms: string[]; add: string[]; remove: string[] };

/** What an owner may change: the description, the other names and the owners (PRD 3). */
export function EditMetric({ metric: m, owners, me, done, lost, close }: {
  metric: Shown; owners: Person[]; me: Me; done: (said: string) => void; lost: (e: Failure) => void; close: () => void;
}) {
  const path = { id: m.id };
  const candidates = useLoad((signal) => call('GET /api/metrics/:id/owner-candidates', {}, { path, signal }), [], lost);
  const action = useAction(lost);
  const [leaving, setLeaving] = useState<Changes>();
  const myId = me.person.id;

  // Each step can be sent again without harm, so after a failure the same button finishes the work.
  const save = ({ description, synonyms, add, remove }: Changes) =>
    action.run(async () => {
      await call('PATCH /api/metrics/:id', { description, synonyms }, { path });
      for (const personId of add) await call('PUT /api/metrics/:id/owners/:personId', {}, { path: { ...path, personId } });
      // Oneself last: after that the rest would be refused.
      for (const personId of remove.toSorted((a, b) => Number(a === myId) - Number(b === myId))) {
        await call('DELETE /api/metrics/:id/owners/:personId', {}, { path: { ...path, personId } });
      }
      const now = remove.length ? (await call('GET /api/metrics/:id', {}, { path })).owners : [];
      const still = now.filter((p) => remove.includes(p.id)).map(nameOf);
      done(`Changes saved.${still.length ? ` Still an owner through a group or label, which an admin can change on Access: ${still.join(', ')}.` : ''}`);
    });
  const send = (fields: Record<string, string>, form: FormData) => {
    const chosen = form.getAll('owner') as string[];
    const changes: Changes = {
      description: fields.description!.trim(),
      synonyms: fields.synonyms!.split(',').map((s) => s.trim()).filter(Boolean),
      add: chosen.filter((id) => !owners.some((o) => o.id === id)),
      remove: owners.map((o) => o.id).filter((id) => !chosen.includes(id)),
    };
    if (owners.length && !chosen.length) void action.run(() => Promise.reject(new Failure('conflict', 'A metric needs at least one owner.')));
    else if (changes.remove.includes(myId)) setLeaving(changes);
    else void save(changes);
  };
  if (candidates.error) return <LoadError what="The people" again={candidates.again} />;
  if (!candidates.data) return <Loading what="the people" />;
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
        <fieldset className="set">
          <legend>Owners</legend>
          <div className="cks">
            {[...owners, ...candidates.data.people].map((p) => (
              <label className="ck" key={p.id}>
                <input type="checkbox" name="owner" value={p.id} defaultChecked={owners.includes(p)} />
                <span>{nameOf(p)}{p.name && <><br /><span className="mut">{p.email}</span></>}</span>
              </label>
            ))}
          </div>
          <p className="mut">Owners can see the numbers and get the alerts.</p>
        </fieldset>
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
          onYes={() => { setLeaving(undefined); void save(leaving); }}
          onNo={() => setLeaving(undefined)}
        >
          <p>You get no more of its owner alerts, and you may lose access to {m.name}. Another owner or an admin can add you again.</p>
        </Confirm>
      )}
    </section>
  );
}
