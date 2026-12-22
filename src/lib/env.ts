export type Env = ReturnType<typeof loadEnv>;

/** Unset or misspelt counts as production, so dev-only behaviour fails closed. */
export const isDev = (nodeEnv: string | undefined) => nodeEnv === 'development' || nodeEnv === 'test';

export function masterKey(source: NodeJS.ProcessEnv = process.env): Buffer {
  const encoded = source.PULSE_MASTER_KEY;
  if (!encoded) throw new Error('PULSE_MASTER_KEY is not set');
  // Buffer.from skips bad characters, so the shape is checked first: this is exactly 32 bytes.
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('PULSE_MASTER_KEY must be 32 bytes, base64');
  return Buffer.from(encoded, 'base64');
}

/** An optional integration: null when wholly unset, refused when only partly set. Never prints a value. */
function settings<K extends string>(source: NodeJS.ProcessEnv, names: Record<K, string>): Record<K, string> | null {
  const entries = Object.entries(names) as [K, string][];
  if (entries.every(([, name]) => !source[name])) return null;
  return Object.fromEntries(
    entries.map(([key, name]) => {
      const value = source[name];
      if (!value) throw new Error(`${name} is not set, though related settings are`);
      return [key, value];
    }),
  ) as Record<K, string>;
}

/** The public origin, for links in mails and messages. */
function baseUrl(value: string | undefined, production: boolean): string {
  if (!value && !production) return 'http://localhost:5180'; // Vite, where the pages are
  const url = value && URL.canParse(value) ? new URL(value) : null;
  const protocols = production ? ['https:'] : ['https:', 'http:'];
  if (!url || !protocols.includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new Error(`PULSE_BASE_URL must be ${production ? 'an https' : 'an http or https'} address without a path`);
  }
  return url.origin;
}

function aiSettings(source: NodeJS.ProcessEnv) {
  const ai = settings(source, {
    provider: 'PULSE_AI_PROVIDER',
    endpoint: 'PULSE_AI_ENDPOINT',
    key: 'PULSE_AI_KEY',
    model: 'PULSE_AI_MODEL',
    inputUsdPerMtok: 'PULSE_AI_INPUT_USD_PER_MTOK',
    outputUsdPerMtok: 'PULSE_AI_OUTPUT_USD_PER_MTOK',
  });
  if (!ai) return null;
  const price = (name: string, value: string) => {
    if (!/^\d+(\.\d+)?$/.test(value)) throw new Error(`${name} must be a number, 0 or more`);
    return Number(value);
  };
  return {
    ...ai,
    inputUsdPerMtok: price('PULSE_AI_INPUT_USD_PER_MTOK', ai.inputUsdPerMtok),
    outputUsdPerMtok: price('PULSE_AI_OUTPUT_USD_PER_MTOK', ai.outputUsdPerMtok),
  };
}

/** How many proxies of ours sit in front. 0: the caller's address is the socket's, and X-Forwarded-For is ignored. */
function proxyHops(value = '0'): number {
  if (!/^[0-5]$/.test(value)) throw new Error('PULSE_PROXY_HOPS must be a whole number from 0 to 5');
  return Number(value);
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env) {
  const production = !isDev(source.NODE_ENV);
  const databaseUrl = source.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');
  masterKey(source);
  const devLogin = source.PULSE_DEV_LOGIN === '1';
  if (production && devLogin) throw new Error('PULSE_DEV_LOGIN=1 is refused in production');
  if (production && source.PULSE_ALLOW_PRIVATE_HOSTS !== undefined)
    throw new Error('PULSE_ALLOW_PRIVATE_HOSTS is refused in production');
  const allowPrivateHosts = (source.PULSE_ALLOW_PRIVATE_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  return {
    production,
    databaseUrl,
    devLogin,
    allowPrivateHosts,
    proxyHops: proxyHops(source.PULSE_PROXY_HOPS),
    baseUrl: baseUrl(source.PULSE_BASE_URL, production),
    signupAllowlist: (source.PULSE_SIGNUP_ALLOWLIST ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    google: settings(source, { clientId: 'PULSE_GOOGLE_CLIENT_ID', clientSecret: 'PULSE_GOOGLE_CLIENT_SECRET' }),
    slack: settings(source, {
      clientId: 'PULSE_SLACK_CLIENT_ID',
      clientSecret: 'PULSE_SLACK_CLIENT_SECRET',
      signingSecret: 'PULSE_SLACK_SIGNING_SECRET',
    }),
    ai: aiSettings(source),
  };
}
