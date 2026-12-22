// Safe fetch over TLS, with a throwaway certificate made for this run: no key is committed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSafeFetch } from '../../src/connectors/safeFetch.ts';
import { fakeNet, serve } from './harness.ts';

let server: Server;
let plain: Awaited<ReturnType<typeof serve>>;
let network: ReturnType<typeof fakeNet>;
let port: number;
const names: (string | false | null)[] = [];
const trusted = tls.getCACertificates('default');

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-tls-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=a.test',
      '-addext', 'subjectAltName=DNS:a.test', '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  tls.setDefaultCACertificates([...trusted, readFileSync(cert, 'utf8')]);
  plain = await serve((_hit, res) => res.end('plain'));
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    names.push((req.socket as tls.TLSSocket).servername);
    if (req.url === '/down') return void res.writeHead(302, { location: plain.url('/', 'a.test') }).end();
    res.end('secure');
  });
  rmSync(dir, { recursive: true });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
  network = fakeNet();
  network.names.set('a.test', ['127.0.0.1']);
  network.names.set('b.test', ['127.0.0.1']);
});
afterAll(async () => {
  network?.restore();
  tls.setDefaultCACertificates(trusted);
  server?.close();
  server?.closeAllConnections();
  await plain?.close();
});

const fetch = createSafeFetch({ allowHosts: ['a.test', 'b.test'] });

describe('TLS', () => {
  it('connects to the checked address and verifies the certificate against the host name', async () => {
    expect((await fetch(`https://a.test:${port}/`)).text).toBe('secure');
    expect(names).toEqual(['a.test']);
    await expect(fetch(`https://b.test:${port}/`)).rejects.toThrow('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('does not let a Host header choose the name that is verified', async () => {
    await expect(fetch(`https://b.test:${port}/`, { headers: { Host: 'a.test' } })).rejects.toThrow();
  });

  it('refuses a redirect from https to http, also when http is allowed', async () => {
    await expect(fetch(`https://a.test:${port}/down`, { allowHttp: true })).rejects.toThrow('not allowed');
    expect(plain.hits).toEqual([]);
  });
});
