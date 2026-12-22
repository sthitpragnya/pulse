import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { masterKey } from './env.ts';

// Blob layout: nonce (12) | tag (16) | ciphertext
export function encryptJson(value: unknown, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), nonce).setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]);
}

export function decryptJson<T>(blob: Buffer, aad: string): T {
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), blob.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(aad))
    .setAuthTag(blob.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')) as T;
}
