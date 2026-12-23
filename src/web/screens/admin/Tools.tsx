import { useState } from 'react';
import { call, Failure, type Reply } from '../../api.ts';
import { LongTable, Table, Two } from '../../components/Table.tsx';
import { Alert, Field, Fire, Form, NotAvailable, Say, Submit } from '../../components/ui.tsx';
import { few, fullDay, listed, moment, nameOf } from '../../format.ts';
import type { ScreenProps } from '../../main.tsx';
import { go, Link, takeHash } from '../../nav.tsx';
import { ga4Credentials, genericCredentials } from '../../../contracts/configs.ts';
import { paths } from '../../../contracts/paths.ts';
import { Act, type AdminMetric, type Connection, FORMER, Loaded, useAdmin } from './shared.tsx';

type Connector = Reply<'GET /api/admin/connectors'>['connectors'][number];
const toolName = (connector: Connector | undefined, kind: string) =>
  kind === 'generic' ? 'Any API' : connector?.displayName ?? kind;
const NEW = `${paths.tools}/new`;

async function load(signal?: AbortSignal) {
  const at = signal && { signal };
  const [{ connections }, { connectors }, { metrics }, slack, { people }] = await Promise.all([
    call('GET /api/admin/connections', {}, at), call('GET /api/admin/connectors', {}, at), call('GET /api/admin/metrics', {}, at),
    call('GET /api/admin/slack', {}, at), call('GET /api/admin/people', {}, at),
  ]);
  return { connections: connections.filter((c) => c.status !== 'removed'), connectors, metrics: metrics.filter((m) => !m.archivedAt), slack, people };
}

/** The contract keeps no fetches of a connection, so they are read off its metrics. */
function Status({ connection: c, metrics }: { connection: Connection; metrics: AdminMetric[] }) {
  // The server's own test of any API says nothing: there is no address to call before a metric has one (R108).
  const tried = c.status !== 'untested' && (c.kind !== 'generic' || metrics.some((m) => m.lastSuccessAt || m.lastError));
  const failing = metrics.filter((m) => m.lastError);
  return (
    <>
      {c.status === 'failing' ? <><Fire>Failing</Fire><br />{c.statusReason}</> : tried ? 'Connected' : 'Not tried yet'}
      {failing.slice(0, 3).map((m) => <div key={m.id}><Fire>{m.name}</Fire>: {m.lastError}</div>)}
      {failing.length > 3 && <div>{failing.length - 3} more metrics fail. See Metrics.</div>}
    </>
  );
}

export function Tools(props: ScreenProps) {
  const admin = useAdmin(props, load);
  const { run, settle } = admin;
  const zone = props.me.person.timeZone;
  const [slackError] = useState(() => takeHash('error'));

  const test = (c: Connection) =>
    run(async () => {
      const result = await call('POST /api/admin/connections/:id/test', {}, { path: { id: c.id } });
      return result.ok ? <Say>{c.name} works.</Say> : <Alert>{c.name} failed the test: {result.reason}</Alert>;
    });
  const remove = (c: Connection) => settle(async () => {
    const { metrics } = await call('GET /api/admin/metrics', {});
    const uses = metrics.filter((m) => !m.archivedAt && m.connectionId === c.id).map((m) => m.name);
    return {
      questions: [{
        title: `Remove ${c.name}?`, yes: `Remove ${c.name}`, no: 'Keep it', about: uses,
        children: (
          <p>{uses.length > 0 && `${listed(uses)} ${uses.length === 1 ? 'stops' : 'stop'} updating. ${uses.length === 1 ? 'Its' : 'Their'} history stays. `}The saved key is deleted.</p>
        ),
      }],
      save: async () => {
        await call('DELETE /api/admin/connections/:id', {}, { path: { id: c.id } });
        return <Say>{c.name} was removed.</Say>;
      },
    };
  });

  return (
    <Loaded
      admin={admin}
      title="Tools"
      what="the tools"
      about="Connect the tools your numbers live in. Keys are stored encrypted and never shown again."
      action={!!admin.page.data?.connections.length && <Link to={NEW} className="btn">Add a connection</Link>}
    >
      {({ connections, connectors, metrics, slack, people }) => (
        <>
          {slackError && (
            <Alert>
              {slackError === 'conflict'
                ? 'That Slack workspace is linked to another organization, so Pulse was not added.'
                : 'Slack did not finish, so Pulse was not added. Please try again.'}
            </Alert>
          )}
          <section className="sec">
            <h2>Connections</h2>
            {admin.message}
            {!connections.length ? (
              <div className="tint sec">
                <strong>No tools connected yet</strong>
                <p>Connect one, then define a metric from it.</p>
                <div><Link to={NEW} className="btn">Add a connection</Link></div>
              </div>
            ) : (
              <LongTable
                columns={[['Connection', 25], ['Status', 25], ['Last fetch', 14], ['Actions', 36]]}
                find="Find a connection"
                items={connections}
                text={(c) => c.name}
                row={(c) => {
                  const own = metrics.filter((m) => m.connectionId === c.id);
                  const uses = own.map((m) => m.name);
                  const last = own.reduce((at, m) => (m.lastSuccessAt && m.lastSuccessAt > at ? m.lastSuccessAt : at), '');
                  return {
                    key: c.id,
                    cells: [
                      <>
                        <Two first={<strong>{c.name}</strong>} second={toolName(connectors.find((k) => k.kind === c.kind), c.kind)} /><br />
                        <span className="mut">{uses.length ? `Used by ${few(uses).join(', ')}` : 'No metric uses it yet'}</span>
                      </>,
                      <Status connection={c} metrics={own} />,
                      last ? moment(last, zone) : 'Never',
                      <div className="acts">
                        {c.kind !== 'generic' && <Act name={`Test ${c.name}`} onClick={() => test(c)}>Test</Act>}
                        {c.fields.length > 0 && <Act name={`Replace key for ${c.name}`} onClick={() => go(`${paths.tools}/${c.id}`)}>Replace key</Act>}
                        <Act name={`Remove ${c.name}`} onClick={() => remove(c)}>Remove</Act>
                      </div>,
                    ],
                  };
                }}
              />
            )}
          </section>
          <section className="sec">
            <div className="head">
              <h2>Slack workspaces</h2>
              {slack.configured && <a href="/slack/install" className="bt2">Add to Slack</a>}
            </div>
            {!slack.workspaces.length ? (
              <p>
                Pulse is not in Slack yet. Digests, alerts and Slack questions start once it is.
                {!slack.configured && ' This Pulse server has no Slack app: whoever runs the server sets one up first.'}
              </p>
            ) : (
              <Table
                columns={[['Workspace', 28], ['Status', 24], ['Installed by', 24], ['Installed on', 24]]}
                rows={slack.workspaces.map((w) => {
                  const by = people.find((p) => p.id === w.installedBy);
                  return {
                    key: w.id,
                    cells: [
                      <><strong>{w.teamId}</strong>{w.name && <><br />{w.name}</>}</>,
                      w.removedAt ? <span className="mut">Removed {fullDay(w.removedAt, zone)}</span> : 'Installed',
                      by ? nameOf(by) : FORMER,
                      fullDay(w.createdAt, zone),
                    ],
                  };
                })}
              />
            )}
          </section>
        </>
      )}
    </Loaded>
  );
}

const HINTS: Record<string, { hint?: string; placeholder?: string; inputMode?: 'numeric' }> = {
  propertyId: { hint: 'The number from Google Analytics, not the G- code.', inputMode: 'numeric' },
  serviceAccountJson: { placeholder: 'Paste the whole JSON file' },
};
/** What a connector asks for. Nothing typed here is kept in state, so it is gone with the form. */
const Credentials = ({ fields }: { fields: Connector['credentialFields'] }) =>
  // Short fields first, as in the approved design.
  [...fields].sort((a, b) => Number(!!a.multiline) - Number(!!b.multiline)).map(({ key, label, secret, multiline }) => {
    const { hint, ...input } = HINTS[key] ?? {};
    const common = { name: key, required: true, autoComplete: 'off', spellCheck: false, ...input };
    return multiline
      ? <label className="f" key={key}>{label}<textarea rows={5} {...common} /></label>
      : <Field key={key} label={label} type={secret ? 'password' : 'text'} {...common} {...(hint && { hint })} />;
  });
/** Checked here with the contract's own rules, whose words say what is wrong. */
function checked(kind: string, credentials: Record<string, string>) {
  const schema = kind === 'ga4' ? ga4Credentials : kind === 'generic' ? genericCredentials : undefined;
  const issue = schema?.safeParse(credentials).error?.issues[0];
  if (issue) throw new Failure('invalid', `${issue.message}.`);
  return credentials;
}
const typed = (fields: Connector['credentialFields'], values: Record<string, string>) =>
  Object.fromEntries(fields.map(({ key }) => [key, values[key]!.trim()]));

const MOST = 10;
function Secrets() {
  const [rows, setRows] = useState(1);
  return (
    <fieldset className="set sec">
      <legend>Secrets</legend>
      <p className="mut">Name each key. In a metric you write {'{{secret:token}}'} where the key named “token” belongs.</p>
      {Array.from({ length: rows }, (_, i) => (
        <div className="row" key={i}>
          <Field label="Secret name" name="secretName" pattern="[A-Za-z0-9_\-]{1,64}" title="Letters, digits, - and _" autoComplete="off" autoFocus={i > 0} />
          <div className="grow"><Field label="Value" name="secretValue" type="password" autoComplete="off" /></div>
        </div>
      ))}
      {rows < MOST
        ? <div><button type="button" className="bt2" onClick={() => setRows(rows + 1)}>Add another secret</button></div>
        : <p className="mut">A connection holds {MOST} secrets at most.</p>}
    </fieldset>
  );
}
function secrets(data: FormData) {
  const [names, values] = [data.getAll('secretName') as string[], data.getAll('secretValue') as string[]];
  const pairs = names.map((name, i) => [name.trim(), values[i]!] as const).filter(([name, value]) => name || value);
  if (pairs.some(([name, value]) => !name || !value)) throw new Failure('invalid', 'Each secret needs a name and a value.');
  if (new Set(pairs.map(([name]) => name)).size < pairs.length) throw new Failure('invalid', 'Two secrets have the same name. Give each its own name.');
  return Object.fromEntries(pairs);
}

export function AddConnection(props: ScreenProps) {
  const admin = useAdmin(props, async (signal) => (await call('GET /api/admin/connectors', {}, { signal })).connectors);
  const [picked, setPicked] = useState<string>();
  return (
    <Loaded admin={admin} title="Add a connection" what="the tools" back={<Link to={paths.tools}>Back to Tools</Link>}>
      {(connectors) => {
        // Those that say what they need come first.
        const tools = [...connectors].sort((a, b) => Number(!a.credentialFields.length) - Number(!b.credentialFields.length));
        const tool = tools.find((c) => c.kind === picked) ?? tools[0]!;
        const { kind, credentialFields } = tool;
        return (
          <Form
            className="col form"
            send={(fields, data) => admin.run(async () => {
              const credentials = checked(kind, credentialFields.length ? typed(credentialFields, fields) : secrets(data));
              const { connection: c } = await call('POST /api/admin/connections', { kind, name: fields.name!, credentials });
              const note = c.status === 'failing' ? `${c.name} is saved, but its test failed.`
                : kind === 'generic' ? 'Saved. It is tried when you preview a metric.'
                : `${c.name} is saved and working.`;
              if (admin.action.here()) go(paths.tools, { note });
              return undefined;
            })}
          >
            <label className="f">
              Tool
              <select value={kind} onChange={(e) => setPicked(e.target.value)}>
                {tools.map((c) => <option key={c.kind} value={c.kind}>{toolName(c, c.kind)}</option>)}
              </select>
            </label>
            <Field label="Name for this connection" name="name" required maxLength={200} autoComplete="off" />
            {credentialFields.length ? <Credentials key={kind} fields={credentialFields} /> : <Secrets key={kind} />}
            {admin.message}
            <div className="acts">
              <Submit action={admin.action}>{kind === 'generic' ? 'Save connection' : 'Save and test'}</Submit>
              <Link to={paths.tools} className="bt2">Cancel</Link>
            </div>
          </Form>
        );
      }}
    </Loaded>
  );
}

export function ReplaceKey({ id, ...props }: ScreenProps & { id: string }) {
  const admin = useAdmin(props, load);
  const { data, kept } = admin.page;
  const c = (data ?? kept)?.connections.find((one) => one.id === id);
  if (data && !c?.fields.length) return <NotAvailable />;
  return (
    <Loaded
      admin={admin}
      title={c ? `Replace the key for ${c.name}` : 'Replace the key'}
      what="the connection"
      back={<Link to={paths.tools}>Back to Tools</Link>}
      about={`The old key is overwritten. Pulse tries the new one ${c?.kind === 'generic' ? 'at the next fetch' : 'at once'}.`}
    >
      {({ connectors }) => {
        if (!c) return null;
        const asked = connectors.find((k) => k.kind === c.kind)?.credentialFields ?? [];
        // The server replaces all credentials together, so those that are no secret are asked for again too.
        const fields = asked.length ? asked : c.fields.map(({ key }) => ({ key, label: `New value for ${key}`, secret: true }));
        const label = (key: string) => asked.find((f) => f.key === key)?.label ?? key;
        return (
          <Form
            className="col form"
            send={(values) => admin.run(async () => {
              // A generic secret is sent as typed: a blank at its end can belong to it.
              const credentials = checked(c.kind, asked.length ? typed(asked, values) : values);
              const { connection } = await call('PATCH /api/admin/connections/:id', { credentials }, { path: { id } });
              const note = connection.status === 'failing' ? 'Key saved, but its test failed.'
                : c.kind === 'generic' ? 'Key saved. It is tried at the next fetch.' : `Key saved. ${c.name} works.`;
              if (admin.action.here()) go(paths.tools, { note });
              return undefined;
            })}
          >
            <p>Saved now: {c.fields.map(({ key, masked }, i) => <span key={key}>{i > 0 && ', '}<strong>{label(key)}</strong> {masked}</span>)}</p>
            {fields.length > 1 && <p className="mut">All of it is replaced together, so fill in every field.</p>}
            <Credentials fields={fields} />
            {admin.message}
            <div className="acts">
              <Submit action={admin.action}>Replace key</Submit>
              <Link to={paths.tools} className="bt2">Cancel</Link>
            </div>
          </Form>
        );
      }}
    </Loaded>
  );
}
