// A fake Slack behind `@slack/web-api`. It imports nothing of the app, so that the mock factory can load it.
import type * as WebApi from '@slack/web-api';

export type SlackUser = {
  id: string;
  team_id: string;
  deleted: boolean;
  is_bot: boolean;
  is_restricted: boolean;
  is_ultra_restricted: boolean;
  is_stranger: boolean;
  is_email_confirmed: boolean;
  profile: { email?: string };
};
export type Call = { method: string; token: string | undefined; args: any; options: any };

export const slack = {
  teams: new Map<string, { token: string; users: Map<string, SlackUser>; name?: string }>(),
  codes: new Map<string, string>(), // OAuth code -> team id
  calls: [] as Call[],
  /** method -> error thrown by every later call, until removed */
  failing: new Map<string, () => Error>(),
  revoked: new Map<string, string>(), // token -> Slack error code
  /** auth.test answers only once this resolves */
  held: null as Promise<void> | null,
  /** Runs before each call is answered. */
  before: async (_method: string) => {},
  of(method: string) {
    return this.calls.filter((c) => c.method === method);
  },
  /** Calls that put something in front of a Slack user. */
  sent() {
    return this.calls.filter((c) => /^(chat\.|files\.)/.test(c.method));
  },
};

let errors: typeof WebApi;
export const platformError = (error: string): Error => new errors.WebAPIPlatformError({ ok: false, error });
export const rateLimited = (): Error => new errors.WebAPIRateLimitedError(30);
export const requestError = (): Error => new errors.WebAPIRequestError(new Error('socket hang up'));

let ts = 0;
function answer(method: string, token: string | undefined, args: any): any {
  if (method === 'oauth.v2.access') {
    const teamId = slack.codes.get(args.code);
    if (!teamId) throw platformError('invalid_code');
    slack.codes.delete(args.code);
    return {
      ok: true,
      access_token: slack.teams.get(teamId)!.token,
      token_type: 'bot',
      bot_user_id: 'UBOT',
      team: { id: teamId, name: slack.teams.get(teamId)!.name ?? 'Invented Co' },
    };
  }
  if (token && slack.revoked.has(token)) throw platformError(slack.revoked.get(token)!);
  const found = [...slack.teams].find(([, team]) => team.token === token);
  if (!found) throw platformError('invalid_auth');
  const [teamId, team] = found;
  const channelFor = (channel: string) => {
    if (team.users.has(channel)) return `D_${teamId}_${channel}`;
    if (channel.startsWith(`D_${teamId}_`)) return channel;
    throw platformError('channel_not_found');
  };
  switch (method) {
    case 'users.info': {
      const user = team.users.get(args.user);
      if (!user) throw platformError('user_not_found');
      return { ok: true, user: structuredClone(user) };
    }
    case 'users.lookupByEmail': {
      const user = [...team.users.values()].find((u) => u.profile.email?.toLowerCase() === args.email.toLowerCase());
      if (!user) throw platformError('users_not_found');
      return { ok: true, user: structuredClone(user) };
    }
    case 'conversations.open':
      return { ok: true, channel: { id: channelFor(String(args.users)) } };
    case 'chat.postMessage':
    case 'chat.update':
      return { ok: true, channel: channelFor(args.channel), ts: `1700000000.${String(++ts).padStart(6, '0')}` };
    default:
      return { ok: true };
  }
}

export function mockWebApi(actual: typeof WebApi) {
  errors = actual;
  class FakeWebClient {
    token: string | undefined;
    options: any;
    constructor(token?: string, options: any = {}) {
      this.token = token;
      this.options = options;
    }
    async apiCall(method: string, args: any = {}) {
      const token = args.token ?? this.token;
      slack.calls.push({ method, token, args, options: this.options });
      if (method === 'auth.test') await slack.held;
      await slack.before(method);
      const failure = slack.failing.get(method);
      if (failure) throw failure();
      return answer(method, token, args);
    }
    private m = (method: string) => (args?: any) => this.apiCall(method, args);
    users = { info: this.m('users.info'), lookupByEmail: this.m('users.lookupByEmail') };
    conversations = { open: this.m('conversations.open') };
    chat = {
      postMessage: this.m('chat.postMessage'),
      postEphemeral: this.m('chat.postEphemeral'),
      update: this.m('chat.update'),
    };
    files = { uploadV2: this.m('files.uploadV2') };
    filesUploadV2 = this.m('files.uploadV2');
    oauth = { v2: { access: this.m('oauth.v2.access') } };
    auth = { test: this.m('auth.test') };
  }
  return { ...actual, WebClient: FakeWebClient };
}
