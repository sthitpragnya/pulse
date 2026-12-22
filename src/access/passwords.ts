import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../contracts/access.ts';

// OWASP's scrypt setting with 32 MiB a hash.
const OPTIONS = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 64;
// Half of libuv's four threads, so that hashing leaves room for DNS and files.
const AT_ONCE = 2;
const MAX_WAITING = 100;

let running = 0;
const waiting: (() => void)[] = [];

async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (running < AT_ONCE) running++;
  else {
    if (waiting.length >= MAX_WAITING) throw new ApiError('rate_limited');
    await new Promise<void>((next) => waiting.push(next)); // the one finishing hands over its place
  }
  try {
    return await new Promise((resolve, reject) =>
      scrypt(password, salt, KEYLEN, OPTIONS, (error, key) => (error ? reject(error) : resolve(key))),
    );
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** `scrypt1$salt$hash`; the 1 names the settings above. */
const stored = (salt: Buffer, key: Buffer) => `scrypt1$${salt.toString('base64')}$${key.toString('base64')}`;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return stored(salt, await derive(password, salt));
}

// Compared against when there is no hash, so that an unknown email costs the same work.
const NOBODY = stored(randomBytes(16), randomBytes(KEYLEN));

export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  const [, salt, key] = (hash ?? NOBODY).split('$');
  const same = timingSafeEqual(await derive(password, Buffer.from(salt!, 'base64')), Buffer.from(key!, 'base64'));
  return same && !!hash;
}

// Only entries of 12 characters or more matter: shorter ones are refused anyway.
// shortcut: a hand-picked list; bundle a breach corpus before opening sign-up to the public.
const COMMON = new Set(
  `123456789012 1234567890123 12345678901234 123456123456 123123123123 111111111111 000000000000 123456654321
   987654321098 1234567890ab 123456789abc abcdefghijkl abc123abc123 1q2w3e4r5t6y 1qaz2wsx3edc qwertyuiop12
   qwertyuiop123 qwerty123456 qwerty1234567 123456qwerty qwertyqwerty asdfghjkl123 zxcvbnm12345 password1234
   password12345 password123456 passwordpassword password1234! password@123 passw0rd1234 p@ssw0rd1234
   p@ssword1234 mypassword123 changeme1234 changemeplease welcome12345 welcome@1234 letmein123456 letmeinletmein
   administrator admin1234567 adminadminadmin iloveyou1234 iloveyouiloveyou sunshine1234 princess1234
   football1234 baseball1234 superman1234 starwars1234 trustno1trustno1 monkey123456 dragon123456 computer1234
   internet1234 whatever1234 michael12345 jennifer1234 summer2025!! correcthorsebatterystaple`.split(/\s+/),
);

/** Where a password is set; the schema has already checked its length (R23). */
export function checkStrength(password: string) {
  if (COMMON.has(password.toLowerCase())) throw new ApiError('invalid', 'That password is too common. Choose another.');
}
