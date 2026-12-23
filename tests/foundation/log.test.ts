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

  const why = (cause: unknown) => {
    vi.restoreAllMocks(); // capture reads the first line
    return capture({ error: new Error('fetch failed', { cause }) }).error.cause;
  };

  it('gives the class, code and message of an error’s cause', () => {
    const cause = Object.assign(new TypeError('connect ECONNREFUSED 127.0.0.1:5440'), { code: 'ECONNREFUSED' });
    expect(why(cause)).toEqual({ name: 'TypeError', code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5440' });
    expect(why(undefined)).toBeUndefined();
  });

  it.each([
    'Unexpected token \'l\', "leak" is not valid JSON',
    '... "a": "b" leak "c"... is not valid JSON',
    'bad answer {"a": leak}',
    'bad answer <html>leak</html>',
    'Headers.append: "Bearer leak" is an invalid header value.',
    'sent Authorization: Bearer leak',
    'sent Basic leak',
    'request to https://api.a.test/v1/leak?x=leak failed',
    'path /v1?api_key=leak',
    'client_secret: leak',
    'password=\nleak',
    'GET /x?sig=leak',
    'GET /x?code=leak',
    'pwd=leak',
    'auth=leak',
    'no route to user:leak@db.test',
    'bad value (leak)',
    'bad value [leak]',
    'bad value “leak”',
    'bad value «leak»',
    'bad value „leak“',
  ])('masks a cause that says %j', (message) => {
    expect(JSON.stringify(why(new Error(message)))).not.toContain('leak');
  });

  it('cuts a long cause, quickly', () => {
    const started = performance.now();
    expect(why(new Error('some words '.repeat(20_000))).message.length).toBeLessThanOrEqual(500);
    expect(why(new Error('x'.repeat(200_000))).message).toBe('');
    expect(why(new Error(`${'word '.repeat(98)}user:leak@db.test`)).message).not.toContain('leak');
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('leaves out everything else of a cause, a cause that is no error, and a loop', () => {
    const cause = Object.assign(new Error('refused'), { response: { body: 'leak' }, headers: 'leak', cause: new Error('leak') });
    expect(why(cause)).toEqual({ name: 'Error', message: 'refused' });
    expect(why('leak')).toBeUndefined();
    const loop = new Error('loop');
    loop.cause = loop;
    expect(why(loop)).toMatchObject({ message: 'loop' });
  });
});
