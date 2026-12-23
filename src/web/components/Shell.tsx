import { type ReactNode, useState } from 'react';
import type { Reply } from '../api.ts';
import { Link } from '../nav.tsx';
import { paths } from '../../contracts/paths.ts';

export type Account = Reply<'GET /api/me'>;
/** Somebody signed in to an organization. */
export type Me = Account & { person: NonNullable<Account['person']> };

const MAIN = [['Home', paths.home], ['Explore', paths.explore], ['Ask', paths.ask], ['Settings', paths.settings]] as const;
const ADMIN = [
  ['People', paths.people], ['Tools', paths.tools], ['Metrics', paths.metricsAdmin], ['Access', paths.access], ['Audit', paths.audit],
] as const;

function Nav({ label, links, path, children }: {
  label: string; links: typeof MAIN | typeof ADMIN; path: string; children?: ReactNode;
}) {
  return (
    <nav aria-label={label}>
      {children}
      {links.map(([name, to]) => (
        <Link key={to} to={to} aria-current={to === path ? 'page' : path.startsWith(`${to}/`) ? 'true' : undefined}>{name}</Link>
      ))}
    </nav>
  );
}

function Side({ me, path }: { me: Me | undefined; path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="side">
      <div className="bar">
        <div className="brand">Pulse</div>
        {me && <button type="button" className="bt2 menu" aria-expanded={open} onClick={() => setOpen(!open)}>Menu</button>}
      </div>
      {me && (
        <div className={open ? 'links open' : 'links'}>
          <Nav label="Main" links={MAIN} path={path} />
          {me.person.isAdmin && <Nav label="Admin" links={ADMIN} path={path}><div>Admin</div></Nav>}
          <div className="who">
            {me.name}<br /><span>{me.orgs.find((org) => org.id === me.person.orgId)?.name}</span>
          </div>
        </div>
      )}
    </div>
  );
}

/** `narrow` is the column of forms used around signing in. */
export const Shell = ({ me, path, narrow, children }: { me?: Me; path: string; narrow?: boolean; children: ReactNode }) => (
  <div className={narrow ? 'app auth' : 'app'}>
    <Side key={path} me={me} path={path} />
    <main>{children}</main>
  </div>
);
