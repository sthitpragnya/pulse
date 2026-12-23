import { call } from '../api.ts';
import type { Account } from '../components/Shell.tsx';
import { Failed, Field, Form, Head, Submit, TimeZone } from '../components/ui.tsx';
import { browserZone, timeZones } from '../format.ts';
import { useAction } from '../hooks.ts';
import { go, Link, sessionChanged } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';
import { SignOut } from './Settings.tsx';

export function NewOrg({ account, again }: { account: Account; again: () => void }) {
  const action = useAction();
  const refused = action.error?.code === 'forbidden';
  const zone = browserZone();
  return (
    <>
      <Head title="Create your organization" back={account.person && <Link to={paths.settings}>Back to Settings</Link>}>You become its first admin.</Head>
      <Failed error={action.error} own={{ forbidden: `${account.email} can’t create an organization yet.` }} />
      {refused && <p>If your company already uses Pulse, ask its admin for an invitation.</p>}
      <Form
        send={({ name, timeZone }) =>
          action.run(async () => {
            await call('POST /api/orgs', { name: name!, timeZone: timeZone! });
            sessionChanged();
            again(); // before the page changes, so that nothing is shown for the earlier organization
            if (action.here()) go(paths.tools);
          })
        }
      >
        <Field label="Organization name" name="name" autoComplete="organization" required maxLength={200} />
        <TimeZone zones={timeZones(zone)} value={zone} />
        <Submit action={action}>Create organization</Submit>
      </Form>
      <p className="mut">Joining one that exists? Ask its admin for an invitation.</p>
      {(refused || !account.person) && <SignOut />}
    </>
  );
}
