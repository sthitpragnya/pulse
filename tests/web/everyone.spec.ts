// The shell and everyone's screens (Task 14), as a person sees them: found by role and visible name only.
import type { APIRequestContext, Page } from '@playwright/test';
import { hashPassword } from '../../src/access/passwords.ts';
import type { Db } from '../../src/lib/db.ts';
import { createAccount, createOrg, insert } from '../helpers/seed.ts';
import {
  act, checkScreen, type Company, dayName, expect, heading, hold, main, PASSWORD, refuse, SIGNUPS, signInAs, tabTo, test, ZONE,
} from './fixtures.ts';

const alertBox = (page: Page) => page.getByRole('alert');
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const row = (page: Page, name: string | RegExp) => page.getByRole('row').filter({ hasText: name });

let hashed: Promise<string> | undefined; // one slow hash per worker
const givePassword = async (db: Db, accountId: string) => {
  const hash = await (hashed ??= hashPassword(PASSWORD));
  await db.asPlatform((tx) => tx.query('UPDATE accounts SET password_hash = $2 WHERE id = $1', [accountId, hash]));
};
async function fillSignIn(page: Page, email: string, password = PASSWORD) {
  await expect(heading(page, 'Sign in')).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
/** Priya invites someone, in a browser of her own. */
async function invite(request: APIRequestContext, co: Company, email: string) {
  await request.get('/auth/dev', { params: { email: co.email('priya') } });
  expect((await request.post('/api/admin/people', { data: { email } })).status()).toBe(200);
}

test.describe('accounts', () => {
  test('a new admin signs up, confirms, creates an organization and lands on Tools', async ({ page, mailed }) => {
    const email = `founder-${Date.now()}-${test.info().workerIndex}@a.test`;
    await page.goto('/signup');
    await expect(heading(page, 'Create your account')).toBeVisible();
    // Said before anything is typed (R84).
    await expect(page.getByText(/three or more unrelated words/i)).toBeVisible();
    await expect(page.getByText(/at least 12 characters/i)).toBeVisible();
    await page.getByLabel('Your name').fill('Priya');
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password').fill('password1234');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(alertBox(page)).toContainText('That password is too easy to guess. Use three or more unrelated words.');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(heading(page, 'Check your email')).toBeVisible();
    await expect(main(page)).toContainText(email);

    await page.goto(await mailed(email, '/verify'));
    await expect(heading(page, 'Confirm your email')).toBeVisible();
    await page.getByLabel('Password').fill('not the one I chose');
    await page.getByRole('button', { name: 'Confirm email' }).click();
    await expect(alertBox(page)).toContainText(/password/i);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Confirm email' }).click();

    // Confirming signs nobody in, and an account without an organization is sent to make one.
    await fillSignIn(page, email);
    await expect(heading(page, 'Create your organization')).toBeVisible();
    await expect(page.getByLabel('Time zone')).toHaveValue('America/New_York'); // the browser's own
    await page.getByLabel('Organization name').fill('Brindlemoor');
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(page).toHaveURL(/\/admin\/tools$/);
    await expect(page.getByRole('navigation', { name: 'Admin' })).toBeVisible();
  });

  test('an address that may not create an organization is told so', async ({ page, db, signIn }) => {
    const email = `someone-${Date.now()}-${test.info().workerIndex}@a.test`;
    await createAccount(db, email);
    await signIn(email);
    await page.goto('/');
    await expect(heading(page, 'Create your organization')).toBeVisible();
    await page.getByLabel('Organization name').fill('Brindlemoor');
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(alertBox(page)).toContainText(/can.t create an organization yet/i);
    await expect(act(page, 'Sign out')).toBeVisible();
  });

  test('an invited person creates an account and lands on Home', async ({ page, co, request, mailed }) => {
    const email = `new-${co.tag}@a.test`;
    await invite(request, co, email);
    await page.goto(await mailed(email, '/invite'));
    await expect(heading(page, 'Accept your invitation')).toBeVisible();
    await expect(main(page)).toContainText('Brindlemoor');
    await expect(main(page)).toContainText(email);
    await expect(page.getByText(/three or more unrelated words/i)).toBeVisible();
    await page.getByLabel('Your name').fill('Tomas');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create account and join' }).click();
    await expect(heading(page, 'My metrics')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  });

  test('an invited person with an account signs in and joins straight after', async ({ page, co, db, request, mailed }) => {
    const email = `founder-${co.tag}@a.test`;
    await createOrg(db, 'Larkfield Studio', email, 'Lena');
    const [account] = await db.asPlatform((tx) => tx.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [email]));
    await givePassword(db, account!.id);
    await invite(request, co, email);
    await page.goto(await mailed(email, '/invite'));
    await act(page, 'Sign in and join').click();
    await fillSignIn(page, email);
    await expect(heading(page, 'My metrics')).toBeVisible();
    await expect(page.getByText('Brindlemoor').first()).toBeVisible(); // the organization joined, not the first one
    expect(await co.sql('SELECT status FROM persons WHERE email = $1', [email])).toEqual([{ status: 'active' }]);
  });

  test('the invitation survives a Google sign-in, and its token never goes into an address', async ({ page, co, request, mailed }) => {
    const email = `new-${co.tag}@a.test`;
    await invite(request, co, email);
    const link = await mailed(email, '/invite');
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get('token')!;
    const asked: string[] = [];
    page.on('request', (r) => asked.push(r.url().split('#')[0]!));
    await page.goto(link);
    await page.getByRole('link', { name: 'Continue with Google' }).click();
    await page.getByLabel('Google email').fill(email);
    await page.getByRole('button', { name: 'Allow' }).click();
    await expect(heading(page, 'My metrics')).toBeVisible();
    expect(await co.sql('SELECT status FROM persons WHERE email = $1', [email])).toEqual([{ status: 'active' }]);
    expect(asked.filter((url) => url.includes(token))).toEqual([]);
  });

  test('someone already signed in with the invited address joins from the link alone', async ({ page, co, db, signIn, request, mailed }) => {
    const email = `founder-${co.tag}@a.test`;
    await createOrg(db, 'Larkfield Studio', email);
    await invite(request, co, email);
    await signIn(email);
    const sent = page.waitForRequest('**/auth/accept-invite');
    await page.goto(await mailed(email, '/invite'));
    expect(Object.keys((await sent).postDataJSON())).toEqual(['token']);
    await expect(heading(page, 'My metrics')).toBeVisible();
  });

  test('an invitation for someone else, and one that no longer works, say so', async ({ page, co, signIn, request, mailed }) => {
    const email = `new-${co.tag}@a.test`;
    await invite(request, co, email);
    const link = await mailed(email, '/invite');
    await signIn(co.email('maya'));
    await page.goto(link);
    await expect(alertBox(page)).toContainText('different email than the one you are signed in with');
    await expect(main(page)).toContainText(co.email('maya'));
    await act(page, 'Sign out and use another account').click();
    await expect(page.getByRole('button', { name: 'Create account and join' })).toBeVisible();

    await co.sql("UPDATE persons SET invite_expires_at = now() - interval '1 minute' WHERE email = $1", [email]);
    await page.reload();
    await expect(alertBox(page)).toContainText('has expired, was replaced by a newer one, or was already used');
    await expect(act(page, 'Sign in')).toBeVisible();
  });

  test('a forgotten password is replaced, and the old one stops working', async ({ page, co, db, mailed }) => {
    await givePassword(db, co.accounts.maya!);
    await page.goto('/login');
    await page.getByRole('link', { name: 'Forgot your password?' }).click();
    await expect(heading(page, 'Reset your password')).toBeVisible();
    await page.getByLabel('Email').fill(co.email('maya'));
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(heading(page, 'Check your email')).toBeVisible();
    const link = await mailed(co.email('maya'), '/reset');
    await page.goto(link);
    await expect(heading(page, 'Choose a new password')).toBeVisible();
    await expect(page.getByText(/three or more unrelated words/i)).toBeVisible();
    await page.getByLabel('New password').fill('violet tractor umbrella');
    await page.getByRole('button', { name: 'Save new password' }).click();
    await fillSignIn(page, co.email('maya')); // the old one
    await expect(alertBox(page)).toContainText('Email or password is wrong.');
    await fillSignIn(page, co.email('maya'), 'violet tractor umbrella');
    await expect(heading(page, 'My metrics')).toBeVisible();

    await page.goto(link); // used up
    await page.getByLabel('New password').fill('another violet tractor');
    await page.getByRole('button', { name: 'Save new password' }).click();
    await expect(alertBox(page)).toContainText(/expired|already used/i);
  });

  test('an account in two organizations switches between them', async ({ page, co, db, signIn }) => {
    const { org } = await createOrg(db, 'Larkfield Studio', `founder-${co.tag}@a.test`);
    await db.asOrg(org, (tx) =>
      insert(tx, 'persons', { org_id: org, account_id: co.accounts.maya, email: co.email('maya'), name: 'Maya', status: 'active' }),
    );
    await signIn(co.email('maya'));
    await page.request.post('/auth/switch-org', { data: { orgId: co.org } });
    await page.goto('/');
    await expect(main(page)).toContainText('1,184');
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByLabel('Organization')).toHaveValue(co.org);
    await page.getByLabel('Organization').selectOption('Larkfield Studio');
    await page.getByRole('button', { name: 'Switch organization' }).click();
    await expect(page.getByText('Larkfield Studio').first()).toBeVisible();
    // Nothing of the other organization stays behind.
    await nav(page).getByRole('link', { name: 'Explore' }).click();
    await expect(page.getByText(/can.t see any metric yet/i)).toBeVisible();
    await nav(page).getByRole('link', { name: 'Home' }).click();
    await expect(heading(page, 'My metrics')).toBeVisible();
    await expect(page.getByText('Signups')).toHaveCount(0);
  });

  test('Google sign-in: offered only when set up, and its failures are explained', async ({ page }) => {
    await page.goto('/login#error=conflict');
    await expect(alertBox(page)).toContainText(/use your password/i);
    await page.goto('/signup');
    await page.goto('/login#error=unauthenticated');
    await expect(alertBox(page)).toContainText('Google sign-in did not work. Try again, or use your password.');
    await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible();
    await page.route('**/auth/options', (route) => route.fulfill({ json: { google: false } }));
    await page.goto('/signup');
    await expect(page.getByLabel('Work email')).toBeVisible();
    await expect(page.getByText('Continue with Google')).toHaveCount(0);
  });

  const LIMITED: [string, string, string, Record<string, string>, string][] = [
    ['/login', '**/auth/login', 'Sign in', { Email: 'a@a.test', Password: PASSWORD }, 'sign-in'],
    ['/verify#token=x', '**/auth/verify', 'Confirm email', { Password: PASSWORD }, 'confirming'],
    ['/reset#token=x', '**/auth/reset', 'Save new password', { 'New password': PASSWORD }, 'a new password'],
  ];
  for (const [path, url, button, fields, name] of LIMITED) {
    test(`a limit on tries is said in words: ${name}`, async ({ page }) => {
      await refuse(page, url, 429, { error: 'rate_limited' });
      await page.goto(path);
      for (const [label, value] of Object.entries(fields)) await page.getByLabel(label).fill(value);
      await page.getByRole('button', { name: button, exact: true }).click();
      await expect(alertBox(page)).toContainText(/too many tries/i);
      await expect(page.getByRole('button', { name: button, exact: true })).toBeEnabled();
    });
  }

  test('a limit and a busy organization are said in words: accepting an invitation', async ({ page, co, request, mailed }) => {
    const email = `new-${co.tag}@a.test`;
    await invite(request, co, email);
    await page.goto(await mailed(email, '/invite'));
    await page.getByLabel('Your name').fill('Tomas');
    await page.getByLabel('Password').fill(PASSWORD);
    await refuse(page, '**/auth/accept-invite', 429, { error: 'rate_limited' });
    await page.getByRole('button', { name: 'Create account and join' }).click();
    await expect(alertBox(page)).toContainText(/too many tries/i);
    await page.unroute('**/auth/accept-invite');
    await refuse(page, '**/auth/accept-invite', 409, { error: 'conflict', message: 'Another change is still running. Please try again.' });
    await page.getByRole('button', { name: 'Create account and join' }).click();
    await expect(alertBox(page)).toContainText('Another change is still running. Please try again.');
  });
});

test.describe('shell', () => {
  test('the current page is marked, and only an admin sees the admin menu', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/');
    await expect(nav(page).getByRole('link')).toHaveText(['Home', 'Explore', 'Ask', 'Settings']);
    await expect(nav(page).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Admin' })).toHaveCount(0);
    await nav(page).getByRole('link', { name: 'Explore' }).click();
    await expect(nav(page).getByRole('link', { name: 'Explore' })).toHaveAttribute('aria-current', 'page');
    await expect(nav(page).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    await signIn(co.email('priya'));
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Admin' }).getByRole('link')).toHaveText(['People', 'Tools', 'Metrics', 'Access', 'Audit']);
  });

  test('on a phone the menu opens with a button', async ({ page, co, signIn }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await signIn(co.email('maya'));
    await page.goto('/');
    const menu = page.getByRole('button', { name: 'Menu' });
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('link', { name: 'Explore', exact: true })).toBeHidden();
    await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await nav(page).getByRole('link', { name: 'Explore' }).click();
    await expect(heading(page, 'Explore')).toBeVisible();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
  });

  test('signing out leaves nothing to go back to', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/');
    await expect(main(page)).toContainText('1,184');
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    await act(page, 'Sign out').click();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await page.goBack();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await expect(page.getByText('1,184')).toHaveCount(0);
  });

  test('a session that ends in the middle leads to sign-in, with nothing left on the page', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('ctr'));
    await expect(main(page)).toContainText('3.12%');
    await expect(page.getByText('Show the numbers')).toBeVisible(); // the chart is in, so no answer is on its way
    await co.endSessions();
    await act(page, 'Unfollow').click();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText('3.12%')).toHaveCount(0);
  });

  test('a page or metric that is not there, hidden or not, looks the same', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    const said: string[] = [];
    for (const path of [co.page('mrr'), `/metrics/${co.org}`, '/metrics/not-an-id', '/nowhere']) {
      await page.goto(path);
      await expect(heading(page, 'Not available')).toBeVisible();
      await expect(act(page, 'Go to Explore')).toBeVisible();
      said.push(await main(page).innerText());
    }
    expect(new Set(said.slice(0, 3)).size).toBe(1);
  });

  test('text from the server is shown as text, never as HTML', async ({ page, co, signIn }) => {
    const bad = '<img src=x onerror="window.pwned=1">';
    await co.sql('UPDATE metrics SET name = $2, description = $3 WHERE id = $1', [co.metrics.signups, `${bad}Signups`, `${bad}About`]);
    await co.sql('UPDATE persons SET name = $2 WHERE id = $1', [co.people.dev, `${bad}Dev`]);
    await co.sql('UPDATE groups SET name = $2 WHERE id = $1', [co.groups.Product, `${bad}Product`]);
    await co.sql('UPDATE labels SET name = $2 WHERE id = $1', [co.labels.company, `${bad}company`]);
    await signIn(co.email('maya'));
    for (const [path, texts] of [
      ['/', [`${bad}Signups`]],
      ['/explore', [`${bad}Signups`, `${bad}About`, `${bad}company`]],
      [co.page('signups'), [`${bad}Signups`, `${bad}About`, `${bad}Dev`]],
      ['/settings', [`${bad}Signups`, `${bad}Product`]],
    ] as const) {
      await page.goto(path);
      for (const text of texts) await expect(main(page)).toContainText(text);
      await expect(main(page).locator('img')).toHaveCount(0);
    }
    await page.route('**/api/ask', (route) => route.fulfill({ json: { kind: 'refused', text: `${bad}No` } }));
    await page.goto('/ask');
    await page.getByLabel('Your question').fill(`${bad}?`);
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(main(page)).toContainText(`${bad}No`);
    await expect(main(page)).toContainText(`${bad}?`);
    expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
  });
});

test.describe('home', () => {
  test('firing alerts stand above the metrics a person owns or follows', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/');
    const firing = page.getByRole('region', { name: 'Firing alerts' });
    // The condition it fired on, not the rule as it is now (R90).
    await expect(firing).toContainText(/Signups.*1,184.*below 1,200/s);
    await expect(firing).not.toContainText('1,190');
    await expect(firing).toContainText(/Support tickets opened.*(not|no) updated? for 6 hours/s);
    await expect(firing.getByRole('link', { name: 'Open Signups' })).toBeVisible();
    const list = page.getByRole('heading', { name: 'Owned and followed' });
    expect((await firing.boundingBox())!.y).toBeLessThan((await list.boundingBox())!.y);

    const signups = row(page, 'Signups');
    await expect(signups).toContainText('You own this');
    await expect(signups).toContainText(/1,184\s*yesterday/i);
    await expect(signups).toContainText(/15\.(5|49)% lower/); // deltaPct is a percent already
    await expect(signups).toContainText('Firing');
    await expect(row(page, 'Click-through')).toContainText(/3\.12%/);
    await expect(row(page, 'Click-through')).toContainText('Following');
    await expect(row(page, 'Click-through')).toContainText('On track');
    await expect(row(page, 'Site response time')).toContainText(/212 ms\s*last 24h/i);
    await expect(row(page, 'Daily active users')).toContainText(/18,920\s*yesterday, early figure/i);
    await expect(row(page, 'Support tickets opened')).toContainText('Not updating');
    // Neither followed nor owned, and not visible at all.
    await expect(page.getByText('Activation rate')).toHaveCount(0);
    await expect(page.getByText('MRR')).toHaveCount(0);
    await expect(page.getByText(/next digest .*9:00/i)).toBeVisible();

    await page.getByRole('link', { name: 'Open Signups' }).click();
    await expect(heading(page, 'Signups')).toBeVisible();
  });

  test('a paused metric says so', async ({ page, co, signIn }) => {
    await co.sql("UPDATE metric_sources SET paused_reason = 'Paused: connection removed' WHERE metric_id = $1", [co.metrics.ctr]);
    await signIn(co.email('maya'));
    await page.goto('/');
    await expect(row(page, 'Click-through')).toContainText('Paused');
    await expect(row(page, 'Click-through')).not.toContainText('On track');
  });

  test('with nothing followed it leads to Explore', async ({ page, co, signIn }) => {
    await signIn(co.email('jun'));
    await page.goto('/');
    await expect(heading(page, 'My metrics')).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Firing alerts' })).toHaveCount(0);
    await main(page).getByRole('link', { name: /explore/i }).click();
    await expect(heading(page, 'Explore')).toBeVisible();
  });
});

test.describe('explore', () => {
  test('searches by name and by synonym, and filters by label', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/explore');
    await expect(row(page, 'Signups')).toContainText('Accounts created in the product, counted once each.');
    await expect(row(page, 'Signups')).toContainText('company-wide');
    for (const [name, level] of [['Signups', 'Own'], ['Click-through', 'Alert'], ['Site response time', 'See']] as const) {
      await expect(row(page, name)).toContainText(level);
    }
    await expect(page.getByText('MRR')).toHaveCount(0);
    await expect(page.getByText('Checkout p95 latency')).toHaveCount(0);

    const search = page.getByRole('searchbox', { name: 'Search by name' });
    await search.fill('registrations'); // a synonym of Signups, and in no name
    await expect(row(page, 'Click-through')).toHaveCount(0);
    await expect(row(page, 'Signups')).toBeVisible();
    await search.fill('CLICK');
    await expect(row(page, 'Signups')).toHaveCount(0);
    await expect(row(page, 'Click-through')).toBeVisible();

    await search.fill('revenue');
    await expect(page.getByText(/No metric matches .revenue./)).toBeVisible();
    await expect(page.getByText('A metric you have no access to is not listed.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(search).toHaveValue('');
    await expect(row(page, 'Signups')).toBeVisible();

    const label = page.getByLabel('Label');
    await expect(label.getByRole('option')).toHaveText(['All labels', 'company-wide', 'team:product']);
    await label.selectOption('team:product');
    await expect(row(page, 'Signups')).toHaveCount(0);
    await expect(row(page, 'Activation rate')).toBeVisible();
    await label.selectOption('All labels');
    await expect(row(page, 'Signups')).toBeVisible();
  });

  test('a slow answer to an earlier search does not replace a later one', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/explore');
    await expect(row(page, 'Signups')).toBeVisible();
    const release = await hold(page, /\/api\/metrics\?.*q=supp/);
    const asked = page.waitForRequest(/\/api\/metrics\?.*q=supp/);
    await page.getByRole('searchbox').fill('supp');
    await asked;
    await page.getByRole('searchbox').fill('signups');
    await expect(row(page, 'Click-through')).toHaveCount(0);
    await expect(row(page, 'Signups')).toBeVisible();
    release();
    await page.waitForTimeout(300); // time for the late answer to do harm
    await expect(row(page, 'Signups')).toBeVisible();
    await expect(row(page, 'Support tickets opened')).toHaveCount(0);
  });

  test('Follow survives a reload, and an owned metric has no Follow button', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/explore');
    await page.getByRole('button', { name: 'Follow Activation rate', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unfollow Activation rate' })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: 'Unfollow Activation rate' }).click();
    await expect(page.getByRole('button', { name: 'Follow Activation rate', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Follow Activation rate', exact: true })).toBeVisible();
    await expect(row(page, 'Signups')).toContainText('In your digest because you own it');
    await expect(row(page, 'Signups').getByRole('button')).toHaveCount(0);
  });

  test('a follow that is refused says why and changes nothing', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await refuse(page, /\/follow$/, 409, { error: 'conflict', message: 'Another change is still running. Please try again.' });
    await page.goto('/explore');
    await page.getByRole('button', { name: 'Follow Activation rate', exact: true }).click();
    await expect(alertBox(page)).toContainText('Another change is still running. Please try again.');
    await expect(page.getByRole('button', { name: 'Follow Activation rate', exact: true })).toBeEnabled();
  });

  test('access taken away: the metric is gone from every list at the next look', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/');
    await expect(main(page)).toContainText('3.12%');
    await co.revoke('product');
    await nav(page).getByRole('link', { name: 'Explore' }).click();
    await expect(row(page, 'Signups')).toBeVisible();
    await expect(page.getByText('Click-through')).toHaveCount(0);
    await nav(page).getByRole('link', { name: 'Home' }).click();
    await expect(main(page)).toContainText('1,184');
    await expect(page.getByText('3.12%')).toHaveCount(0);
  });

  test('without any access it says whom to ask', async ({ page, co, signIn }) => {
    await co.revoke('everyone');
    await signIn(co.email('jun'));
    await page.goto('/explore');
    await expect(page.getByText(/can.t see any metric yet/i)).toBeVisible();
    await expect(page.getByText(/ask an admin to give you access/i)).toBeVisible();
    await expect(page.getByRole('searchbox')).toHaveCount(0);
  });
});

test.describe('metric page', () => {
  test('shows an owner the definition, people, source, rules and past alerts', async ({ page, co, signIn }) => {
    await co.sql("UPDATE metrics SET source_url = 'https://analytics.test/signups' WHERE id = $1", [co.metrics.signups]);
    await signIn(co.email('maya'));
    await page.goto('/explore');
    await page.getByRole('link', { name: 'Signups', exact: true }).click();
    await expect(heading(page, 'Signups')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${co.page('signups')}$`));
    const body = main(page);
    await expect(body).toContainText('Accounts created in the product, counted once each.');
    await expect(body).toContainText('1,184');
    await expect(body).toContainText(/Owners:\s*Maya/);
    await expect(body).toContainText(/Followers:\s*Dev/);
    await expect(body.locator('a[href="https://analytics.test/signups"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Rules' })).toBeVisible();
    await expect(body).toContainText(/Below 1,190/);
    await expect(body).toContainText(/No update for 6 hours/);
    await expect(body).toContainText('Goes to owners.');
    // The alerts keep their own numbers: the one firing and the one long over (R90).
    await expect(body).toContainText(/1,184.*below 1,200/s);
    await expect(body).toContainText(/1,149.*below 1,150/s);
    await expect(act(page, /^(Follow|Unfollow)$/)).toHaveCount(0);
  });

  test('the chart reads out the day under the pointer, in the metric\'s own days', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('signups'));
    const chart = page.getByRole('img', { name: /Signups per day/ });
    await expect(chart).toBeVisible();
    const shown = (index: number) => page.getByText(SIGNUPS[index]!.toLocaleString('en-US')).filter({ visible: true });
    const pointAt = async (share: number) => {
      const box = (await chart.boundingBox())!;
      await page.mouse.move(box.x + box.width * share, box.y + box.height / 2);
    };
    // 14 days: the first is index 16. Either of the two days at the edge will do.
    await expect(shown(16)).toHaveCount(0);
    await pointAt(0.045);
    await expect(shown(16).or(shown(17)).first()).toBeVisible();
    await page.getByRole('button', { name: '30 days' }).click();
    await expect(page.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '14 days' })).toHaveAttribute('aria-pressed', 'false');
    await pointAt(0.045);
    await expect(shown(0).or(shown(1)).first()).toBeVisible();

    // The same numbers without a pointer. The browser is in New York, the days are Kolkata's.
    await page.getByText('Show the numbers').click();
    await expect(row(page, dayName(1))).toContainText('1,184');
    await expect(row(page, dayName(2))).toContainText('1,401');
  });

  test('See: no alerts of one\'s own, no followers, nothing to edit', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('response'));
    await expect(main(page)).toContainText('212 ms');
    await expect(act(page, 'Unfollow')).toBeVisible();
    await expect(page.getByText('Followers:')).toHaveCount(0);
    for (const name of ['Add my alert', 'Add a rule', /^Edit/]) await expect(act(page, name)).toHaveCount(0);
  });

  test('Alert: adds a personal alert, which survives a reload and can be removed', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('tickets'));
    await expect(act(page, 'Add a rule')).toHaveCount(0); // the owners' rules are not hers
    await expect(act(page, /^Edit.*No update for 6 hours/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Add my alert' }).click();
    await page.getByLabel(/^Tell me when/).selectOption('above');
    await page.getByRole('textbox', { name: 'Support tickets opened' }).fill('150');
    await page.getByRole('button', { name: 'Save my alert' }).click();
    const mine = main(page).getByText(/Above 150/);
    await expect(mine).toBeVisible();
    await expect(main(page)).toContainText('Goes to you only.');
    await page.reload();
    await expect(mine).toBeVisible();
    expect(await co.sql('SELECT op, threshold, for_minutes FROM rules WHERE person_id = $1', [co.people.maya])).toEqual([{ op: '>', threshold: 150, for_minutes: 0 }]);
    await page.getByRole('button', { name: /^Remove.*Above 150/ }).click();
    await expect(mine).toHaveCount(0);
  });

  test('a percentage is typed as it is read', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('ctr'));
    await page.getByRole('button', { name: 'Add my alert' }).click();
    await page.getByLabel(/^Tell me when/).selectOption('below');
    await page.getByRole('textbox', { name: 'Click-through' }).fill('2.5');
    await page.getByRole('button', { name: 'Save my alert' }).click();
    await expect(main(page)).toContainText('Below 2.5%');
    expect(await co.sql('SELECT threshold FROM rules WHERE person_id = $1', [co.people.maya])).toEqual([{ threshold: 0.025 }]);
  });

  test('an alert that is refused says why and keeps what was typed', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('tickets'));
    await refuse(page, /\/rules$/, 409, { error: 'conflict', message: 'Another change is still running. Please try again.' }, 'POST');
    await page.getByRole('button', { name: 'Add my alert' }).click();
    const number = page.getByRole('textbox', { name: 'Support tickets opened' });
    await number.fill('150');
    await page.getByRole('button', { name: 'Save my alert' }).click();
    await expect(alertBox(page)).toContainText('Another change is still running. Please try again.');
    await expect(number).toHaveValue('150');
  });

  test('Own: changes, adds and removes the rules that go to owners', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('signups'));
    await page.getByRole('button', { name: /^Edit.*Below 1,190/ }).click();
    await expect(page.getByLabel('Number')).toHaveValue('1190');
    await page.getByLabel('Number').fill('1250');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await expect(main(page)).toContainText('Below 1,250');
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await page.getByLabel('When it').selectOption('goes above');
    await page.getByLabel('Number').fill('2000');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await expect(main(page)).toContainText('Above 2,000');
    await page.getByRole('button', { name: /^Remove.*No update for 6 hours/ }).click();
    await expect(page.getByRole('button', { name: /^Remove.*No update for 6 hours/ })).toHaveCount(0);
    await page.reload();
    await expect(main(page)).toContainText('Below 1,250');
    expect(await co.sql('SELECT op, threshold FROM rules WHERE metric_id = $1 AND person_id IS NULL ORDER BY threshold', [co.metrics.signups])).toEqual([
      { op: '<', threshold: 1250 },
      { op: '>', threshold: 2000 },
    ]);
  });

  test('a paused source, a silent one, one without data and an early figure are stated', async ({ page, co, signIn }) => {
    await co.sql("UPDATE metric_sources SET paused_reason = 'Paused: connection removed' WHERE metric_id = $1", [co.metrics.ctr]);
    await signIn(co.email('maya'));
    await page.goto(co.page('ctr'));
    await expect(main(page)).toContainText('Paused: connection removed');
    await expect(main(page)).not.toContainText(/Paused:\s*Paused/);
    await page.goto(co.page('tickets'));
    await expect(main(page)).toContainText(/not updat/i);
    await expect(main(page)).toContainText(/for 6 hours/);
    await page.goto(co.page('activation'));
    await expect(main(page)).toContainText(/no data yet/i);
    await page.goto(co.page('dau'));
    await expect(main(page)).toContainText(/early figure/i);
  });

  test('access taken away while the page is open: the metric is gone, with no value left', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('ctr'));
    await expect(main(page)).toContainText('3.12%');
    await expect(page.getByText('Show the numbers')).toBeVisible(); // the chart is in, so no answer is on its way
    await co.revoke('product');
    await act(page, 'Unfollow').click();
    await expect(heading(page, 'Not available')).toBeVisible();
    await expect(page.getByText('3.12%')).toHaveCount(0);
    await expect(page.getByText('Click-through')).toHaveCount(0);
  });

  test('a level that was lowered while the page is open is explained', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('signups'));
    await page.getByRole('button', { name: /^Edit.*Below 1,190/ }).click();
    await co.revoke('mayaSignups'); // everyone still has See
    await page.getByLabel('Number').fill('1250');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await expect(alertBox(page)).toContainText(/access/i);
  });
});

test.describe('ask', () => {
  const ask = async (page: Page, question: string) => {
    await page.getByLabel('Your question').fill(question);
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
  };

  test('answers with the number and a chart', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/ask');
    await expect(page.getByText('Ask about any metric you can see. Admins can see what you ask.')).toBeVisible();
    await expect(page.getByLabel('Your question')).toHaveAttribute('maxlength', '500');
    await ask(page, 'how was Signups against the week before');
    await expect(main(page)).toContainText('how was Signups against the week before');
    await expect(main(page)).toContainText(/Signups in the last week: \d,\d{3}/);
    await expect(main(page)).toContainText('Uses Signups');
    await expect(main(page)).toContainText(`Signups, last week (${ZONE})`); // the chart's title
    await page.getByText('Show the numbers').click();
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(8); // a heading and seven days
    // A second question joins the first, and an exact command needs no model.
    await ask(page, 'signups yesterday');
    await expect(main(page)).toContainText('Signups, yesterday: 1,184');
    await expect(main(page)).toContainText('how was Signups against the week before');
  });

  test('asks back with buttons, and answers for the one chosen', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/ask');
    await ask(page, 'how about active?');
    await expect(page.getByText('Which one do you mean?')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Activation rate' })).toBeVisible();
    const sent = page.waitForRequest('**/api/ask');
    await page.getByRole('button', { name: 'Daily active users' }).click();
    expect((await sent).postDataJSON()).toEqual({ question: 'how about active?', metricId: co.metrics.dau });
    await expect(main(page)).toContainText(/Daily active users in the last week/);
  });

  test('a refusal is plain text, and a hidden metric is not given away', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/ask');
    await ask(page, 'write me a poem');
    await expect(page.getByText('I can only answer questions about your metrics.')).toBeVisible();
    await ask(page, 'what is MRR?');
    await expect(page.getByText(/could not find a metric for that/i)).toBeVisible();
    await expect(page.getByText('48,250')).toHaveCount(0);
    await expect(alertBox(page)).toHaveCount(0);
    await co.sql('UPDATE app_settings SET ai_enabled = false');
    await ask(page, 'how are signups doing?');
    await expect(page.getByText('AI is off. Try: signups last week')).toBeVisible();
    await page.reload();
    // What the page suggests works without AI: the buttons, and the example in the box.
    await page.getByRole('button', { name: /vs previous$/ }).click();
    await expect(main(page)).toContainText(/previous last month/);
    const box = page.getByLabel('Your question');
    await ask(page, (await box.getAttribute('placeholder'))!);
    await expect(main(page)).toContainText('Signups, last week:');
    await expect(page.getByText('AI is off')).toHaveCount(0);
  });

  test('starts with questions to try, waits visibly, and explains a failure', async ({ page, co, signIn }) => {
    await signIn(co.email('jun'));
    await page.goto('/ask');
    await expect(page.getByText('Try one of these')).toBeVisible();
    await expect(main(page)).not.toContainText(/MRR|Click-through/); // Jun cannot see them
    const release = await hold(page, '**/api/ask');
    await ask(page, 'signups yesterday');
    await expect(page.getByRole('status').filter({ hasText: 'Looking that up' })).toBeVisible();
    release();
    await expect(main(page)).toContainText('Signups, yesterday: 1,184');
    await expect(page.getByText(/Looking that up/)).toHaveCount(0);
    await page.unroute('**/api/ask');
    await refuse(page, '**/api/ask', 500, { error: 'internal' });
    await ask(page, 'signups last-week');
    await expect(alertBox(page)).toContainText('Something went wrong. Please try again.');
  });
});

test.describe('settings', () => {
  test('saves the digest time and the time zone', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/settings');
    await expect(page.getByLabel('Send it at')).toHaveValue('09:00');
    await expect(page.getByLabel('Time zone')).toHaveValue(ZONE); // though Chromium calls it Asia/Calcutta
    await page.getByLabel('Send it at').fill('07:30');
    await page.getByRole('button', { name: 'Save digest settings' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('Send it at')).toHaveValue('07:30');
    await expect(page.getByLabel('Time zone')).toHaveValue(ZONE);
    await page.getByLabel('Time zone').selectOption('Europe/Berlin');
    await page.getByRole('button', { name: 'Save digest settings' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('Time zone')).toHaveValue('Europe/Berlin');

    await refuse(page, '**/api/me/settings', 409, { error: 'conflict', message: 'Another change is still running. Please try again.' });
    await page.getByLabel('Send it at').fill('08:00');
    await page.getByRole('button', { name: 'Save digest settings' }).click();
    await expect(alertBox(page)).toContainText('Another change is still running. Please try again.');
    await expect(page.getByLabel('Send it at')).toHaveValue('08:00');
  });

  test('says whether Slack is linked, and what one can see and why', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto('/settings');
    await expect(page.getByText(/^Linked\./)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'What can I see?' })).toBeVisible();
    await expect(row(page, 'Signups')).toContainText('Own');
    // The server's own sentences, as they are (R80).
    const access = (await (await page.request.get('/api/me/access')).json()) as { metrics: { name: string; reasons: { via: string }[] }[] };
    expect(access.metrics).toHaveLength(6);
    for (const { name, reasons } of access.metrics) for (const { via } of reasons) await expect(row(page, name)).toContainText(via);
    await expect(row(page, 'Click-through')).toContainText('via Product group, label team:product');

    await signIn(co.email('jun'));
    await page.reload();
    await expect(page.getByText('Not linked')).toBeVisible();
    await expect(main(page)).toContainText(/finds you by email/i);
    await expect(main(page)).toContainText(co.email('jun'));
    await co.revoke('everyone');
    await page.reload();
    await expect(page.getByText(/can.t see any metric yet/i)).toBeVisible();
  });
});

test.describe('every screen', () => {
  type Screen = { path: string | ((co: Company) => string); title: string; ready: string | RegExp; as?: string };
  const SCREENS: Record<string, Screen> = {
    'sign in': { path: '/login', title: 'Sign in', ready: 'Forgot your password?' },
    'sign up': { path: '/signup', title: 'Create your account', ready: 'Already have an account?' },
    'forgot password': { path: '/forgot', title: 'Reset your password', ready: 'Send reset link' },
    'new password': { path: '/reset#token=x', title: 'Choose a new password', ready: 'Save new password' },
    'confirm email': { path: '/verify#token=x', title: 'Confirm your email', ready: 'Did not sign up?' },
    'dead invitation': { path: '/invite#token=x', title: 'Accept your invitation', ready: 'already used' },
    'new organization': { path: '/orgs/new', title: 'Create your organization', ready: 'You become its first admin.', as: 'maya' },
    home: { path: '/', title: 'My metrics', ready: '1,184', as: 'maya' },
    explore: { path: '/explore', title: 'Explore', ready: 'Accounts created', as: 'maya' },
    metric: { path: (co) => co.page('signups'), title: 'Signups', ready: 'Goes to owners.', as: 'maya' },
    ask: { path: '/ask', title: 'Ask', ready: 'Try one of these', as: 'maya' },
    settings: { path: '/settings', title: 'Settings', ready: 'via everyone', as: 'maya' },
  };
  for (const [name, { path, title, ready, as }] of Object.entries(SCREENS)) {
    test(`fits a phone and names its controls: ${name}`, async ({ page, co }) => {
      if (as) {
        // A name without a place to break it.
        await co.sql('UPDATE metrics SET name = $2 WHERE id = $1', [co.metrics.ctr, 'CheckoutConversionRateOfReturningCustomersInEurope']);
        await signInAs(page.context(), co.email(as));
      }
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto(typeof path === 'string' ? path : path(co));
      await expect(heading(page, title)).toBeVisible();
      await expect(main(page)).toContainText(ready);
      await checkScreen(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await checkScreen(page);
    });
  }

  const LOADED: Record<string, { path: (co: Company) => string; url: RegExp; ready: string }> = {
    home: { path: () => '/', url: /\/api\/home$/, ready: '1,184' },
    explore: { path: () => '/explore', url: /\/api\/metrics(\?.*)?$/, ready: 'Accounts created' },
    metric: { path: (co) => co.page('signups'), url: /\/api\/metrics\/[^/]+$/, ready: 'Goes to owners.' },
    'metric chart': { path: (co) => co.page('signups'), url: /\/series(\?.*)?$/, ready: 'Show the numbers' },
    settings: { path: () => '/settings', url: /\/api\/me\/access$/, ready: 'via everyone' },
    'who is signed in': { path: () => '/', url: /\/api\/me$/, ready: '1,184' },
  };
  for (const [name, { path, url, ready }] of Object.entries(LOADED)) {
    test(`says that it is loading, and that it failed: ${name}`, async ({ page, co, signIn }) => {
      await signIn(co.email('maya'));
      const release = await hold(page, url);
      await page.goto(path(co));
      await expect(page.getByRole('status').filter({ hasText: /loading/i }).first()).toBeVisible();
      await expect(main(page).getByText(ready)).toHaveCount(0);
      release();
      await expect(main(page)).toContainText(ready);
      await page.unroute(url);

      // A server error, a lost connection, and an answer that is not what the contract says.
      for (const fail of ['error', 'offline', 'shape'] as const) {
        await page.route(url, (route) =>
          fail === 'error' ? route.fulfill({ status: 500, json: { error: 'internal' } })
          : fail === 'offline' ? route.abort()
          : route.fulfill({ json: { surprise: true } }),
        );
        await page.reload();
        await expect(alertBox(page), fail).toContainText(/did not load/i);
        await page.unroute(url);
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(main(page), `${fail}, tried again`).toContainText(ready);
        await expect(alertBox(page)).toHaveCount(0);
      }
    });
  }

  test('works by keyboard alone, from sign-in to an alert of one\'s own', async ({ page, co, db }) => {
    await givePassword(db, co.accounts.maya!);
    await page.goto('/login');
    await tabTo(page, page.getByLabel('Email'));
    await page.keyboard.type(co.email('maya'));
    await tabTo(page, page.getByLabel('Password'));
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press('Enter');
    await expect(heading(page, 'My metrics')).toBeVisible();
    await tabTo(page, nav(page).getByRole('link', { name: 'Explore' }));
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Explore')).toBeFocused(); // a new page starts at its heading
    await tabTo(page, page.getByRole('searchbox'));
    await page.keyboard.type('activated');
    await expect(row(page, 'Signups')).toHaveCount(0);
    await tabTo(page, page.getByRole('button', { name: 'Follow Activation rate', exact: true }));
    await page.keyboard.press('Space');
    await expect(page.getByRole('button', { name: 'Unfollow Activation rate' })).toBeFocused();
    await tabTo(page, page.getByRole('link', { name: 'Activation rate', exact: true }));
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByRole('button', { name: 'Add my alert' }));
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByRole('textbox', { name: 'Activation rate' }));
    await page.keyboard.type('40');
    await tabTo(page, page.getByRole('button', { name: 'Save my alert' }));
    await page.keyboard.press('Enter');
    await expect(main(page)).toContainText('Goes to you only.');
    await tabTo(page, page.getByText('Show the numbers'));
  });
});
