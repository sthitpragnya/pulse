import { type ComponentType, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { call, session } from './api.ts';
import { type Account, ADMIN, type Me, Shell } from './components/Shell.tsx';
import { Head, LoadError, Loading, NotAvailable } from './components/ui.tsx';
import { useLoad } from './hooks.ts';
import { joining, onSessionChanged, Redirect, usePath } from './nav.tsx';
import { paths } from '../contracts/paths.ts';
import { AcceptInvite } from './screens/AcceptInvite.tsx';
import { Ask } from './screens/Ask.tsx';
import { Explore } from './screens/Explore.tsx';
import { Home } from './screens/Home.tsx';
import { Metric } from './screens/Metric.tsx';
import { NewOrg } from './screens/NewOrg.tsx';
import { Settings } from './screens/Settings.tsx';
import { Forgot, Reset, SignIn } from './screens/SignIn.tsx';
import { SignUp, Verify } from './screens/SignUp.tsx';

/** `reload` reads who is signed in again: behind the page, or `again` dropping everything first. */
export type ScreenProps = { me: Me; reload: { refresh: () => void; again: () => void } };

const PUBLIC: Record<string, ComponentType> = {
  [paths.login]: SignIn,
  [paths.signup]: SignUp,
  [paths.verify]: Verify,
  [paths.forgot]: Forgot,
  [paths.reset]: Reset,
  [paths.invite]: AcceptInvite,
};
const EVERYONE: Record<string, ComponentType<ScreenProps>> = {
  [paths.home]: Home,
  [paths.explore]: Explore,
  [paths.ask]: Ask,
  [paths.settings]: Settings,
};

async function whoIsHere(signal: AbortSignal): Promise<Account> {
  const account = await call('GET /api/me', {}, { signal });
  if (account.person || !account.orgs[0]) return account;
  // Removed from the organization they were in, but not from all.
  await call('POST /auth/switch-org', { orgId: account.orgs[0].id }, { signal });
  return call('GET /api/me', {}, { signal });
}

function SignedIn({ path }: { path: string }) {
  const { data: account, error, again, refresh } = useLoad(whoIsHere, []);
  useEffect(() => {
    session.lost = again;
    return onSessionChanged(again);
  }, []);
  if (error?.code === 'unauthenticated') return <Redirect to={paths.login} next={path} />;
  if (!account) {
    return (
      <Shell path={path}>
        {error ? <><Head title="Pulse" /><LoadError what="Your account" again={again} /></> : <Loading what="your account" />}
      </Shell>
    );
  }
  if (joining.now()) return <Redirect to={paths.invite} />;
  if (path === paths.newOrg) return <Shell path={path} narrow><NewOrg account={account} again={again} /></Shell>;
  if (!account.person) return <Redirect to={paths.newOrg} />;
  const me: Me = { ...account, person: account.person };
  return (
    <Shell path={path} me={me} key={me.person.id}>
      <Screen path={path} me={me} reload={{ refresh, again }} />
    </Shell>
  );
}

function Screen({ path, ...props }: { path: string } & ScreenProps) {
  const Page = Object.hasOwn(EVERYONE, path) && EVERYONE[path];
  if (Page) return <Page {...props} />;
  const metricId = path.match(/^\/metrics\/([^/]+)$/)?.[1];
  if (metricId) return <Metric key={metricId} id={metricId} me={props.me} />;
  // Task 15 puts its screens here.
  const admin = props.me.person.isAdmin && ADMIN.find(([, to]) => to === path);
  return admin ? <Head title={admin[0]}>This page is not built yet.</Head> : <NotAvailable />;
}

function App() {
  const path = usePath();
  const Page = Object.hasOwn(PUBLIC, path) && PUBLIC[path];
  return Page ? <Shell path={path} narrow><Page key={path} /></Shell> : <SignedIn path={path} />;
}

// A page the browser kept from before a sign-out, and a new link opened in the same tab: start afresh.
addEventListener('pageshow', (e) => e.persisted && location.reload());
addEventListener('hashchange', () => location.reload());

createRoot(document.getElementById('root')!).render(<App />);
