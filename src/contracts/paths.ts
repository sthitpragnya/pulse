// Every page of the Web app. Web routes on these; whoever links to a page from outside uses the functions.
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
export const metricLink = (baseUrl: string, metricId: string) =>
  `${baseUrl}${paths.metric.replace(':id', encodeURIComponent(metricId))}`;
