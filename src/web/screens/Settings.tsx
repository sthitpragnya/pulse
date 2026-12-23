import { useState } from 'react';
import { call } from '../api.ts';
import type { Me } from '../components/Shell.tsx';
import { Table } from '../components/Table.tsx';
import { Failed, Field, Form, Head, LoadError, Loading, NoAccess, Say, Stale, Submit, TimeZone } from '../components/ui.tsx';
import { LEVEL, nextDigest, timeZones } from '../format.ts';
import { useAction, useLoad } from '../hooks.ts';
import { focusHeading, go, Link, sessionChanged } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';
import type { ScreenProps } from '../main.tsx';

export function SignOut() {
  const action = useAction();
  const leave = () =>
    action.run(async () => {
      await call('POST /auth/logout', {});
      sessionChanged();
      go(paths.login);
    });
  return (
    <>
      <Failed error={action.error} />
      <div><button type="button" className="bt2" onClick={leave}>Sign out</button></div>
    </>
  );
}

function Digest({ me, refresh }: { me: Me; refresh: () => void }) {
  const action = useAction();
  const [saved, setSaved] = useState<string>();
  const [was, setWas] = useState<{ digestTime: string; timeZone: string }>(me.person);
  return (
    <section className="sec">
      <h2>Daily digest</h2>
      <Form
        className="col form"
        send={({ digestTime, timeZone }) => {
          setSaved(undefined);
          void action.run(async () => {
            const now = await call('PATCH /api/me/settings', {
              ...(digestTime !== was.digestTime && { digestTime }),
              ...(timeZone !== was.timeZone && { timeZone }),
            });
            setWas(now);
            setSaved(`Saved.${me.slackLinked ? ` Next digest ${nextDigest(now)}.` : ''}`);
            refresh();
          });
        }}
      >
        <div className="row top">
          <Field label="Send it at" name="digestTime" type="time" defaultValue={me.person.digestTime} required />
          <TimeZone zones={timeZones(me.person.timeZone)} value={me.person.timeZone} />
        </div>
        <Failed error={action.error} />
        <div className="row mid">
          <Submit action={action}>Save digest settings</Submit>
          {saved && <Say>{saved}</Say>}
        </div>
      </Form>
    </section>
  );
}

function Access() {
  const { data, error, again } = useLoad((signal) => call('GET /api/me/access', {}, { signal }), []);
  return (
    <section className="sec">
      <h2>What can I see?</h2>
      {error ? <LoadError what="Your access" again={again} />
      : !data ? <Loading what="your access" />
      : !data.metrics.length ? <NoAccess />
      : (
        <>
          <p className="mut">See: read, follow and ask. Alert: also set your own alerts. Own: also edit the metric.</p>
          <Table
            columns={[['Metric', 26], ['Level', 12], ['Why', 62]]}
            rows={data.metrics.map((m) => ({
              key: m.metricId,
              cells: [
                <strong>{m.name}</strong>,
                LEVEL[m.level],
                m.reasons.map((r, i) => <div key={i}>{LEVEL[r.level]}, {r.via}</div>),
              ],
            }))}
          />
        </>
      )}
    </section>
  );
}

export function Settings({ me, reload }: ScreenProps) {
  const change = useAction();
  return (
    <>
      <Head title="Settings" />
      <Digest me={me} refresh={reload.refresh} />
      <section className="sec">
        <h2>Slack</h2>
        {me.slackLinked ? (
          <p><strong>Linked.</strong> Digests and alerts reach you as direct messages from Pulse.</p>
        ) : (
          <div className="tint sec">
            <Stale>Not linked</Stale>
            <p>
              Pulse sends digests and alerts in Slack, so you get none until you are linked. Pulse finds you by email: your
              Slack account must use <strong>{me.email}</strong>. Then send Pulse any message in Slack.
            </p>
          </div>
        )}
      </section>
      <Access />
      <section className="sec">
        <h2>Account</h2>
        <p>Signed in as <strong>{me.email}</strong></p>
        {me.orgs.length > 1 && (
          <Form
            className="row form"
            send={({ orgId }) =>
              change.run(async () => {
                await call('POST /auth/switch-org', { orgId: orgId! });
                sessionChanged();
                focusHeading();
                reload.again();
              })
            }
          >
            <label className="f grow">
              Organization
              <select name="orgId" defaultValue={me.person.orgId}>
                {me.orgs.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
              </select>
            </label>
            <Submit action={change} className="bt2">Switch organization</Submit>
          </Form>
        )}
        <Failed error={change.error} own={{ not_found: 'You are no longer in that organization.' }} />
        <div className="acts">
          <Link to={paths.newOrg} className="bt2">Create another organization</Link>
          <SignOut />
        </div>
      </section>
    </>
  );
}
