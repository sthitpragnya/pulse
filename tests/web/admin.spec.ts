// The admin screens (Task 15), as a person sees them: found by role and visible name, in the approved mockup's words.
// Priya is the admin. She has no grant of her own, so of the metrics she sees only what everyone sees.
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { auditAction } from '../../src/contracts/api.ts';
import { createOrg } from '../helpers/seed.ts';
import {
  act, checkScreen, type Company, expect, heading, hold, main, type MetricKey, PASSWORD, refuse, seedCompany, serviceAccount, signInAs, tabTo, test,
} from './fixtures.ts';

const PATHS = { people: '/admin/people', tools: '/admin/tools', metrics: '/admin/metrics', access: '/admin/access', audit: '/admin/audit' };
const TITLES = { people: 'People and groups', tools: 'Tools', metrics: 'Metrics', access: 'Grants', audit: 'Audit' };
const BUSY = { error: 'conflict', message: 'Another change is still running. Please try again.' };

const alertBox = (page: Page) => page.getByRole('alert');
const said = (page: Page, text: string | RegExp) => expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
const row = (page: Page, name: string | RegExp) => page.getByRole('row').filter({ hasText: name });
const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name });
const tick = (page: Page, group: string, name: string | RegExp) => page.getByRole('group', { name: group }).getByRole('checkbox', { name });

async function open(page: Page, screen: keyof typeof PATHS) {
  await page.goto(PATHS[screen]);
  await expect(heading(page, TITLES[screen])).toBeVisible();
}
async function tab(page: Page, name: 'Labels' | 'AI') {
  await open(page, 'access');
  const pages = page.getByRole('navigation', { name: 'Access pages' });
  await pages.getByRole('link', { name }).or(pages.getByRole('button', { name })).click();
  await expect(heading(page, name)).toBeVisible();
}
async function edit(page: Page, name: string) {
  await open(page, 'metrics');
  await act(page, `Edit ${name}`).click();
  await expect(heading(page, `Edit ${name}`)).toBeVisible();
  await expect(page.getByLabel('What it means')).toBeVisible();
}
/** A select, by its label alone: getByLabel would also read the options inside the label. */
const choice = (page: Page | Locator, name: string, exact = false) => page.getByRole('combobox', { name, exact });
/** Chooses the one option whose text matches. */
async function pick(field: Locator, name: string | RegExp) {
  await field.selectOption(await field.locator('option').filter({ hasText: name }).evaluate((o: HTMLOptionElement) => o.value));
}
const offered = (field: Locator) => field.locator('option:not(:disabled)').allTextContents();

/** The bodies of the requests a page sends to a route from now on, such as 'PATCH /api/admin/metrics'. */
function sent(page: Page, route: string) {
  const [method, path] = route.split(' ') as [string, string];
  const bodies: any[] = [];
  page.on('request', (r) => {
    if (r.method() === method && new URL(r.url()).pathname.startsWith(path)) bodies.push(r.postDataJSON());
  });
  return bodies;
}
/** The question comes with the harmless answer focused; both ways of cancelling send nothing. Leaves the question open. */
async function asks(page: Page, opener: Locator, title: string | RegExp, keep: string | RegExp, bodies: unknown[]) {
  const box = page.getByRole('dialog', { name: title });
  for (const cancel of [() => button(box, keep).click(), () => page.keyboard.press('Escape')]) {
    await opener.click();
    await expect(button(box, keep)).toBeFocused();
    await cancel();
    await expect(box).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
  await opener.click();
  await expect(box).toBeVisible();
  expect(bodies).toEqual([]);
  return box;
}
/** Maya becomes an admin too, and works in a browser of her own. */
async function secondAdmin(co: Company, request: APIRequestContext) {
  await co.sql('UPDATE persons SET is_admin = true WHERE id = $1', [co.people.maya]);
  await request.get('/auth/dev', { params: { email: co.email('maya') } });
}
const ownersOf = async (co: Company, key: MetricKey) =>
  (await co.sql('SELECT p.name FROM app.metric_owners($1) o JOIN persons p ON p.id = o ORDER BY 1', [co.metrics[key]])).map((r) => r.name);
const addLabel = async (co: Company, name: string, restricted = false) =>
  (await co.sql<{ id: string }>('INSERT INTO labels (org_id, name, restricted) VALUES ($1, $2, $3) RETURNING id', [co.org, name, restricted]))[0]!.id;
const attach = (co: Company, key: MetricKey, label: string) =>
  co.sql('INSERT INTO metric_labels (org_id, metric_id, label_id) VALUES ($1, $2, $3)', [co.org, co.metrics[key], label]);

/** Another connection to any API, with the secret the seeded one has. */
async function addApi(page: Page, name: string): Promise<string> {
  const res = await page.request.post('/api/admin/connections', { data: { kind: 'generic', name, credentials: { token: 'tool-key' } } });
  expect(res.ok()).toBe(true);
  return (await res.json()).connection.id;
}

async function anyApi(page: Page, query = '') {
  await open(page, 'metrics');
  await act(page, 'Add a metric').click();
  await pick(choice(page, 'Connection'), 'Status API');
  await page.getByLabel('URL').fill(`${process.env.PULSE_E2E_URL}/__test/tool${query}`);
  await page.getByLabel('Header name').fill('Authorization');
  await page.getByLabel('Header value').fill('Bearer {{secret:token}}');
  await page.getByLabel('Path to the number').fill('data[*].late');
  await pick(choice(page, 'Combine values by'), 'Sum');
  await page.getByLabel('Name', { exact: true }).fill('Late deliveries');
}

test.beforeEach(({ co, signIn }) => signIn(co.email('priya')));

test.describe('people', () => {
  test('invites, and resending ends the old link and keeps what was invited', async ({ page, co, mailed, request }) => {
    const email = `tomas-${co.tag}@a.test`;
    const invited = sent(page, 'POST /api/admin/people');
    await open(page, 'people');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Make them an admin').check();
    await button(page, 'Send invitation').click();
    await said(page, 'Invitation sent.');
    await expect(row(page, email)).toContainText('Invited');
    const first = await mailed(email, '/invite');
    await row(page, email).getByRole('button', { name: /^Resend invitation/ }).click();
    await said(page, 'The old link no longer works.');
    // An invitation says anew whether the person is an admin.
    expect(invited).toEqual([{ email, isAdmin: true }, { email, isAdmin: true }]);
    const token = new URLSearchParams(new URL(first).hash.slice(1)).get('token');
    expect((await request.post('/auth/invite', { data: { token } })).status()).toBe(404);
    await expect(main(page)).not.toContainText(token!);
  });

  test('says who is a member already, and that too many invitations were sent', async ({ page, co }) => {
    await open(page, 'people');
    await page.getByLabel('Email').fill(co.email('jun'));
    await button(page, 'Send invitation').click();
    await expect(alertBox(page)).toContainText(/already in/);
    await expect(page.getByLabel('Email')).toHaveValue(co.email('jun'));

    const email = `tomas-${co.tag}@a.test`;
    for (let i = 0; i < 5; i++) await page.request.post('/api/admin/people', { data: { email } });
    await page.getByLabel('Email').fill(email);
    await button(page, 'Send invitation').click();
    // The limit is 5 a day for one address (R69): "wait 15 minutes" would be wrong.
    await expect(alertBox(page)).toContainText(/too many/i);
    await expect(alertBox(page)).not.toContainText('15 minutes');
  });

  test('removing a person asks first', async ({ page, co }) => {
    const removed = sent(page, 'DELETE /api/admin/people');
    await open(page, 'people');
    const box = await asks(page, button(page, 'Remove Dev'), 'Remove Dev from Brindlemoor?', 'Keep Dev', removed);
    await expect(box).toContainText(/signed out/);
    await expect(box).toContainText(/Inviting Dev again does not bring them back/);
    await button(box, 'Remove Dev').click();
    await said(page, 'Dev was removed.');
    await expect(row(page, co.email('dev'))).toHaveCount(0);
    await expect(row(page, 'Engineering')).not.toContainText('Dev');
    expect(removed).toHaveLength(1);
    expect(await co.sql('SELECT status FROM persons WHERE id = $1', [co.people.dev])).toEqual([{ status: 'removed' }]);
  });

  test('cancelling an invitation asks first', async ({ page, co }) => {
    const email = `tomas-${co.tag}@a.test`;
    await page.request.post('/api/admin/people', { data: { email } });
    const removed = sent(page, 'DELETE /api/admin/people');
    await open(page, 'people');
    const box = await asks(page, button(page, `Cancel invitation for ${email}`), 'Cancel this invitation?', 'Keep it', removed);
    await expect(box).toContainText(email);
    await button(box, 'Cancel invitation').click();
    await expect(row(page, email)).toHaveCount(0);
  });

  test('makes an admin after asking, and the only admin stays one', async ({ page, co }) => {
    const changed = sent(page, 'PATCH /api/admin/people');
    await open(page, 'people');
    await expect(row(page, co.email('priya'))).toContainText('Active, admin');
    await button(row(page, co.email('priya')), /^Remove admin/).click();
    await expect(alertBox(page)).toContainText('Make someone else an admin first.');
    await expect(row(page, co.email('priya'))).toContainText('Active, admin');
    changed.length = 0;
    const box = await asks(page, button(row(page, co.email('dev')), /^Make (Dev an )?admin/), 'Make Dev an admin?', 'Cancel', changed);
    await expect(box).toContainText(/audit log/);
    await button(box, 'Make Dev an admin').click();
    await expect(row(page, co.email('dev'))).toContainText('Active, admin');
    expect(changed).toEqual([{ isAdmin: true }]);
  });

  test('groups: create, fill, a name taken, delete', async ({ page, co }) => {
    await open(page, 'people');
    await page.getByLabel('New group').fill('Growth');
    await button(page, 'Create group').click();
    await expect(row(page, 'Growth')).toBeVisible();
    await button(page, 'Edit Growth').click();
    await expect(heading(page, 'Edit Growth')).toBeVisible();
    await tick(page, 'Members', 'Jun').check();
    await page.getByLabel('Group name').fill('Product');
    await button(page, 'Save group').click();
    await expect(alertBox(page)).toContainText('A group with that name already exists.');
    await expect(tick(page, 'Members', 'Jun')).toBeChecked(); // kept, to try again
    await page.getByLabel('Group name').fill('Growth team');
    await button(page, 'Save group').click();
    await expect(heading(page, 'People and groups')).toBeVisible();
    await expect(row(page, 'Growth team').last()).toContainText('Jun');

    const removed = sent(page, 'DELETE /api/admin/groups');
    const box = await asks(page, button(page, 'Delete Engineering'), 'Delete the Engineering group?', 'Keep it', removed);
    await expect(box).toContainText(/Dev stays? in Brindlemoor/);
    await button(box, 'Delete group').click();
    await expect(button(page, 'Delete Engineering')).toHaveCount(0);
    expect(await co.sql('SELECT name FROM groups ORDER BY 1')).toEqual([{ name: 'Growth team' }, { name: 'Product' }]);
  });

  test('two admins edit one group: a new name does not undo the other\'s members', async ({ page, co, request }) => {
    await secondAdmin(co, request);
    await open(page, 'people');
    await button(page, 'Edit Engineering').click();
    await expect(tick(page, 'Members', 'Dev')).toBeChecked();
    await request.patch(`/api/admin/groups/${co.groups.Engineering}`, { data: { memberIds: [co.people.dev, co.people.jun] } });
    await page.getByLabel('Group name').fill('Engineers');
    await button(page, 'Save group').click();
    for (const name of ['Dev', 'Jun']) await expect(row(page, 'Engineers').last()).toContainText(name);
  });
});

test.describe('tools', () => {
  test('lists each connection with its status, its last fetch and what went wrong', async ({ page, co }) => {
    await co.sql("UPDATE connections SET status = 'failing', status_reason = 'The key was refused' WHERE id = $1", [co.connections.ga]);
    await open(page, 'tools');
    await expect(row(page, 'Google Analytics, main site')).toContainText('Failing');
    await expect(row(page, 'Google Analytics, main site')).toContainText('The key was refused');
    await expect(row(page, 'Google Analytics, main site')).toContainText('Google Analytics 4');
    await expect(row(page, 'Google Analytics, main site')).toContainText(/Used by .*Signups/);
    await expect(row(page, 'Status API')).toContainText('Any API');
    await expect(row(page, 'Status API')).toContainText(/\d\d:\d\d/); // the newest fetch of its metrics
    await expect(row(page, 'Status API')).toContainText(/permission denied/i); // Support tickets opened could not be read
  });

  test('adds Google Analytics, and the key shows nowhere afterwards', async ({ page, context }) => {
    const answers: Promise<string>[] = [];
    page.on('response', (r) => void (r.url().includes('/api/') && answers.push(r.text().catch(() => ''))));
    const added = sent(page, 'POST /api/admin/connections');
    await open(page, 'tools');
    await act(page, 'Add a connection').click();
    await expect(heading(page, 'Add a connection')).toBeVisible();
    await pick(choice(page, 'Tool'), 'Google Analytics 4');
    await page.getByLabel('Name for this connection').fill('Second site');
    await page.getByLabel(/^Property id/i).fill('100200300');
    await page.getByLabel(/^Service account key/i).fill(serviceAccount());
    await button(page, 'Save and test').click();
    await said(page, 'Second site is saved and working.');
    await expect(row(page, 'Second site')).toContainText('Connected');
    await expect(row(page, 'Second site')).toContainText('No metric uses it yet');
    expect(added).toEqual([{ kind: 'ga4', name: 'Second site', credentials: { propertyId: '100200300', serviceAccountJson: serviceAccount() } }]);

    const key = JSON.parse(serviceAccount()).private_key.split('\n')[3] as string;
    const kept = await page.evaluate(() => [document.documentElement.outerHTML, location.href, JSON.stringify([history.state, { ...localStorage }, { ...sessionStorage }])].join());
    for (const text of [kept, ...(await Promise.all(answers)), JSON.stringify(await context.cookies())]) expect(text).not.toContain(key);
  });

  test('a key that does not work is saved as failing, with the reason', async ({ page }) => {
    await open(page, 'tools');
    await act(page, 'Add a connection').click();
    await pick(choice(page, 'Tool'), 'Google Analytics 4');
    await page.getByLabel('Name for this connection').fill('Second site');
    await page.getByLabel(/^Property id/i).fill('999');
    await page.getByLabel(/^Service account key/i).fill('{}');
    await button(page, 'Save and test').click();
    await expect(alertBox(page)).toBeVisible(); // not a key file
    await expect(page.getByLabel('Name for this connection')).toHaveValue('Second site');
    await page.getByLabel(/^Service account key/i).fill(serviceAccount());
    await button(page, 'Save and test').click();
    await expect(row(page, 'Second site')).toContainText('Failing');
    await expect(row(page, 'Second site')).toContainText('give the service account viewer access');
    await expect(page.getByText('is saved and working')).toHaveCount(0);
  });

  test('any API: secrets with names of one\'s own, ten at most', async ({ page }) => {
    const added = sent(page, 'POST /api/admin/connections');
    await open(page, 'tools');
    await act(page, 'Add a connection').click();
    await pick(choice(page, 'Tool'), 'Any API');
    await expect(page.getByLabel(/^Property id/i)).toHaveCount(0);
    await page.getByLabel('Name for this connection').fill('Shipping API');
    const names = page.getByLabel('Secret name');
    const values = page.getByLabel('Value', { exact: true });
    await expect(values).toHaveAttribute('type', 'password');
    await names.fill('token');
    await values.fill('first-secret');
    await button(page, 'Add another secret').click();
    await expect(names.nth(1)).toBeFocused();
    await names.nth(1).fill('token');
    await values.nth(1).fill('second-secret');
    await button(page, 'Save connection').click();
    await expect(alertBox(page)).toContainText(/name/i); // one of the two would be lost
    expect(added).toEqual([]);
    await names.nth(1).fill('account');
    for (let i = 2; i < 10; i++) await button(page, 'Add another secret').click();
    await expect(names).toHaveCount(10);
    await expect(page.locator('button:enabled:not([aria-disabled=true])', { hasText: 'Add another secret' })).toHaveCount(0);
    await button(page, 'Save connection').click(); // rows left empty do not count
    await said(page, 'Saved. It is tried when you preview a metric.');
    expect(added).toEqual([{ kind: 'generic', name: 'Shipping API', credentials: { token: 'first-secret', account: 'second-secret' } }]);
    await expect(page.locator('html')).not.toContainText(/(first|second)-secret/);
  });

  test('replaces a key without ever showing the old one', async ({ page, co }) => {
    const changed = sent(page, 'PATCH /api/admin/connections');
    await open(page, 'tools');
    await button(page, 'Replace key for Status API').click();
    await expect(heading(page, 'Replace the key for Status API')).toBeVisible();
    await expect(main(page)).toContainText(/Saved now: token ••••/);
    const field = page.getByLabel('New value for token');
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('type', 'password');
    await field.fill('new-tool-key');
    await button(page, 'Replace key').click();
    await said(page, 'Key saved.');
    expect(changed).toEqual([{ credentials: { token: 'new-tool-key' } }]);
    await expect(page.locator('html')).not.toContainText('new-tool-key');

    // All credentials are replaced together, so the property has to be named again.
    await button(page, 'Replace key for Google Analytics, main site').click();
    await page.getByLabel(/Service account key/i).fill(serviceAccount());
    await page.getByLabel(/Property id/i).fill('312345678');
    await button(page, 'Replace key').click();
    await said(page, 'Key saved.');
    expect(changed[1]).toEqual({ credentials: { propertyId: '312345678', serviceAccountJson: serviceAccount() } });
    expect(await co.sql('SELECT status FROM connections WHERE id = $1', [co.connections.ga])).toEqual([{ status: 'connected' }]);
  });

  test('removing a connection and its key asks first', async ({ page, co }) => {
    const removed = sent(page, 'DELETE /api/admin/connections');
    await open(page, 'tools');
    const box = await asks(page, button(page, 'Remove Status API'), 'Remove Status API?', 'Keep it', removed);
    for (const name of ['Checkout p95 latency', 'MRR', 'Support tickets opened']) await expect(box).toContainText(name);
    await expect(box).toContainText('The saved key is deleted.');
    await button(box, 'Remove Status API').click();
    await expect(button(page, 'Remove Status API')).toHaveCount(0);
    expect(removed).toHaveLength(1);
    expect(await co.sql('SELECT credentials_encrypted AS key FROM connections WHERE id = $1', [co.connections.api])).toEqual([{ key: null }]);
    await open(page, 'metrics');
    await expect(row(page, 'MRR')).toContainText('Paused');
    await expect(row(page, 'MRR')).toContainText(/connection removed/i);
  });

  test('a connection to any API says "Not tried yet" until a metric used it (R108)', async ({ page, co }) => {
    await addApi(page, 'Billing API');
    await open(page, 'tools');
    await expect(row(page, 'Billing API')).toContainText('Not tried yet');
    await expect(row(page, 'Status API')).toContainText('Connected');
  });

  test('tests a connection', async ({ page }) => {
    await open(page, 'tools');
    await button(page, 'Test Google Analytics, main site').click();
    await said(page, 'Google Analytics, main site works.');
    await page.route('**/test', (route) => route.fulfill({ json: { ok: false, reason: 'permission denied' } }));
    await button(page, 'Test Google Analytics, main site').click();
    await expect(alertBox(page)).toContainText('Google Analytics, main site failed the test: permission denied');
    await expect(page.getByText('main site works.')).toHaveCount(0);
  });

  test('Slack: which workspaces have Pulse, who added it, and adding one', async ({ page, co, db }) => {
    await co.sql("INSERT INTO slack_workspaces (org_id, team_id, name, installed_by, removed_at) VALUES ($1, $2, 'Old one', $3, now())", [co.org, `TOLD${co.tag}`, co.people.priya]);
    await open(page, 'tools');
    await expect(row(page, `T${co.tag}`)).toContainText('Installed');
    await expect(row(page, `T${co.tag}`)).toContainText('Priya'); // the contract gives an id
    await expect(row(page, `TOLD${co.tag}`)).toContainText('Removed');

    const install = async (team: string | null) => {
      await act(page, 'Add to Slack').click();
      await expect(heading(page, 'Slack')).toBeVisible();
      if (team) await page.getByLabel('Workspace').fill(team);
      await button(page, team ? 'Allow' : 'Cancel').click();
      await expect(heading(page, 'Tools')).toBeVisible();
    };
    await install(`TNEW${co.tag}`);
    await expect(row(page, `TNEW${co.tag}`)).toContainText('Larkfield');
    await expect(alertBox(page)).toHaveCount(0);
    const other = await seedCompany(db);
    await install(`T${other.tag}`);
    await expect(alertBox(page)).toContainText('That Slack workspace is linked to another organization, so Pulse was not added.');
    await expect(page).toHaveURL(/\/admin\/tools$/); // no #error= left to copy or reload
    await install(null);
    await expect(alertBox(page)).toContainText('Pulse was not added');
  });

  test('without a Slack app there is nothing to add', async ({ page }) => {
    await page.route('**/api/admin/slack', (route) => route.fulfill({ json: { configured: false, workspaces: [] } }));
    await open(page, 'tools');
    await expect(main(page)).toContainText('Pulse is not in Slack yet.');
    await expect(act(page, 'Add to Slack')).toHaveCount(0);
  });
});

test.describe('metrics', () => {
  test('lists status, last fetch and owners, and marks a metric without one', async ({ page, co }) => {
    await co.sql("UPDATE metric_sources SET paused_reason = 'Paused: connection removed' WHERE metric_id = $1", [co.metrics.response]);
    await co.sql('UPDATE metric_sources SET last_success_at = NULL WHERE metric_id = $1', [co.metrics.activation]);
    await co.sql("INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by) VALUES ($1, 'group', $2, $3, 3, $4)", [co.org, co.groups.Engineering, co.metrics.checkout, co.people.priya]);
    await open(page, 'metrics');
    await expect(row(page, 'Signups')).toContainText('Updating');
    await expect(row(page, 'Signups')).toContainText('Google Analytics, main site');
    await expect(row(page, 'Signups')).toContainText('company-wide');
    await expect(row(page, 'Support tickets opened')).toContainText('Failing');
    await expect(row(page, 'Support tickets opened')).toContainText(/permission denied/i);
    await expect(row(page, 'Site response time')).toContainText('Paused');
    await expect(row(page, 'Activation rate')).toContainText('Waiting for the first fetch');
    const owners = (name: string) => row(page, name).getByRole('cell').nth(2); // after Status and Last fetch
    await expect(owners('Signups')).toContainText('Maya');
    await expect(owners('Click-through')).toHaveText('None');
    await expect(owners('MRR')).toContainText('Rosa'); // through restricted:finance (R98)
    await expect(owners('Checkout p95 latency')).toContainText('Engineering'); // through the group
  });

  test('a ready-made metric: saving waits for a preview, and for a new one after a change', async ({ page, co }) => {
    const previews = sent(page, 'POST /api/admin/preview');
    const saves = sent(page, 'POST /api/admin/metrics');
    await open(page, 'metrics');
    await act(page, 'Add a metric').click();
    await expect(heading(page, 'Add a metric')).toBeFocused();
    await pick(choice(page, 'Connection'), 'Google Analytics, main site');
    await pick(choice(page, 'Ready-made metric'), /^Sign-?ups/i);
    await page.getByLabel('Event name').fill('newsletter_signp');
    await page.getByLabel('Name', { exact: true }).fill('Newsletter signups');
    const save = button(page, 'Save metric');
    await expect(save).toBeDisabled();
    await expect(main(page)).toContainText('Not checked yet.');
    await button(page, 'Fetch preview').click();
    await expect(main(page)).toContainText('has not seen the event "newsletter_signp"');
    await expect(save).toBeDisabled();
    await page.getByLabel('Name', { exact: true }).press('Enter'); // a form can be sent without its button
    expect(saves).toEqual([]);

    await page.getByLabel('Event name').fill('newsletter_signup');
    await expect(main(page)).not.toContainText('has not seen the event');
    await button(page, 'Fetch preview').click();
    await expect(page.getByText('52', { exact: true }).first()).toBeVisible(); // the last finished day
    await expect(page.getByText('38', { exact: true })).toBeVisible();
    await expect(save).toBeEnabled();
    await page.getByLabel('Event name').fill('page_view');
    await expect(save).toBeDisabled();
    await expect(page.getByText('52', { exact: true })).toHaveCount(0); // not the number of what is asked now
    await page.getByLabel('Event name').fill('newsletter_signup');
    await button(page, 'Fetch preview').click();
    await expect(save).toBeEnabled();

    // What does not change the number leaves the preview as it is.
    await page.getByLabel('What it means').fill('People who signed up for the newsletter that day.');
    await page.getByLabel('Other names people use').fill('mailing list, ');
    await tick(page, 'Labels', /team:product/).check();
    await tick(page, 'Owners', 'Maya').check();
    await button(page, 'Add a rule').click();
    await expect(choice(page, 'When it')).toBeFocused();
    await expect(page.getByLabel('For at least, in minutes')).toHaveCount(0); // days are judged once, when finished
    await pick(choice(page, 'When it'), 'has not updated');
    await page.getByLabel('For, in minutes').fill('360');
    expect((await offered(choice(page, 'Check every'))).join()).not.toMatch(/^Minute|,Minute/); // Google's quota
    await expect(save).toBeEnabled();
    await save.click();
    await said(page, 'Metric saved.');
    await expect(row(page, 'Newsletter signups')).toContainText('Waiting for the first fetch');
    await expect(row(page, 'Newsletter signups')).toContainText('Maya');
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      name: 'Newsletter signups', description: 'People who signed up for the newsletter that day.', synonyms: ['mailing list'],
      unit: 'count', grain: 'day', rollup: 'sum', cadenceSeconds: 3600, settleMinutes: 480, connectionId: co.connections.ga,
      config: { measure: 'eventCount', eventName: 'newsletter_signup' }, labelIds: [co.labels.product], ownerIds: [co.people.maya],
      rules: [{ kind: 'stale', staleMinutes: 360 }],
    });
    // Google Analytics decides its own zone.
    for (const body of [...previews, ...saves]) expect(body).not.toHaveProperty('timeZone');
  });

  test('one event divided by another asks for both', async ({ page }) => {
    const previews = sent(page, 'POST /api/admin/preview');
    await open(page, 'metrics');
    await act(page, 'Add a metric').click();
    await pick(choice(page, 'Connection'), 'Google Analytics, main site');
    await pick(choice(page, 'Ready-made metric'), /^Click-through/);
    await page.getByLabel('Event name').fill('sign_up');
    await page.getByLabel('Divided by this event').fill('page_view');
    await button(page, 'Fetch preview').click();
    await expect(page.getByText('100%').first()).toBeVisible();
    expect(previews[0]).toMatchObject({ grain: 'day', rollup: 'avg', config: { measure: 'eventRatio', numeratorEvent: 'sign_up', denominatorEvent: 'page_view' } });
  });

  test('any API: the tool\'s reply is shown as text, without the key', async ({ page, co }) => {
    const previews = sent(page, 'POST /api/admin/preview');
    const saves = sent(page, 'POST /api/admin/metrics');
    await anyApi(page, `?note=${encodeURIComponent('<img src=x onerror=hacked=1>')}`);
    await pick(choice(page, 'Each number covers'), 'A moment');
    await page.getByLabel('Path to the number').fill('data.late');
    await button(page, 'Fetch preview').click();
    await expect(main(page)).toContainText('No number at "data.late"');
    await expect(main(page)).toContainText('<img src=x onerror=hacked=1>'); // the reply, to find the path in
    expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
    await expect(main(page)).not.toContainText('tool-key');
    await expect(button(page, 'Save metric')).toBeDisabled();

    await page.getByLabel('Path to the number').fill('data[*].late');
    await button(page, 'Fetch preview').click();
    await expect(page.getByText('14', { exact: true }).first()).toBeVisible();
    await pick(choice(page, 'Unit'), 'Money');
    await page.getByLabel('Currency').fill('EUR');
    await pick(choice(page, 'Over a longer time, show the'), 'Last');
    await button(page, 'Add a rule').click();
    await pick(choice(page, 'When it'), 'goes above');
    await page.getByLabel('Number', { exact: true }).fill('20');
    await page.getByLabel('For at least, in minutes').fill('5');
    await pick(choice(page, 'Check every'), /^Minute/);
    // How values are summed up over a longer time is part of what was previewed.
    if (await button(page, 'Save metric').isDisabled()) await button(page, 'Fetch preview').click();
    await button(page, 'Save metric').click();
    await said(page, 'Metric saved.');
    expect(saves[0]).toMatchObject({
      unit: 'currency:EUR', grain: 'instant', rollup: 'last', cadenceSeconds: 60, connectionId: co.connections.api,
      rules: [{ kind: 'threshold', op: '>', threshold: 20, forMinutes: 5 }],
    });
    expect(saves[0].config).toEqual({
      method: 'GET', url: expect.stringContaining('/__test/tool?note='), headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
      valuePath: 'data[*].late', combine: 'sum',
    });
    // Its days follow a zone too, the admin's own unless another is chosen (R107).
    for (const body of [...previews, ...saves]) expect(body).toMatchObject({ timeZone: 'UTC' });
  });

  test('any API: a day needs a time in the reply and a zone', async ({ page, co }) => {
    const previews = sent(page, 'POST /api/admin/preview');
    const saves = sent(page, 'POST /api/admin/metrics');
    await anyApi(page);
    await expect(choice(page, 'Time zone')).toHaveValue('UTC'); // Priya's own (R107)
    await pick(choice(page, 'Each number covers'), 'A day');
    await expect(main(page)).toContainText(/only the current state/); // that is "A moment" (R67)
    await button(page, 'Fetch preview').click();
    await expect(alertBox(page)).toContainText(/path to its time/i);
    expect(previews).toEqual([]);
    await page.getByLabel('Path to its time').fill('data[*].day');
    await choice(page, 'Time zone').selectOption('Europe/Berlin');
    await button(page, 'Fetch preview').click();
    await expect(page.getByText('9', { exact: true }).first()).toBeVisible();
    await expect(button(page, 'Save metric')).toBeEnabled();
    await choice(page, 'Time zone').selectOption('Europe/London');
    await expect(button(page, 'Save metric')).toBeDisabled(); // other days, other numbers
    await choice(page, 'Time zone').selectOption('Europe/Berlin');
    await button(page, 'Fetch preview').click();
    await button(page, 'Add a rule').click();
    await expect(page.getByLabel('For at least, in minutes')).toHaveCount(0);
    await button(page, 'Remove rule').click();
    await expect(button(page, 'Add a rule')).toBeFocused();
    await button(page, 'Save metric').click();
    await said(page, 'Metric saved.');
    for (const body of [...previews, ...saves]) expect(body).toMatchObject({ grain: 'day', timeZone: 'Europe/Berlin', config: { timestampPath: 'data[*].day' } });
    expect(await co.sql("SELECT grain, time_zone FROM metrics WHERE name = 'Late deliveries'")).toEqual([{ grain: 'day', time_zone: 'Europe/Berlin' }]);
  });

  test('a key pasted into a header is refused before anything is sent', async ({ page }) => {
    const previews = sent(page, 'POST /api/admin/preview');
    await anyApi(page);
    await page.getByLabel('Header value').fill('Bearer pasted-key');
    await button(page, 'Fetch preview').click();
    await expect(alertBox(page)).toContainText('{{secret:');
    await expect(button(page, 'Save metric')).toBeDisabled();
    expect(previews).toEqual([]);
  });

  test('Google Analytics offers days only', async ({ page }) => {
    await open(page, 'metrics');
    await act(page, 'Add a metric').click();
    const covers = choice(page, 'Each number covers');
    await pick(choice(page, 'Connection'), 'Status API');
    expect(await offered(covers)).toEqual(['A moment', 'A day', 'A week']);
    await pick(choice(page, 'Connection'), 'Google Analytics, main site');
    await expect(choice(page, 'Ready-made metric')).toBeVisible();
    if (await covers.count()) expect(await offered(covers)).toEqual(['A day']);
  });

  test('a late preview does not open Save for settings changed meanwhile', async ({ page }) => {
    await anyApi(page);
    const release = await hold(page, '**/api/admin/preview');
    await button(page, 'Fetch preview').click();
    await expect(page.getByRole('status').filter({ hasText: /fetching|loading/i })).toBeVisible();
    await expect(button(page, 'Save metric')).toBeDisabled();
    await page.getByLabel('Path to the number').fill('data[0].late');
    const answered = page.waitForResponse('**/api/admin/preview').catch(() => {}); // or given up by the page
    release();
    await Promise.race([answered, page.waitForTimeout(500)]);
    await expect(button(page, 'Save metric')).toBeDisabled();
    await expect(page.getByText('14', { exact: true })).toHaveCount(0);
    await page.unroute('**/api/admin/preview');
    await refuse(page, '**/api/admin/preview', 429, { error: 'rate_limited', message: 'Wait for the previews that are still running' });
    await button(page, 'Fetch preview').click();
    await expect(main(page)).toContainText('Wait for the previews that are still running');
    await expect(button(page, 'Save metric')).toBeDisabled();
  });

  test('editing sends no time zone, keeps the rules\' ids and leaves the rest alone', async ({ page, co }) => {
    await co.sql("INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold) VALUES ($1, $2, $3, 'threshold', '>', 77777)", [co.org, co.metrics.signups, co.people.maya]);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Signups');
    await expect(main(page)).toContainText('From Google Analytics, main site');
    await expect(page.getByLabel('Name', { exact: true })).toHaveCount(0); // not here, as approved
    await expect(page.getByLabel('Number', { exact: true })).toHaveValue('1190');
    await expect(page.getByLabel('For, in minutes')).toHaveValue('360');
    await expect(page.locator('input[value="77777"]')).toHaveCount(0); // Maya's own rule is hers
    await page.getByLabel('What it means').fill('Accounts created.');
    await page.getByLabel('Number', { exact: true }).fill('1150.5');
    await pick(choice(page, 'Check every'), /^Day/);
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Signups saved.');
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ description: 'Accounts created.', cadenceSeconds: 86400 });
    expect(saves[0]).not.toHaveProperty('timeZone');
    expect(await co.sql('SELECT id, threshold, stale_minutes AS stale FROM rules WHERE metric_id = $1 AND person_id IS NULL ORDER BY kind DESC', [co.metrics.signups])).toEqual([
      { id: co.rules.signups, threshold: 1150.5, stale: null }, { id: co.rules.signupsStale, threshold: null, stale: 360 },
    ]);
    expect(await co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.signups])).toEqual([{ n: 30 }]);
  });

  test('a percentage is typed as it is read', async ({ page, co }) => {
    await edit(page, 'Click-through');
    await button(page, 'Add a rule').click();
    await pick(choice(page, 'When it'), 'goes below');
    await page.getByLabel(/^Number/).fill('2.5');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Click-through saved.');
    expect(await co.sql('SELECT threshold FROM rules WHERE metric_id = $1', [co.metrics.ctr])).toEqual([{ threshold: 0.025 }]);
  });

  test('another time zone starts the history again, so it asks first', async ({ page, co }) => {
    const points = () => co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.tickets]);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    const zone = choice(page, 'Time zone');
    await expect(zone).toHaveValue('Asia/Kolkata');
    await zone.selectOption('Europe/Berlin');
    const save = button(page, 'Save changes');
    const box = await asks(page, save, 'Start the history of Support tickets opened again?', 'Keep Asia/Kolkata', saves);
    await expect(box).toContainText('Europe/Berlin');
    await expect(box).toContainText(/deleted/);
    await button(box, 'Keep Asia/Kolkata').click();
    expect(await points()).toEqual([{ n: 30 }]);

    // Changed and changed back is not a change.
    await zone.selectOption('Asia/Kolkata');
    await page.getByLabel('What it means').fill('New tickets.');
    await save.click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(saves).toHaveLength(1);
    expect(saves[0]).not.toHaveProperty('timeZone');
    expect(await points()).toEqual([{ n: 30 }]);

    await edit(page, 'Support tickets opened');
    await zone.selectOption('Europe/Berlin');
    await save.click();
    await button(box, 'Change it and start again').click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(saves[1]).toMatchObject({ timeZone: 'Europe/Berlin' });
    expect(await points()).toEqual([{ n: 0 }]);
  });

  test('a metric whose readings are moments keeps them in another time zone (R107)', async ({ page, co }) => {
    const points = () => co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.response]);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Site response time');
    await choice(page, 'Time zone').selectOption('Europe/Berlin');
    const box = await asks(page, button(page, 'Save changes'), 'Change the time zone of Site response time?', 'Keep Asia/Kolkata', saves);
    await expect(box).toContainText('Its readings stay');
    await button(box, 'Change the time zone').click();
    await said(page, 'Changes to Site response time saved.');
    expect(saves).toEqual([{ timeZone: 'Europe/Berlin' }]);
    expect(await points()).toEqual([{ n: 48 }]);
  });

  test('two questions in one save are asked one after the other, and either can stop it', async ({ page, co }) => {
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'MRR');
    await tick(page, 'Labels', /restricted:finance/).uncheck();
    await tick(page, 'Owners', 'Rosa').check();
    await choice(page, 'Time zone').selectOption('Europe/Berlin');
    const label = page.getByRole('dialog', { name: /^Take restricted:finance off/ });
    const zone = page.getByRole('dialog', { name: /^Change the time zone/ });
    for (const answer of ['Keep Asia/Kolkata', 'Change the time zone']) {
      await button(page, 'Save changes').click();
      await button(label, 'Take it off and save').click();
      await expect(button(zone, 'Keep Asia/Kolkata')).toBeFocused();
      expect(saves).toEqual([]);
      await button(zone, answer).click();
      await expect(zone).toHaveCount(0);
    }
    await said(page, 'Changes to MRR saved.');
    expect(saves).toEqual([{ labelIds: [], ownerIds: [co.people.rosa], timeZone: 'Europe/Berlin' }]);
  });

  test('a metric whose connection was removed goes on with another of the same kind (R108)', async ({ page, co }) => {
    // As any day metric saved through Pulse, it says where its time is.
    await co.sql(`UPDATE metric_sources SET config = config || '{"timestampPath": "data[*].day"}' WHERE metric_id = $1`, [co.metrics.tickets]);
    const other = await addApi(page, 'Status API, new');
    expect((await page.request.delete(`/api/admin/connections/${co.connections.api}`)).ok()).toBe(true);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    await expect(main(page)).toContainText('Its connection Status API was removed.');
    const connection = choice(page, 'Connection');
    expect(await offered(connection)).toEqual(['None, stay paused', 'Status API, new']); // no Google Analytics
    await pick(connection, 'Status API, new');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(saves).toEqual([{ connectionId: other, timeZone: 'Asia/Kolkata' }]);
    expect(await co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.tickets])).toEqual([{ n: 30 }]);
  });

  test('a restricted label comes off only after naming who regains access', async ({ page, co }) => {
    await attach(co, 'mrr', co.labels.product);
    await co.sql("INSERT INTO grants (org_id, who_kind, metric_id, level, granted_by) VALUES ($1, 'everyone', $2, 1, $3)", [co.org, co.metrics.mrr, co.people.priya]);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'MRR');
    await expect(main(page)).toContainText('Rosa also owns this through restricted:finance.');
    await expect(page.getByRole('group', { name: 'Labels' })).toContainText('Restricted');
    await tick(page, 'Labels', /restricted:finance/).uncheck();
    const box = await asks(page, button(page, 'Save changes'), 'Take restricted:finance off MRR?', 'Keep the label', saves);
    await expect(box).toContainText(/Product group.*Alert.*team:product/s);
    await expect(box).toContainText(/Everyone.*See/s);
    await expect(box).toContainText(/Rosa loses the access .*through restricted:finance/);
    await button(box, 'Take it off and save').click();
    await said(page, 'Changes to MRR saved.');
    expect(saves).toHaveLength(1);
    expect(await co.sql('SELECT label_id AS id FROM metric_labels WHERE metric_id = $1', [co.metrics.mrr])).toEqual([{ id: co.labels.product }]);
  });

  test('the last owner stays, and an admin may become one', async ({ page, co }) => {
    await edit(page, 'Signups');
    await tick(page, 'Owners', 'Maya').uncheck();
    await button(page, 'Save changes').click();
    await expect(alertBox(page)).toContainText('A metric needs at least one owner');
    expect(await ownersOf(co, 'signups')).toEqual(['Maya']);
    await expect(main(page)).toContainText('Making yourself an owner is marked in the audit log.');
    await tick(page, 'Owners', 'Priya').check();
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Signups saved.');
    expect(await ownersOf(co, 'signups')).toEqual(['Priya']);
    await open(page, 'audit');
    await expect(row(page, 'Gave Priya Own on Signups')).toContainText('Self-grant');
  });

  test('two admins edit one metric: neither undoes the other, and a clash is said', async ({ page, co, request }) => {
    await secondAdmin(co, request);
    await edit(page, 'Signups');
    const res = await request.patch(`/api/admin/metrics/${co.metrics.signups}`, {
      data: { ownerIds: [co.people.maya, co.people.dev], labelIds: [co.labels.company, co.labels.product] },
    });
    expect(res.status()).toBe(200);
    await page.getByLabel('What it means').fill('Accounts created.');
    await refuse(page, '**/api/admin/metrics/*', 409, BUSY, 'PATCH');
    await button(page, 'Save changes').click();
    await expect(alertBox(page)).toContainText(BUSY.message);
    await expect(page.getByLabel('What it means')).toHaveValue('Accounts created.');
    await page.unroute('**/api/admin/metrics/*');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Signups saved.');
    expect(await ownersOf(co, 'signups')).toEqual(['Dev', 'Maya']);
    await expect(row(page, 'Signups')).toContainText('team:product');
  });

  test('archiving asks first and cannot be undone', async ({ page, co }) => {
    const archived = sent(page, 'DELETE /api/admin/metrics');
    await open(page, 'metrics');
    const box = await asks(page, button(page, 'Archive Click-through'), 'Archive Click-through?', 'Keep it', archived);
    await expect(box).toContainText(/can.t bring the metric back/);
    await button(box, 'Archive Click-through').click();
    await said(page, 'Click-through was archived.');
    expect(archived).toHaveLength(1);
    await expect(row(page, 'Click-through')).toHaveCount(0);
    await page.getByText('Archived metrics (1)').click();
    await expect(page.getByText(/Click-through, archived/)).toBeVisible();
    await expect(act(page, /(restore|unarchive|edit) Click-through/i)).toHaveCount(0);
    expect(await co.sql('SELECT archived_at IS NOT NULL AS gone FROM metrics WHERE id = $1', [co.metrics.ctr])).toEqual([{ gone: true }]);
  });
});

test.describe('access', () => {
  const field = (page: Page) => ({ who: choice(page, 'Who', true), on: choice(page, 'On', true), level: choice(page, 'Level', true) });

  test('grants to a person, a group and everyone, on a metric or a label', async ({ page, co }) => {
    const added = sent(page, 'POST /api/admin/grants');
    await co.sql('UPDATE metrics SET archived_at = now() WHERE id = $1', [co.metrics.activation]);
    await open(page, 'access');
    const { who, on, level } = field(page);
    await expect(row(page, 'team:product')).toContainText('Product group');
    expect((await offered(on)).join()).not.toContain('Activation rate');
    for (const [name, what, how, shown] of [
      ['Jun', 'Click-through', 'Alert', 'Jun'], ['Engineering group', 'team:product', 'See', 'Engineering group'], ['Everyone', 'Click-through', 'See', 'Everyone'],
    ] as const) {
      await pick(on, what);
      await pick(who, name);
      await pick(level, how);
      await button(page, 'Give access').click();
      await expect(button(page, `Remove ${how} on ${what} from ${shown}`)).toBeVisible();
    }
    expect(added).toEqual([
      { who: { kind: 'person', personId: co.people.jun }, what: { metricId: co.metrics.ctr }, level: 2 },
      { who: { kind: 'group', groupId: co.groups.Engineering }, what: { labelId: co.labels.product }, level: 1 },
      { who: { kind: 'everyone' }, what: { metricId: co.metrics.ctr }, level: 1 },
    ]);
    expect((await offered(level)).join()).not.toContain('Own'); // everyone can never own
    await button(page, 'Give access').click();
    await expect(alertBox(page)).toContainText('That grant already exists.');
  });

  test('a restricted label takes named people only', async ({ page, co }) => {
    await addLabel(co, 'team:support');
    await open(page, 'access');
    const { who, on } = field(page);
    for (const what of ['restricted:finance', 'MRR']) { // the label, and a metric that has it (R96)
      await pick(on, what);
      const names = (await offered(who)).join();
      expect(names, what).toContain('Jun');
      expect(names, what).not.toMatch(/group|everyone/i);
    }
    // Chosen first, then not allowed any more: it must not be sent, nor become somebody else.
    const added = sent(page, 'POST /api/admin/grants');
    await pick(on, 'team:support');
    await pick(who, 'Everyone');
    await pick(on, 'restricted:finance');
    await button(page, 'Give access').click();
    expect(added).toEqual([]);
    // Another admin restricts the label while this page is open.
    await pick(on, 'team:support');
    await pick(who, 'Everyone');
    await co.sql("UPDATE labels SET restricted = true WHERE name = 'team:support'");
    await button(page, 'Give access').click();
    await expect(alertBox(page)).toContainText('A restricted label accepts grants to named people only.');
  });

  test('takes a grant back, but not the last owner\'s, and not one that is gone', async ({ page, co }) => {
    await open(page, 'access');
    await button(page, 'Remove Own on Signups from Maya').click();
    await expect(alertBox(page)).toContainText('A metric needs at least one owner');
    await expect(button(page, 'Remove Own on Signups from Maya')).toBeVisible();
    await button(page, 'Remove Alert on team:product from Product group').click();
    await expect(button(page, 'Remove Alert on team:product from Product group')).toHaveCount(0);
    expect(await co.sql('SELECT 1 FROM grants WHERE id = $1', [co.grants.product])).toEqual([]);
    await co.revoke('everyone');
    await button(page, 'Remove See on company-wide from Everyone').click();
    await expect(alertBox(page)).toContainText(/no longer there/);
    await expect(button(page, 'Remove See on company-wide from Everyone')).toHaveCount(0);
  });

  test('why somebody can see a metric, an admin without a grant included', async ({ page, co }) => {
    await open(page, 'access');
    const why = page.getByRole('region', { name: 'Why can someone see a metric?' });
    const ask = async (person: string, metric: string) => {
      await pick(choice(why, 'Person'), person);
      await pick(choice(why, 'Metric'), metric);
      await button(why, 'Show why').click();
    };
    await ask('Maya', 'Signups');
    await expect(why).toContainText(/Maya .*Own/);
    const { metrics } = (await (await page.request.get(`/api/admin/people/${co.people.maya}/access`)).json()) as { metrics: { name: string; reasons: { via: string }[] }[] };
    const reasons = metrics.find((m) => m.name === 'Signups')!.reasons;
    expect(reasons).toHaveLength(2);
    for (const { via } of reasons) await expect(why).toContainText(via); // as it is (R80)
    await ask('Priya', 'MRR');
    await expect(why).toContainText(/Priya can.t see MRR/);
    await expect(why).toContainText(/admin/i); // being one gives no access
    await expect(why).not.toContainText(reasons[0]!.via);
    await ask('Rosa', 'MRR');
    await expect(why).toContainText('restricted:finance');
  });

  test('labels: create, a name taken, restrict, delete', async ({ page, co }) => {
    await tab(page, 'Labels');
    await expect(row(page, 'team:engineering')).toContainText('Checkout p95 latency');
    await expect(row(page, 'team:engineering')).toContainText('Engineering group: Alert');
    await expect(row(page, 'restricted:finance')).toContainText('Restricted');
    await page.getByLabel('Name', { exact: true }).fill('team:product');
    await button(page, 'Create label').click();
    await expect(alertBox(page)).toContainText(/already/);
    await page.getByLabel('Name', { exact: true }).fill('team:support');
    await button(page, 'Create label').click();
    await said(page, 'Label team:support created.');

    const changed = sent(page, 'PATCH /api/admin/labels');
    const box = await asks(page, button(page, 'Restrict team:support'), 'Restrict team:support?', 'Cancel', changed);
    await expect(box).toContainText('Only people named in a grant will see its metrics.');
    await button(box, 'Restrict team:support').click();
    await said(page, 'team:support is now restricted.');
    expect(changed).toEqual([{ restricted: true }]);
    await expect(button(page, 'Lift restriction on team:support')).toBeVisible();

    const removed = sent(page, 'DELETE /api/admin/labels');
    const gone = await asks(page, button(page, 'Delete team:support'), 'Delete team:support?', 'Keep it', removed);
    await button(gone, 'Delete team:support').click();
    await said(page, 'team:support was deleted.');
    await expect(row(page, 'team:support')).toHaveCount(0);
    await button(page, 'Delete team:engineering').click();
    await expect(alertBox(page)).toContainText('team:engineering is still on Checkout p95 latency.');
    expect(removed).toHaveLength(1);
    expect(await co.sql('SELECT name FROM labels ORDER BY 1')).toHaveLength(4);
  });

  test('a label that a group or everyone has cannot be restricted', async ({ page, co }) => {
    const support = await addLabel(co, 'team:support');
    const changed = sent(page, 'PATCH /api/admin/labels');
    await tab(page, 'Labels');
    await button(page, 'Restrict team:engineering').click();
    await expect(alertBox(page)).toContainText(/team:engineering can.t be restricted yet/);
    await expect(alertBox(page)).toContainText('Engineering group');
    await button(page, 'Restrict company-wide').click();
    await expect(alertBox(page)).toContainText(/everyone/i);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(changed).toEqual([]);
    // Another admin gives everyone the label while this page is open: then the server says it.
    await co.sql("INSERT INTO grants (org_id, who_kind, label_id, level, granted_by) VALUES ($1, 'everyone', $2, 1, $3)", [co.org, support, co.people.priya]);
    await button(page, 'Restrict team:support').click();
    await button(page.getByRole('dialog'), 'Restrict team:support').click();
    await expect(alertBox(page)).toContainText('Remove the grants to groups and to everyone on this label first.');
  });

  test('lifting a restriction names who regains access', async ({ page, co }) => {
    await attach(co, 'mrr', co.labels.product);
    await co.sql("INSERT INTO grants (org_id, who_kind, metric_id, level, granted_by) VALUES ($1, 'everyone', $2, 1, $3)", [co.org, co.metrics.mrr, co.people.priya]);
    const changed = sent(page, 'PATCH /api/admin/labels');
    await tab(page, 'Labels');
    const lift = button(page, 'Lift restriction on restricted:finance');
    const box = await asks(page, lift, 'Lift the restriction on restricted:finance?', 'Keep it restricted', changed);
    await expect(box).toContainText('MRR');
    await expect(box).toContainText(/Product group.*Alert.*team:product/s);
    await expect(box).toContainText(/Everyone.*See/s);
    await button(box, 'Keep it restricted').click();

    // With a second restricted label nobody gets anything back.
    await attach(co, 'mrr', await addLabel(co, 'restricted:board', true));
    await tab(page, 'Labels');
    await lift.click();
    await expect(box).not.toContainText('Product group');
    await button(box, 'Lift restriction').click();
    await said(page, 'restricted:finance is no longer restricted.');
    expect(changed).toEqual([{ restricted: false }]);
  });

  test('AI: on or off, and its monthly limit', async ({ page, co }) => {
    const ai = () => co.sql('SELECT ai_enabled AS on, ai_monthly_cap_usd AS cap FROM app_settings');
    await co.sql('UPDATE app_settings SET ai_enabled = true, ai_monthly_cap_usd = 20');
    await tab(page, 'AI');
    const cap = page.getByLabel('Monthly limit in US dollars');
    await expect(page.getByLabel('Answer questions with AI')).toBeChecked();
    await expect(cap).toHaveValue('20');
    for (const wrong of ['-5', '']) { // an empty field is not a limit of 0
      await cap.fill(wrong);
      await button(page, 'Save AI settings').click();
      await expect(alertBox(page)).toContainText('Enter 0 or more.');
    }
    expect(await ai()).toEqual([{ on: true, cap: 20 }]);
    await cap.fill('12.50');
    await page.getByLabel('Answer questions with AI').uncheck();
    await button(page, 'Save AI settings').click();
    await said(page, 'AI is off.');
    expect(await ai()).toEqual([{ on: false, cap: 12.5 }]);
  });

  test('questions people asked, with a reply hidden as its metric is', async ({ page, co }) => {
    const log = (question: string, metrics: string[] | null, reply: string | null, minutes: number) =>
      co.sql("INSERT INTO ask_log (org_id, person_id, surface, question, metric_ids, reply, cost_usd, at) VALUES ($1, $2, 'slack_dm', $3, $4, $5, 0.02, now() - make_interval(mins => $6))", [co.org, co.people.rosa, question, metrics, reply, minutes]);
    for (let i = 0; i < 50; i++) await log(`older question ${i}`, [], 'fine', 100 + i);
    await log('signups <b>yesterday</b>', [co.metrics.signups], 'Signups were many.', 3);
    await log('MRR this month', [co.metrics.mrr], 'MRR is a secret number.', 2);
    await log('how slow was checkout', null, null, 1);
    await tab(page, 'AI');
    await expect(row(page, 'signups <b>yesterday</b>')).toContainText('Signups were many.');
    await expect(row(page, 'signups <b>yesterday</b>')).toContainText(/Rosa, Slack message/);
    await expect(row(page, 'signups <b>yesterday</b>')).toContainText('US$0.02');
    await expect(row(page, 'MRR this month')).toContainText('Reply hidden.');
    await expect(row(page, 'MRR this month')).toContainText(/You can.t see MRR/);
    await expect(row(page, 'how slow was checkout')).toContainText('No finished reply');
    await expect(row(page, 'how slow was checkout')).not.toContainText('Reply hidden');
    await expect(row(page, 'older question 49')).toHaveCount(0);
    await button(page, 'Show older questions').click();
    await expect(row(page, 'older question 49')).toBeVisible();
    await expect(row(page, 'MRR this month')).toBeVisible();
    await expect(button(page, 'Show older questions')).toHaveCount(0);
  });
});

test.describe('audit', () => {
  test('newest first, in sentences, with self-grants marked and nothing to edit', async ({ page, co }) => {
    const api = page.request;
    const grant = (who: object, what: object, level: number) => api.post('/api/admin/grants', { data: { who, what, level } });
    await grant({ kind: 'group', groupId: co.groups.Product }, { metricId: co.metrics.checkout }, 1);
    await grant({ kind: 'person', personId: co.people.priya }, { metricId: co.metrics.tickets }, 1);
    await api.patch(`/api/admin/groups/${co.groups.Product}`, { data: { memberIds: [co.people.maya, co.people.priya] } });
    await grant({ kind: 'everyone' }, { metricId: co.metrics.dau }, 1);
    await open(page, 'audit');
    await expect(row(page, 'Gave everyone See on Daily active users')).toContainText('Self-grant');
    const rows = page.getByRole('row').filter({ hasNotText: 'Gave everyone' });
    await expect(rows.nth(1)).toContainText('Product');
    await expect(rows.nth(1)).toContainText('Self-grant'); // she joined a group that has grants (R96)
    await expect(rows.nth(2)).toContainText('Gave Priya See on Support tickets opened');
    await expect(rows.nth(2)).toContainText('Self-grant');
    await expect(rows.nth(3)).toContainText('Gave the Product group See on Checkout p95 latency');
    await expect(rows.nth(3)).not.toContainText('Self-grant');
    await expect(rows.nth(4)).toContainText('Created Brindlemoor');
    await expect(main(page)).toContainText('Times are in UTC.'); // Priya's own zone
    await expect(main(page).getByRole('button')).toHaveCount(0); // and all of it fits on one page
    await expect(main(page).getByRole('textbox')).toHaveCount(0);
  });

  test('says every kind of change in words, and shows names as text', async ({ page, co }) => {
    for (const action of auditAction.options) {
      await co.sql('INSERT INTO audit_log (org_id, actor_person_id, action, target, detail) VALUES ($1, $2, $3, $4, $5)', [
        co.org, action === 'slack.uninstall' ? null : co.people.maya, action, co.org, JSON.stringify({ name: `<b>${action.replace('.', ' ')}</b>` }),
      ]);
    }
    await open(page, 'audit');
    await expect(page.getByRole('row')).toHaveCount(auditAction.options.length + 2); // the header, and creating the organization
    for (const action of auditAction.options) await expect(main(page)).not.toContainText(action);
    await expect(row(page, '<b>metric archive</b>')).toContainText('Archived');
    await expect(row(page, '<b>slack uninstall</b>')).not.toContainText('Maya'); // nobody in Pulse did it (R58)
  });

  test('filters by action and goes back page by page', async ({ page, co }) => {
    const asked: string[] = [];
    page.on('request', (r) => r.url().includes('/api/admin/audit') && asked.push(new URL(r.url()).search));
    await co.sql(`INSERT INTO audit_log (org_id, actor_person_id, action, target, detail)
      SELECT $1::uuid, $2, 'person.invite', $1::uuid::text, jsonb_build_object('name', 'guest' || i || '@a.test') FROM generate_series(1, 60) i`, [co.org, co.people.priya]);
    await open(page, 'audit');
    await expect(page.getByRole('row')).toHaveCount(51);
    await button(page, 'Show older changes').click();
    await expect(page.getByRole('row')).toHaveCount(62); // none twice, though all share one time
    await expect(button(page, 'Show older changes')).toHaveCount(0);
    const show = choice(page, 'Show', true);
    await expect(show.locator('option')).toHaveCount(auditAction.options.length + 1);
    await pick(show, 'Person invited');
    await expect(page.getByRole('row')).toHaveCount(51);
    await button(page, 'Show older changes').click();
    await expect(page.getByRole('row')).toHaveCount(61);
    expect(asked.at(-1)).toContain('action=person.invite'); // the next page of the same kind
    await pick(show, 'Person removed');
    await expect(main(page)).toContainText('No changes of this kind yet.');
    expect(asked.at(-1)).not.toContain('cursor'); // from the start again
  });
});

test.describe('who may be here', () => {
  test('someone who is not an admin finds nothing, and nothing is asked', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    const asked: string[] = [];
    page.on('request', (r) => asked.push(new URL(r.url()).pathname));
    for (const path of Object.values(PATHS)) {
      await page.goto(path);
      await expect(heading(page, 'Not available')).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Admin' })).toHaveCount(0);
      await expect(act(page, 'Go to Explore')).toBeVisible();
    }
    expect(asked.filter((path) => path.startsWith('/api/admin') || path.startsWith('/slack'))).toEqual([]);
  });

  const LATER: Record<string, (page: Page) => Promise<void>> = {
    'a change': async (page) => {
      await open(page, 'people');
      await button(page, 'Remove Dev').click();
    },
    'a look': async (page) => {
      await open(page, 'audit');
      await expect(page.getByRole('row').nth(1)).toBeVisible();
    },
  };
  for (const [name, start] of Object.entries(LATER)) {
    test(`an admin who stops being one loses the screens at the next request: ${name}`, async ({ page, co, request }) => {
      await secondAdmin(co, request);
      await start(page);
      expect((await request.patch(`/api/admin/people/${co.people.priya}`, { data: { isAdmin: false } })).status()).toBe(200);
      if (name === 'a change') await button(page.getByRole('dialog'), 'Remove Dev').click();
      else await pick(choice(page, 'Show', true), 'Person invited');
      await expect(heading(page, 'Not available')).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Admin' })).toHaveCount(0);
      await expect(main(page)).not.toContainText(co.tag); // no address left on the page
      expect(await co.sql('SELECT status FROM persons WHERE id = $1', [co.people.dev])).toEqual([{ status: 'active' }]);
    });
  }
});

test.describe('every admin screen', () => {
  /** Opens each screen and form, with something on it that shows it has loaded. */
  const SCREENS: Record<string, { go: (page: Page) => Promise<unknown>; ready: string | RegExp }> = {
    people: { go: (p) => open(p, 'people'), ready: 'Engineering' },
    'edit a group': { go: async (p) => { await open(p, 'people'); await button(p, 'Edit Engineering').click(); }, ready: 'Group name' },
    'remove a person': { go: async (p) => { await open(p, 'people'); await button(p, 'Remove Dev').click(); await expect(p.getByRole('dialog')).toBeVisible(); }, ready: 'Engineering' },
    tools: { go: (p) => open(p, 'tools'), ready: 'Status API' },
    'add Google Analytics': { go: async (p) => { await open(p, 'tools'); await act(p, 'Add a connection').click(); await pick(choice(p, 'Tool'), 'Google Analytics 4'); }, ready: /Property id/i },
    'add any API': { go: async (p) => { await open(p, 'tools'); await act(p, 'Add a connection').click(); await pick(choice(p, 'Tool'), 'Any API'); }, ready: 'Secret name' },
    'replace a key': { go: async (p) => { await open(p, 'tools'); await button(p, 'Replace key for Status API').click(); }, ready: 'Saved now' },
    metrics: { go: (p) => open(p, 'metrics'), ready: 'Site response time' },
    'add a ready-made metric': { go: async (p) => { await open(p, 'metrics'); await act(p, 'Add a metric').click(); await pick(choice(p, 'Connection'), 'Google Analytics, main site'); }, ready: 'Ready-made metric' },
    'add a metric from any API': { go: async (p) => { await open(p, 'metrics'); await act(p, 'Add a metric').click(); await pick(choice(p, 'Connection'), 'Status API'); await button(p, 'Add a rule').click(); }, ready: 'Path to the number' },
    'edit a metric': { go: (p) => edit(p, 'Support tickets opened'), ready: 'Alert rules' },
    grants: { go: (p) => open(p, 'access'), ready: 'Give access' },
    labels: { go: (p) => tab(p, 'Labels'), ready: 'restricted:finance' },
    AI: { go: (p) => tab(p, 'AI'), ready: 'Monthly limit in US dollars' },
    audit: { go: (p) => open(p, 'audit'), ready: 'Created Brindlemoor' },
  };
  for (const [name, { go, ready }] of Object.entries(SCREENS)) {
    test(`fits a phone, names its controls, shows no stored value and no id: ${name}`, async ({ page, co }) => {
      await co.sql('UPDATE metrics SET name = $2 WHERE id = $1', [co.metrics.ctr, 'CheckoutConversionRateOfReturningCustomersInEurope']);
      const answers: Promise<string>[] = [];
      page.on('response', (r) => void (r.url().includes('/api/admin/') && answers.push(r.text().catch(() => ''))));
      await page.setViewportSize({ width: 360, height: 740 });
      await go(page);
      await expect(main(page)).toContainText(ready);
      await checkScreen(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await checkScreen(page);
      // Signups, Daily active users and MRR as they are stored, and the click-through rate.
      const stored = /\b(1,?184|18,?920|48,?250)\b|\b0\.0312\b|\b3\.12%/;
      const shown = await main(page).evaluate((el) => el.textContent + [...el.querySelectorAll('input:not([type=checkbox], [type=radio]), textarea')].map((i) => ` ${(i as HTMLInputElement).value}`).join());
      for (const text of [shown, ...(await Promise.all(answers))]) expect(text).not.toMatch(stored);
      expect(shown).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    });
  }

  test('the admin menu opens on a phone and marks the page', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open(page, 'people');
    await button(page, 'Menu').click();
    const menu = page.getByRole('navigation', { name: 'Admin' });
    await expect(menu.getByRole('link', { name: 'People' })).toHaveAttribute('aria-current', 'page');
    await menu.getByRole('link', { name: 'Tools' }).click();
    await expect(heading(page, 'Tools')).toBeFocused();
    await expect(main(page)).toContainText('Status API');
  });

  const LOADED: Record<keyof typeof PATHS, { url: RegExp; ready: string }> = {
    people: { url: /\/api\/admin\/people$/, ready: 'Rosa' },
    tools: { url: /\/api\/admin\/connections$/, ready: 'Status API' },
    metrics: { url: /\/api\/admin\/metrics$/, ready: 'Site response time' },
    access: { url: /\/api\/admin\/grants$/, ready: 'Give access' },
    audit: { url: /\/api\/admin\/audit(\?.*)?$/, ready: 'Created Brindlemoor' },
  };
  for (const [name, { url, ready }] of Object.entries(LOADED) as [keyof typeof PATHS, { url: RegExp; ready: string }][]) {
    test(`says that it is loading, and that it failed: ${name}`, async ({ page }) => {
      const release = await hold(page, url);
      await page.goto(PATHS[name]);
      await expect(page.getByRole('status').filter({ hasText: /loading/i }).first()).toBeVisible();
      await expect(main(page).getByText(ready)).toHaveCount(0);
      release();
      await expect(main(page)).toContainText(ready);
      await page.unroute(url);
      for (const fail of ['error', 'offline', 'shape'] as const) {
        await page.route(url, (route) =>
          fail === 'error' ? route.fulfill({ status: 500, json: { error: 'internal' } })
          : fail === 'offline' ? route.abort()
          : route.fulfill({ json: { surprise: true } }),
        );
        await page.reload();
        await expect(alertBox(page), fail).toContainText(/did not load/i);
        await page.unroute(url);
        await button(page, 'Try again').click();
        await expect(main(page), `${fail}, tried again`).toContainText(ready);
        await expect(alertBox(page)).toHaveCount(0);
      }
    });
  }

  test('a new organization is told where to begin', async ({ page, db }) => {
    const email = `founder-${Date.now()}-${test.info().workerIndex}@a.test`;
    await createOrg(db, 'Larkfield Studio', email, 'Lena');
    await signInAs(page.context(), email);
    await open(page, 'tools');
    await expect(main(page)).toContainText('No tools connected yet');
    await expect(main(page)).toContainText('Pulse is not in Slack yet.');
    await expect(act(page, 'Add a connection').first()).toBeVisible();
    await open(page, 'metrics');
    await expect(main(page)).toContainText('No metrics yet');
    await act(page, 'Go to Tools').click();
    await expect(heading(page, 'Tools')).toBeVisible();
    await tab(page, 'Labels');
    await expect(main(page)).toContainText('No labels yet.');
    await tab(page, 'AI');
    await expect(main(page)).toContainText('Nobody has asked anything yet.');
    await open(page, 'access');
    await expect(main(page)).toContainText('No grants yet.');
  });

  test('works by keyboard alone: a metric from preview to saved, and a person removed', async ({ page, co }) => {
    await open(page, 'metrics');
    await tabTo(page, act(page, 'Add a metric'));
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Add a metric')).toBeFocused();
    await pick(choice(page, 'Connection'), 'Google Analytics, main site'); // typing in a select differs per system
    await pick(choice(page, 'Ready-made metric'), /^Sign-?ups/i);
    await tabTo(page, page.getByLabel('Name', { exact: true }));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Newsletter signups');
    await tabTo(page, button(page, 'Fetch preview'));
    await page.keyboard.press('Enter');
    await expect(button(page, 'Save metric')).toBeEnabled();
    await expect(button(page, 'Fetch preview')).toBeFocused();
    await tabTo(page, button(page, 'Save metric'));
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Metrics')).toBeFocused();
    await expect(row(page, 'Newsletter signups')).toBeVisible();

    await tabTo(page, page.getByRole('navigation', { name: 'Admin' }).getByRole('link', { name: 'People' }));
    await page.keyboard.press('Enter');
    await tabTo(page, button(page, 'Remove Dev'));
    await page.keyboard.press('Enter');
    const box = page.getByRole('dialog', { name: 'Remove Dev from Brindlemoor?' });
    await expect(button(box, 'Keep Dev')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(box, 'Remove Dev')).toBeFocused();
    await expect(button(box, 'Remove Dev')).toBeEnabled(); // it takes no press in the first half second
    await page.keyboard.press('Enter');
    await expect(row(page, co.email('dev'))).toHaveCount(0);
    // The button is gone, so the focus goes somewhere a person can go on from, not to the top of the document.
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  });
});

test.describe('another admin changes something meanwhile (R110)', () => {
  const zoneOf = async (co: Company) => (await co.sql('SELECT time_zone AS zone FROM metrics WHERE id = $1', [co.metrics.tickets]))[0]!.zone;
  const pointsOf = async (co: Company) => (await co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.tickets]))[0]!.n;
  const rezone = (co: Company, zone: string) => co.sql('UPDATE metrics SET time_zone = $2 WHERE id = $1', [co.metrics.tickets, zone]);

  test('another connection leaves a time zone changed meanwhile, and the history', async ({ page, co }) => {
    await co.sql(`UPDATE metric_sources SET config = config || '{"timestampPath": "data[*].day"}' WHERE metric_id = $1`, [co.metrics.tickets]);
    const other = await addApi(page, 'Status API, new');
    expect((await page.request.delete(`/api/admin/connections/${co.connections.api}`)).ok()).toBe(true);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    await rezone(co, 'Europe/Berlin');
    await pick(choice(page, 'Connection'), 'Status API, new');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(saves).toEqual([{ connectionId: other, timeZone: 'Europe/Berlin' }]);
    expect([await zoneOf(co), await pointsOf(co)]).toEqual(['Europe/Berlin', 30]);
  });

  test('a connection given by another admin is not replaced', async ({ page, co }) => {
    const [mine, theirs] = [await addApi(page, 'Mine'), await addApi(page, 'Theirs')];
    expect((await page.request.delete(`/api/admin/connections/${co.connections.api}`)).ok()).toBe(true);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    await choice(page, 'Connection').selectOption(mine);
    await co.sql('UPDATE metric_sources SET connection_id = $2 WHERE metric_id = $1', [co.metrics.tickets, theirs]);
    await button(page, 'Save changes').click();
    await expect(alertBox(page)).toContainText('Another admin gave this metric a connection meanwhile.');
    expect(saves).toEqual([]);
  });

  test('the zone question is asked again when the zone has changed under it', async ({ page, co }) => {
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    await choice(page, 'Time zone').selectOption('Europe/Paris');
    await button(page, 'Save changes').click();
    const box = page.getByRole('dialog');
    await expect(box).toContainText('not in Asia/Kolkata');
    await rezone(co, 'Europe/Berlin');
    await button(box, 'Change it and start again').click();
    await expect(box).toContainText('not in Europe/Berlin');
    expect(saves).toEqual([]);
    await button(box, 'Change it and start again').click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(saves).toEqual([{ timeZone: 'Europe/Paris' }]);
  });

  test('saving one AI setting twice leaves the other as another admin set it', async ({ page, co }) => {
    await co.sql('UPDATE app_settings SET ai_enabled = true, ai_monthly_cap_usd = 20');
    const saves = sent(page, 'PATCH /api/admin/settings');
    await tab(page, 'AI');
    const [on, cap] = [page.getByLabel('Answer questions with AI'), page.getByLabel('Monthly limit in US dollars')];
    await expect(on).toBeChecked();
    await co.sql('UPDATE app_settings SET ai_enabled = false');
    saves.length = 0;
    for (const limit of ['30', '40']) {
      await cap.fill(limit);
      await button(page, 'Save AI settings').click();
      await expect.poll(() => co.sql('SELECT ai_enabled AS on, ai_monthly_cap_usd AS cap FROM app_settings')).toEqual([{ on: false, cap: Number(limit) }]);
      await expect(on).not.toBeChecked();
      await said(page, 'Saved. AI is off.');
    }
    expect(saves.filter((body) => 'aiEnabled' in body)).toEqual([]);
  });

  test('a restricted label put on while the question is open stays, and the question is asked again', async ({ page, co }) => {
    await attach(co, 'mrr', co.labels.product);
    const legal = await addLabel(co, 'restricted:legal', true);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'MRR');
    await tick(page, 'Labels', /restricted:finance/).uncheck();
    await tick(page, 'Owners', 'Priya').check();
    await button(page, 'Save changes').click();
    const box = page.getByRole('dialog', { name: 'Take restricted:finance off MRR?' });
    await expect(box).toContainText('Product group');
    await attach(co, 'mrr', legal);
    await button(box, 'Take it off and save').click();
    await expect(box).toContainText('No grant to a group or to everyone starts working again.');
    expect(saves).toEqual([]);
    await button(box, 'Take it off and save').click();
    await said(page, 'Changes to MRR saved.');
    expect(saves).toHaveLength(1);
    expect([...saves[0].labelIds].sort()).toEqual([co.labels.product, legal].sort());
  });

  test('lifting a restriction asks again when more people would regain access', async ({ page, co }) => {
    const changed = sent(page, 'PATCH /api/admin/labels');
    await tab(page, 'Labels');
    await button(page, 'Lift restriction on restricted:finance').click();
    const box = page.getByRole('dialog');
    await expect(box).toContainText('Nobody gets access back by this.');
    await attach(co, 'mrr', co.labels.product);
    await button(box, 'Lift restriction').click();
    await expect(box).toContainText(/Product group.*Alert.*team:product.*MRR/s);
    expect(changed).toEqual([]);
    await button(box, 'Lift restriction').click();
    await said(page, 'restricted:finance is no longer restricted.');
  });

  test('deleting a group and removing a connection name what is true now, and ask again', async ({ page, co }) => {
    const box = page.getByRole('dialog');
    await open(page, 'people');
    const join = (who: 'jun' | 'dev') =>
      co.sql('INSERT INTO person_groups (org_id, person_id, group_id) VALUES ($1, $2, $3)', [co.org, co.people[who], co.groups.Product]);
    await join('jun');
    await button(page, 'Delete Product').click();
    await expect(box).toContainText('Jun and Maya stay');
    await join('dev');
    await button(box, 'Delete group').click();
    await expect(box).toContainText('Dev, Jun and Maya stay');
    await expect(box).toContainText('This changed while you were deciding.');
    await button(box, 'Delete group').click();
    await said(page, 'The Product group was deleted.');

    await open(page, 'tools');
    await co.sql("UPDATE metrics SET name = 'Tickets' WHERE id = $1", [co.metrics.tickets]);
    await button(page, 'Remove Status API').click();
    await expect(box).toContainText('Tickets');
  });

  test('other names added by two admins are all kept', async ({ page, co }) => {
    await edit(page, 'Signups');
    await co.sql("UPDATE metrics SET synonyms = '{registrations,joins}' WHERE id = $1", [co.metrics.signups]);
    await page.getByLabel('Other names people use').fill('registrations, new accounts');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Signups saved.');
    expect(await co.sql('SELECT synonyms FROM metrics WHERE id = $1', [co.metrics.signups])).toEqual([{ synonyms: ['registrations', 'joins', 'new accounts'] }]);
  });

  test('an invitation sent again does not make somebody an admin again', async ({ page, co }) => {
    const email = `tomas-${co.tag}@a.test`;
    await page.request.post('/api/admin/people', { data: { email, isAdmin: true } });
    await open(page, 'people');
    await page.request.post('/api/admin/people', { data: { email, isAdmin: false } });
    await button(page, `Resend invitation to ${email}`).click();
    await said(page, 'The old link no longer works.');
    expect(await co.sql('SELECT is_admin AS admin FROM persons WHERE email = $1', [email])).toEqual([{ admin: false }]);
  });

  test('a rule saved again after a lost answer is there once', async ({ page, co }) => {
    await edit(page, 'Click-through');
    await button(page, 'Add a rule').click();
    await page.getByLabel('Number', { exact: true }).fill('2');
    await page.route('**/api/admin/metrics/*', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await route.fetch();
      await route.abort();
    });
    await button(page, 'Save changes').click();
    await expect(alertBox(page)).toContainText('Something went wrong');
    await page.unroute('**/api/admin/metrics/*');
    await button(page, 'Save changes').click();
    await said(page, 'Changes to Click-through saved.');
    expect(await co.sql('SELECT threshold FROM rules WHERE metric_id = $1', [co.metrics.ctr])).toEqual([{ threshold: 0.02 }]);
  });

  test('a choice that is gone is empty, and a removed connection is said', async ({ page, co }) => {
    await open(page, 'access');
    const form = page.getByRole('region', { name: 'Give access' }).or(main(page).locator('section').filter({ has: page.getByRole('heading', { name: 'Give access' }) }));
    const [on, who] = [choice(form, 'On', true), choice(form, 'Who', true)];
    await pick(on, 'Click-through');
    await pick(who, 'Jun');
    await co.sql('UPDATE metrics SET archived_at = now() WHERE id = $1', [co.metrics.ctr]);
    expect((await page.request.delete(`/api/admin/people/${co.people.jun}`)).ok()).toBe(true);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await expect(on).toHaveValue('');
    await expect(who).toHaveValue('');

    await anyApi(page);
    expect((await page.request.delete(`/api/admin/connections/${co.connections.api}`)).ok()).toBe(true);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await said(page, 'Status API was removed.');
  });
});

test.describe('one press answers one question', () => {
  test('a double click on the first question does not answer the second, which deletes history', async ({ page, co }) => {
    await attach(co, 'tickets', co.labels.finance);
    const points = () => co.sql('SELECT count(*)::int AS n FROM datapoints WHERE metric_id = $1', [co.metrics.tickets]);
    const saves = sent(page, 'PATCH /api/admin/metrics');
    await edit(page, 'Support tickets opened');
    await tick(page, 'Labels', /restricted:finance/).uncheck();
    await choice(page, 'Time zone').selectOption('Europe/Berlin');
    await button(page, 'Save changes').click();
    const yes = button(page, 'Take it off and save');
    await expect(yes).toBeEnabled();
    const at = (await yes.boundingBox())!;
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(100);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(700);
    const box = page.getByRole('dialog', { name: 'Start the history of Support tickets opened again?' });
    await expect(box).toBeVisible();
    expect(saves).toEqual([]);
    expect(await points()).toEqual([{ n: 30 }]);
    await button(box, 'Change it and start again').click();
    await said(page, 'Changes to Support tickets opened saved.');
    expect(await points()).toEqual([{ n: 0 }]);
  });

  for (const key of ['Enter', 'Space']) {
    test(`a double ${key} on the first question says that nothing was changed`, async ({ page, co }) => {
      await attach(co, 'tickets', co.labels.finance);
      const saves = sent(page, 'PATCH /api/admin/metrics');
      await edit(page, 'Support tickets opened');
      await tick(page, 'Labels', /restricted:finance/).uncheck();
      await choice(page, 'Time zone').selectOption('Europe/Berlin');
      await button(page, 'Save changes').click();
      const yes = button(page, 'Take it off and save');
      await expect(yes).toBeEnabled();
      await yes.focus();
      await page.keyboard.press(key);
      await expect(page.getByRole('dialog', { name: /^Start the history/ })).toBeVisible();
      await page.keyboard.press(key);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await said(page, 'Nothing was changed.');
      expect(saves).toEqual([]);
    });
  }

  test('yes is shown as disabled at first, keeps its focus, and works after that', async ({ page }) => {
    await page.clock.install();
    await open(page, 'people');
    await expect(button(page, 'Remove Dev')).toBeVisible();
    await page.clock.pauseAt(Date.now() + 60_000);
    await button(page, 'Remove Dev').click();
    const box = page.getByRole('dialog');
    const yes = button(box, 'Remove Dev');
    await expect(yes).toBeDisabled();
    await expect(button(box, 'Keep Dev')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(yes).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(box).toBeVisible();
    await page.clock.runFor(500);
    await expect(yes).toBeEnabled();
    await expect(yes).toBeFocused();
    await page.keyboard.press('Enter');
    await said(page, 'Dev was removed.');
  });

  test('a slow read does not put its question in the place of another', async ({ page }) => {
    await open(page, 'people');
    const release = await hold(page, '**/api/admin/groups');
    const box = page.getByRole('dialog');
    await button(page, 'Delete Product').click();
    await button(page, 'Remove Dev').click();
    await said(page, 'One moment');
    await expect(box).toHaveCount(0);
    release();
    await expect(box).toContainText('Delete the Product group?');
    await button(box, 'Keep it').click();
    await button(page, 'Remove Dev').click();
    await expect(box).toContainText('Remove Dev from Brindlemoor?');
  });
});

test('a save that got no answer in time says that it may have gone through', async ({ page }) => {
  await page.clock.install();
  await edit(page, 'Signups');
  await page.getByLabel('What it means').fill('Accounts.');
  await page.route('**/api/admin/metrics/*', (route) => (route.request().method() === 'PATCH' ? undefined : route.fallback()));
  const asked = page.waitForRequest((r) => r.method() === 'PATCH');
  await button(page, 'Save changes').click();
  await asked;
  await page.clock.runFor(91_000);
  await expect(alertBox(page)).toContainText('No answer came. It may have gone through: check before you try again.');
  await expect(page.getByLabel('What it means')).toHaveValue('Accounts.');
});

test('a metric whose answer was lost is not added twice', async ({ page, co }) => {
  await anyApi(page);
  await pick(choice(page, 'Each number covers'), 'A moment');
  await page.getByLabel('Path to the number').fill('data[*].late');
  await button(page, 'Fetch preview').click();
  await page.getByLabel('Name', { exact: true }).fill('Late jobs');
  await page.route('**/api/admin/metrics', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await button(page, 'Save metric').click();
  await expect(alertBox(page)).toContainText('Something went wrong');
  await page.unroute('**/api/admin/metrics');
  await button(page, 'Save metric').click();
  await expect(alertBox(page)).toContainText('was added the first time');
  expect(await co.sql("SELECT count(*)::int AS n FROM metrics WHERE org_id = $1 AND name = 'Late jobs'", [co.org])).toEqual([{ n: 1 }]);
});

test('cancelling an invitation does not remove somebody who has joined meanwhile', async ({ page, co, mailed, request }) => {
  const email = `tomas-${co.tag}@a.test`;
  await page.request.post('/api/admin/people', { data: { email } });
  await open(page, 'people');
  await button(page, `Cancel invitation for ${email}`).click();
  const token = new URLSearchParams(new URL(await mailed(email, '/invite')).hash.slice(1)).get('token');
  expect((await request.post('/auth/accept-invite', { data: { token, name: 'Tomas', password: PASSWORD } })).ok()).toBe(true);
  await button(page.getByRole('dialog'), 'Cancel invitation').click();
  await expect(alertBox(page)).toContainText('has joined meanwhile');
  expect(await co.sql('SELECT status FROM persons WHERE email = $1', [email])).toEqual([{ status: 'active' }]);
});

test('an AI limit typed while a save is running is kept', async ({ page, co }) => {
  await tab(page, 'AI');
  const cap = page.getByLabel('Monthly limit in US dollars');
  await cap.fill('30');
  const release = await hold(page, '**/api/admin/settings');
  await button(page, 'Save AI settings').click();
  await cap.fill('45');
  release();
  await said(page, 'Saved.');
  await expect(cap).toHaveValue('45');
  await button(page, 'Save AI settings').click();
  await expect.poll(() => co.sql('SELECT ai_monthly_cap_usd AS cap FROM app_settings')).toEqual([{ cap: 45 }]);
});

test('a restricted label says beside it who loses access', async ({ page }) => {
  await edit(page, 'Daily active users');
  const labels = page.getByRole('group', { name: 'Labels' });
  await expect(labels).not.toContainText('access when you save');
  await tick(page, 'Labels', /restricted:finance/).check();
  await expect(labels).toContainText('Everyone and the Product group lose access when you save.');
  await tick(page, 'Labels', /restricted:finance/).uncheck();
  await expect(labels).not.toContainText('access when you save');
});

test('long names and addresses fit a phone, and a label on many metrics a dialog', async ({ page, co }) => {
  await co.sql('UPDATE persons SET email = $2, name = $3 WHERE id = $1', [co.people.dev, `${'a'.repeat(50)}${co.tag}@a.test`, 'N'.repeat(150)]);
  await co.sql('UPDATE labels SET name = $2 WHERE id = $1', [co.labels.engineering, 'l'.repeat(150)]);
  await page.setViewportSize({ width: 360, height: 800 });
  await edit(page, 'Signups');
  await checkScreen(page);

  await co.sql(`INSERT INTO metrics (org_id, slug, name, description, unit, grain, rollup, time_zone)
    SELECT $1, 'bulk-' || n, 'Bulk ' || n, '', 'count', 'day', 'sum', 'UTC' FROM generate_series(1, 200) n`, [co.org]);
  await co.sql(`INSERT INTO metric_labels (org_id, metric_id, label_id) SELECT $1, m.id, l FROM metrics m, unnest($2::uuid[]) l WHERE m.slug LIKE 'bulk-%'`,
    [co.org, [co.labels.finance, co.labels.product]]);
  await tab(page, 'Labels');
  await button(page, 'Lift restriction on restricted:finance').click();
  const box = page.getByRole('dialog');
  await expect(box).toContainText(/Product group.*and 190 more/s);
  expect(await box.evaluate((el) => el.scrollHeight)).toBeLessThan(800);
});

test.describe('a look at the account that fails twice hides what was loaded, not what is being typed', () => {
  const FORMS: [string, string, (page: Page) => Promise<unknown>][] = [
    ['add a metric', 'Other names people use', async (page) => {
      await anyApi(page);
      await button(page, 'Fetch preview').click();
      await expect(button(page, 'Save metric')).toBeEnabled();
    }],
    ['edit a metric', 'What it means', (page) => edit(page, 'Signups')],
    ['edit a group', 'Group name', async (page) => { await open(page, 'people'); await act(page, 'Edit Product').click(); }],
    ['add a connection', 'Name for this connection', (page) => page.goto(`${PATHS.tools}/new`)],
    ['invite', 'Email', (page) => open(page, 'people')],
  ];
  for (const [name, label, start] of FORMS) {
    test(name, async ({ page, co }) => {
      await start(page);
      const field = page.getByLabel(label);
      await field.fill('12');
      const loaded = name === 'invite' ? row(page, co.email('jun')) : name === 'add a metric' ? page.getByText('14', { exact: true }) : undefined;
      if (loaded) await expect(loaded.first()).toBeVisible();
      await refuse(page, '**/api/me', 500, { error: 'internal' });
      await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
      await expect(alertBox(page).filter({ visible: true })).toContainText('did not load');
      if (loaded) await expect(loaded.filter({ visible: true })).toHaveCount(0);
      await expect(field).toBeFocused();
      await page.keyboard.type('34');
      await page.unroute('**/api/me');
      await button(page, 'Try again').click();
      await expect(alertBox(page)).toHaveCount(0);
      await expect(field).toHaveValue('1234');
      if (loaded) await expect(loaded.first()).toBeVisible();
    });
  }
});

test('lists stay usable with 500 people, 500 metrics and 5,000 grants', async ({ page, co, db }) => {
  await db.asPlatform((tx) => tx.query(
    `INSERT INTO accounts (id, email, name) SELECT gen_random_uuid(), 'many-' || n || $1, 'Many ' || n FROM generate_series(1, 500) n`, [`-${co.tag}@a.test`]));
  const accounts = await db.asPlatform((tx) => tx.query<{ id: string; email: string; name: string }>(
    'SELECT id, email, name FROM accounts WHERE email LIKE $1', [`many-%-${co.tag}@a.test`]));
  await co.sql(`INSERT INTO persons (org_id, account_id, email, name, status)
    SELECT $1, * , 'active' FROM unnest($2::uuid[], $3::text[], $4::text[])`, [co.org, accounts.map((a) => a.id), accounts.map((a) => a.email), accounts.map((a) => a.name)]);
  await co.sql(`INSERT INTO metrics (org_id, slug, name, description, unit, grain, rollup, time_zone)
    SELECT $1, 'bulk-' || n, 'Bulk ' || n, '', 'count', 'day', 'sum', 'UTC' FROM generate_series(1, 500) n`, [co.org]);
  await co.sql(`INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by)
    SELECT $1, 'person', p.id, m.id, 1, $2 FROM (SELECT id FROM persons WHERE name LIKE 'Many %' LIMIT 100) p,
      (SELECT id FROM metrics WHERE slug LIKE 'bulk-%' LIMIT 50) m`, [co.org, co.people.priya]);
  for (const [screen, find] of [['people', 'Many 499'], ['metrics', 'Bulk 499'], ['access', 'Dev']] as const) {
    await open(page, screen);
    await expect(button(page, 'Show more').first()).toBeVisible();
    expect(await page.getByRole('row').count(), screen).toBeLessThan(150);
    const box = page.getByRole('searchbox').first();
    const from = Date.now();
    await box.fill(find);
    await expect(page.getByRole('status').filter({ hasText: /^Showing \d+ of \d+\.$|^Nothing matches\.$/ }).first()).toBeVisible();
    if (screen !== 'access') await expect(row(page, find)).toHaveCount(1);
    expect(Date.now() - from, `searching ${screen}`).toBeLessThan(2_000);
    await checkScreen(page);
  }
  await open(page, 'metrics');
  await page.getByRole('searchbox').first().fill('Bulk 499');
  await act(page, 'Edit Bulk 499').click();
  await page.getByLabel('Find a person').fill('Maya');
  await tick(page, 'Owners', 'Maya').check();
  await button(page, 'Save changes').click();
  await said(page, 'Changes to Bulk 499 saved.');
});
