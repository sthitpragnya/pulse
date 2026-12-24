import { type ComponentProps, type ReactNode, useRef, useState } from 'react';
import { asFailure, call, Failure, type Reply, words } from '../../api.ts';
import type { Me } from '../../components/Shell.tsx';
import { Table } from '../../components/Table.tsx';
import { Alert, Field, Fire, Form, Loading, NotAvailable, People, Stale, Submit, TimeZone } from '../../components/ui.tsx';
import { capital, DAY, day, listed, moment, since, timeZones, typedIn } from '../../format.ts';
import type { ScreenProps } from '../../main.tsx';
import { go, Link } from '../../nav.tsx';
import { ga4Config, genericConfig, type MetricConfig } from '../../../contracts/configs.ts';
import { paths } from '../../../contracts/paths.ts';
import { duration, formatValue } from '../../../metrics/format.ts';
import { wall } from '../../../metrics/periods.ts';
import { readRule, RuleFields } from '../Rules.tsx';
import { type AdminMetric, type Asked, type Connection, type Grants, Loaded, loadGrants, merged, otherOwners, Regained, regained, useAdmin } from './shared.tsx';

type Rule = AdminMetric['rules'][number];
type Grain = AdminMetric['grain'];
type Connector = Reply<'GET /api/admin/connectors'>['connectors'][number];
type Previewed = Reply<'POST /api/admin/preview'>;

const TOO_LONG = { invalid: 'That can’t be saved as it is. Use at most 50 other names, each up to 100 characters.' };
const LIST = paths.metricsAdmin;
const back = <Link to={LIST}>Back to Metrics</Link>;

const CADENCE: Record<number, string> = { 60: 'Minute', 900: '15 minutes', 3600: 'Hour', 86_400: 'Day' };
/** Google's quota does not last for more than one fetch in 15 minutes. */
const Every = ({ kind, value }: { kind: string | undefined; value: number }) => (
  <label className="f">
    Check every
    <select name="cadence" defaultValue={value}>
      {[...new Set([...Object.keys(CADENCE).map(Number), value])].filter((s) => kind !== 'ga4' || s >= 900).sort((a, b) => a - b).map((s) => (
        <option key={s} value={s}>{CADENCE[s] ?? duration(Math.round(s / 60))}</option>
      ))}
    </select>
  </label>
);

const plain = (r: ReturnType<typeof readRule> | Rule) =>
  r.kind === 'stale'
    ? { kind: r.kind, staleMinutes: r.staleMinutes }
    : { kind: r.kind, op: r.op, threshold: r.threshold, forMinutes: r.forMinutes };
const same = (a: object | undefined, b: object | undefined) => JSON.stringify(a) === JSON.stringify(b);

function RuleList({ rules, unit, grain }: { rules: Rule[]; unit: string; grain: Grain }) {
  const [rows, setRows] = useState<{ key: string; rule?: Rule }[]>(() => rules.map((rule) => ({ key: rule.id, rule })));
  const made = useRef(0);
  const add = useRef<HTMLButtonElement>(null);
  return (
    <fieldset className="set">
      <legend>Alert rules</legend>
      <p className="mut">These go to the owners.{typedIn(unit) && ` Numbers are ${typedIn(unit).slice(2)}.`}</p>
      <div className="col">
        {rows.map(({ key, rule }, i) => (
          <div className="row" role="group" aria-label={`Rule ${i + 1}`} key={key}>
            <RuleFields prefix={`rule ${key} `} label="Number" unit={unit} grain={grain} rule={rule} autoFocus={!rule} />
            <button
              type="button"
              className="bt2 sm"
              onClick={() => { setRows(rows.filter((r) => r.key !== key)); add.current!.focus(); }}
            >
              Remove rule
            </button>
          </div>
        ))}
        <div><button type="button" className="bt2" ref={add} onClick={() => setRows([...rows, { key: `new${made.current++}` }])}>Add a rule</button></div>
      </div>
    </fieldset>
  );
}
type Typed = ReturnType<typeof plain> & { id?: string };
const readRules = (fields: Record<string, string>, unit: string): Typed[] =>
  Object.keys(fields).flatMap((field) => {
    const key = /^rule (\S+) kind$/.exec(field)?.[1];
    return key ? [{ ...(!key.startsWith('new') && { id: key }), ...readRule(fields, unit, `rule ${key} `) }] : [];
  });
/** The rules to send: what was changed here, on what they are by now. Undefined when nothing was. */
function mergedRules(first: Rule[], mine: Typed[], now: Rule[]) {
  const edited = (r: Typed) => !same(plain(r), plain(first.find((f) => f.id === r.id)!));
  if (mine.length === first.length && mine.every((r) => r.id && !edited(r))) return undefined;
  const kept = now.flatMap((n) => {
    const own = mine.find((r) => r.id === n.id);
    if (!own && first.some((f) => f.id === n.id)) return []; // taken out here
    return [{ id: n.id, ...plain(own && edited(own) ? own : n) }];
  });
  // One like it that came meanwhile is this one, saved by a try whose answer was lost.
  const there = (r: Typed) => now.some((n) => !first.some((f) => f.id === n.id) && same(plain(n), plain(r)));
  const added = mine.filter((r) => (!r.id || (edited(r) && !now.some((n) => n.id === r.id))) && !there(r));
  return [...kept, ...added.map(plain)];
}

const readNames = (text: string) => text.split(',').map((s) => s.trim()).filter(Boolean);

/** What both forms ask. */
function Shared({ all, metric: m, about, unit, grain }: {
  all: Grants; metric?: AdminMetric; about: ComponentProps<'textarea'>; unit: string; grain: Grain;
}) {
  const others = m ? otherOwners(m, all) : [];
  const [put, setPut] = useState<string[]>([]);
  const now = m && all.metrics.find((other) => other.id === m.id);
  const wide = now ? regained(now, now.labels.map((l) => l.id), all).map((g) => (g.who.kind === 'group' ? `the ${all.who(g)}` : 'everyone')) : [];
  const lose = [...new Set(wide)].sort(); // everyone first
  return (
    <>
      <label className="f">What it means<textarea name="description" rows={3} maxLength={2000} {...about} /></label>
      <Field
        label="Other names people use"
        name="synonyms"
        defaultValue={m?.synonyms.join(', ')}
        hint="Search and Ask understand these. Separate them with commas."
      />
      <fieldset className="set">
        <legend>Labels</legend>
        <div className="cks">
          {all.labels.map((l) => (
            <label className="ck" key={l.id}>
              <input
                type="checkbox" name="label" value={l.id} defaultChecked={m?.labels.some((own) => own.id === l.id)}
                onChange={(e) => setPut(e.target.checked ? [...put, l.id] : put.filter((id) => id !== l.id))}
              />
              <span>
                {l.name} {l.restricted && <span className="tag">Restricted</span>}
                {l.restricted && put.includes(l.id) && lose.length > 0 && (
                  <><br /><span role="status">{capital(listed(lose))} {lose.length === 1 ? 'loses' : 'lose'} access when you save.</span></>
                )}
              </span>
            </label>
          ))}
        </div>
        <p className="mut">
          {all.labels.length ? 'A grant on a label reaches every metric that has it. With a restricted label, only named people can see the metric.' : 'No labels yet. Make them on Access.'}
        </p>
      </fieldset>
      <People legend="Owners" name="owner" people={all.people} first={m?.ownerIds ?? []}>
        <p className="mut">
          {others.map((o, i) => (
            <span key={i}>{o.who.endsWith(' group') && 'The '}{o.who} also owns this{o.through && ` through ${o.through}`}. </span>
          ))}
          {others.length > 0 && <>Change that on Access.<br /></>}
          Owners can see the numbers and get the alerts. Making yourself an owner is marked in the audit log.
        </p>
      </People>
      <RuleList rules={m?.rules ?? []} unit={unit} grain={grain} />
    </>
  );
}

const COVERS: Record<Grain, string> = { instant: 'A moment', day: 'A day', week: 'A week' };
const UNITS = { count: 'Count', percent: 'Percent', ms: 'Milliseconds', seconds: 'Seconds', days: 'Days', money: 'Money' };
const ROLLUPS = { sum: 'Sum', avg: 'Average', last: 'Last', max: 'Highest' };
const COMBINE = { sum: 'Sum', average: 'Average', last: 'Last', count: 'Count' };
const COMBINED: Record<string, string> = {
  sum: 'The values the tool sent, added up.', average: 'The average of the values the tool sent.',
  last: 'The last of the values the tool sent.', count: 'How many values the tool sent.',
};
const options = (all: Record<string, string>) => Object.entries(all).map(([value, name]) => <option key={value} value={value}>{name}</option>);

/** Everything that decides which number comes back, as typed. */
type Source = {
  method: 'GET' | 'POST'; url: string; headers: { name: string; value: string }[]; body: string; valuePath: string; timestampPath: string;
  combine: keyof typeof COMBINE; grain: Grain; rollup: keyof typeof ROLLUPS; zone: string; event: string; per: string;
};
function configOf(s: Source, measure: string | undefined) {
  if (measure === 'dau') return { measure };
  if (measure === 'eventRatio') return { measure, numeratorEvent: s.event.trim(), denominatorEvent: s.per.trim() };
  if (measure) return { measure, eventName: s.event.trim() };
  return {
    method: s.method,
    url: s.url.trim(),
    headers: s.headers.filter((h) => h.name || h.value).map((h) => ({ name: h.name.trim(), value: h.value })),
    ...(s.method === 'POST' && s.body.trim() && { body: s.body }),
    valuePath: s.valuePath.trim(),
    ...(s.timestampPath.trim() && { timestampPath: s.timestampPath.trim() }),
    combine: s.combine,
  };
}
const PATH = 'such as data.late, data[0].late or data[*].late for all of a list';
const WRONG: Record<string, string> = {
  valuePath: `Write the path to the number, ${PATH}`,
  timestampPath: `Write the path to its time, ${PATH}`,
  headers: 'Give each header a name of letters, digits and dashes',
};
/** Checked before anything is sent, so that a pasted key never leaves the browser. */
function checkedConfig(config: object, grain: Grain, generic: boolean): MetricConfig {
  const result = (generic ? genericConfig : ga4Config).safeParse(config);
  if (!result.success) {
    const { code, message, path } = result.error.issues[0]!;
    // The contract's own words where it has some.
    const own = generic ? WRONG[String(path[0])] : 'Write each event name as it is in Google Analytics: letters, digits and _';
    throw new Failure('invalid', `${code === 'custom' ? message : own ?? message}.`);
  }
  if (generic && grain !== 'instant' && !('timestampPath' in result.data && result.data.timestampPath)) {
    throw new Failure('invalid', 'Fill in the path to its time: Pulse needs to know which day or week each number is for.');
  }
  return result.data;
}

/** The day of a point from a tool that keeps its zone to itself: every day starts at a midnight there. */
function toolDay(ts: string, mine: string) {
  const at = Date.parse(ts);
  return wall(at, mine) % DAY === 0 ? day(at, mine) : day(at + DAY / 2, 'UTC');
}

const Sample = ({ text }: { text: string }) => <pre className="reply" tabIndex={0} aria-label="What the tool sent" role="region">{text}</pre>;
function Result({ found, unit, name, note }: { found: Previewed; unit: string; name: (ts: string) => string; note: string | undefined }) {
  const nothing = found.ok ? !found.points.length && 'The tool answered, but with no number for this time.' : capital(found.reason);
  if (!found.ok || nothing) {
    return (
      <>
        <div><Fire>No number</Fire><p>{nothing}</p></div>
        {found.sample && <div><p>What the tool sent:</p><Sample text={found.sample} /></div>}
      </>
    );
  }
  const points = [...found.points].sort((a, b) => b.ts.localeCompare(a.ts));
  const text = (value: number) => formatValue(value, unit);
  return (
    <>
      <div><div className="big">{text(points[0]!.value)}</div><div>{name(points[0]!.ts)}</div></div>
      {points.length > 1 ? (
        <Table
          keep
          columns={[['Reading', 60], ['Number', 40]]}
          rows={points.slice(0, 10).reverse().map((p) => ({ key: p.ts, cells: [name(p.ts), text(p.value)] }))}
        />
      ) : note && <p>{note}</p>}
      {points.length > 10 && <p className="mut">The last 10 of {points.length} readings.</p>}
      {found.sample && <details><summary>Show what the tool sent</summary><Sample text={found.sample} /></details>}
    </>
  );
}

async function loadAll(signal?: AbortSignal) {
  const at = signal && { signal };
  const [all, { connections }, { connectors }] = await Promise.all([
    loadGrants(signal), call('GET /api/admin/connections', {}, at), call('GET /api/admin/connectors', {}, at),
  ]);
  return { ...all, connections, connectors };
}
type All = Awaited<ReturnType<typeof loadAll>>;

export function AddMetric(props: ScreenProps) {
  const admin = useAdmin(props, loadAll);
  return (
    <Loaded admin={admin} title="Add a metric" what="the tools" back={back} about="Choose where the number comes from, check the preview, then save.">
      {(all) => all.connections.some((c) => c.status !== 'removed') ? <Add all={all} admin={admin} me={props.me} /> : (
        <div className="tint sec">
          <strong>No tools connected yet</strong>
          <p>A metric gets its number from a tool, so connect one first.</p>
          <div><Link to={`${paths.tools}/new`} className="btn">Add a connection</Link></div>
        </div>
      )}
    </Loaded>
  );
}

function Add({ all, admin, me }: { all: All; admin: Pick<ReturnType<typeof useAdmin<All>>, 'page' | 'run' | 'action' | 'message' | 'denied'>; me: Me }) {
  const live = all.connections.filter((c) => c.status !== 'removed');
  const [connectionId, setConnectionId] = useState(live[0]!.id);
  const connection = live.find((c) => c.id === connectionId) ?? live[0]!;
  const tool = all.connectors.find((k) => k.kind === connection.kind);
  const templates = tool?.metricTemplates ?? [];
  const [templateId, setTemplateId] = useState('');
  const template = templates.find((t) => t.id === templateId) ?? templates[0];
  const generic = connection.kind === 'generic';
  const removed = connection.id !== connectionId && all.connections.find((c) => c.id === connectionId);
  const zones = useState(() => timeZones(me.person.timeZone))[0];
  // The same for every try of this form. Browsers have randomUUID on https and localhost only.
  const [requestId] = useState(() => crypto.randomUUID?.());

  const [s, setSource] = useState<Source>({
    method: 'GET', url: '', headers: [{ name: '', value: '' }], body: '', valuePath: '', timestampPath: '', combine: 'sum',
    grain: 'instant', rollup: 'sum', zone: me.person.timeZone, event: eventOf(template), per: '',
  });
  const set = (change: Partial<Source>) => setSource((now) => ({ ...now, ...change }));
  const setHeader = (i: number, change: Partial<Source['headers'][number]>) =>
    set({ headers: s.headers.map((h, n) => (n === i ? { ...h, ...change } : h)) });
  const [unitKind, setUnitKind] = useState('count');
  const [currency, setCurrency] = useState('');
  // The template's words until somebody writes their own.
  const [own, setOwn] = useState<{ name?: string; description?: string }>({});
  const choose = (next: Connector['metricTemplates'][number] | undefined) => set({ event: eventOf(next), per: '' });

  const unit = !generic && template ? template.unit : unitKind === 'money' ? `currency:${currency}` : unitKind;
  // While a currency is being typed there is none to show numbers in.
  const shownUnit = /^currency:(?![A-Z]{3}$)/.test(unit) ? 'count' : unit;
  const grain = !generic && template ? template.grain : s.grain;
  const rollup = !generic && template ? template.rollup : s.rollup;
  const measure = generic ? undefined : template?.config && 'measure' in template.config ? template.config.measure : undefined;
  const ask = { connectionId: connection.id, grain, rollup, ...(generic && { timeZone: s.zone }) };
  const config = configOf(s, measure);

  // A preview counts only for exactly what was asked, however late it comes.
  const key = JSON.stringify([ask, config]);
  const [preview, setPreview] = useState<{ key: string; got?: Previewed; error?: Failure }>();
  const asking = useRef<AbortController>(undefined);
  // Its number too shows only while the last look at the account went well (R105).
  const now = admin.page.data && preview?.key === key ? preview : undefined;
  const ready = !!now?.got?.ok && now.got.points.length > 0;
  const fetchPreview = async () => {
    asking.current?.abort();
    const { signal } = (asking.current = new AbortController());
    try {
      const checked = checkedConfig(config, grain, generic);
      setPreview({ key });
      const got = await call('POST /api/admin/preview', { ...ask, config: checked }, { signal });
      if (!signal.aborted) setPreview({ key, got });
    } catch (e) {
      if (signal.aborted) return;
      const error = asFailure(e);
      if (error.code === 'forbidden') admin.denied(error);
      else setPreview({ key, error });
    }
  };

  const send = (fields: Record<string, string>, data: FormData) => {
    if (!ready) return;
    void admin.run(async () => {
      await call('POST /api/admin/metrics', {
        ...ask,
        requestId,
        config: checkedConfig(config, grain, generic),
        name: fields.name!,
        description: fields.description!,
        synonyms: readNames(fields.synonyms!),
        unit,
        ...(!generic && template && { settleMinutes: template.settleMinutes }),
        labelIds: data.getAll('label') as string[],
        ownerIds: data.getAll('owner') as string[],
        rules: readRules(fields, unit),
        cadenceSeconds: Number(fields.cadence),
      });
      if (admin.action.here()) go(LIST, { note: 'Metric saved. The first fetch is on its way.' });
      return undefined;
    }, TOO_LONG);
  };

  const secret = `{{secret:${connection.fields[0]?.key ?? 'token'}}}`;
  const pointName = (ts: string) =>
    grain === 'instant' ? moment(ts, me.person.timeZone) : `${grain === 'week' ? 'Week from ' : ''}${generic ? day(ts, s.zone) : toolDay(ts, me.person.timeZone)}`;
  return (
    <Form className="split" send={send}>
      <div className="col">
        <section className="col">
          <h2>Source</h2>
          <label className="f">
            Connection
            <select
              value={connection.id}
              onChange={(e) => {
                const next = live.find((c) => c.id === e.target.value)!;
                setConnectionId(next.id);
                if (next.kind !== connection.kind) choose(all.connectors.find((k) => k.kind === next.kind)?.metricTemplates[0]);
              }}
            >
              {live.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          {removed && <p role="status">{removed.name} was removed. This metric now uses {connection.name}.</p>}
          {generic ? (
            <>
              <div className="row">
                <label className="f method">
                  Method
                  <select value={s.method} onChange={(e) => set({ method: e.target.value as Source['method'] })}><option>GET</option><option>POST</option></select>
                </label>
                <div className="grow"><Field label="URL" value={s.url} maxLength={4000} spellCheck={false} autoComplete="off" onChange={(e) => set({ url: e.target.value })} /></div>
              </div>
              <p className="mut">Pulse replaces {'{{from}}'} and {'{{to}}'} with the start and end of the time it asks for.</p>
              <fieldset className="set sec">
                <legend>Headers</legend>
                {s.headers.map((h, i) => (
                  <div className="row" key={i}>
                    <Field label="Header name" value={h.name} spellCheck={false} autoComplete="off" autoFocus={i > 0} onChange={(e) => setHeader(i, { name: e.target.value })} />
                    <div className="grow"><Field label="Header value" value={h.value} spellCheck={false} autoComplete="off" onChange={(e) => setHeader(i, { value: e.target.value })} /></div>
                  </div>
                ))}
                <p className="mut">Write {secret}, never the key itself.</p>
                {s.headers.length < 30 && (
                  <div><button type="button" className="bt2" onClick={() => set({ headers: [...s.headers, { name: '', value: '' }] })}>Add another header</button></div>
                )}
              </fieldset>
              {s.method === 'POST' && (
                <label className="f">What to send, as JSON<textarea rows={4} maxLength={20_000} spellCheck={false} value={s.body} onChange={(e) => set({ body: e.target.value })} /></label>
              )}
              <Field label="Path to the number" value={s.valuePath} spellCheck={false} autoComplete="off" onChange={(e) => set({ valuePath: e.target.value })} />
              <div className="row">
                <div className="grow"><Field label="Path to its time (optional)" value={s.timestampPath} spellCheck={false} autoComplete="off" onChange={(e) => set({ timestampPath: e.target.value })} /></div>
                <label className="f">
                  Combine values by
                  <select value={s.combine} onChange={(e) => set({ combine: e.target.value as Source['combine'] })}>{options(COMBINE)}</select>
                </label>
              </div>
            </>
          ) : (
            <>
              <label className="f">
                Ready-made metric
                <select value={template?.id} onChange={(e) => { setTemplateId(e.target.value); choose(templates.find((t) => t.id === e.target.value)); }}>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}: {t.description.charAt(0).toLowerCase() + t.description.slice(1)}</option>)}
                </select>
              </label>
              {measure !== 'dau' && <Field label="Event name" value={s.event} maxLength={40} spellCheck={false} autoComplete="off" hint="As it is written in Google Analytics." onChange={(e) => set({ event: e.target.value })} />}
              {measure === 'eventRatio' && <Field label="Divided by this event" value={s.per} maxLength={40} spellCheck={false} autoComplete="off" onChange={(e) => set({ per: e.target.value })} />}
            </>
          )}
        </section>
        <section className="col">
          <h2>Metric</h2>
          <Field label="Name" name="name" required maxLength={200} autoComplete="off" value={own.name ?? template?.name ?? ''} onChange={(e) => setOwn({ ...own, name: e.target.value })} />
          <div className="row">
            <Every key={connection.kind} kind={connection.kind} value={template?.cadenceSeconds ?? 3600} />
            {generic && (
              <>
                <label className="f">
                  Each number covers
                  <select value={s.grain} onChange={(e) => set({ grain: e.target.value as Grain })}>
                    {tool?.grains.map((g) => <option key={g} value={g}>{COVERS[g]}</option>)}
                  </select>
                </label>
                <TimeZone zones={zones} value={s.zone} onChange={(zone) => set({ zone })} />
              </>
            )}
          </div>
          {generic && (
            <>
              <p className="mut">
                {s.grain === 'instant' ? 'Its days start and end in this time zone.'
                : 'A day or a week needs the path to its time, and the time zone the tool counts its days in. For a number that is only the current state, choose “A moment”.'}
              </p>
              <div className="row">
                <label className="f">Unit<select value={unitKind} onChange={(e) => setUnitKind(e.target.value)}>{options(UNITS)}</select></label>
                {unitKind === 'money' && (
                  <Field
                    label="Currency" value={currency} required pattern="[A-Z]{3}" title="Three letters, such as EUR" maxLength={3} autoComplete="off"
                    onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                  />
                )}
                <label className="f grow">
                  Over a longer time, show the
                  <select value={s.rollup} onChange={(e) => set({ rollup: e.target.value as Source['rollup'] })}>{options(ROLLUPS)}</select>
                </label>
              </div>
              {unit === 'percent' && <p className="mut">Pulse reads 0.25 as 25%.</p>}
            </>
          )}
          <Shared
            all={all}
            about={{ value: own.description ?? template?.description ?? '', onChange: (e) => setOwn({ ...own, description: e.target.value }) }}
            unit={shownUnit}
            grain={grain}
          />
        </section>
      </div>
      <aside className="tint col">
        <h2>Preview</h2>
        <div aria-live="polite" className="sec">
          {!now ? <p><strong>Not checked yet.</strong> Fetch a preview to see the number.</p>
          : now.error ? <Alert>{words(now.error)}</Alert>
          : !now.got ? <Loading what="the preview" />
          : <Result found={now.got} unit={shownUnit} name={pointName} note={generic && !s.timestampPath.trim() ? COMBINED[s.combine] : undefined} />}
        </div>
        <button type="button" className="bt2" onClick={fetchPreview}>Fetch preview</button>
        <button className="btn" disabled={!ready} aria-disabled={admin.action.busy} aria-describedby="save-when">Save metric</button>
        <p className="mut" id="save-when">{ready ? 'Previews are recorded in the audit log.' : 'You can save once the preview finds a number.'}</p>
        {admin.message}
      </aside>
    </Form>
  );
}
const eventOf = (template: Connector['metricTemplates'][number] | undefined) =>
  template && 'eventName' in template.config ? template.config.eventName ?? '' : '';

/** The names of the secrets a metric's settings use. */
const secretsIn = (config: MetricConfig | null) => [...new Set([...JSON.stringify(config).matchAll(/\{\{secret:([\w-]+)\}\}/g)].map((m) => m[1]!))];

/** A metric whose connection was removed can go on with another of the same kind (R108). */
function NewConnection({ all, metric: m, removed }: { all: All; metric: AdminMetric; removed: Connection }) {
  const [id, setId] = useState('');
  const fit = all.connections.filter((c) => c.kind === removed.kind && c.status !== 'removed');
  const chosen = fit.find((c) => c.id === id);
  const missing = chosen ? secretsIn(m.config).filter((name) => !chosen.fields.some((f) => f.key === name)) : [];
  return (
    <div className="tint sec">
      <div><Stale>Paused</Stale><p>Its connection {removed.name} was removed. Give it another one of the same kind, and it runs again.</p></div>
      {fit.length ? (
        <label className="f">
          Connection
          <select name="connection" value={id} onChange={(e) => setId(e.target.value)}>
            <option value="">None, stay paused</option>
            {fit.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      ) : <div><Link to={`${paths.tools}/new`} className="bt2">Add a connection</Link></div>}
      {missing.length > 0 && (
        <p role="status">{chosen!.name} has no secret called {listed(missing)}, which this metric uses. Its fetches will fail until it has.</p>
      )}
    </div>
  );
}

type Change = Parameters<typeof call<'PATCH /api/admin/metrics/:id'>>[1];

export function EditMetric({ id, ...props }: ScreenProps & { id: string }) {
  const admin = useAdmin(props, loadAll);
  const { data, kept } = admin.page;
  const found = (data ?? kept)?.metrics.find((m) => m.id === id && !m.archivedAt);
  const [was, setWas] = useState<AdminMetric>(); // as it was when the form opened (R106)
  if (found && !was) setWas(found);
  const zone = props.me.person.timeZone;
  if (data && !found) return <NotAvailable />;

  const save = async (m: AdminMetric, change: Change) => {
    const some = Object.keys(change).length > 0;
    if (some) await call('PATCH /api/admin/metrics/:id', change, { path: { id } });
    if (admin.action.here()) go(LIST, { note: some ? `Changes to ${m.name} saved.` : 'Nothing was changed.' });
    return undefined;
  };
  const send = (m: AdminMetric, generic: boolean, fields: Record<string, string>, form: FormData) =>
    admin.settle(async () => {
      const all = await loadGrants();
      const now = all.metrics.find((other) => other.id === id && !other.archivedAt);
      if (!now) throw new Failure('not_found');
      const description = fields.description!.trim();
      const rules = mergedRules(m.rules, readRules(fields, m.unit), now.rules);
      // Chosen here, and not what it is already.
      const rezoned = fields.timeZone !== m.timeZone && fields.timeZone !== now.timeZone;
      const connectionId = fields.connection && fields.connection !== now.connectionId ? fields.connection : undefined;
      if (connectionId && now.connectionId !== m.connectionId) {
        throw new Failure('conflict', 'Another admin gave this metric a connection meanwhile. Open it again to see which.');
      }
      const labels = merged('labelIds', m.labels.map((l) => l.id), form.getAll('label') as string[], now.labels.map((l) => l.id));
      const change: Change = {
        ...(description !== m.description.trim() && { description }),
        ...merged('synonyms', m.synonyms, readNames(fields.synonyms!), now.synonyms),
        ...labels,
        ...merged('ownerIds', m.ownerIds, form.getAll('owner') as string[], now.ownerIds),
        ...(rules && { rules }),
        ...(fields.cadence && Number(fields.cadence) !== m.cadenceSeconds && { cadenceSeconds: Number(fields.cadence) }),
        ...(connectionId && { connectionId }),
        // The server wants to hear the zone when a day or week metric changes its connection: then the one it has now.
        ...((rezoned || (connectionId && generic && now.grain !== 'instant')) && { timeZone: rezoned ? fields.timeZone! : now.timeZone }),
      };
      const questions: Asked[] = [];
      const off = now.labels.filter((l) => l.restricted && labels.labelIds && !labels.labelIds.includes(l.id));
      if (off.length) {
        const names = listed(off.map((l) => l.name));
        const back = regained(now, labels.labelIds!, all);
        const lose = [...new Set(all.grants.filter((g) => g.who.kind === 'person' && 'labelId' in g.what && off.some((l) => l.id === (g.what as { labelId: string }).labelId)).map(all.who))];
        questions.push({
          title: `Take ${names} off ${m.name}?`, yes: 'Take it off and save', no: 'Keep the label', about: [back.map((g) => g.id), lose],
          children: (
            <>
              <Regained back={[{ metric: m.name, grants: back }]} all={all} />
              {!back.length && <p>No grant to a group or to everyone starts working again.</p>}
              {lose.length > 0 && <p>{listed(lose)} {lose.length === 1 ? 'loses' : 'lose'} the access they have through {names}.</p>}
            </>
          ),
        });
      }
      if (rezoned) {
        questions.push(m.grain === 'instant' ? {
          title: `Change the time zone of ${m.name}?`, yes: 'Change the time zone', no: `Keep ${now.timeZone}`, about: now.timeZone,
          children: <p>Its days are then days in {fields.timeZone}, not in {now.timeZone}. Its readings stay, but daily totals from long ago keep the old days.</p>,
        } : {
          title: `Start the history of ${m.name} again?`, yes: 'Change it and start again', no: `Keep ${now.timeZone}`, about: now.timeZone,
          children: (
            <>
              <p>Its days are then days in {fields.timeZone}, not in {now.timeZone}, so its old numbers no longer fit.</p>
              <p>Its history and its open alerts are deleted. The next fetch brings the last days again.</p>
            </>
          ),
        });
      }
      return { questions, save: () => save(m, change) };
    }, TOO_LONG);

  const connection = (data ?? kept)?.connections.find((c) => c.id === was?.connectionId);
  return (
    <Loaded
      admin={admin}
      title={was ? `Edit ${was.name}` : 'Edit a metric'}
      what="the metric"
      back={back}
      about={was && `From ${connection?.name ?? 'no connection'}, ${was.lastSuccessAt ? `last fetched ${since(was.lastSuccessAt, zone)}` : 'not fetched yet'}.`}
    >
      {(all) => was && (
        <Form className="col form" send={(fields, form) => send(was, connection?.kind === 'generic', fields, form)}>
          {connection?.status === 'removed' && <NewConnection all={all} metric={was} removed={connection} />}
          <Shared all={all} metric={was} about={{ defaultValue: was.description }} unit={was.unit} grain={was.grain} />
          <div className="row">
            {was.cadenceSeconds && <Every kind={connection?.kind} value={was.cadenceSeconds} />}
            <TimeZone zones={timeZones(was.timeZone)} value={was.timeZone} />
          </div>
          <p className="mut">
            {connection && connection.kind !== 'generic'
              ? 'The tool decides the time zone. Change it here only when Pulse says that the tool’s own has changed.'
              : 'Its days start and end in this time zone.'}
            {was.grain !== 'instant' && ' Another one starts the metric’s history again.'}
          </p>
          {admin.message}
          <div className="acts">
            <Submit action={admin.action}>Save changes</Submit>
            <Link to={LIST} className="bt2">Cancel</Link>
          </div>
        </Form>
      )}
    </Loaded>
  );
}
