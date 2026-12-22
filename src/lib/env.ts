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
  return { production, databaseUrl, devLogin, allowPrivateHosts };
}
