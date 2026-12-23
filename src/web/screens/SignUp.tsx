import { useState } from 'react';
import { call } from '../api.ts';
import { Alert, Failed, Field, Form, Head, NewPassword, refusedPassword, Submit } from '../components/ui.tsx';
import { useAction } from '../hooks.ts';
import { dropToken, focusHeading, go, Link, pageToken } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';
import { Google } from './SignIn.tsx';

export function SignUp() {
  const action = useAction();
  const [sent, setSent] = useState<string>();
  if (sent) {
    return (
      <>
        <Head title="Check your email">If {sent} can be used, a link is on its way. It works for 24 hours.</Head>
        <p>You need the password you just chose to finish.</p>
        <div><button type="button" className="bt2" onClick={() => { focusHeading(); setSent(undefined); }}>Use a different email</button></div>
      </>
    );
  }
  return (
    <>
      <Head title="Create your account">Were you invited? Use the link in that email instead.</Head>
      {!refusedPassword(action.error) && <Failed error={action.error} />}
      <Google />
      <Form
        send={({ name, email, password }) =>
          action.run(async () => {
            await call('POST /auth/signup', { name: name!, email: email!, password: password! });
            if (action.here()) focusHeading();
            setSent(email);
          })
        }
      >
        <Field label="Your name" name="name" autoComplete="name" required maxLength={200} />
        <Field label="Work email" name="email" type="email" autoComplete="email" required />
        <NewPassword error={action.error} />
        <Submit action={action}>Create account</Submit>
      </Form>
      <p>Already have an account? <Link to={paths.login}>Sign in</Link></p>
    </>
  );
}

export function Verify() {
  const action = useAction();
  const [token] = useState(pageToken);
  // The server does not say which of the two it is.
  const refused = !token || action.error?.code === 'invalid';
  return (
    <>
      <Head title="Confirm your email">Enter the password you chose when you signed up.</Head>
      {refused ? (
        <>
          <Alert>That is not the password from sign-up, or this link has expired or was already used.</Alert>
          <p>To get a new link, sign up again with the same email. If you have confirmed it before, just sign in.</p>
          <div className="acts">
            <Link className="bt2" to={paths.signup}>Sign up again</Link>
            <Link className="bt2" to={paths.login}>Sign in</Link>
          </div>
        </>
      ) : <Failed error={action.error} />}
      {token && (
        <Form
          send={({ password }) =>
            action.run(async () => {
              await call('POST /auth/verify', { token, password: password! });
              dropToken();
              if (action.here()) go(paths.login, { replace: true, note: 'Your email is confirmed. Sign in to go on.' });
            })
          }
        >
          <Field label="Password" name="password" type="password" autoComplete="current-password" required maxLength={200} />
          <Submit action={action}>Confirm email</Submit>
        </Form>
      )}
      <p className="mut">Did not sign up? Close this page and nothing happens.</p>
    </>
  );
}
