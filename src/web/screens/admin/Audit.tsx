import { type ReactNode, useState } from 'react';
import { call, type Reply } from '../../api.ts';
import { Table } from '../../components/Table.tsx';
import { Head } from '../../components/ui.tsx';
import { few, LEVEL, listed, moment } from '../../format.ts';
import type { ScreenProps } from '../../main.tsx';
import { focusHeading } from '../../nav.tsx';
import { Log } from './Log.tsx';

type Entry = Reply<'GET /api/admin/audit'>['entries'][number];
type Action = Entry['action'];
/** What was written down depends on the action and on when it was, so every part of it may be missing. */
type Detail = {
  name?: string | null; oldName?: string; whoName?: string; who?: { kind?: string }; level?: number; isAdmin?: boolean; restricted?: boolean;
  added?: { name: string }[]; removed?: { name: string }[]; grants?: unknown[]; replacedCredentials?: boolean; fields?: string[];
  timeZone?: string; oldTimeZone?: string; historyRestarted?: boolean; rule?: string; self_grant?: boolean;
  description?: string; synonyms?: string[]; before?: Settings; after?: Settings;
};
type Settings = { aiEnabled?: boolean; aiMonthlyCapUsd?: number };

const FIELDS: Record<string, string> = {
  description: 'what it means', synonyms: 'other names', labelIds: 'labels', ownerIds: 'owners', rules: 'alert rules', cadenceSeconds: 'how often it is checked',
  timeZone: 'time zone', connectionId: 'connection', config: 'source settings', name: 'name', unit: 'unit', grain: 'what each number covers',
  rollup: 'how it is summed up', settleMinutes: 'time to settle', sourceUrl: 'link to the source',
};
const access = ({ level, name, who, whoName }: Detail) => ({
  what: `${LEVEL[level as 1 | 2 | 3] ?? 'access'} on ${name}`,
  who: who?.kind === 'group' ? `the ${whoName} group` : whoName ?? 'someone',
});
const also = (parts: (string | false | undefined)[]) => {
  const said = parts.filter(Boolean);
  return said.length ? `: ${said.join('; ')}` : '';
};
const gone = ({ grants = [] }: Detail) => (grants.length ? ` and ${grants.length} ${grants.length === 1 ? 'grant' : 'grants'}` : '');
function settings({ before = {}, after = {} }: Detail) {
  const ai = after.aiEnabled !== before.aiEnabled && `Turned AI ${after.aiEnabled ? 'on' : 'off'}`;
  const cap = after.aiMonthlyCapUsd !== before.aiMonthlyCapUsd && `Set the monthly AI limit to US$${after.aiMonthlyCapUsd}`;
  return [ai, cap].filter(Boolean).join('. ') || 'Changed the AI settings';
}

/** For each action the name of its filter and the sentence for an entry. */
const ACTIONS: Record<Action, [string, (d: Detail) => string]> = {
  'org.create': ['Organization created', (d) => `Created ${d.name}`],
  'person.invite': ['Person invited', (d) => `Invited ${d.name}${d.isAdmin ? ' as an admin' : ''}`],
  'person.join': ['Person joined', (d) => `${d.name} joined`],
  'person.remove': ['Person removed', (d) => `Removed ${d.name}`],
  'invite.cancel': ['Invitation cancelled', (d) => `Cancelled the invitation for ${d.name}`],
  'admin.add': ['Admin added', (d) => `Made ${d.name} an admin`],
  'admin.remove': ['Admin removed', (d) => `Took the admin role from ${d.name}`],
  'group.create': ['Group created', (d) => `Created the ${d.name} group`],
  'group.update': ['Group changed', (d) => `Changed the ${d.name} group${also([
    d.oldName && `it was called ${d.oldName}`,
    !!d.added?.length && `added ${listed(d.added.map((p) => p.name))}`,
    !!d.removed?.length && `took out ${listed(d.removed.map((p) => p.name))}`,
  ])}`],
  'group.delete': ['Group deleted', (d) => `Deleted the ${d.name} group${gone(d)}`],
  'grant.add': ['Grant added', (d) => `Gave ${access(d).who} ${access(d).what}`],
  'grant.remove': ['Grant removed', (d) => `Took ${access(d).what} from ${access(d).who}`],
  'label.create': ['Label created', (d) => `Created the ${d.restricted ? 'restricted ' : ''}label ${d.name}`],
  'label.update': ['Label changed', (d) => `Changed the label ${d.name}${also([
    d.oldName && `it was called ${d.oldName}`, d.restricted !== undefined && (d.restricted ? 'restricted it' : 'lifted its restriction'),
  ])}`],
  'label.delete': ['Label deleted', (d) => `Deleted the label ${d.name}${gone(d)}`],
  'connection.create': ['Connection added', (d) => `Connected ${d.name}`],
  'connection.update': ['Connection changed', (d) => (d.replacedCredentials ? `Replaced the key for ${d.name}` : `Changed the connection ${d.name}`)],
  'connection.remove': ['Connection removed', (d) => `Removed the connection ${d.name}`],
  'metric.create': ['Metric added', (d) => `Added the metric ${d.name}`],
  'metric.update': ['Metric changed', (d) => {
    const fields = d.fields ?? Object.keys(d);
    const names = [...fields.flatMap((f) => (f !== 'name' || d.fields ? FIELDS[f] ?? [] : [])), ...(d.rule ? ['an alert rule'] : [])];
    return `Changed ${d.name}${also([
      names.length > 0 && few(names).join(', '),
      d.oldTimeZone && `from ${d.oldTimeZone} to ${d.timeZone}${d.historyRestarted ? ', which started its history again' : ''}`,
    ])}`;
  }],
  'metric.archive': ['Metric archived', (d) => `Archived ${d.name}`],
  'metric.preview': ['Preview run', (d) => `Previewed numbers from ${d.name}`],
  'slack.install': ['Slack added', (d) => `Added Pulse to the Slack workspace ${d.name}`],
  'slack.uninstall': ['Slack removed', (d) => `Pulse was removed from the Slack workspace ${d.name}`],
  'settings.update': ['AI settings changed', settings],
};
function sentence(e: Entry): ReactNode {
  let detail: Detail = {};
  try {
    detail = JSON.parse(e.detail) ?? {};
  } catch {
    // Then the sentence has no names.
  }
  const text = ACTIONS[e.action][1]({ ...detail, name: detail.name ?? 'without a name' });
  return <>{text}{detail.self_grant && <> <span className="tag">Self-grant</span></>}</>;
}

export function Audit({ me, reload }: ScreenProps) {
  const [action, setAction] = useState('');
  const zone = me.person.timeZone;
  return (
    <>
      <Head title="Audit">
        Every change to people, access, tools, metrics and AI settings. Nobody can edit or delete an entry. Times are in {zone}.
      </Head>
      <label className="f filter">
        Show
        <select value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">All changes</option>
          {Object.entries(ACTIONS).map(([key, [name]]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
      <Log
        by={action}
        read={async (cursor, signal) => {
          const { entries, nextCursor } = await call('GET /api/admin/audit', {
            limit: 50, ...(cursor && { cursor }), ...(action && { action: action as Action }),
          }, signal && { signal });
          return { entries, next: nextCursor };
        }}
        lost={(e) => {
          if (e.code !== 'forbidden') return;
          focusHeading();
          reload.again();
        }}
        what="the audit log"
        more="Show older changes"
        none="No changes of this kind yet."
      >
        {(entries) => (
          <Table
            columns={[['When', 18], ['Who', 16], ['What changed', 66]]}
            rows={entries.map((e) => ({
              key: e.id,
              cells: [moment(e.at, zone), <strong>{e.actorName ?? (e.action.startsWith('slack.') ? 'Slack' : 'Nobody in Pulse')}</strong>, sentence(e)],
            }))}
          />
        )}
      </Log>
    </>
  );
}
