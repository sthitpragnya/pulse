import { describe, expect, it } from 'vitest';
import { inviteLink, metricLink, resetLink, signInErrorLink, toolsErrorLink, verifyLink } from '../../src/contracts/paths.ts';

const base = 'https://pulse.example.com';
const token = 'Ab-_9+/=&?# %';

describe('links (R29)', () => {
  it.each([
    ['verify', verifyLink],
    ['reset', resetLink],
    ['invite', inviteLink],
  ] as const)('%s keeps the token in the fragment', (_name, link) => {
    const url = new URL(link(base, token));
    expect(url.origin).toBe(base);
    expect(url.search).toBe('');
    expect(new URLSearchParams(url.hash.slice(1)).get('token')).toBe(token);
    expect(url.pathname).toMatch(/^\/[a-z/-]+$/);
    expect(new URL(link('http://localhost:3100', 't')).origin).toBe('http://localhost:3100');
  });

  it('uses /verify, and a different page for each kind', () => {
    expect(verifyLink(base, 'abc')).toBe(`${base}/verify#token=abc`);
    const pages = [verifyLink, resetLink, inviteLink].map((link) => new URL(link(base, 'abc')).pathname);
    expect(new Set(pages).size).toBe(3);
  });

  it('links to a metric page under the base URL', () => {
    const id = '5f0c1d9e-1111-4222-8333-944455556666';
    const url = new URL(metricLink(base, id));
    expect(url.origin).toBe(base);
    expect(url.pathname).toContain(id);
    expect(url.pathname).not.toContain('//');
  });
});

it('reports a failed redirect flow on the sign-in or tools page (R37)', () => {
  expect(signInErrorLink(base, 'forbidden')).toBe(`${base}/login#error=forbidden`);
  expect(toolsErrorLink(base, 'conflict')).toBe(`${base}/admin/tools#error=conflict`);
});
