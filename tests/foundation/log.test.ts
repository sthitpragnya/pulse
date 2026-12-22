import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../src/lib/log.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function capture(fields: object) {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  log.error('failed', fields);
  return JSON.parse(error.mock.calls[0]![0] as string);
}

describe('log', () => {
  it('wraps an Error passed as fields, keeping message and stack but not detail', () => {
    const out = capture(Object.assign(new Error('duplicate'), { code: '23505', detail: 'Key (email)=(a@b.test)' }));
    expect(out).toMatchObject({ msg: 'failed', error: { message: 'duplicate', code: '23505' } });
    expect(out.error.stack).toContain('duplicate');
    expect(JSON.stringify(out)).not.toContain('a@b.test');
  });

  it('redacts cookies', () => {
    const out = capture({ headers: { cookie: 'sid=leak', 'Set-Cookie': 'sid=leak' } });
    expect(JSON.stringify(out)).not.toContain('leak');
  });
});
