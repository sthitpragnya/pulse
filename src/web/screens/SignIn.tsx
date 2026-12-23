import { useState } from 'react';
import { call, type Failure, words } from '../api.ts';
import { Alert, Failed, Field, Form, Head, NewPassword, refusedPassword, Say, Submit } from '../components/ui.tsx';
import { useAction, useLoad } from '../hooks.ts';
import { dropToken, focusHeading, go, Link, pageState, pageToken, sessionChanged, takeHash } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';

/** Shown only when Google sign-in is set up. */
export function Google({ onClick }: { onClick?: () => void }) {
  const { data } = useLoad((signal) => call('GET /auth/options', {}, { signal }), []);
  return data?.google && <a className="bt2" href="/auth/google" onClick={onClick}>Continue with Google</a>;
}

const GOOGLE_FAILED: Record<string, string> = {
  conflict: 'This email already has a Pulse account. Use your password.',
  rate_limited: 'Too many tries. Wait 15 minutes, then try again.',
};

export function SignIn() {
  const action = useAction();
  const [google] = useState(() => takeHash('error'));
  const [{ next, note }] = useState(pageState);
  const problem = action.error
    ? words(action.error, {
        unauthenticated: 'Email or password is wrong.',
        rate_limited: 'Too many tries. Wait 15 minutes, or reset your password.',
      })
    : google && (GOOGLE_FAILED[google] ?? 'Google sign-in did not work. Try again, or use your password.');
  return (
    <>
      <Head title="Sign in" />
      {problem ? <Alert>{problem}</Alert> : note && <Say>{note}</Say>}
      <Google />
      <Form
        send={({ email, password }) =>
          action.run(async () => {
            await call('POST /auth/login', { email: email!, password: password! });
            sessionChanged();
            if (action.here()) go(next && !next.startsWith('//') ? next : paths.home);
          })
        }
      >
        <Field label="Email" name="email" type="email" autoComplete="username" required />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required maxLength={200} />
        <Submit action={action}>Sign in</Submit>
      </Form>
      <p><Link to={paths.forgot}>Forgot your password?</Link></p>
      <p>New to Pulse? <Link to={paths.signup}>Create an account</Link></p>
    </>
  );
}

const Back = () => <p><Link to={paths.login}>Back to sign in</Link></p>;

export function Forgot() {
  const action = useAction();
  const [sent, setSent] = useState<string>();
  if (sent) {
    return (
      <>
        <Head title="Check your email">If {sent} has an account, a link is on its way. It works for 1 hour.</Head>
        <Back />
      </>
    );
  }
  return (
    <>
      <Head title="Reset your password">We email you a link to choose a new one.</Head>
      <Failed error={action.error} />
      <Form
        send={({ email }) =>
          action.run(async () => {
            await call('POST /auth/forgot', { email: email! });
            if (action.here()) focusHeading();
            setSent(email);
          })
        }
      >
        <Field label="Email" name="email" type="email" autoComplete="email" required />
        <Submit action={action}>Send reset link</Submit>
      </Form>
      <Back />
    </>
  );
}

/** The link is dead: used, too old, or replaced. */
const deadLink = (error: Failure | undefined) => error?.code === 'invalid' && !error.shown;

export function Reset() {
  const action = useAction();
  const [token] = useState(pageToken);
  const dead = !token || deadLink(action.error);
  return (
    <>
      <Head title="Choose a new password">This signs you out everywhere else.</Head>
      {dead ? <Alert>This link has expired or was already used.</Alert> : !refusedPassword(action.error) && <Failed error={action.error} />}
      {dead && <div><Link className="btn" to={paths.forgot}>Send a new link</Link></div>}
      {token && (
        <Form
          send={({ password }) =>
            action.run(async () => {
              await call('POST /auth/reset', { token, password: password! });
              dropToken();
              sessionChanged();
              if (action.here()) go(paths.login, { replace: true, note: 'Your new password is saved. Sign in with it.' });
            })
          }
        >
          <NewPassword label="New password" error={action.error} />
          <Submit action={action}>Save new password</Submit>
        </Form>
      )}
      <Back />
    </>
  );
}
