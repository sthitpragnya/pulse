import { describe, expect, it } from 'vitest';
import { decryptJson, encryptJson } from '../../src/lib/crypto.ts';

const value = { refreshToken: 'very-secret-value', n: 1 };

describe('encryptJson / decryptJson', () => {
  it('round trips without leaving plaintext in the blob', () => {
    const blob = encryptJson(value, 'org-a');
    expect(Buffer.isBuffer(blob)).toBe(true);
    expect(blob.includes('very-secret-value')).toBe(false);
    expect(decryptJson(blob, 'org-a')).toEqual(value);
  });

  it('throws with a different aad', () => {
    expect(() => decryptJson(encryptJson(value, 'org-a'), 'org-b')).toThrow();
  });

  it('throws when the blob was altered', () => {
    const blob = encryptJson(value, 'org-a');
    blob[blob.length - 1]! ^= 1;
    expect(() => decryptJson(blob, 'org-a')).toThrow();
  });

  it('encrypts one value differently each time', () => {
    expect(encryptJson(value, 'org-a').equals(encryptJson(value, 'org-a'))).toBe(false);
  });
});
