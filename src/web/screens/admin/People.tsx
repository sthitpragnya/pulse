import { useState } from 'react';
import { call, Failure, words } from '../../api.ts';
import type { Me } from '../../components/Shell.tsx';
import { LongTable, Table, Two } from '../../components/Table.tsx';
import { Alert, Failed, Field, Form, NotAvailable, People as Picker, Say, Submit } from '../../components/ui.tsx';
import { few, listed, nameOf } from '../../format.ts';
import { useAction } from '../../hooks.ts';
import type { ScreenProps } from '../../main.tsx';
import { go, Link } from '../../nav.tsx';
import { paths } from '../../../contracts/paths.ts';
import { Act, type Group, Loaded, merged, None, type Person, useAdmin } from './shared.tsx';

const orgName = (me: Me) => me.orgs.find((org) => org.id === me.person.orgId)?.name ?? 'this organization';

async function load(signal?: AbortSignal) {
  const at = signal && { signal };
  const [{ people }, { groups }] = await Promise.all([call('GET /api/admin/people', {}, at), call('GET /api/admin/groups', {}, at)]);
  return { people, groups };
}
const members = (g: Group, people: Person[]) =>
  people.filter((p) => g.memberIds.includes(p.id)).map(nameOf).sort((a, b) => a.localeCompare(b));
const TOO_MANY = { rate_limited: 'Too many invitations. An address can be invited 5 times a day. Try again tomorrow.' };

export function People(props: ScreenProps) {
  const { me } = props;
  const admin = useAdmin(props, load);
  const { run, ask, settle, page, say } = admin;
  const inviting = useAction(admin.lost);
  const creating = useAction(admin.lost);
  const taken = inviting.error?.code === 'conflict' || inviting.error?.code === 'invalid';

  const invite = (p: { email: string; isAdmin: boolean }) => call('POST /api/admin/people', { email: p.email, isAdmin: p.isAdmin });
  const setAdmin = (p: Person, isAdmin: boolean) =>
    run(async () => {
      await call('PATCH /api/admin/people/:id', { isAdmin }, { path: { id: p.id } });
      return <Say>{nameOf(p)} is {isAdmin ? 'now' : 'no longer'} an admin.</Say>;
    });
  const remove = (p: Person, said: string, invited?: true) =>
    run(async () => {
      await call('DELETE /api/admin/people/:id', { invited }, { path: { id: p.id } });
      return <Say>{said}</Say>;
    }, { last_admin: onlyAdmin(p) });
  const onlyAdmin = (p: Person) => `${nameOf(p)} is the only admin. Make someone else an admin first.`;

  const actions = (p: Person, people: Person[]) => {
    const name = nameOf(p);
    if (p.status === 'invited') {
      return (
        <div className="acts">
          <Act name={`Resend invitation to ${name}`} onClick={() => run(async () => {
            // As it is now: another admin may have cancelled it, or invited them anew as no admin.
            const now = (await call('GET /api/admin/people', {})).people.find((o) => o.id === p.id && o.status === 'invited');
            if (!now) throw new Failure('not_found');
            await invite(now);
            return <Say>New invitation sent to {p.email}. The old link no longer works.</Say>;
          }, TOO_MANY)}>Resend invitation</Act>
          <Act name={`Cancel invitation for ${name}`} onClick={() => ask({
            title: 'Cancel this invitation?', yes: 'Cancel invitation', no: 'Keep it',
            children: <p>The link sent to {p.email} stops working.</p>,
            then: () => remove(p, `The invitation for ${name} was cancelled.`, true),
          })}>Cancel invitation</Act>
        </div>
      );
    }
    const only = p.isAdmin && !people.some((o) => o.id !== p.id && o.isAdmin && o.status === 'active');
    const refuse = () => {
      say(<Alert>{onlyAdmin(p)}</Alert>);
      page.refresh(); // somebody else may have made another one
    };
    return (
      <div className="acts">
        {p.isAdmin ? (
          <Act name={`Remove admin: ${name}`} onClick={() => {
            if (only) refuse();
            else if (p.id !== me.person.id) void setAdmin(p, false);
            else ask({
              title: 'Stop being an admin?', yes: 'Stop being an admin', no: 'Stay an admin',
              children: <p>These pages close for you at once. Only another admin can make you one again.</p>,
              then: () => setAdmin(p, false),
            });
          }}>Remove admin</Act>
        ) : (
          <Act name={`Make admin: ${name}`} onClick={() => ask({
            title: `Make ${name} an admin?`, yes: `Make ${name} an admin`, no: 'Cancel',
            children: <p>{name} can then manage people, access, tools and metrics, and give themselves access to any metric. The audit log records it.</p>,
            then: () => setAdmin(p, true),
          })}>Make admin</Act>
        )}
        <Act name={`Remove ${name}`} onClick={() => only ? refuse() : ask({
          title: `Remove ${name} from ${orgName(me)}?`, yes: `Remove ${name}`, no: `Keep ${name}`,
          children: (
            <>
              <p>{name} is signed out now and gets no more digests, alerts or Slack answers.</p>
              <p>{name}’s access, groups, follows and personal alerts are deleted. Inviting {name} again does not bring them back.</p>
            </>
          ),
          then: () => remove(p, `${name} was removed.`),
        })}>Remove</Act>
      </div>
    );
  };

  const deleteGroup = (g: Group) => settle(async () => {
    const all = await load();
    const now = all.groups.find((o) => o.id === g.id);
    if (!now) throw new Failure('not_found');
    const names = members(now, all.people);
    return {
      questions: [{
        title: `Delete the ${now.name} group?`, yes: 'Delete group', no: 'Keep it', about: names,
        children: names.length ? (
          <p>{listed(names)} {names.length === 1 ? 'stays' : 'stay'} in {orgName(me)}, but {names.length === 1 ? 'loses' : 'lose'} the access that comes only through this group.</p>
        ) : <p>Nobody is in it. Any grants to it are deleted too.</p>,
      }],
      save: async () => {
        await call('DELETE /api/admin/groups/:id', {}, { path: { id: g.id } });
        return <Say>The {now.name} group was deleted.</Say>;
      },
    };
  });

  return (
    <Loaded admin={admin} title="People and groups" what="the people" about="People join by invitation only. Changes take effect at once.">
      {({ people, groups }) => {
        const groupName = new Map(groups.map((g) => [g.id, g.name]));
        return (
          <>
            <section className="tint sec">
              <h2>Invite someone</h2>
              <Form
                className="sec"
                send={({ email, isAdmin }, _, form) => {
                  say(undefined);
                  void inviting.run(async () => {
                    await invite({ email: email!, isAdmin: isAdmin === 'on' });
                    form.reset();
                    say(<Say>Invitation sent.</Say>);
                    page.refresh();
                  });
                }}
              >
                <div className="row">
                  <div className="grow"><Field label="Email" name="email" type="email" required maxLength={254} autoComplete="off" error={taken ? words(inviting.error!) : undefined} /></div>
                  <label className="ck"><input type="checkbox" name="isAdmin" />Make them an admin</label>
                  <Submit action={inviting}>Send invitation</Submit>
                </div>
              </Form>
              {!taken && <Failed error={inviting.error} own={TOO_MANY} />}
              <p className="mut">The link works for 7 days, for that email only.</p>
            </section>
            <section className="sec">
              <h2>People</h2>
              {admin.message}
              <LongTable
                columns={[['Person', 30], ['Status', 14], ['Groups', 18], ['Actions', 38]]}
                find="Find a person"
                items={people}
                text={(p) => `${p.name ?? ''} ${p.email}`}
                row={(p) => ({
                  key: p.id,
                  cells: [
                    p.name ? <Two first={<strong>{p.name}</strong>} second={p.email} /> : <strong>{p.email}</strong>,
                    `${p.status === 'invited' ? 'Invited' : 'Active'}${p.isAdmin ? ', admin' : ''}`,
                    p.groupIds.map((id) => groupName.get(id)).join(', ') || <None />,
                    actions(p, people),
                  ],
                })}
              />
            </section>
            <section className="sec">
              <h2>Groups</h2>
              <p className="mut">Give a group access once, and everyone in it has it.</p>
              {groups.length > 0 && (
                <Table
                  columns={[['Group', 30], ['Members', 32], ['Actions', 38]]}
                  rows={groups.map((g) => ({
                    key: g.id,
                    cells: [
                      <strong>{g.name}</strong>,
                      few(members(g, people)).join(', ') || <None />,
                      <div className="acts">
                        <Act name={`Edit ${g.name}`} onClick={() => go(`${paths.people}/${g.id}`)}>Edit</Act>
                        <Act name={`Delete ${g.name}`} onClick={() => deleteGroup(g)}>Delete</Act>
                      </div>,
                    ],
                  }))}
                />
              )}
              <Form
                className="row form"
                send={({ name }, _, form) => {
                  say(undefined);
                  void creating.run(async () => {
                    await call('POST /api/admin/groups', { name: name! });
                    form.reset();
                    say(<Say>The {name} group is there. Edit it to add people.</Say>);
                    page.refresh();
                  });
                }}
              >
                <Field label="New group" name="name" required maxLength={200} autoComplete="off" />
                <Submit action={creating} className="bt2">Create group</Submit>
              </Form>
              <Failed error={creating.error} />
            </section>
          </>
        );
      }}
    </Loaded>
  );
}

export function EditGroup({ id, ...props }: ScreenProps & { id: string }) {
  const admin = useAdmin(props, load);
  const group = (admin.page.data ?? admin.page.kept)?.groups.find((g) => g.id === id);
  const [was, setWas] = useState<Group>(); // as it was when the form opened (R106)
  if (group && !was) setWas(group);
  if (admin.page.data && !group) return <NotAvailable />;
  const send = (g: Group, { name }: Record<string, string>, form: FormData) => {
    const chosen = form.getAll('member') as string[];
    void admin.run(async () => {
      const now = (await call('GET /api/admin/groups', {})).groups.find((other) => other.id === id);
      const change = {
        ...(name!.trim() !== g.name && { name: name! }),
        ...merged('memberIds', g.memberIds, chosen, now?.memberIds),
      };
      if (Object.keys(change).length) await call('PATCH /api/admin/groups/:id', change, { path: { id } });
      if (admin.action.here()) go(paths.people, { note: Object.keys(change).length ? `Changes to ${name} saved.` : 'Nothing was changed.' });
      return undefined;
    });
  };
  return (
    <Loaded admin={admin} title={was ? `Edit ${was.name}` : 'Edit a group'} what="the group" back={<Link to={paths.people}>Back to People and groups</Link>}>
      {({ people }) => was && (
        <Form className="col form" send={(fields, form) => send(was, fields, form)}>
          <Field label="Group name" name="name" required maxLength={200} defaultValue={was.name} autoComplete="off" />
          <Picker legend="Members" name="member" people={people} first={was.memberIds}>
            <p className="mut">Members get the group’s access at once, and lose it at once when taken out.</p>
          </Picker>
          {admin.message}
          <div className="acts">
            <Submit action={admin.action}>Save group</Submit>
            <Link to={paths.people} className="bt2">Cancel</Link>
          </div>
        </Form>
      )}
    </Loaded>
  );
}
