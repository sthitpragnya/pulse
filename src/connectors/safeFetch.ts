// The only way a connector reaches the network. Its errors are our own words, so they can be shown (R57).
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, request } from 'undici';
import { SourceError, type SafeFetch } from '../contracts/connector.ts';

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
/** Cloud-internal services at addresses that look public (Azure), or that a future ipaddr.js might call so. */
const INTERNAL = new Set(['168.63.129.16', '192.0.0.192']);

function isPublic(address: string): boolean {
  const ip = ipaddr.parse(address);
  if (ip.range() !== 'unicast' || INTERNAL.has(ip.toString())) return false;
  // IPv6 only within 2000::/3: ipaddr.js also calls old and unassigned blocks, such as ::7f00:1, unicast.
  return ip.kind() === 'ipv4' || ((ip as ipaddr.IPv6).parts[0]! & 0xe000) === 0x2000;
}

const bare = (host: string) => host.replace(/^\[|\]$/g, '');
const refused = () => new SourceError('That address is not allowed');

/** allowHosts: URL hostnames that may be private (PULSE_ALLOW_PRIVATE_HOSTS, development only). */
export function createSafeFetch({ allowHosts }: { allowHosts: string[] }): SafeFetch {
  const allowed = new Set(allowHosts.map((h) => bare(h.toLowerCase())));

  return async (address, init = {}) => {
    const started = Date.now();
    const signal = AbortSignal.timeout(TIMEOUT_MS); // the whole call, redirects and DNS included
    const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    aborted.catch(() => {});

    let method = (init.method ?? 'GET').toUpperCase();
    let body = init.body;
    // Host is ours to set: undici would take the name it verifies the certificate against from it.
    let headers = Object.entries(init.headers ?? {}).filter(([k]) => !/^(host|accept-encoding)$/i.test(k));

    try {
      if (!URL.canParse(address)) throw new SourceError('Not a valid address');
      let url = new URL(address);
      for (let hop = 0; ; hop++) {
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && init.allowHttp)) throw refused();
        if (url.username || url.password) throw refused();

        const host = bare(url.hostname);
        const found = isIP(host)
          ? [{ address: host, family: isIP(host) }]
          : await Promise.race([lookup(host, { all: true }), aborted]);
        if (!found.length || (!allowed.has(host) && !found.every((a) => isPublic(a.address)))) throw refused();

        // The connection may only use what was just checked: a second DNS answer is never asked for.
        const pinned: LookupFunction = (_name, options, callback) =>
          options.all ? callback(null, found) : callback(null, found[0]!.address, found[0]!.family);
        const agent = new Agent({ connect: { lookup: pinned } });
        try {
          const res = await request(url, {
            dispatcher: agent,
            method,
            headers: { ...Object.fromEntries(headers), 'accept-encoding': 'identity' },
            body,
            signal,
          });
          res.body.on('error', () => {}); // an unread body is destroyed with the agent

          const location = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && typeof location === 'string') {
            if (hop === MAX_REDIRECTS) throw new SourceError('Too many redirects');
            const next = new URL(location, url);
            if (url.protocol === 'https:' && next.protocol !== 'https:') throw refused();
            if ((res.statusCode === 303 && method !== 'HEAD') || (res.statusCode < 303 && method === 'POST')) {
              method = 'GET';
              body = undefined;
              headers = headers.filter(([k]) => !/^content-/i.test(k));
            }
            // Any header or body may carry a key: none follows to another origin.
            if (next.origin !== url.origin) {
              headers = [];
              body = undefined;
            }
            url = next;
            continue;
          }

          if (![undefined, 'identity'].includes(res.headers['content-encoding'] as string | undefined))
            throw new SourceError('The answer is compressed, which was not asked for');
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of res.body) {
            size += (chunk as Buffer).length;
            if (size > MAX_BYTES) throw new SourceError('The answer is larger than 1 MiB');
            chunks.push(chunk as Buffer);
          }
          return {
            status: res.statusCode,
            headers: new Headers(
              Object.entries(res.headers).flatMap(([k, v]) => [v ?? []].flat().map((x): [string, string] => [k, x])),
            ),
            text: new TextDecoder().decode(Buffer.concat(chunks)),
            ms: Date.now() - started,
          };
        } finally {
          await agent.destroy();
        }
      }
    } catch (error) {
      if (error instanceof SourceError) throw error;
      if (signal.aborted) throw new SourceError('The tool took too long to answer');
      // Only the code: a message can quote a header or the address, keys and all.
      const code = (error as { code?: unknown }).code;
      throw new SourceError(
        `Could not reach the tool${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''}`,
      );
    }
  };
}
