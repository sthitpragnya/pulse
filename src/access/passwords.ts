import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ApiError } from '../contracts/access.ts';

// OWASP's scrypt setting with 32 MiB a hash.
const OPTIONS = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 64;
// Sign-in has its own share (R69), so nothing else can block it. Together 3 of libuv's 4 threads and 96 MiB.
type Share = { atOnce: number; running: number; waiting: (() => void)[] };
const SIGN_IN: Share = { atOnce: 2, running: 0, waiting: [] };
const OTHER: Share = { atOnce: 1, running: 0, waiting: [] };
const MAX_WAITING = 100;

async function derive(password: string, salt: Buffer, share: Share): Promise<Buffer> {
  if (share.running < share.atOnce) share.running++;
  else {
    if (share.waiting.length >= MAX_WAITING) throw new ApiError('rate_limited');
    await new Promise<void>((next) => share.waiting.push(next)); // the one finishing hands over its place
  }
  try {
    return await new Promise((resolve, reject) =>
      scrypt(password, salt, KEYLEN, OPTIONS, (error, key) => (error ? reject(error) : resolve(key))),
    );
  } finally {
    const next = share.waiting.shift();
    if (next) next();
    else share.running--;
  }
}

/** `scrypt1$salt$hash`; the 1 names the settings above. */
const stored = (salt: Buffer, key: Buffer) => `scrypt1$${salt.toString('base64')}$${key.toString('base64')}`;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return stored(salt, await derive(password, salt, OTHER));
}

// Compared against when there is no hash, so that an unknown email costs the same work.
const NOBODY = stored(randomBytes(16), randomBytes(KEYLEN));

export async function verifyPassword(password: string, hash: string | null | undefined, signIn = true): Promise<boolean> {
  const [, salt, key] = (hash ?? NOBODY).split('$');
  const same = timingSafeEqual(await derive(password, Buffer.from(salt!, 'base64'), signIn ? SIGN_IN : OTHER), Buffer.from(key!, 'base64'));
  return same && !!hash;
}

// common-passwords.LICENSE says where the list is from. Entries under 12 characters are left out: refused anyway.
const lines = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').split('\n');
const LISTED = new Set(lines('./common-passwords.txt'));
// The 5,000 most frequent words of the same source (R84), then months, weekdays and a few the source lacks.
const WORDS = new Set([
  ...lines('./common-words.txt'),
  ...'january february march april may june july august september october november december'.split(' '),
  ...'monday tuesday wednesday thursday friday saturday sunday trustno pulse login'.split(' '),
]);

const LOOK_ALIKES: Record<string, string> = { '@': 'a', '4': 'a', '8': 'b', '3': 'e', '!': 'i', '0': 'o', $: 's', '5': 's', '7': 't' };
// A 1 stands for an i or an l.
const readings = (text: string) => [text, ...['i', 'l'].map((one) => text.replace(/[@483!0$571]/g, (c) => LOOK_ALIKES[c] ?? one))];

function isRepeatedWord(text: string) {
  for (let n = 1; n <= text.length; n++) {
    const word = text.slice(0, n);
    if (WORDS.has(word) && word.repeat(text.length / n) === text) return true;
  }
  return false;
}

/** A common word, or one repeated, with only digits and symbols around it. */
function isCommonWord(password: string) {
  const start = password.search(/\p{L}/u);
  if (start < 0) return false;
  const end = password.replace(/\P{L}+$/u, '').length;
  // A word can begin or end in a look-alike (@dmin), so up to 3 characters either side are tried as part of it.
  for (let i = start; i >= Math.max(0, start - 3); i--) {
    for (let j = end; j <= Math.min(password.length, end + 3); j++) {
      if (readings(password.slice(i, j)).some(isRepeatedWord)) return true;
    }
  }
  return false;
}

/** Where a password is set; the schema has already checked its length (R23, R84). */
export function checkStrength(password: string) {
  const p = password.toLowerCase();
  if (new Set(p).size < 5 || LISTED.has(p) || isCommonWord(p)) {
    throw new ApiError('invalid', 'That password is too easy to guess. Use three or more unrelated words.');
  }
}
