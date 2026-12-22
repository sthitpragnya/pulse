import type { ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSafeFetch } from '../../src/connectors/safeFetch.ts';
import { fakeNet, PUBLIC, serve, type Hit } from './harness.ts';

const MIB = 1024 * 1024;
const SECRET = 'invented-secret-91ac';

type Server = Awaited<ReturnType<typeof serve>>;
let a: Server;
let b: Server;
let network: ReturnType<typeof fakeNet>;

const redirect = (res: ServerResponse, location: string, status = 302) => res.writeHead(status, { location }).end();

function handler(hit: Hit, res: ServerResponse) {
  const u = new URL(hit.url, 'http://x');
  const arg = u.searchParams.get('to') ?? '';
  switch (u.pathname) {
    case '/redirect':
      return void redirect(res, arg, Number(u.searchParams.get('status') ?? 302));
    case '/chain': {
      const n = Number(u.searchParams.get('n'));
      return void (n ? redirect(res, `/chain?n=${n - 1}`) : res.end('end'));
    }
    case '/size':
      return void res.end('x'.repeat(Number(u.searchParams.get('n'))));
    case '/endless': {
      const chunk = Buffer.alloc(64 * 1024, 'x');
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once('drain', pump);
      };
      return pump();
    }
    case '/bomb':
      return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(8 * MIB, 'x')));
    case '/silent':
      return;
    case '/trickle': {
      res.writeHead(200);
      const timer = setInterval(() => res.write('x'), 500);
      return void res.on('close', () => clearInterval(timer));
    }
    case '/slow-chain': {
      const n = Number(u.searchParams.get('n'));
      const timer = setTimeout(() => (n ? redirect(res, `/slow-chain?n=${n - 1}`) : res.end('end')), 8000);
      return void res.on('close', () => clearTimeout(timer));
    }
    case '/missing':
      return void res.writeHead(404, { 'x-tool': 'yes' }).end('nope');
    default:
      return void res.end('ok');
  }
}

beforeAll(async () => {
  a = await serve(handler);
  b = await serve(handler);
});
afterAll(async () => {
  await a.close();
  await b.close();
});
beforeEach(() => {
  network = fakeNet();
  a.hits.length = 0;
  b.hits.length = 0;
});
afterEach(() => network.restore());

/** A fetch that may reach the test servers by the names a.test and b.test. */
function allowed() {
  network.names.set('a.test', ['127.0.0.1']);
  network.names.set('b.test', ['127.0.0.1']);
  return createSafeFetch({ allowHosts: ['a.test', 'b.test'] });
}
const get = { allowHttp: true };

describe('addresses', () => {
  it.each([
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '168.63.129.16',
    '100.100.100.200', '192.0.0.192', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    // other spellings of an IPv4 address
    '2130706433', '0x7f000001', '0x7f.0.0.1', '0177.0.0.1', '127.1', '0', '2852039166', '0xa8.0x3f.0x81.0x10',
    '[::1]', '[::]', '[fe80::1]', '[fd00::1]', '[fd00:ec2::254]', '[ff02::1]',
    '[::ffff:10.0.0.5]', '[::ffff:127.0.0.1]', '[::ffff:a9fe:a9fe]', '[0:0:0:0:0:ffff:a83f:8110]',
    '[64:ff9b::a9fe:a9fe]', '[2002:7f00:1::]',
  ])('refuses %s without connecting', async (host) => {
    const fetch = createSafeFetch({ allowHosts: [] });
    await expect(fetch(`http://${host}:${a.port}/`, get)).rejects.toThrow();
    await expect(fetch(`https://${host}:${a.port}/`)).rejects.toThrow();
    expect(network.dialled).toEqual([]);
    expect(a.hits).toEqual([]);
  });

  it.each([
    [['10.0.0.5']],
    [['169.254.169.254']],
    [['168.63.129.16']],
    [['::1']],
    [['::ffff:10.0.0.5']],
    [[PUBLIC, '10.0.0.5']],
    [['127.0.0.1', PUBLIC]],
    [[PUBLIC, '::1']],
  ])('refuses a name that resolves to %j', async (addresses) => {
    network.names.set('tool.test', addresses);
    const fetch = createSafeFetch({ allowHosts: [] });
    await expect(fetch(`http://tool.test:${a.port}/`, get)).rejects.toThrow();
    expect(network.dialled).toEqual([]);
    expect(a.hits).toEqual([]);
  });

  it('refuses a name that does not resolve', async () => {
    await expect(createSafeFetch({ allowHosts: [] })('https://nowhere.test/')).rejects.toThrow();
    expect(network.dialled).toEqual([]);
  });

  it('reaches a public name, keeping its Host header', async () => {
    network.names.set('tool.test', [PUBLIC]);
    const res = await createSafeFetch({ allowHosts: [] })(`http://tool.test:${a.port}/`, get);
    expect(res).toMatchObject({ status: 200, text: 'ok' });
    expect(a.hits[0]!.headers.host).toBe(`tool.test:${a.port}`);
    expect(network.dialled).toEqual([PUBLIC]);
  });

  it('connects to the address it checked when DNS changes afterwards', async () => {
    let lookups = 0;
    network.names.set('rebind.test', () => (lookups++ ? ['10.0.0.5'] : [PUBLIC]));
    const res = await createSafeFetch({ allowHosts: [] })(`http://rebind.test:${a.port}/`, get);
    expect(res.text).toBe('ok');
    expect(network.dialled).toEqual([PUBLIC]);
  });

  it('allows a listed host, by name or by address', async () => {
    expect((await allowed()(a.url('/', 'a.test'), get)).text).toBe('ok');
    expect((await createSafeFetch({ allowHosts: ['127.0.0.1'] })(a.url(), get)).text).toBe('ok');
  });

  it('allows only the listed host', async () => {
    network.names.set('other.test', ['127.0.0.1']);
    await expect(allowed()(a.url('/', 'other.test'), get)).rejects.toThrow();
    await expect(allowed()(a.url(), get)).rejects.toThrow();
    expect(a.hits).toEqual([]);
  });
});

describe('requests', () => {
  it('sends method, headers and body, and returns status, headers, text and time', async () => {
    const fetch = allowed();
    await fetch(a.url('/', 'a.test'), { ...get, method: 'POST', headers: { 'x-thing': '1' }, body: '{"n":1}' });
    expect(a.hits[0]).toMatchObject({ method: 'POST', body: '{"n":1}', headers: { 'x-thing': '1' } });
    const res = await fetch(a.url('/missing', 'a.test'), get);
    expect(res).toMatchObject({ status: 404, text: 'nope' });
    expect(res.headers.get('x-tool')).toBe('yes');
    expect(res.ms).toBeGreaterThanOrEqual(0);
  });

  it('refuses http unless allowHttp, also for a listed host', async () => {
    await expect(allowed()(a.url('/', 'a.test'))).rejects.toThrow();
    expect(a.hits).toEqual([]);
  });

  it.each(['file:///etc/hostname', 'ftp://a.test/x', 'data:text/plain,hi', 'not a url'])('refuses %s', async (url) => {
    await expect(allowed()(url, get)).rejects.toThrow();
  });
});

describe('redirects', () => {
  const via = (to: string, status?: number) =>
    a.url(`/redirect?to=${encodeURIComponent(to)}${status ? `&status=${status}` : ''}`, 'a.test');

  it.each([
    'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:1/', 'http://[::ffff:10.0.0.5]/',
    'http://inside.test/', 'file:///etc/hostname',
  ])('refuses a redirect to %s', async (to) => {
    network.names.set('inside.test', ['192.168.0.9']);
    await expect(allowed()(via(to), get)).rejects.toThrow();
    expect(network.dialled.filter((ip) => ip !== '127.0.0.1')).toEqual([]);
    expect(a.hits).toHaveLength(1);
  });

  it('refuses a redirect from a public host to a private one', async () => {
    network.names.set('tool.test', [PUBLIC]);
    const url = `http://tool.test:${a.port}/redirect?to=${encodeURIComponent(b.url())}`;
    await expect(createSafeFetch({ allowHosts: [] })(url, get)).rejects.toThrow();
    expect(b.hits).toEqual([]);
  });

  it('follows 3 redirects and no more', async () => {
    expect((await allowed()(a.url('/chain?n=3', 'a.test'), get)).text).toBe('end');
    a.hits.length = 0;
    await expect(allowed()(a.url('/chain?n=4', 'a.test'), get)).rejects.toThrow();
    expect(a.hits).toHaveLength(4);
  });

  const headers = { authorization: `Bearer ${SECRET}`, 'x-api-key': SECRET, cookie: `s=${SECRET}`, 'x-custom': SECRET };

  it('keeps headers on the same origin', async () => {
    await allowed()(via('/after'), { ...get, headers });
    expect(a.hits[1]).toMatchObject({ url: '/after', headers });
  });

  it.each([['b.test'], ['a.test']])('drops custom headers when redirected to %s on another origin', async (host) => {
    const res = await allowed()(via(b.url('/after', host)), { ...get, headers });
    expect(res.text).toBe('ok');
    expect(JSON.stringify(b.hits[0]!.headers)).not.toContain(SECRET);
  });

  it.each([301, 302, 303, 307, 308])('does not send a POST body to another host after %i', async (status) => {
    const init = { ...get, method: 'POST', headers, body: JSON.stringify({ apiKey: SECRET }) };
    await allowed()(via(b.url('/after', 'b.test'), status), init).catch(() => {});
    expect(JSON.stringify(b.hits)).not.toContain(SECRET);
  });
});

describe('limits', () => {
  it('reads a body under 1 MiB and refuses one over it', async () => {
    expect((await allowed()(a.url(`/size?n=${MIB - 1024}`, 'a.test'), get)).text).toHaveLength(MIB - 1024);
    await expect(allowed()(a.url(`/size?n=${MIB + 1024}`, 'a.test'), get)).rejects.toThrow();
  });

  it('stops reading an endless body', async () => {
    await expect(allowed()(a.url('/endless', 'a.test'), get)).rejects.toThrow();
  });

  it('never unpacks a compressed body past the limit', async () => {
    const res = await allowed()(a.url('/bomb', 'a.test'), get).catch(() => null);
    expect(res?.text.length ?? 0).toBeLessThanOrEqual(MIB);
  });

  it('gives up after 20 seconds: no answer, a trickling body, or slow redirects', async () => {
    const fetch = allowed();
    const started = Date.now();
    await Promise.all(
      ['/silent', '/trickle', '/slow-chain?n=3'].map(async (path) => {
        await expect(fetch(a.url(path, 'a.test'), get)).rejects.toThrow();
        const took = Date.now() - started;
        expect(took, path).toBeGreaterThan(15_000);
        expect(took, path).toBeLessThan(30_000);
      }),
    );
  });
});
