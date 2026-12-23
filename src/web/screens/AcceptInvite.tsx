import { useEffect, useState } from 'react';
import { asFailure, call } from '../api.ts';
import { Alert, Failed, Field, Form, Head, Loading, NewPassword, refusedPassword, Submit } from '../components/ui.tsx';
import { useAction, useLoad } from '../hooks.ts';
import { dropToken, focusHeading, go, joining, Link, pageToken, sessionChanged } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';
import { Google } from './SignIn.tsx';

const TITLE = 'Accept your invitation';

async function join(token: string, account: { name?: string; password?: string }, here: () => boolean) {
  await call('POST /auth/accept-invite', { token, ...account });
  dropToken();
  sessionChanged();
  if (here()) go(paths.home, { replace: true });
}

export function AcceptInvite() {
  const [token] = useState(pageToken);
  useEffect(joining.end, []);
  const { data, error, again } = useLoad(async (signal) => {
    if (!token) return { state: 'dead' as const };
    const invitation = await call('POST /auth/invite', { token }, { signal }).catch((e) => {
      if (asFailure(e).code === 'not_found') return null;
      throw e;
    });
    if (!invitation) return { state: 'dead' as const };
    const account = await call('GET /api/me', {}, { signal }).catch((e) => {
      if (asFailure(e).code === 'unauthenticated') return null;
      throw e;
    });
    if (!account) return { state: 'new' as const, ...invitation };
    if (account.email !== invitation.email) return { state: 'other' as const, email: account.email };
    await join(token, {}, () => !signal.aborted);
    return undefined; // on the way to Home
  }, []);
  const action = useAction();
  const retry = () => { focusHeading(); again(); };

  if (error) {
    return (
      <>
        <Head title={TITLE} />
        <Failed error={error} />
        <div><button type="button" className="bt2" onClick={retry}>Try again</button></div>
      </>
    );
  }
  if (!data) return <><Head title={TITLE} /><Loading what="your invitation" /></>;
  if (data.state === 'dead') {
    return (
      <>
        <Head title={TITLE} />
        <Alert>This invitation has expired, was replaced by a newer one, or was already used.</Alert>
        <p>Ask the admin who invited you to send it again.</p>
        <div><Link to={paths.login} className="bt2">Sign in</Link></div>
      </>
    );
  }
  if (data.state === 'other') {
    const leave = () =>
      action.run(async () => {
        await call('POST /auth/logout', {});
        sessionChanged();
        if (action.here()) retry();
      });
    return (
      <>
        <Head title={TITLE} />
        <Alert>This invitation is for a different email than the one you are signed in with.</Alert>
        <p>You are signed in as <strong>{data.email}</strong>.</p>
        <Failed error={action.error} />
        <div><button type="button" className="btn" onClick={leave}>Sign out and use another account</button></div>
      </>
    );
  }
  return (
    <>
      <Head title={TITLE}>
        Create your account to join <strong>{data.orgName}</strong>. It uses the email the invitation was sent to, <strong>{data.email}</strong>.
      </Head>
      {!refusedPassword(action.error) && (
        <Failed error={action.error} own={{
          unauthenticated: 'This email already has an account. Sign in below to join.',
          not_found: 'This invitation has expired, was replaced by a newer one, or was already used.',
          forbidden: 'You are signed in with a different email in another tab. Reload this page.',
        }} />
      )}
      <Form send={({ name, password }) => action.run(() => join(token!, { name: name!, password: password! }, action.here))}>
        <Field label="Your name" name="name" autoComplete="name" required maxLength={200} />
        <NewPassword error={action.error} />
        <Submit action={action}>Create account and join</Submit>
      </Form>
      <div className="sec">
        <h2>Already have an account?</h2>
        <p>Sign in with the invited email, and you join straight after.</p>
        <div className="acts">
          <button type="button" className="bt2" onClick={() => { joining.start(); go(paths.login); }}>Sign in and join</button>
          <Google onClick={joining.start} />
        </div>
      </div>
    </>
  );
}
