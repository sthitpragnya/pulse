import { useEffect, useRef, useState } from 'react';
import { call, type Failure, type Reply } from '../api.ts';
import { Failed, Field, Fire, Form, Submit } from '../components/ui.tsx';
import { capital, condition, fromTyped, type Op, toTyped, typedIn } from '../format.ts';
import { useAction } from '../hooks.ts';
import { toHeading } from '../nav.tsx';
import { duration } from '../../metrics/format.ts';
import type { Rule, Shown } from './Metric.tsx';

/** Not type=number, which drops a decimal comma without a word: 1184,5 would be saved as 11845. */
const Amount = ({ label, name = 'number', defaultValue }: { label: string; name?: string; defaultValue?: string }) => (
  <Field
    label={label}
    name={name}
    inputMode="decimal"
    pattern="-?(\d+(\.\d*)?|\.\d+)(e-\d+)?"
    title="A plain number, such as 1184.5"
    maxLength={40}
    required
    defaultValue={defaultValue}
  />
);
/** A year at most (R109). */
const Minutes = ({ label, ...input }: { label: string; name: string; min: number; defaultValue: number | string }) => (
  <Field label={label} type="number" step="1" max={525_600} required {...input} />
);
/** When a value is judged: a day or week once it is over, a reading at once. */
const judged = (metric: Shown) => (metric.grain === 'instant' ? '' : `finished ${metric.grain}`);

export function AddMyAlert({ metric: m, done, lost }: { metric: Shown; done: (said: string, here: boolean) => void; lost: (e: Failure) => void }) {
  const action = useAction(lost);
  return (
    <section className="tint sec" aria-label="Add my alert">
      <Form
        className="row"
        send={({ op, number }) =>
          action.run(async () => {
            await call(
              'POST /api/metrics/:id/rules',
              { kind: 'threshold', op: op as Op, threshold: fromTyped(number!, m.unit), forMinutes: 0, personal: true },
              { path: { id: m.id } },
            );
            done('Your alert is saved.', action.here());
          })
        }
      >
        <label className="f">
          Tell me when {judged(m) ? `a ${judged(m)}` : 'it'} is
          <select name="op" autoFocus><option value="<">below</option><option value=">">above</option></select>
        </label>
        <Amount label={`${m.name}${typedIn(m.unit)}`} />
        <Submit action={action}>Save my alert</Submit>
      </Form>
      <Failed error={action.error} />
    </section>
  );
}

const KINDS = { '<': 'goes below', '>': 'goes above', '<=': 'is at or below', '>=': 'is at or above', stale: 'has not updated' };

/** The fields of one rule. `prefix` tells several in one form apart; `readRule` reads them back. */
export function RuleFields({ unit, grain, rule, prefix = '', label = `Number${typedIn(unit)}`, autoFocus }: {
  unit: string; grain: Shown['grain']; rule: Rule | undefined; prefix?: string; label?: string; autoFocus?: boolean;
}) {
  const [kind, setKind] = useState<string>(!rule ? '<' : rule.kind === 'stale' ? 'stale' : rule.op);
  const limit = rule?.kind === 'threshold' ? rule : undefined;
  return (
    <>
      <label className="f">
        When it
        <select name={`${prefix}kind`} autoFocus={autoFocus} value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(KINDS).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
      </label>
      {kind === 'stale' ? (
        <Minutes key="stale" name={`${prefix}minutes`} label="For, in minutes" min={1} defaultValue={rule?.kind === 'stale' ? rule.staleMinutes : ''} />
      ) : (
        <>
          <Amount key="limit" name={`${prefix}number`} label={label} defaultValue={limit ? toTyped(limit.threshold, unit) : ''} />
          {grain === 'instant' && (
            <Minutes name={`${prefix}minutes`} label="For at least, in minutes" min={0} defaultValue={limit?.forMinutes ?? 0} />
          )}
        </>
      )}
    </>
  );
}
export function readRule(fields: Record<string, string>, unit: string, prefix = '') {
  const kind = fields[`${prefix}kind`] as Op | 'stale';
  const minutes = Number(fields[`${prefix}minutes`] ?? 0);
  return kind === 'stale'
    ? { kind, staleMinutes: minutes }
    : { kind: 'threshold' as const, op: kind, threshold: fromTyped(fields[`${prefix}number`]!, unit), forMinutes: minutes };
}

function RuleForm({ metric: m, rule, close, saved, lost }: {
  metric: Shown; rule: Rule | undefined; close: () => void; saved: (here: boolean) => void; lost: (e: Failure) => void;
}) {
  const action = useAction(lost);
  const send = (fields: Record<string, string>) =>
    action.run(async () => {
      const input = readRule(fields, m.unit);
      if (rule) await call('PATCH /api/metrics/:id/rules/:ruleId', input, { path: { id: m.id, ruleId: rule.id } });
      else await call('POST /api/metrics/:id/rules', { ...input, personal: false }, { path: { id: m.id } });
      saved(action.here());
    });
  return (
    <Form send={send}>
      <div className="row"><RuleFields unit={m.unit} grain={m.grain} rule={rule} autoFocus /></div>
      <Failed error={action.error} />
      <div className="acts">
        <Submit action={action}>Save rule</Submit>
        <button type="button" className="bt2" onClick={close}>Cancel</button>
      </div>
    </Form>
  );
}

export function Rules({ metric: m, rules, alerts, refresh, lost }: {
  metric: Shown; rules: Rule[]; alerts: Reply<'GET /api/metrics/:id'>['alerts']; refresh: () => void; lost: (e: Failure) => void;
}) {
  const [editing, setEditing] = useState<string>(); // a rule's id, or 'new'
  const removing = useAction(lost);
  const heading = useRef<HTMLHeadingElement>(null);
  // The control that had the focus is about to go away.
  const close = () => {
    setEditing(undefined);
    if (heading.current!.checkVisibility()) heading.current!.focus();
    else toHeading(); // the page has failed, and only the form was left of it
  };
  const gone = editing !== undefined && editing !== 'new' && !rules.some((r) => r.id === editing);
  useEffect(() => {
    if (gone) close(); // removed elsewhere
  }, [gone]);
  const saved = (here: boolean) => {
    if (here) close();
    refresh();
  };
  const remove = (rule: Rule, button: HTMLElement) =>
    removing.run(async () => {
      await call('DELETE /api/metrics/:id/rules/:ruleId', {}, { path: { id: m.id, ruleId: rule.id } });
      if (document.activeElement === button) heading.current!.focus();
      refresh();
    });
  const form = (rule?: Rule) => <RuleForm key={rule?.id ?? 'new'} metric={m} rule={rule} close={close} saved={saved} lost={lost} />;
  // An alert keeps the condition it fired on, so an edited rule is not the one firing (R90).
  const firing = (rule: Rule) => alerts.some((a) => a.state === 'firing' && a.kind === rule.kind && condition(a, m.unit) === condition(rule, m.unit));
  return (
    <div className="sec">
      <h2 ref={heading} tabIndex={-1}>Rules</h2>
      {!rules.length && <p>None yet.</p>}
      {rules.map((rule) => {
        if (editing === rule.id) return form(rule);
        const name = capital(condition(rule, m.unit));
        const lasting = rule.kind === 'threshold' && rule.forMinutes > 0 && ` for ${duration(rule.forMinutes)}`;
        return (
          <div key={rule.id}>
            <p>
              <strong>{name}</strong>{lasting}{rule.kind === 'threshold' && judged(m) && ` on a ${judged(m)}`}.{' '}
              {rule.personal ? 'Goes to you only.' : 'Goes to owners.'} {firing(rule) && <Fire>Firing</Fire>}
            </p>
            {(rule.personal || m.level === 3) && (
              <div className="acts tight">
                {!rule.personal && <button type="button" className="lnk" aria-label={`Edit rule: ${name}`} onClick={() => setEditing(rule.id)}>Edit</button>}
                <button type="button" className="lnk" aria-label={`Remove ${rule.personal ? 'my alert' : 'rule'}: ${name}`} aria-disabled={removing.busy} onClick={(e) => remove(rule, e.currentTarget)}>Remove</button>
              </div>
            )}
          </div>
        );
      })}
      <Failed error={removing.error} />
      {editing === 'new' && form()}
      {m.level === 3 && !editing && (
        <div><button type="button" className="bt2" onClick={() => setEditing('new')}>Add a rule</button></div>
      )}
    </div>
  );
}
