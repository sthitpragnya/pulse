// The built app as its server sends it: nothing on any page is refused by the browser or fails.
import { expect, test } from './fixtures.ts';

const PAGES = ['/', '/explore', '/ask', '/settings'];
const ADMIN = ['/admin/people', '/admin/tools', '/admin/metrics', '/admin/access', '/admin/audit'];

for (const [name, pages] of [['maya', PAGES], ['priya', [...PAGES, ...ADMIN]]] as const) {
  test(`no page has an error in the console or a request that fails: ${name}`, async ({ page, co, signIn }) => {
    const wrong: string[] = [];
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && wrong.push(m.text()));
    page.on('pageerror', (error) => wrong.push(error.message));
    page.on('response', (r) => r.status() >= 400 && wrong.push(`${r.status()} ${r.url()}`));
    await page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (e) => console.error('policy', e.violatedDirective, e.blockedURI)),
    );
    await signIn(co.email(name));
    for (const path of [...pages, ...(name === 'maya' ? [co.page('signups')] : [])]) {
      const answer = await page.goto(path);
      expect(answer!.headers()['content-security-policy'], path).toContain("default-src 'self'");
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
    }
    expect(wrong).toEqual([]);
  });
}
