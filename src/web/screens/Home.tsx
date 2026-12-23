import { call, type Reply } from '../api.ts';
import type { Me } from '../components/Shell.tsx';
import { Spark } from '../components/charts.tsx';
import { Table, Two } from '../components/Table.tsx';
import { Fire, Head, LoadError, Loading, Stale } from '../components/ui.tsx';
import { capital, condition, nextDigest, since, updated } from '../format.ts';
import { useLoad } from '../hooks.ts';
import { Link } from '../nav.tsx';
import { metricLink, paths } from '../../contracts/paths.ts';
import { duration, formatValue } from '../../metrics/format.ts';
import type { ScreenProps } from '../main.tsx';

type Home = Reply<'GET /api/home'>;
type Metric = Home['metrics'][number];
type Alert = Home['alerts'][number];

function Firing({ alert: a, metric, zone }: { alert: Alert; metric: Metric | undefined; zone: string }) {
  const name = <bdi>{a.metricName}</bdi>;
  return (
    <div className="alert">
      <div>
        <Fire>Firing since {since(a.firedAt, zone)}</Fire>
        <strong>
          {name}
          {a.kind === 'stale'
            ? ` has not updated for ${duration(a.staleMinutes!)}`
            : ` is ${a.value === null ? '' : `${formatValue(a.value, a.unit)}, `}${condition(a, a.unit)}`}
        </strong>
        <div>
          {metric?.level === 3 ? <>You get this alert because you own {name}.</>
          : metric ? <>You see this because you follow {name}.</>
          : 'You get this alert because you set it.'}
        </div>
      </div>
      <Link className="btn" to={metricLink('', a.metricId)}><span>Open {name}</span></Link>
    </div>
  );
}

export const change = (deltaPct: number) => {
  const size = formatValue(Math.abs(deltaPct) / 100, 'percent');
  return size === '0%' ? 'No change' : `${size} ${deltaPct < 0 ? 'lower' : 'higher'}`;
};

function Status({ metric: m, alerts }: { metric: Metric; alerts: Alert[] }) {
  const firing = (kind: Alert['kind']) => alerts.some((a) => a.metricId === m.id && a.kind === kind);
  if (m.pausedReason) return <Stale>{m.pausedReason}</Stale>;
  const states = [firing('threshold') && <Fire key="fire">Firing</Fire>, firing('stale') && <Stale key="stale">Not updating</Stale>].filter(Boolean);
  return states.length ? <div className="acts">{states}</div> : m.value === null ? 'No number' : 'On track';
}

const Mine = ({ metrics, alerts, me }: { metrics: Metric[]; alerts: Alert[]; me: Me }) => (
  <section className="sec">
    <h2>Owned and followed</h2>
    <Table
      columns={[['Metric', 27], ['Latest', 17], ['Against the period before', 20], ['Last 14 readings', 20], ['Status', 16]]}
      rows={metrics.map((m) => ({
        key: m.id,
        cells: [
          <Two first={<Link to={metricLink('', m.id)}>{m.name}</Link>} second={m.level === 3 ? 'You own this' : 'Following'} />,
          m.value === null
            ? <Two first={m.spark.length ? 'No number' : 'No data yet'} second={capital(m.periodLabel)} />
            : <Two first={<span className="now">{formatValue(m.value, m.unit)}</span>} second={capital(m.periodLabel)} />,
          m.deltaPct === null ? <span className="mut">Nothing to compare</span> : change(m.deltaPct),
          <Spark values={m.spark.slice(-14)} />,
          <><Status metric={m} alerts={alerts} /><div className="mut">{capital(updated(m.lastSuccessAt, me.person.timeZone))}</div></>,
        ],
      }))}
    />
  </section>
);

export function Home({ me }: ScreenProps) {
  const { data, error, again } = useLoad((signal) => call('GET /api/home', {}, { signal }), []);
  const { person } = me;
  return (
    <>
      <Head
        title="My metrics"
        action={data && data.metrics.length > 0 && (
          <div className="mut">
            {me.slackLinked
              ? `Next digest ${nextDigest(person)}, ${person.timeZone}`
              : <>No digest yet: <Link to={paths.settings}>link Slack in Settings</Link></>}
          </div>
        )}
      />
      {error ? <LoadError what="Your metrics" again={again} />
      : !data ? <Loading what="your metrics" />
      : (
        <>
          {data.alerts.length > 0 && (
            <section aria-label="Firing alerts" className="sec">
              {data.alerts.map((a) => (
                <Firing key={a.id} alert={a} metric={data.metrics.find((m) => m.id === a.metricId)} zone={person.timeZone} />
              ))}
            </section>
          )}
          {data.metrics.length ? <Mine {...data} me={me} /> : (
            <div className="tint sec">
              <strong>You don’t own or follow a metric yet</strong>
              <p>Follow one to see it here and get it in your daily digest.</p>
              <div><Link to={paths.explore} className="btn">Go to Explore</Link></div>
            </div>
          )}
        </>
      )}
    </>
  );
}
