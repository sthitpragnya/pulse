import { expect, it } from 'vitest';
import config from '../../vite.config.ts';

it('sends the server’s own paths to it in development, and no module of the web app', () => {
  // As Vite reads the keys: a pattern when it starts with ^, else the start of the address.
  const rules = Object.keys(config.server!.proxy!);
  const sent = (path: string) => rules.some((rule) => (rule.startsWith('^') ? new RegExp(rule).test(path) : path.startsWith(rule)));
  expect(['/api/me', '/auth/dev?email=a@a.test', '/slack/oauth'].map(sent)).toEqual([true, true, true]);
  expect(['/', '/api.ts', '/main.tsx', '/admin/access'].map(sent)).toEqual([false, false, false, false]);
});
