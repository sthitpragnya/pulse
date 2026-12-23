import { call } from '../../api.ts';
import { LongTable, Two } from '../../components/Table.tsx';
import { Fire, Say, Stale } from '../../components/ui.tsx';
import { capital, day, moment } from '../../format.ts';
import type { ScreenProps } from '../../main.tsx';
import { go, Link } from '../../nav.tsx';
import { paths } from '../../../contracts/paths.ts';
import { Act, type AdminMetric, Loaded, loadGrants, otherOwners, useAdmin } from './shared.tsx';

async function load(signal?: AbortSignal) {
  const [all, { connections }] = await Promise.all([loadGrants(signal), call('GET /api/admin/connections', {}, signal && { signal })]);
  return { ...all, connection: new Map(connections.map((c) => [c.id, c.name])) };
}

function Status({ metric: m }: { metric: AdminMetric }) {
  if (m.pausedReason) return <><Stale>Paused</Stale><br />{capital(m.pausedReason.replace(/^Paused: /, ''))}</>;
  if (m.lastError) return <><Fire>Failing</Fire><br />{capital(m.lastError)}</>;
  return m.lastSuccessAt ? 'Updating' : 'Waiting for the first fetch';
}

export function Metrics(props: ScreenProps) {
  const admin = useAdmin(props, load);
  const zone = props.me.person.timeZone;
  const org = props.me.orgs.find((o) => o.id === props.me.person.orgId)?.name;
  const add = `${paths.metricsAdmin}/new`;
  const archive = (m: AdminMetric) => admin.ask({
    title: `Archive ${m.name}?`, yes: `Archive ${m.name}`, no: 'Keep it',
    children: (
      <>
        <p>It disappears for everyone, and its alerts and updates stop.</p>
        <p>Its history is kept, but you can’t bring the metric back in Pulse yet.</p>
      </>
    ),
    then: () => admin.run(async () => {
      await call('DELETE /api/admin/metrics/:id', {}, { path: { id: m.id } });
      return <Say>{m.name} was archived.</Say>;
    }),
  });
  const archivedOn = (at: string) => (day(at, zone) === day(Date.now(), zone) ? 'today' : day(at, zone));
  return (
    <Loaded
      admin={admin}
      title="Metrics"
      what="the metrics"
      about={`Every metric in ${org}. This page never shows a metric’s numbers.`}
      action={!!admin.page.data?.metrics.some((m) => !m.archivedAt) && <Link to={add} className="btn">Add a metric</Link>}
    >
      {(all) => {
        const live = all.metrics.filter((m) => !m.archivedAt);
        const archived = all.metrics.filter((m) => m.archivedAt);
        const owners = (m: AdminMetric) => {
          const others = otherOwners(m, all).map((o) => (o.through ? `${o.who}, through ${o.through}` : o.who));
          const names = [...m.ownerIds.map(all.person), ...others].join(', ');
          // Named in a grant, but not here yet, or in a group that is empty.
          return m.hasOwner ? names : names ? `None yet: ${names}` : 'None';
        };
        return (
          <>
            {admin.message}
            {live.length ? (
              <LongTable
                columns={[['Metric', 31], ['Status', 18], ['Last fetch', 14], ['Owners', 17], ['Actions', 20]]}
                find="Find a metric"
                items={live}
                text={(m) => [m.name, all.connection.get(m.connectionId ?? ''), ...m.labels.map((l) => l.name)].join(' ')}
                row={(m) => ({
                  key: m.id,
                  cells: [
                    <>
                      <Two first={<strong>{m.name}</strong>} second={all.connection.get(m.connectionId ?? '') ?? 'No connection'} /><br />
                      <span className="mut">{m.labels.map((l) => l.name).join(', ') || 'No label'}</span>
                    </>,
                    <Status metric={m} />,
                    m.lastSuccessAt ? moment(m.lastSuccessAt, zone) : 'Not yet',
                    owners(m),
                    <div className="acts">
                      <Act name={`Edit ${m.name}`} onClick={() => go(`${paths.metricsAdmin}/${m.id}`)}>Edit</Act>
                      <Act name={`Archive ${m.name}`} onClick={() => archive(m)}>Archive</Act>
                    </div>,
                  ],
                })}
              />
            ) : (
              <div className="tint sec">
                <strong>No metrics yet</strong>
                <p>Connect a tool first, then add a metric from it.</p>
                <div className="acts">
                  <Link to={paths.tools} className="btn">Go to Tools</Link>
                  <Link to={add} className="bt2">Add a metric</Link>
                </div>
              </div>
            )}
            {archived.length > 0 && (
              <details>
                <summary>Archived metrics ({archived.length})</summary>
                {archived.map((m) => <p key={m.id}><strong>{m.name}</strong>, archived {archivedOn(m.archivedAt!)}</p>)}
              </details>
            )}
          </>
        );
      }}
    </Loaded>
  );
}
