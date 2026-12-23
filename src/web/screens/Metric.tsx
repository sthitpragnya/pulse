import { Fragment, type ReactNode, useState } from 'react';
import { call, type Failure, isLost, type Reply, words } from '../api.ts';
import { axis, LineChart, Numbers } from '../components/charts.tsx';
import type { Me } from '../components/Shell.tsx';
import { Alert, Failed, Fire, Head, Kept, LoadError, Loading, NotAvailable, Say, Stale } from '../components/ui.tsx';
import { capital, condition, DAY, day, moment, nameOf, since, updated } from '../format.ts';
import { useAction, useLoad } from '../hooks.ts';
import { focusHeading, Link } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';
import { duration, formatValue } from '../../metrics/format.ts';
import { wall } from '../../metrics/periods.ts';
import { EditMetric } from './EditMetric.tsx';
import { follow } from './Explore.tsx';
import { AddMyAlert, Rules } from './Rules.tsx';

type Page = Reply<'GET /api/metrics/:id'>;
export type Shown = Page['metric'];
export type Rule = Reply<'GET /api/metrics/:id/rules'>['rules'][number];

function Chart({ metric: m, rules, gone }: { metric: Shown; rules: Rule[]; gone: (error: Failure) => void }) {
  const [days, setDays] = useState(14);
  const [picked, setPicked] = useState<number>();
  const { data, error, again } = useLoad(
    async (signal) => ({ of: m, ...(await call('GET /api/metrics/:id/series', { period: 'last-30d', granularity: 'day' }, { path: { id: m.id }, signal })) }),
    [m], // read again with the page, so that both speak of the same day
    gone,
  );
  const local = (ts: string) => wall(Date.parse(ts), m.timeZone);
  // Whole days: where the clock changes at midnight, a day begins at 01:00.
  const end = data && Math.floor(local(data.period.to) / DAY) * DAY;
  // No period of the contract is 14 days long, so 30 are asked for and cut.
  const points = data?.points.filter((p) => local(p.ts) >= end! - days * DAY) ?? [];
  const name = (ts: string) => `${m.grain === 'week' ? 'week from ' : ''}${day(ts, m.timeZone)}`;
  const early = (p: { early: boolean }) => (p.early ? ', early figure' : '');
  // Only a day's number is the last point itself: an instant metric shows its last 24 hours.
  const latest = data?.of === m && m.grain === 'day' && m.value !== null && points.length > 0 && local(points.at(-1)!.ts) >= end! - DAY;
  const shown = picked === undefined ? undefined : points[picked];
  const text = (v: number) => formatValue(v, m.unit);

  let chart: ReactNode;
  if (points.length) {
    const values = points.map((p) => p.value);
    const [min, max] = [Math.min(...values), Math.max(...values)];
    const near = max - min || Math.abs(max) || 1;
    // A limit far away from the readings would flatten them.
    const lines = rules.flatMap((r) =>
      r.kind === 'threshold' && r.threshold >= min - near && r.threshold <= max + near
        ? { at: r.threshold, text: `Alert ${condition(r, m.unit)}` } : []);
    // One's own and the owners' can be the same.
    const marks = [...new Map(lines.map((k) => [k.text, k])).values()];
    const [low] = axis([...values, ...marks.map((k) => k.at)]);
    const last = points.at(-1)!;
    const per = m.grain === 'week' ? 'week' : 'day';
    chart = (
      <>
        <LineChart
          label={`${m.name} per ${per}, ${points.length} readings, ending at ${text(last.value)} on ${day(last.ts, m.timeZone)}${early(last)}${marks.map((k) => `. ${k.text}`).join('')}`}
          xs={points.map((p) => (local(p.ts) - (end! - days * DAY)) / ((days - 1) * DAY))}
          series={[values]}
          early={points.map((p) => p.early)}
          marks={marks}
          ends={[day(end! - days * DAY, 'UTC'), day(end! - DAY, 'UTC')]}
          picked={picked ?? (latest ? points.length - 1 : undefined)}
          onPick={setPicked}
        />
        <p className="mut">Axis starts at {text(low)}{low !== 0 && ' to show daily movement'}. Point at a {per}, or tap it, to read it.{points.some((p) => p.early) && ' Hollow points are early figures and can still change.'}</p>
      </>
    );
  }
  return (
    <section className="sec" aria-label="Readings">
      <div className="figure">
        <div aria-live="polite">
          {shown ? <><span className="big">{text(shown.value)}</span>{name(shown.ts)}{early(shown)}</>
          : m.value !== null ? <><span className="big">{text(m.value)}</span>{latest ? m.periodLabel.replace('yesterday', `yesterday, ${day(points.at(-1)!.ts, m.timeZone)}`) : m.periodLabel}</>
          : data && !data.points.length ? <strong>No data yet</strong>
          : <><strong>No number</strong> for {m.periodLabel}</>}
        </div>
        {data && data.points.length > 0 && (
          <div className="acts">
            {[14, 30].map((n) => (
              <button key={n} type="button" className="bt2" aria-pressed={days === n} onClick={() => { setDays(n); setPicked(undefined); }}>{n} days</button>
            ))}
          </div>
        )}
      </div>
      {error ? <LoadError what="The chart" again={again} />
      : !data ? <Loading what="the chart" />
      : (
        <>
          {chart}
          <Numbers
            columns={[m.grain === 'week' ? 'Week' : 'Day', m.name]}
            rows={points.map((p) => ({ key: p.ts, cells: [name(p.ts), text(p.value) + early(p)] }))}
          />
        </>
      )}
    </section>
  );
}

function Alerts({ alerts, metric, zone }: { alerts: Page['alerts']; metric: Shown; zone: string }) {
  const line = (a: Page['alerts'][number]) => (
    <p key={a.id}>
      {a.state === 'firing' && <><Fire>Firing since {since(a.firedAt, zone)}</Fire><br /></>}
      <strong>{capital(`${a.value === null ? '' : `${formatValue(a.value, metric.unit)}, `}${condition(a, metric.unit)}.`)}</strong>
      {a.resolvedAt && ` ${moment(a.firedAt, zone)} to ${moment(a.resolvedAt, zone)}.`}
    </p>
  );
  return (
    <div className="sec">
      <h2>Alerts</h2>
      {alerts.length ? alerts.slice(0, 5).map(line) : <p>None so far.</p>}
      {alerts.length > 5 && <details><summary>Show older alerts</summary><div className="sec">{alerts.slice(5).map(line)}</div></details>}
    </div>
  );
}

export function Metric({ id, me }: { id: string; me: Me }) {
  const page = useLoad(async (signal) => {
    const at = { path: { id }, signal };
    const [found, { rules }] = await Promise.all([call('GET /api/metrics/:id', {}, at), call('GET /api/metrics/:id/rules', {}, at)]);
    return { ...found, rules };
  }, [id], focusHeading);
  const [open, setOpen] = useState<'alert' | 'edit'>();
  const [note, setNote] = useState<ReactNode>();
  /** A change was refused for want of access, or its thing is gone: nothing loaded before can be trusted. */
  const lost = (failure: Failure) => {
    if (!following.here()) return;
    setNote(<Alert>{words(failure)}</Alert>);
    setOpen(undefined);
    focusHeading();
    page.again();
  };
  /** `here`: the form that saved is still open, and not another one. */
  const done = (said: string, here: boolean) => {
    page.refresh();
    if (!here) return;
    setNote(<Say>{said}</Say>);
    close();
  };
  const close = () => {
    setOpen(undefined);
    focusHeading();
  };
  const following = useAction(lost);

  if (isLost(page.error)) return <NotAvailable />;
  const shown = page.data ?? page.kept;
  if (!shown) return <><Head title="Metric" />{page.error ? <LoadError what="The metric" again={page.again} /> : <Loading what="the metric" />}</>;
  const { metric: m, owners, followers, alerts, rules } = shown;
  const zone = me.person.timeZone;
  const silent = alerts.find((a) => a.state === 'firing' && a.kind === 'stale');
  const toggle = (what: 'alert' | 'edit') => {
    setNote(undefined);
    setOpen(open === what ? undefined : what);
  };
  const people = (list: Page['owners'], none: string) =>
    list.length ? list.map((p, i) => <Fragment key={p.id}>{i > 0 && ', '}<bdi>{nameOf(p)}</bdi></Fragment>) : none;
  return (
    <Kept load={page} title="Metric" what="the metric">
      <Head
        title={m.name}
        back={<Link to={paths.home}>Back to My metrics</Link>}
        action={
          <div className="acts">
            {m.level < 3 ? (
              <button type="button" className="bt2" aria-disabled={following.busy} onClick={() => following.run(() => follow(m).then(page.refresh))}>
                {m.followed ? 'Unfollow' : 'Follow'}
              </button>
            ) : <button type="button" className="bt2" aria-expanded={open === 'edit'} onClick={() => toggle('edit')}>Edit metric</button>}
            {m.level > 1 && (
              <button type="button" className="btn" aria-expanded={open === 'alert'} onClick={() => toggle('alert')}>Add my alert</button>
            )}
          </div>
        }
      >
        {m.description}
      </Head>
      {note}
      <Failed error={following.error} />
      {open === 'edit' && <EditMetric metric={m} owners={owners} me={me} done={done} lost={lost} close={close} />}
      {open === 'alert' && <AddMyAlert metric={m} done={done} lost={lost} />}
      {m.pausedReason ? (
        <div className="tint"><Stale>{m.pausedReason}</Stale><p>This number stays as it is until an admin connects its source again.</p></div>
      ) : silent && (
        <div className="tint">
          <strong><bdi>{m.name}</bdi> has not updated for {duration(silent.staleMinutes!)}.</strong> The number below may be old.
        </div>
      )}
      {/* Afresh after a failure: its last answer must not come back before the next one. */}
      {page.data && <Chart metric={m} rules={rules} gone={(e) => { focusHeading(); page.fail(e); }} />}
      <section className="thirds">
        <Rules metric={m} rules={rules} alerts={alerts} refresh={page.refresh} lost={lost} />
        <div className="sec">
          <h2>People</h2>
          <p><strong>Owners:</strong> {people(owners, 'Nobody yet')}</p>
          {followers && <><p><strong>Followers:</strong> {people(followers, 'Nobody yet')}</p><p className="mut">Only owners see who follows.</p></>}
        </div>
        <div className="sec">
          <h2>Source</h2>
          <p>{capital(updated(m.lastSuccessAt, zone))}</p>
          {m.sourceUrl && /^https?:/i.test(m.sourceUrl) && (
            <p><a href={m.sourceUrl} target="_blank" rel="noreferrer">Open {new URL(m.sourceUrl).host}</a></p>
          )}
        </div>
        <Alerts alerts={alerts} metric={m} zone={zone} />
      </section>
    </Kept>
  );
}
