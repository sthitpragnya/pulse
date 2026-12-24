// A number is shown only while the latest answer for this person and organization says so (R105), and what somebody is
// typing survives the looking. Then the smaller things a first review of the screens found.
import type { Locator, Page } from '@playwright/test';
import { act, checkScreen, type Company, dayName, expect, heading, hold, main, refuse, test } from './fixtures.ts';

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const row = (page: Page, name: string) => page.getByRole('row').filter({ hasText: name });
/** The tab comes back into view. */
const lookAgain = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
const ask = async (page: Page, question: string) => {
  await page.getByLabel('Your question').fill(question);
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
};
const today = (value: number) => ["UPDATE datapoints SET value = $2 WHERE metric_id = $1 AND value = 1184", value] as const;

test.describe('numbers are the latest, and one\'s own', () => {
  test.beforeEach(({ co, signIn }) => signIn(co.email('maya')));

  test('a tab that comes back into view shows what is true now', async ({ page, co }) => {
    await page.goto('/');
    await expect(row(page, 'Signups')).toContainText('1,184');
    await expect(row(page, 'Click-through')).toContainText('3.12%');
    const [sql, value] = today(1177);
    await co.sql(sql, [co.metrics.signups, value]);
    await co.revoke('product');
    await lookAgain(page);
    await expect(row(page, 'Signups')).toContainText('1,177');
    await expect(page.getByText('3.12%')).toHaveCount(0);
  });

  test('so does one that stays in view, within 5 minutes', async ({ page, co }) => {
    await page.clock.install();
    await page.goto('/');
    await expect(row(page, 'Signups')).toContainText('1,184');
    const [sql, value] = today(1177);
    await co.sql(sql, [co.metrics.signups, value]);
    await page.clock.fastForward('05:01');
    await expect(row(page, 'Signups')).toContainText('1,177');
  });

  test('a metric page reads its number and its chart again, and keeps what is being typed', async ({ page, co }) => {
    await page.goto(co.page('signups'));
    await page.getByText('Show the numbers').click();
    await expect(row(page, dayName(1))).toContainText('1,184');
    await page.getByRole('button', { name: 'Edit metric' }).click();
    const meaning = page.getByLabel('What it means');
    await meaning.fill('Half a sentence');
    const [sql, value] = today(1177);
    await co.sql(sql, [co.metrics.signups, value]);
    await lookAgain(page);
    await expect(row(page, dayName(1))).toContainText('1,177');
    await expect(page.getByRole('region', { name: 'Readings' })).toContainText(`1,177yesterday, ${dayName(1)}`);
    await expect(meaning).toHaveValue('Half a sentence');
    await expect(meaning).toBeFocused();
  });

  for (const [what, url] of [['who is signed in', '**/api/me'], ['the metric', /\/api\/metrics\/[^/]+$/]] as const) {
    test(`a look that fails hides the numbers, not what was typed: ${what}`, async ({ page, co }) => {
      await page.goto(co.page('signups'));
      await page.getByRole('button', { name: 'Edit metric' }).click();
      await page.getByLabel('What it means').fill('Half a sentence');
      await refuse(page, url, 500, { error: 'internal' });
      await lookAgain(page);
      await expect(page.getByRole('alert')).toContainText('did not load');
      await expect(page.getByText('1,184').filter({ visible: true })).toHaveCount(0);
      await page.unroute(url);
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(page.getByRole('region', { name: 'Readings' })).toContainText('1,184');
      await expect(page.getByLabel('What it means')).toHaveValue('Half a sentence');
      await expect(heading(page, 'Signups')).toBeFocused();
    });
  }

  test('signing in as somebody else with Google empties the first one\'s tabs', async ({ page, co }) => {
    await page.goto('/');
    await expect(row(page, 'Signups')).toBeVisible();
    const other = await page.context().newPage();
    await other.goto('/login');
    await other.getByRole('link', { name: 'Continue with Google' }).click();
    await other.getByLabel('Google email').fill(`founder-g-${co.tag}@a.test`);
    await other.getByRole('button', { name: 'Allow' }).click();
    await expect(heading(other, 'Create your organization')).toBeVisible();
    await expect(heading(page, 'Create your organization')).toBeVisible();
    await expect(page.getByText('1,184')).toHaveCount(0);
  });

  test('a tab nobody told finds out for itself, before it shows anything new', async ({ page, co, signIn }) => {
    await page.goto('/');
    await expect(row(page, 'Signups')).toBeVisible();
    await signIn(co.email('rosa')); // MRR is hers alone
    const names: string[] = [];
    page.on('request', (r) => names.push(new URL(r.url()).pathname));
    await lookAgain(page);
    await expect(nav(page).locator('..')).toContainText('Rosa');
    await expect(page.getByRole('main')).toContainText('MRR');
    await expect(page.getByText('Click-through')).toHaveCount(0);
    expect(names.slice(0, 2)).toEqual(['/api/me', '/api/home']);
  });

  test('an answer in Ask that was taken away stays away', async ({ page, co }) => {
    await page.goto('/ask');
    await ask(page, 'Click-through yesterday');
    await expect(main(page)).toContainText('3.12%');
    await co.revoke('product');
    await ask(page, 'signups yesterday');
    await expect(main(page)).toContainText('1,184');
    await expect(main(page)).not.toContainText('3.12%');
    await refuse(page, /\/api\/metrics$/, 500, { error: 'internal' });
    await ask(page, 'signups last-week');
    await expect(main(page)).toContainText('signups last-week');
    await expect(page.getByRole('alert')).toContainText('did not load');
    await expect(main(page)).not.toContainText('3.12%');
    await expect(main(page)).not.toContainText('1,184'); // whether it may still be shown is not known
    await page.unroute(/\/api\/metrics$/);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(main(page)).toContainText('1,184');
    await expect(main(page)).not.toContainText('3.12%');
  });

  test('a late answer leaves another page alone', async ({ page, co }) => {
    await page.goto(co.page('tickets'));
    await page.getByRole('button', { name: 'Add my alert' }).click();
    await page.getByLabel('Support tickets opened', { exact: true }).fill('150');
    const release = await hold(page, /\/rules$/);
    const saved = page.waitForResponse((r) => r.request().method() === 'POST' && /\/rules$/.test(r.url()));
    await page.getByRole('button', { name: 'Save my alert' }).click();
    await nav(page).getByRole('link', { name: 'Explore' }).click();
    const search = page.getByRole('searchbox');
    await search.click();
    await page.keyboard.type('s');
    release();
    await saved;
    await page.keyboard.type('ignups', { delay: 60 });
    await expect(search).toHaveValue('signups');
    await expect(search).toBeFocused();
  });
});

test.describe('a look that fails', () => {
  test.beforeEach(({ co, signIn }) => signIn(co.email('maya')));

  test('once is tried again before anybody notices', async ({ page }) => {
    await page.goto('/ask');
    await ask(page, 'signups yesterday');
    await expect(main(page)).toContainText('1,184');
    let failed = 0;
    await page.route('**/api/me', (route) => (failed++ ? route.fallback() : route.abort()));
    const field = page.getByLabel('Your question');
    await field.click();
    await lookAgain(page);
    await page.keyboard.type('how were signups last week', { delay: 20 });
    await expect.poll(() => failed).toBe(2);
    await expect(field).toHaveValue('how were signups last week');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(main(page)).toContainText('1,184');
  });

  const FIELDS: [string, (co: Company) => string, (page: Page) => Promise<Locator>, string][] = [
    ['ask', () => '/ask', async (page) => { await ask(page, 'signups yesterday'); return page.getByLabel('Your question'); }, '1,184'],
    ['explore', () => '/explore', async (page) => page.getByRole('searchbox'), 'Accounts created'],
    ['an alert', (co) => co.page('signups'), async (page) => {
      await page.getByRole('button', { name: 'Add my alert' }).click();
      return page.getByRole('textbox', { name: 'Signups' });
    }, '1,184'],
    ['a rule', (co) => co.page('signups'), async (page) => {
      await page.getByRole('button', { name: /^Edit.*Below 1,190/ }).click();
      return page.getByLabel('Number');
    }, '1,184'],
  ];
  for (const [name, path, open, number] of FIELDS) {
    test(`twice hides the numbers and leaves the typing alone: ${name}`, async ({ page, co }) => {
      await page.goto(path(co));
      const field = await open(page);
      const old = main(page).getByText(number).filter({ visible: true });
      await expect(old.first()).toBeVisible();
      await field.fill('12');
      await refuse(page, '**/api/me', 500, { error: 'internal' });
      await lookAgain(page);
      await expect(page.getByRole('alert').filter({ visible: true })).toContainText('did not load');
      await expect(old).toHaveCount(0);
      await expect(field).toBeFocused();
      await page.keyboard.type('34');
      await expect(field).toHaveValue('1234');
      await page.unroute('**/api/me');
      await field.fill(name === 'explore' ? '' : '1234');
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(old.first()).toBeVisible();
      if (name !== 'explore') await expect(field).toHaveValue('1234');
    });
  }

  const SCREENS: [string, (co: Company) => string, RegExp][] = [
    ['home', () => '/', /\/api\/home$/],
    ['explore', () => '/explore', /\/api\/metrics$/],
    ['metric', (co) => co.page('ctr'), /\/api\/metrics\/.+/],
    ['ask', () => '/ask', /\/api\/metrics$/],
    ['settings', () => '/settings', /\/api\/me\/access$/],
  ];
  for (const [name, path, url] of SCREENS) {
    test(`then shows nothing old before a fresh answer: ${name}`, async ({ page, co }) => {
      await page.goto(path(co));
      if (name === 'ask') await ask(page, 'Click-through yesterday');
      const old = main(page).getByText(/3\.12%|Click-through/).filter({ visible: true });
      await expect(old.first()).toBeVisible();
      if (name === 'ask') await expect(main(page)).toContainText('3.12%');
      await co.revoke('product');
      await refuse(page, '**/api/me', 500, { error: 'internal' });
      await lookAgain(page);
      await expect(page.getByRole('alert').filter({ visible: true })).toContainText('did not load');
      const release = await hold(page, url);
      await page.unroute('**/api/me');
      const asked = page.waitForRequest(url);
      await page.getByRole('button', { name: 'Try again' }).click();
      await asked;
      await page.waitForTimeout(200);
      await expect(old.filter({ hasNotText: 'yesterday' })).toHaveCount(0); // in Ask one's own question stays
      release();
      await expect(name === 'metric' ? heading(page, 'Not available') : main(page).getByText(name === 'ask' ? 'no longer see' : 'Signups').first()).toBeVisible();
      await expect(page.getByText('3.12%')).toHaveCount(0);
    });
  }
});

test('a session change: only a tab in view looks, a hidden one is covered and looks when it comes back', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  const hidden = await page.context().newPage();
  await hidden.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => (window as { away?: boolean }).away ? 'hidden' : 'visible' });
  });
  await hidden.goto('/');
  await expect(row(hidden, 'Signups')).toBeVisible();
  await hidden.evaluate(() => { (window as { away?: boolean }).away = true; });
  let looks = 0;
  hidden.on('request', (r) => { if (r.url().includes('/api/')) looks++; });
  await signIn(co.email('rosa'));
  await page.goto('/'); // says that it is Rosa's now
  await expect(page.getByRole('main')).toContainText('MRR');
  await expect(hidden.getByText('1,184')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(looks).toBe(0);
  await hidden.evaluate(() => { (window as { away?: boolean }).away = false; });
  await lookAgain(hidden);
  await expect(hidden.getByRole('main')).toContainText('MRR');
});

test('a request that hangs is given up, and then the account is looked at', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.clock.install();
  await page.goto(co.page('ctr'));
  await expect(main(page)).toContainText('3.12%');
  await page.route(/\/series/, () => {}); // never answered
  const asked = page.waitForRequest(/\/series/);
  await lookAgain(page);
  await asked;
  await page.waitForTimeout(300); // the rest of the page has its answers
  await co.revoke('product');
  await lookAgain(page);
  await page.clock.runFor(31_000);
  await expect(heading(page, 'Not available')).toBeVisible();
  await expect(page.getByText('3.12%')).toHaveCount(0);
});

test('Try again on part of a page takes the focus at once, not later out of a field', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await refuse(page, /\/series/, 500, { error: 'internal' });
  await page.goto(co.page('signups'));
  await expect(page.getByRole('alert')).toContainText('The chart did not load.');
  await page.getByRole('button', { name: 'Edit metric' }).click();
  await page.unroute(/\/series/);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(heading(page, 'Signups')).toBeFocused();
  const meaning = page.getByLabel('What it means');
  await meaning.fill('12');
  const looked = page.waitForResponse(/\/series/);
  await lookAgain(page);
  await looked;
  await page.waitForTimeout(200);
  await page.keyboard.type('34');
  await expect(meaning).toHaveValue('1234');
});

test('Cancel in a form while the page has failed keeps the focus on the page', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto(co.page('signups'));
  await page.getByRole('button', { name: /^Edit.*Below 1,190/ }).click();
  await refuse(page, '**/api/me', 500, { error: 'internal' });
  await lookAgain(page);
  await expect(page.getByRole('alert').filter({ visible: true })).toContainText('did not load');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { level: 1 }).filter({ visible: true })).toBeFocused();
});

test('many tabs that load at once do not set each other off', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  const tabs = [page, ...(await Promise.all(Array.from({ length: 5 }, () => page.context().newPage())))];
  await Promise.all(tabs.map((tab) => tab.goto('/')));
  for (const tab of tabs) await expect(row(tab, 'Signups')).toBeVisible();
  let looks = 0;
  page.context().on('request', (r) => { if (r.url().endsWith('/api/me')) looks++; });
  await signIn(co.email('rosa'));
  await lookAgain(page);
  for (const tab of tabs) await expect(tab.getByRole('main')).toContainText('MRR');
  expect(looks).toBeLessThanOrEqual(tabs.length + 1);
});

test('quick returns to a tab do not pile up', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto('/');
  await expect(row(page, 'Signups')).toBeVisible();
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  const release = await hold(page, '**/api/home');
  const held = page.waitForRequest('**/api/home');
  await lookAgain(page);
  await held; // from here on something is always being loaded
  for (let i = 0; i < 9; i++) {
    await lookAgain(page);
    await page.waitForTimeout(20);
  }
  release();
  await page.waitForTimeout(1000);
  for (const path of ['/api/me', '/api/home']) expect(asked.filter((p) => p === path).length, path).toBe(2); // that one, and one after it
});

test('a space beside a name is never lost', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto('/');
  const open = page.getByRole('region', { name: 'Firing alerts' }).getByRole('link', { name: 'Open Signups' });
  expect(await open.innerText()).toBe('Open Signups');
  for (const path of ['/', '/explore', co.page('signups'), co.page('tickets'), '/settings', '/ask']) {
    await page.goto(path);
    await expect(page.getByText(/^Loading/)).toHaveCount(0);
    // A flex container makes an item of each piece of text, and the spaces at its ends go.
    const lost = await main(page).evaluate((el) =>
      [...el.querySelectorAll('*')].filter((e) => getComputedStyle(e).display.includes('flex')).flatMap((e) => [...e.childNodes])
        .filter((n) => n.nodeType === 3 && n.textContent!.trim()
          && ((/\s$/.test(n.textContent!) && n.nextSibling?.nodeType === 1) || (/^\s/.test(n.textContent!) && n.previousSibling?.nodeType === 1)))
        .map((n) => n.parentElement!.outerHTML.slice(0, 200)));
    expect(lost).toEqual([]);
  }
});

test.describe('explore', () => {
  test.beforeEach(({ co, signIn }) => signIn(co.email('maya')));

  test('emptying a search that found nothing keeps the field and says nothing untrue', async ({ page }) => {
    await page.goto('/explore');
    const search = page.getByRole('searchbox');
    await search.fill('zzz');
    await expect(page.getByText('No metric matches “zzz”')).toBeVisible();
    const release = await hold(page, /\/api\/metrics(\?.*)?$/);
    await search.fill('signups');
    await page.waitForTimeout(300); // asked by now
    await expect(page.getByText('No metric matches “signups”')).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear search' }).click();
    await page.waitForTimeout(300);
    await expect(page.getByText(/can.t see any metric yet/)).toHaveCount(0);
    await expect(search).toBeFocused();
    release();
    await expect(row(page, 'Signups')).toBeVisible();
    await expect(search).toBeFocused();
  });

  test('two metrics can be followed at once', async ({ page, co }) => {
    await page.goto('/explore');
    const release = await hold(page, /\/follow$/);
    await page.getByRole('button', { name: 'Follow Activation rate', exact: true }).click();
    await page.getByRole('button', { name: 'Unfollow Click-through' }).click();
    await expect(page.getByRole('button', { name: 'Follow Activation rate', exact: true })).toHaveAttribute('aria-disabled', 'true');
    release();
    await expect(page.getByRole('button', { name: 'Unfollow Activation rate' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Follow Click-through', exact: true })).toBeVisible();
    expect(await co.sql('SELECT 1 FROM subscriptions WHERE person_id = $1 AND metric_id = $2', [co.people.maya, co.metrics.ctr])).toEqual([]);
  });
});

test.describe('metric page', () => {
  test.beforeEach(({ co, signIn }) => signIn(co.email('maya')));

  test('every early day is marked, in the chart and beside the numbers', async ({ page, co }) => {
    await page.goto(co.page('dau'));
    await expect(page.getByText('Hollow points are early figures')).toBeVisible();
    await expect(page.locator('circle.early')).toHaveCount(2);
    await page.getByText('Show the numbers').click();
    for (const [n, early] of [[1, true], [2, true], [3, false]] as const) {
      const said = expect(row(page, dayName(n)));
      await (early ? said : said.not).toContainText('early figure');
    }
  });

  test('alert lines that meet keep readable labels, and the same one is drawn once', async ({ page, co }) => {
    for (const [limit, person] of [[1200, null], [1210, null], [1190, co.people.maya]] as const) {
      await co.sql(`INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold) VALUES (app.current_org(), $1, $2, 'threshold', '<', $3)`, [co.metrics.signups, person, limit]);
    }
    await page.goto(co.page('signups'));
    const labels = page.getByRole('img', { name: /Signups per day/ }).locator('text').filter({ hasText: 'Alert' });
    await expect(labels).toHaveCount(3);
    const tops = (await Promise.all((await labels.all()).map((l) => l.boundingBox()))).map((b) => b!.y).sort((a, b) => a - b);
    for (const [i, y] of tops.slice(1).entries()) expect(y - tops[i]!).toBeGreaterThanOrEqual(17);
  });

  test('a number that is not plain is refused, and too long a time too', async ({ page, co }) => {
    await page.goto(co.page('signups'));
    await page.getByRole('button', { name: 'Add my alert' }).click();
    const number = page.getByRole('textbox', { name: 'Signups' });
    await number.pressSequentially('1184,5');
    await page.getByRole('button', { name: 'Save my alert' }).click();
    await expect(number).toHaveValue('1184,5');
    expect(await number.evaluate((el: HTMLInputElement) => el.validity.patternMismatch)).toBe(true);
    await page.getByRole('button', { name: /^Edit.*No update/ }).click();
    await page.getByLabel('For, in minutes').fill('99999999999');
    expect(await page.getByLabel('For, in minutes').evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);
    expect(await co.sql('SELECT 1 FROM rules WHERE person_id = $1', [co.people.maya])).toEqual([]);
  });

  test('a rule removed elsewhere while its form is open leaves the page usable', async ({ page, co }) => {
    await page.goto(co.page('signups'));
    await page.getByRole('button', { name: /^Edit.*Below 1,190/ }).click();
    await page.getByLabel('Number').fill('5');
    await co.sql('DELETE FROM alerts WHERE rule_id = $1', [co.rules.signups]);
    await co.sql('DELETE FROM rules WHERE id = $1', [co.rules.signups]);
    await lookAgain(page);
    await expect(page.getByRole('button', { name: 'Add a rule' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Rules' })).toBeFocused();
  });

  test('a reading that must last says for how long, and one\'s own alert can be removed below Alert too (R109)', async ({ page, co }) => {
    await co.sql(`INSERT INTO rules (org_id, metric_id, kind, op, threshold, for_minutes) VALUES (app.current_org(), $1, 'threshold', '>', 300, 150)`, [co.metrics.response]);
    await co.sql(`INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold) VALUES (app.current_org(), $1, $2, 'threshold', '>', 400)`, [co.metrics.response, co.people.maya]);
    await page.goto(co.page('response'));
    await expect(main(page)).toContainText('Above 300 ms for 2 hours 30 minutes.');
    await expect(main(page)).toContainText('Above 400 ms');
    await act(page, /^Remove/).click(); // the one of their own only
    await expect(main(page)).not.toContainText('Above 400 ms');
    await expect(main(page)).toContainText('Above 300 ms');
    expect(await co.sql('SELECT threshold::int FROM rules WHERE metric_id = $1 AND threshold IN (300, 400)', [co.metrics.response])).toEqual([{ threshold: 300 }]);
  });

  test('names itself while it loads', async ({ page, co }) => {
    const release = await hold(page, /\/api\/metrics\/[^/]+$/);
    await page.goto(co.page('signups'));
    await expect(page.getByText('Loading the metric')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle('Metric, Pulse');
    release();
    await expect(page).toHaveTitle('Signups, Pulse');
  });
});

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 740 } });
  test('a tap on the chart keeps its reading', async ({ page, co, signIn }) => {
    await signIn(co.email('maya'));
    await page.goto(co.page('signups'));
    const chart = page.getByRole('img', { name: /Signups per day/ });
    const readings = page.getByRole('region', { name: 'Readings' });
    await expect(readings).toContainText('yesterday');
    const box = (await chart.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 100);
    await page.waitForTimeout(200);
    await expect(readings.locator('[aria-live]')).not.toContainText('yesterday');
  });
});

test('a page that cannot be drawn says so, and the menu still works', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.route('**/api/me', async (route) => {
    const response = await route.fetch();
    const me = await response.json();
    await route.fulfill({ json: { ...me, person: { ...me.person, timeZone: 'Atlantis/Capital' } } });
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('did not load');
  await nav(page).getByRole('link', { name: 'Explore' }).click();
  await expect(row(page, 'Signups')).toBeVisible();
});

test('a name cannot turn a sentence around', async ({ page, co, signIn }) => {
  await co.sql('UPDATE metrics SET name = $2 WHERE id = $1', [co.metrics.signups, '\u202eSignups']);
  await signIn(co.email('maya'));
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Firing alerts' }).locator('strong bdi').filter({ hasText: 'Signups' })).toHaveText('\u202eSignups');
});

test('settings send only what was changed (R106)', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.goto('/settings');
  await co.sql("UPDATE persons SET time_zone = 'Europe/Berlin' WHERE id = $1", [co.people.maya]); // in another tab, meanwhile
  await page.getByLabel('Send it at').fill('07:30');
  const sent = page.waitForRequest('**/api/me/settings');
  await page.getByRole('button', { name: 'Save digest settings' }).click();
  expect((await sent).postDataJSON()).toEqual({ digestTime: '07:30' });
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
});

test('an abandoned reset link is forgotten, though it survives a reload', async ({ page }) => {
  await page.goto('/reset#token=x');
  await page.reload();
  await expect(page.getByLabel('New password')).toBeVisible();
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await page.goto('/reset');
  await expect(page.getByRole('alert')).toContainText('expired');
  await expect(page.getByLabel('New password')).toHaveCount(0);
});

test('signing in from an address that starts with // leads Home', async ({ page, co, signIn, baseURL }) => {
  await page.goto(`${baseURL}//nowhere.test/x`);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await page.route('**/auth/login', async (route) => {
    await signIn(co.email('maya'));
    await route.fulfill({ json: {} });
  });
  await page.getByLabel('Email').fill(co.email('maya'));
  await page.getByLabel('Password').fill('anything');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(heading(page, 'My metrics')).toBeVisible();
});

test('a chart in Ask names its days and keeps their distances', async ({ page, co, signIn }) => {
  await signIn(co.email('maya'));
  await page.route('**/api/ask', (route) =>
    route.fulfill({
      json: {
        kind: 'answer', text: 'Here it is.', metricIds: [co.metrics.signups],
        chart: {
          kind: 'line', title: 'Signups', unit: 'count',
          series: [{ label: 'Signups', points: [['2026-12-01', 5], ['2026-12-02', 6], ['2026-12-21', 7]].map(([x, y]) => ({ x, y })) }],
        },
      },
    }),
  );
  await page.goto('/ask');
  await ask(page, 'signups');
  await page.getByText('Show the numbers').click();
  await expect(row(page, '21 Dec')).toContainText('7');
  const xs = (await page.locator('polyline').first().getAttribute('points'))!.split(' ').map((p) => Number(p.split(',')[0]));
  expect((xs[2]! - xs[1]!) / (xs[1]! - xs[0]!)).toBeCloseTo(19, 1);
  await checkScreen(page);
});
