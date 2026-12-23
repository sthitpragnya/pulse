// What an owner may change on the metric page (PRD 3 and 8), and what must not outlive a session or an access.
import type { Page } from '@playwright/test';
import type { Db } from '../../src/lib/db.ts';
import { act, checkScreen, type Company, expect, heading, main, refuse, tabTo, test } from './fixtures.ts';

const owner = (page: Page, name: string) => page.getByRole('group', { name: 'Owners' }).getByRole('checkbox', { name });
const save = (page: Page) => page.getByRole('button', { name: 'Save changes' });
const owners = async (co: Company) =>
  (await co.sql('SELECT p.name FROM app.metric_owners($1) o JOIN persons p ON p.id = o ORDER BY 1', [co.metrics.signups])).map((r) => r.name);
/** This many more people, called Person 1 and so on. */
async function crowd(db: Db, co: Company, size: number) {
  const accounts = await db.asPlatform((tx) =>
    tx.query<{ id: string }>(`INSERT INTO accounts (email, name) SELECT $1 || n, 'x' FROM generate_series(1, $2::int) n RETURNING id`, [`${co.tag}-`, size]),
  );
  await co.sql(
    `INSERT INTO persons (org_id, account_id, email, name, status)
     SELECT app.current_org(), id, 'p' || n || '@crowd.test', 'Person ' || n, 'active' FROM unnest($1::uuid[]) WITH ORDINALITY a(id, n)`,
    [accounts.map((a) => a.id)],
  );
}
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

  test('only what was changed is sent, so another owner\'s words stay', async ({ page, co }) => {
    await edit(page, co);
    await co.sql("UPDATE metrics SET description = 'Newer words', synonyms = '{joiners}' WHERE id = $1", [co.metrics.signups]);
    await owner(page, 'Dev').check();
    await save(page).click();
    await expect(main(page)).toContainText('Newer words');
    expect(await co.sql('SELECT description, synonyms FROM metrics WHERE id = $1', [co.metrics.signups])).toEqual([
      { description: 'Newer words', synonyms: ['joiners'] },
    ]);
    expect(await owners(co)).toEqual(['Dev', 'Maya']);
  });

  test('a save that stops half-way names what was saved', async ({ page, co }) => {
    await edit(page, co);
    await page.getByLabel('What it means').fill('Accounts created, once each.');
    await owner(page, 'Dev').check();
    await co.sql("UPDATE persons SET status = 'removed' WHERE id = $1", [co.people.dev]);
    await save(page).click();
    await expect(page.getByRole('alert')).toContainText('Saved: what it means. Not saved: Dev as an owner.');
    await expect(page.getByRole('alert')).not.toContainText(/nothing was saved/i);
    await expect(main(page)).toContainText('Accounts created, once each.');
  });

  test('an owner is found among hundreds, by keyboard', async ({ page, co, db }) => {
    await crowd(db, co, 500);
    await edit(page, co);
    const all = page.getByRole('group', { name: 'Owners' }).getByRole('checkbox');
    expect(await all.count()).toBeLessThanOrEqual(10);
    await checkScreen(page);
    const search = page.getByLabel('Find a person');
    await tabTo(page, search);
    await page.keyboard.type('PERSON 499');
    await expect(all).toHaveCount(2); // Maya stays: she is an owner
    await page.keyboard.press('Enter'); // does not send the form
    await tabTo(page, owner(page, 'Person 499'));
    await page.keyboard.press('Space');
    await search.fill('p77@crowd');
    await expect(all).toHaveCount(3); // and so does whoever was just chosen
    await search.fill('nobody at all');
    await expect(page.getByText('Nobody else matches')).toBeVisible();
    await save(page).click();
    await expect(main(page)).toContainText(/Owners:\s*Maya, Person 499/);
  });

  test('a person who was unticked stays in the list, with the focus', async ({ page, co, db }) => {
    await crowd(db, co, 20);
    await edit(page, co);
    const search = page.getByLabel('Find a person');
    await search.fill('Person 20');
    await owner(page, 'Person 20').check();
    await search.fill('Person 1');
    await owner(page, 'Person 20').focus();
    await page.keyboard.press('Space');
    await expect(owner(page, 'Person 20')).not.toBeChecked();
    await expect(owner(page, 'Person 20')).toBeFocused();
  });

  test('an owner removed elsewhere meanwhile is listed once', async ({ page, co }) => {
    await co.sql(
      `INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by) VALUES (app.current_org(), 'person', $1, $2, 3, $3)`,
      [co.people.dev, co.metrics.signups, co.people.priya],
    );
    await edit(page, co);
    await expect(owner(page, 'Dev')).toBeChecked();
    await co.sql('DELETE FROM grants WHERE person_id = $1', [co.people.dev]);
    const read = page.waitForResponse(/owner-candidates/);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await read;
    await expect(main(page)).toContainText('Owners: Maya');
    await expect(owner(page, 'Dev')).toHaveCount(1);
  });

  test('the focus is never lost: after Cancel, and after a refusal', async ({ page, co }) => {
    await edit(page, co);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(heading(page, 'Signups')).toBeFocused();
    await page.getByRole('button', { name: 'Edit metric' }).click();
    await owner(page, 'Maya').uncheck();
    await owner(page, 'Dev').check();
    await refuse(page, /\/owners\/[^/]+$/, 409, { error: 'conflict', message: 'Another change is still running.' }, 'PUT');
    await save(page).click();
    await page.getByRole('button', { name: 'Stop owning it and save' }).click();
    await expect(page.getByRole('alert')).toContainText('still running');
    await expect(save(page)).toBeFocused();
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
