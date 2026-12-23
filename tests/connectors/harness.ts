// Local HTTP servers, a fake DNS and a dial recorder. Nothing here ever leaves the machine.
import dns from 'node:dns';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net, { isIP, type AddressInfo } from 'node:net';

export type Hit = { method: string; url: string; headers: IncomingMessage['headers']; body: string };

export async function serve(handler: (hit: Hit, res: ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const hit = { method: req.method!, url: req.url!, headers: req.headers, body };
      hits.push(hit);
      handler(hit, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    hits,
    port,
    url: (path = '/', host = '127.0.0.1') => `http://${host}:${port}${path}`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** Looks like a public address. A connection to it lands on the local server instead. */
export const PUBLIC = '93.184.216.34';

/**
 * Names in `names` resolve as listed (a function is asked on every lookup); other `.test` names do not exist.
 * `dialled` lists every address a socket tried to reach. Only PUBLIC and loopback are ever really connected.
 */
export function fakeNet() {
  const names = new Map<string, string[] | (() => string[])>();
  const dialled: string[] = [];
  const realLookup = dns.lookup;
  const realPromise = dns.promises.lookup;
  const realConnect = net.Socket.prototype.connect;

  const answer = (host: string) => {
    const entry = names.get(host);
    if (!entry && !host.endsWith('.test')) return null;
    const list = typeof entry === 'function' ? entry() : (entry ?? []);
    return list.map((address) => ({ address, family: isIP(address) }));
  };
  const missing = (host: string) => Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });

  dns.lookup = ((host: string, options: any, callback?: any) => {
    if (typeof options === 'function') [callback, options] = [options, {}];
    const found = answer(host);
    if (!found) return (realLookup as any)(host, options, callback);
    process.nextTick(() => {
      if (!found.length) callback(missing(host));
      else if (options?.all) callback(null, found);
      else callback(null, found[0]!.address, found[0]!.family);
    });
  }) as typeof dns.lookup;
  dns.promises.lookup = (async (host: string, options?: any) => {
    const found = answer(host);
    if (!found) return (realPromise as any)(host, options);
    if (!found.length) throw missing(host);
    return options?.all ? found : found[0];
  }) as typeof dns.promises.lookup;

  /** Records the address and returns where to really connect, or null to refuse. */
  const dial = (address: string) => {
    dialled.push(address);
    if (address === PUBLIC) return '127.0.0.1';
    return address === '127.0.0.1' || address === '::1' ? address : null;
  };
  net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    const options = Array.isArray(args[0]) ? args[0][0] : typeof args[0] === 'object' ? args[0] : null;
    if (options && !options.path) {
      const host: string = options.host || 'localhost';
      if (isIP(host)) {
        const to = dial(host);
        options.host = to ?? '127.0.0.1';
        if (!to) options.port = 1;
      } else {
        const lookup = options.lookup ?? dns.lookup;
        options.lookup = (name: string, opts: any, callback: any) =>
          lookup(name, opts, (error: Error | null, address: any, family: number) => {
            if (error) return callback(error);
            const list = Array.isArray(address) ? address : [{ address, family }];
            const to = list.map((a) => ({ address: dial(a.address), family: isIP(a.address) }));
            if (to.some((a) => !a.address)) return callback(new Error('refused by the test network'));
            if (Array.isArray(address)) callback(null, to);
            else callback(null, to[0]!.address, to[0]!.family);
          });
      }
    }
    return (realConnect as any).apply(this, args);
  } as typeof realConnect;
  syncBuiltinESMExports();

  return {
    names,
    dialled,
    restore() {
      dns.lookup = realLookup;
      dns.promises.lookup = realPromise;
      net.Socket.prototype.connect = realConnect;
      syncBuiltinESMExports();
    },
  };
}
