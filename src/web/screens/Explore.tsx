import { useRef, useState } from 'react';
import { call, type Failure } from '../api.ts';
import { Table, Two } from '../components/Table.tsx';
import { Failed, Head, LoadError, Loading, NoAccess } from '../components/ui.tsx';
import { LEVEL } from '../format.ts';
import { useAction, useLoad } from '../hooks.ts';
import { Link } from '../nav.tsx';
import { metricLink } from '../../contracts/paths.ts';

/** Follows a metric, or stops following it. */
export async function follow(metric: { id: string; followed: boolean }) {
  await call(metric.followed ? 'DELETE /api/metrics/:id/follow' : 'PUT /api/metrics/:id/follow', {}, { path: { id: metric.id } });
}

function Follow({ metric: m, done, lost }: { metric: { id: string; name: string; followed: boolean }; done: () => void; lost: (e: Failure) => void }) {
  const action = useAction(lost);
  return (
    <>
      <button
        type="button"
        className="bt2 sm"
        aria-label={`${m.followed ? 'Unfollow' : 'Follow'} ${m.name}`}
        aria-disabled={action.busy}
        onClick={() => action.run(() => follow(m).then(done))}
      >
        {m.followed ? 'Unfollow' : 'Follow'}
      </button>
      <Failed error={action.error} />
    </>
  );
}

export function Explore() {
  const [q, setQ] = useState('');
  const [labelId, setLabelId] = useState('');
  const [labels, setLabels] = useState<{ id: string; name: string }[]>([]);
  const search = useRef<HTMLInputElement>(null);
  const filtered = q.trim() !== '' || labelId !== '';
  const { data, error, again, refresh } = useLoad(async (signal) => {
    if (q.trim()) await new Promise((typed) => setTimeout(typed, 200));
    signal.throwIfAborted();
    const { metrics } = await call('GET /api/metrics', { q: q.trim() || undefined, labelId: labelId || undefined }, { signal });
    if (!filtered) {
      const all = new Map(metrics.flatMap((m) => m.labels).map((l) => [l.id, l]));
      setLabels([...all.values()].sort((a, b) => a.name.localeCompare(b.name)));
    }
    return { metrics, q: q.trim(), filtered };
  }, [q, labelId]);
  const clear = () => {
    setQ('');
    setLabelId('');
    search.current?.focus();
  };
  // Judged by what was asked for, not by what has been typed since.
  const nothing = data && !data.filtered && !data.metrics.length;
  return (
    <>
      <Head title="Explore">Every metric you can see. Follow one to get it in your daily digest.</Head>
      {!nothing && (
        <div className="row">
          <label className="f grow">
            Search by name
            <input type="search" ref={search} value={q} maxLength={200} onChange={(e) => setQ(e.target.value)} />
          </label>
          <label className="f">
            Label
            <select value={labelId} onChange={(e) => setLabelId(e.target.value)}>
              <option value="">All labels</option>
              {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
        </div>
      )}
      {data && !nothing && <p role="status" className="hide">{data.metrics.length === 1 ? '1 metric' : `${data.metrics.length} metrics`}</p>}
      {error ? <LoadError what="The metrics" again={again} />
      : !data ? <Loading what="metrics" />
      : nothing ? <NoAccess />
      : !data.metrics.length ? (
        <div className="tint sec">
          <strong>No metric matches{data.q && <> “<bdi>{data.q}</bdi>”</>}</strong>
          <p>Try another word or label. A metric you have no access to is not listed.</p>
          <div><button type="button" className="bt2" onClick={clear}>Clear search</button></div>
        </div>
      ) : (
        <Table
          columns={[['Metric', 44], ['Labels', 24], ['Your access', 14], ['Follow', 18]]}
          rows={data.metrics.map((m) => ({
            key: m.id,
            cells: [
              <Two first={<Link to={metricLink('', m.id)}>{m.name}</Link>} second={m.description} />,
              m.labels.map((l) => l.name).join(', '),
              LEVEL[m.level],
              m.level === 3 ? <span className="mut">In your digest because you own it</span> : <Follow metric={m} done={refresh} lost={again} />,
            ],
          }))}
        />
      )}
    </>
  );
}
