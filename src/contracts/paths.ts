// Every page of the Web app. Web routes on these; whoever links to a page from outside uses the functions.
import type { ErrorCode } from './access.ts';

export const paths = {
  home: '/',
  signup: '/signup',
  login: '/login',
  verify: '/verify',
  forgot: '/forgot',
  reset: '/reset',
  invite: '/invite',
  newOrg: '/orgs/new',
  explore: '/explore',
  metric: '/metrics/:id',
  ask: '/ask',
  settings: '/settings',
  people: '/admin/people',
  tools: '/admin/tools',
  metricsAdmin: '/admin/metrics',
  access: '/admin/access',
  audit: '/admin/audit',
} as const;

// The token goes in the fragment, which is never sent to a server or in a referrer.
const tokenLink = (path: string) => (baseUrl: string, token: string) =>
  `${baseUrl}${path}#token=${encodeURIComponent(token)}`;

export const verifyLink = tokenLink(paths.verify);
export const resetLink = tokenLink(paths.reset);
export const inviteLink = tokenLink(paths.invite);
/** Where a browser flow that ends in a redirect reports failure (R37): Google sign-in, and Slack install. */
const errorLink = (path: string) => (baseUrl: string, code: ErrorCode) => `${baseUrl}${path}#error=${code}`;
export const signInErrorLink = errorLink(paths.login);
export const toolsErrorLink = errorLink(paths.tools);

export const metricLink = (baseUrl: string, metricId: string) =>
  `${baseUrl}${paths.metric.replace(':id', encodeURIComponent(metricId))}`;
