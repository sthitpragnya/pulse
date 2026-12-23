// What an owner may change on the metric page (PRD 3 and 8), and what must not outlive a session or an access.
import type { Page } from '@playwright/test';
import { act, checkScreen, type Company, expect, heading, main, refuse, test } from './fixtures.ts';

const owner = (page: Page, name: string) => page.getByRole('group', { name: 'Owners' }).getByRole('checkbox', { name });
const save = (page: Page) => page.getByRole('button', { name: 'Save changes' });
const owners = async (co: Company) =>
  (await co.sql('SELECT p.name FROM app.metric_owners($1) o JOIN persons p ON p.id = o ORDER BY 1', [co.metrics.signups])).map((r) => r.name);
async function edit(page: Page, co: Company) {
  await page.goto(co.page('signups'));
  await page.getByRole('button', { name: 'Edit metric' }).click();
  await expect(owner(page, 'Maya')).toBeChecked();
}

test.describe('an owner edits the metric', () => {
  test.beforeEach(({ co, signIn }) => signIn(co.email('maya')));

  test('description, other names and a second owner', async ({ page, co }) => {
    await edit(page, co);
    await expect(page.getByLabel('Other names people use')).toHaveValue('registrations');
    await page.getByLabel('What it means').fill('Accounts created, once each.');
    await page.getByLabel('Other names people use').fill('registrations, new accounts ,');
    await owner(page, 'Dev').check();
    await checkScreen(page);
    await save(page).click();
    await expect(page.getByRole('status').filter({ hasText: 'Changes saved.' })).toBeVisible();
    await expect(main(page)).toContainText('Accounts created, once each.');
    await expect(main(page)).toContainText(/Owners:\s*Dev, Maya/);
    await expect(save(page)).toHaveCount(0);
    expect(await co.sql('SELECT description, synonyms FROM metrics WHERE id = $1', [co.metrics.signups])).toEqual([
      { description: 'Accounts created, once each.', synonyms: ['registrations', 'new accounts'] },
    ]);
    expect(await owners(co)).toEqual(['Dev', 'Maya']);
  });

  test('the last owner stays, in the form and by the server', async ({ page, co }) => {
    await edit(page, co);
    await owner(page, 'Maya').uncheck();
    await save(page).click();
    await expect(page.getByRole('alert')).toContainText('at least one owner');
    await owner(page, 'Dev').check();
    await refuse(page, /\/owners\/[^/]+$/, 409, { error: 'conflict', message: 'A metric needs at least one owner' }, 'DELETE');
    await save(page).click();
    await page.getByRole('button', { name: 'Stop owning it and save' }).click();
    await expect(page.getByRole('alert')).toContainText('at least one owner');
    await expect(owner(page, 'Dev')).toBeChecked(); // kept, to try again
  });

  test('giving up one\'s own ownership asks first', async ({ page, co }) => {
    await edit(page, co);
    await owner(page, 'Maya').uncheck();
    await owner(page, 'Dev').check();
    await save(page).click();
    const asked = page.getByRole('dialog', { name: 'Stop owning Signups?' });
    await expect(asked.getByRole('button', { name: 'Keep owning it' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(asked).toHaveCount(0);
    expect(await owners(co)).toEqual(['Maya']);
    await save(page).click();
    await asked.getByRole('button', { name: 'Stop owning it and save' }).click();
    // Everyone may see Signups, so the page stays, without what only owners have.
    await expect(act(page, /^Follow$/)).toBeVisible();
    await expect(act(page, 'Edit metric')).toHaveCount(0);
    await expect(page.getByText('Followers:')).toHaveCount(0);
    expect(await owners(co)).toEqual(['Dev']);
  });

  test('giving it up can end one\'s access altogether', async ({ page, co }) => {
    await co.revoke('everyone');
    await edit(page, co);
    await owner(page, 'Maya').uncheck();
    await owner(page, 'Dev').check();
    await save(page).click();
    await page.getByRole('button', { name: 'Stop owning it and save' }).click();
    await expect(heading(page, 'Not available')).toBeVisible();
    await expect(page.getByText('1,184')).toHaveCount(0);
  });

  test('says who stays an owner through a group', async ({ page, co }) => {
    await co.sql(
      `INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by) VALUES (app.current_org(), 'group', $1, $2, 3, $3)`,
      [co.groups.Engineering, co.metrics.signups, co.people.priya],
    );
    await edit(page, co);
    await owner(page, 'Dev').uncheck();
    await save(page).click();
    await expect(page.getByRole('status').filter({ hasText: /Still an owner through a group or label.*Dev/ })).toBeVisible();
  });

  test('an ownership that ended meanwhile is explained, and the form is gone', async ({ page, co }) => {
    await edit(page, co);
    await co.revoke('mayaSignups');
    await page.getByLabel('What it means').fill('Mine still?');
    await save(page).click();
    await expect(page.getByRole('alert')).toContainText(/access has changed/i);
    await expect(save(page)).toHaveCount(0);
    expect(await co.sql('SELECT description FROM metrics WHERE id = $1', [co.metrics.signups])).not.toEqual([{ description: 'Mine still?' }]);
  });
});

test('below Own there is nothing to edit', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto(co.page('ctr'));
  await expect(act(page, 'Unfollow')).toBeVisible();
  await expect(act(page, 'Edit metric')).toHaveCount(0);
});

test('signing out in one tab empties the others, and signing in leads back', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto(co.page('ctr'));
  await expect(main(page)).toContainText('3.12%');
  const other = await page.context().newPage();
  await other.goto('/settings');
  await act(other, 'Sign out').click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expect(page.getByText('3.12%')).toHaveCount(0);
  await page.route('**/auth/login', async (route) => {
    await signIn(co.email('maya')); // instead of a slow password hash
    await route.fulfill({ json: {} });
  });
  await page.getByLabel('Email').fill(co.email('maya'));
  await page.getByLabel('Password').fill('anything');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(heading(page, 'Click-through')).toBeVisible();
});

test('an alert of one\'s own shows on Home with its unit, though the metric is not followed', async ({ page, co, signIn }) => {
  await co.sql('DELETE FROM subscriptions WHERE person_id = $1 AND metric_id = $2', [co.people.maya, co.metrics.ctr]);
  await co.sql(
    `WITH r AS (INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold)
       VALUES (app.current_org(), $1, $2, 'threshold', '<', 0.04) RETURNING id)
     INSERT INTO alerts (org_id, rule_id, state, value, op, threshold) SELECT app.current_org(), id, 'firing', 0.0312, '<', 0.04 FROM r`,
    [co.metrics.ctr, co.people.maya],
  );
  await signIn(co.email('maya'));
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Firing alerts' })).toContainText('Click-through is 3.12%, below 4%');
});

test('an earlier answer in Ask goes when its metric can no longer be seen', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto('/ask');
  const ask = async (question: string) => {
    await page.getByLabel('Your question').fill(question);
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
  };
  await ask('Click-through yesterday');
  await expect(main(page)).toContainText('3.12%');
  await co.revoke('product');
  await ask('signups yesterday');
  await expect(main(page)).toContainText('1,184');
  await expect(main(page)).not.toContainText('3.12%');
});
