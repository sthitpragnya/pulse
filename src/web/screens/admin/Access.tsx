import { type ReactNode, useState } from 'react';
import { call, Failure, type Reply, words } from '../../api.ts';
import { LongTable, Table, Two } from '../../components/Table.tsx';
import { Alert, Failed, Field, Form, Say, Submit } from '../../components/ui.tsx';
import { few, LEVEL, listed, moment, nameOf } from '../../format.ts';
import { useAction } from '../../hooks.ts';
import type { ScreenProps } from '../../main.tsx';
import { Link } from '../../nav.tsx';
import { paths } from '../../../contracts/paths.ts';
import {
  Act, type AdminMetric, FORMER, type Grant, type Grants as All, Loaded, loadGrants, None, Regained, regained, useAdmin,
} from './shared.tsx';
import { Log } from './Log.tsx';

const TABS = { Grants: paths.access, Labels: `${paths.access}/labels`, AI: `${paths.access}/ai` };
const Tabs = ({ now }: { now: keyof typeof TABS }) => (
  <nav className="tabs" aria-label="Access pages">
    {Object.entries(TABS).map(([name, to]) => <Link key={to} to={to} aria-current={name === now ? 'page' : undefined}>{name}</Link>)}
  </nav>
);
type Label = All['labels'][number];
const Restricted = () => <span className="tag">Restricted</span>;

/** By name and address: two can share a name. */
const personOption = (p: All['people'][number]) => (
  <option key={p.id} value={`person:${p.id}`}>{p.name ? `${p.name} (${p.email})` : p.email}</option>
);

function GiveAccess({ all, lost, done, start }: { all: All; lost: (e: Failure) => void; done: (said: ReactNode) => void; start: () => void }) {
  const action = useAction(lost);
  const [pickedOn, setOn] = useState('');
  const [pickedWho, setWho] = useState('');
  const [level, setLevel] = useState('1');
  // What another admin took away meanwhile is not chosen any more.
  const live = { label: all.labels, metric: all.metrics.filter((m) => !m.archivedAt), group: all.groups, person: all.people };
  const still = (choice: string) => {
    const [kind, id] = choice.split(':');
    return choice === 'everyone' || live[kind as keyof typeof live]?.some((x) => x.id === id) ? choice : '';
  };
  const [on, who] = [still(pickedOn), still(pickedWho)];
  const [onKind, onId = ''] = on.split(':');
  const [whoKind, whoId = ''] = who.split(':');
  const metric = all.metrics.find((m) => m.id === onId);
  const restricted = onKind === 'label' ? all.labels.find((l) => l.id === onId) : metric?.labels.find((l) => l.restricted);
  const named = !!restricted?.restricted;
  // A choice that is no longer allowed is dropped, never swapped for another.
  const shownWho = named && whoKind !== 'person' ? '' : who;
  const levels = shownWho === 'everyone' ? ([1, 2] as const) : ([1, 2, 3] as const);
  const shownLevel = levels.some((l) => String(l) === level) ? level : '';
  return (
    <section className="tint sec">
      <h2>Give access</h2>
      <Form
        className="row"
        send={() => {
          start();
          void action.run(async () => {
            const { grant } = await call('POST /api/admin/grants', {
              who: whoKind === 'person' ? { kind: 'person', personId: whoId } : whoKind === 'group' ? { kind: 'group', groupId: whoId } : { kind: 'everyone' },
              what: onKind === 'label' ? { labelId: onId } : { metricId: onId },
              level: Number(shownLevel) as 1 | 2 | 3,
            });
            done(<Say>{all.who(grant)} now {grant.who.kind === 'everyone' ? 'have' : 'has'} {LEVEL[grant.level]} on {all.what(grant)}.</Say>);
          });
        }}
      >
        <label className="f grow">
          On
          <select value={on} onChange={(e) => setOn(e.target.value)} required>
            <option value="" disabled>Choose a label or metric</option>
            <optgroup label="Labels">{all.labels.map((l) => <option key={l.id} value={`label:${l.id}`}>{l.name}</option>)}</optgroup>
            <optgroup label="Metrics">{live.metric.map((m) => <option key={m.id} value={`metric:${m.id}`}>{m.name}</option>)}</optgroup>
          </select>
        </label>
        <label className="f grow">
          Who
          <select value={shownWho} onChange={(e) => setWho(e.target.value)} required>
            <option value="" disabled>Choose who</option>
            {!named && (
              <>
                <option value="everyone">Everyone</option>
                <optgroup label="Groups">{all.groups.map((g) => <option key={g.id} value={`group:${g.id}`}>{g.name} group</option>)}</optgroup>
              </>
            )}
            <optgroup label="People">{all.people.map(personOption)}</optgroup>
          </select>
        </label>
        <label className="f">
          Level
          <select value={shownLevel} onChange={(e) => setLevel(e.target.value)} required>
            <option value="" disabled>Choose</option>
            {levels.map((l) => <option key={l} value={l}>{LEVEL[l]}</option>)}
          </select>
        </label>
        <Submit action={action}>Give access</Submit>
      </Form>
      <Failed error={action.error} />
      <p className="mut">
        {named ? `${restricted.name} is restricted: only named people can have access.` : 'See: read, follow and ask. Alert: also set their own alerts. Own: also edit the metric.'}
      </p>
    </section>
  );
}

type Answer = { person: All['people'][number]; metric: string; found: Reply<'GET /api/admin/people/:id/access'>['metrics'][number] | undefined };
function Why({ all, lost }: { all: All; lost: (e: Failure) => void }) {
  const action = useAction(lost);
  const [answer, setAnswer] = useState<Answer>();
  return (
    <section className="sec" aria-labelledby="why">
      <h2 id="why">Why can someone see a metric?</h2>
      <Form
        className="row"
        send={({ person, metric }) => {
          setAnswer(undefined);
          void action.run(async () => {
            const id = person!.slice('person:'.length);
            const { metrics } = await call('GET /api/admin/people/:id/access', {}, { path: { id } });
            setAnswer({
              person: all.people.find((p) => p.id === id)!,
              metric: all.metrics.find((m) => m.id === metric)!.name,
              found: metrics.find((m) => m.metricId === metric),
            });
          });
        }}
      >
        <label className="f grow">
          Person
          <select name="person" defaultValue="" required><option value="" disabled>Choose a person</option>{all.people.map(personOption)}</select>
        </label>
        <label className="f grow">
          Metric
          <select name="metric" defaultValue="" required>
            <option value="" disabled>Choose a metric</option>
            {all.metrics.filter((m) => !m.archivedAt).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <Submit action={action} className="bt2">Show why</Submit>
      </Form>
      <Failed error={action.error} />
      <div aria-live="polite">
        {answer && (answer.found ? (
          <>
            <p><strong>{nameOf(answer.person)} has {LEVEL[answer.found.level]} on {answer.metric}.</strong></p>
            <ul className="plain">{answer.found.reasons.map((r, i) => <li key={i}>{LEVEL[r.level]}, {r.via}</li>)}</ul>
          </>
        ) : (
          <>
            <p><strong>{nameOf(answer.person)} can’t see {answer.metric}.</strong></p>
            <p>
              {answer.person.status === 'invited' ? 'They have not accepted their invitation yet.' : 'No grant that works reaches them.'}
              {answer.person.isAdmin && ' Being an admin gives no access to a metric.'}
            </p>
          </>
        ))}
      </div>
    </section>
  );
}

export function Grants(props: ScreenProps) {
  const admin = useAdmin(props, loadGrants);
  const { page, say, run } = admin;
  const zone = props.me.person.timeZone;
  return (
    <>
      <Tabs now="Grants" />
      <Loaded admin={admin} title="Grants" what="the grants" about="A grant gives a person, a group or everyone access to a metric, or to all metrics with a label.">
        {(all) => {
          const metrics = new Map(all.metrics.map((m) => [m.id, m]));
          const idle = (g: Grant) => {
            const m = 'metricId' in g.what ? metrics.get(g.what.metricId) : undefined;
            if (m?.archivedAt) return 'The metric is archived.';
            return g.who.kind !== 'person' && m?.labels.some((l) => l.restricted) ? 'No effect while the metric has a restricted label.' : undefined;
          };
          const remove = (g: Grant) => run(async () => {
            await call('DELETE /api/admin/grants/:id', {}, { path: { id: g.id } });
            return <Say>{all.who(g)} no longer {g.who.kind === 'everyone' ? 'have' : 'has'} this grant: {LEVEL[g.level]} on {all.what(g)}.</Say>;
          });
          return (
            <>
              <GiveAccess all={all} lost={admin.lost} start={() => say(undefined)} done={(said) => { say(said); page.refresh(); }} />
              <section className="sec">
                <h2>All grants</h2>
                {admin.message}
                {all.grants.length ? (
                  <LongTable
                    columns={[['Who', 24], ['Level', 10], ['On', 28], ['Given', 22], ['Actions', 16]]}
                    find="Find a grant by person, group, label or metric"
                    items={all.grants}
                    text={(g) => `${all.who(g)} ${all.what(g)}`}
                    row={(g) => ({
                      key: g.id,
                      cells: [
                        <strong>{all.who(g)}</strong>,
                        LEVEL[g.level],
                        idle(g) ? <Two first={all.what(g)} second={idle(g)} /> : all.what(g),
                        <Two first={`by ${all.person(g.grantedBy)}`} second={moment(g.createdAt, zone)} />,
                        <Act name={`Remove ${LEVEL[g.level]} on ${all.what(g)} from ${all.who(g)}`} onClick={() => remove(g)}>Remove</Act>,
                      ],
                    })}
                  />
                ) : <div className="tint"><strong>No grants yet.</strong> Until there is one, nobody can see any metric.</div>}
              </section>
              <Why all={all} lost={admin.lost} />
            </>
          );
        }}
      </Loaded>
    </>
  );
}

export function Labels(props: ScreenProps) {
  const admin = useAdmin(props, loadGrants);
  const { page, say, run, ask, settle } = admin;
  const creating = useAction(admin.lost);
  const taken = creating.error?.code === 'conflict';

  const update = async (l: Label, restricted: boolean) => {
    await call('PATCH /api/admin/labels/:id', { restricted }, { path: { id: l.id } });
    return <Say>{l.name} is {restricted ? 'now' : 'no longer'} restricted.</Say>;
  };
  const restrict = (l: Label, grants: Grant[], all: All) => {
    const wide = grants.filter((g) => g.who.kind !== 'person');
    if (wide.length) {
      const has = few(wide.map((g) => (g.who.kind === 'group' ? `the ${all.who(g)} has ${LEVEL[g.level]} on it` : `everyone has ${LEVEL[g.level]} on it`)));
      const text = listed(has);
      page.refresh(); // somebody else may have removed them
      return say(<Alert>{l.name} can’t be restricted yet. {text.charAt(0).toUpperCase() + text.slice(1)}. Remove {wide.length === 1 ? 'that grant' : 'those grants'} first.</Alert>);
    }
    ask({
      title: `Restrict ${l.name}?`, yes: `Restrict ${l.name}`, no: 'Cancel',
      children: <p>Only people named in a grant will see its metrics. Group and everyone access to them stops, also through their other labels.</p>,
      then: () => run(() => update(l, true)),
    });
  };
  const lift = (l: Label) =>
    settle(async () => {
      const all = await loadGrants();
      const back = all.metrics
        .filter((m) => !m.archivedAt && m.labels.some((own) => own.id === l.id))
        .map((m) => ({ metric: m.name, grants: regained(m, m.labels.map((own) => own.id), all, l.id) }))
        .filter(({ grants }) => grants.length);
      return {
        questions: [{
          title: `Lift the restriction on ${l.name}?`, yes: 'Lift restriction', no: 'Keep it restricted',
          about: back.map(({ metric, grants }) => [metric, grants.map((g) => g.id)]),
          children: (
            <>
              <Regained back={back} all={all} />
              {!back.length && <p>Nobody gets access back by this.</p>}
              <p>From then on, groups and everyone can be given this label too.</p>
            </>
          ),
        }],
        save: () => update(l, false),
      };
    });
  const remove = (l: Label, metrics: AdminMetric[]) => {
    if (metrics.length) {
      const archived = metrics.every((m) => m.archivedAt);
      page.refresh();
      return say(
        <Alert>
          {l.name} is still on {listed(metrics.map((m) => (m.archivedAt ? `${m.name} (archived)` : m.name)))}.{' '}
          {archived ? 'An archived metric keeps its labels, so this one can’t be deleted.' : 'Take it off there first, then delete it.'}
        </Alert>,
      );
    }
    ask({
      title: `Delete ${l.name}?`, yes: `Delete ${l.name}`, no: 'Keep it',
      children: <p>No metric has this label. Any grants on it are deleted too.</p>,
      then: () => run(async () => {
        await call('DELETE /api/admin/labels/:id', {}, { path: { id: l.id } });
        return <Say>{l.name} was deleted.</Say>;
      }),
    });
  };

  return (
    <>
      <Tabs now="Labels" />
      <Loaded admin={admin} title="Labels" what="the labels" about="A label is a set of metrics. Grant access to the label, and it covers them all.">
        {(all) => (
          <>
            <section className="tint sec">
              <h2>New label</h2>
              <Form
                className="row"
                send={({ name, restricted }, _, form) => {
                  say(undefined);
                  void creating.run(async () => {
                    const { label } = await call('POST /api/admin/labels', { name: name!, restricted: restricted === 'on' });
                    form.reset();
                    say(<Say>Label {label.name} created. Add it to metrics on the Metrics page.</Say>);
                    page.refresh();
                  });
                }}
              >
                <div className="grow"><Field label="Name" name="name" required maxLength={200} autoComplete="off" error={taken ? words(creating.error!) : undefined} /></div>
                <label className="ck"><input type="checkbox" name="restricted" />Restricted</label>
                <Submit action={creating}>Create label</Submit>
              </Form>
              {!taken && <Failed error={creating.error} />}
              <p className="mut">Restricted: only people named in a grant can see its metrics, never a group or everyone.</p>
            </section>
            <section className="sec" aria-label="All labels">
              {admin.message}
              {all.labels.length ? (
                <LongTable
                  columns={[['Label', 22], ['Metrics', 30], ['Grants', 20], ['Actions', 28]]}
                  find="Find a label"
                  items={all.labels}
                  text={(l) => l.name}
                  row={(l) => {
                    const metrics = all.metrics.filter((m) => m.labels.some((own) => own.id === l.id));
                    const grants = all.grants.filter((g) => 'labelId' in g.what && g.what.labelId === l.id);
                    return {
                      key: l.id,
                      cells: [
                        <><strong>{l.name}</strong>{l.restricted && <><br /><Restricted /></>}</>,
                        few(metrics.filter((m) => !m.archivedAt).map((m) => m.name)).join(', ') || <None />,
                        grants.length ? few(grants.map((g) => `${all.who(g)}: ${LEVEL[g.level]}`)).map((line, i) => <div key={i}>{line}</div>) : <None />,
                        <div className="acts">
                          {l.restricted
                            ? <Act name={`Lift restriction on ${l.name}`} onClick={() => lift(l)}>Lift restriction</Act>
                            : <Act name={`Restrict ${l.name}`} onClick={() => restrict(l, grants, all)}>Restrict</Act>}
                          <Act name={`Delete ${l.name}`} onClick={() => remove(l, metrics)}>Delete</Act>
                        </div>,
                      ],
                    };
                  }}
                />
              ) : <div className="tint"><strong>No labels yet.</strong></div>}
            </section>
          </>
        )}
      </Loaded>
    </>
  );
}

type Entry = Reply<'GET /api/admin/ask-log'>['entries'][number];
const ASKED: Record<Entry['surface'], string> = { web: 'Web', slack_dm: 'Slack message', slack_channel: 'Slack channel', slash: 'Slack command' };
const LOG_PAGE = 50;
const usd = (cost: number) => (cost > 0 && cost < 0.005 ? 'under US$0.01' : `US$${cost.toFixed(2)}`);

function AskLog({ lost, zone }: { lost: (e: Failure) => void; zone: string }) {
  const read = async (before?: string, signal?: AbortSignal) => {
    const at = signal && { signal };
    const [{ entries }, people, metrics, mine] = await Promise.all([
      call('GET /api/admin/ask-log', { limit: LOG_PAGE, ...(before && { before }) }, at),
      call('GET /api/admin/people', {}, at), call('GET /api/admin/metrics', {}, at), call('GET /api/me/access', {}, at),
    ]);
    const names = new Map(metrics.metrics.map((m) => [m.id, m.name]));
    const asker = new Map(people.people.map((p) => [p.id, nameOf(p)]));
    const seen = new Set(mine.metrics.map((m) => m.metricId));
    const named = (ids: string[]) => ids.flatMap((id) => names.get(id) ?? []);
    return {
      // Everything a row needs, so that a later page never changes how an earlier one reads.
      entries: entries.map((e) => ({
        ...e, who: asker.get(e.personId) ?? FORMER, uses: named(e.metricIds ?? []), hidden: named((e.metricIds ?? []).filter((id) => !seen.has(id))),
      })),
      next: entries.length === LOG_PAGE ? entries.at(-1)!.at : null,
    };
  };
  return (
    <section className="sec">
      <h2>Questions people asked</h2>
      <p>You can read a reply only if you can see every metric in it.</p>
      <Log read={read} lost={lost} what="the questions" more="Show older questions" none="Nobody has asked anything yet.">
        {(entries) => (
          <Table
            columns={[['Question', 30], ['Asked', 20], ['Metrics', 14], ['Reply', 26], ['Cost', 10]]}
            rows={entries.map((e) => ({
              key: e.id,
              cells: [
                <strong>{e.question}</strong>,
                <Two first={`${e.who}, ${ASKED[e.surface]}`} second={moment(e.at, zone)} />,
                e.uses.join(', ') || 'None',
                e.reply !== null ? <span className="text">{e.reply}</span>
                : e.replyHidden && e.metricIds ? <><strong>Reply hidden.</strong> You can’t see {e.hidden.length ? listed(e.hidden) : 'every metric in it'}.</>
                : <span className="mut">No finished reply</span>,
                usd(e.costUsd),
              ],
            }))}
          />
        )}
      </Log>
    </section>
  );
}

export function Ai(props: ScreenProps) {
  const admin = useAdmin(props, (signal) => call('PATCH /api/admin/settings', {}, signal && { signal }));
  const [wrong, setWrong] = useState(false);
  const [was, setWas] = useState<{ aiEnabled: boolean; aiMonthlyCapUsd: number }>(); // when the form was last saved (R106)
  if (admin.page.data && !was) setWas(admin.page.data);
  return (
    <>
      <Tabs now="AI" />
      <Loaded admin={admin} title="AI" what="the AI settings">
        {() => was && (
          <>
            <section className="sec">
              <h2>Settings</h2>
              <Form
                className="col form"
                send={({ on, cap }, _, form) => {
                  // Read here, not by a number field, which drops a decimal comma without a word.
                  const usd = /^\s*\d+(\.\d*)?\s*$/.test(cap!) ? Number(cap) : undefined;
                  setWrong(usd === undefined);
                  admin.say(undefined);
                  if (usd === undefined) return;
                  const aiEnabled = on === 'on';
                  void admin.run(async () => {
                    const now = await call('PATCH /api/admin/settings', {
                      ...(aiEnabled !== was.aiEnabled && { aiEnabled }),
                      ...(usd !== was.aiMonthlyCapUsd && { aiMonthlyCapUsd: usd }),
                    });
                    setWas(now);
                    // The form holds what is saved, also what another admin changed: the next save compares with it (R110).
                    // What was changed since it was sent stays.
                    const [box, limit] = ['on', 'cap'].map((name) => form.elements.namedItem(name) as HTMLInputElement);
                    if (box!.checked === aiEnabled) box!.checked = now.aiEnabled;
                    if (limit!.value === cap) limit!.value = String(now.aiMonthlyCapUsd);
                    return <Say>{now.aiEnabled ? 'Saved.' : 'Saved. AI is off.'}</Say>;
                  });
                }}
              >
                <label className="ck"><input type="checkbox" name="on" defaultChecked={was.aiEnabled} /><strong>Answer questions with AI</strong></label>
                <p className="mut">When it is off, exact commands such as “signups last week” still work.</p>
                <Field
                  label="Monthly limit in US dollars"
                  name="cap"
                  inputMode="decimal"
                  maxLength={12}
                  defaultValue={was.aiMonthlyCapUsd}
                  hint="AI stops answering for the month once this is spent."
                  error={wrong ? 'Enter 0 or more.' : undefined}
                />
                <div className="row mid">
                  <Submit action={admin.action}>Save AI settings</Submit>
                  {admin.message}
                </div>
              </Form>
            </section>
            <AskLog lost={admin.denied} zone={props.me.person.timeZone} />
          </>
        )}
      </Loaded>
    </>
  );
}
