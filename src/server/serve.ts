// The web server and its end. Slack's questions outlive their requests, so closing the server does not wait for them.
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import type { Db } from '../lib/db.ts';
import { answersDone, apologise } from '../slack/events.ts';

type Address = { port: number; hostname: string };

export function serveApp(app: Hono, db: Db, address: Address, listening?: (port: number) => void) {
  let stopping = false;
  const server = serve(
    {
      ...address,
      // Connections that are kept open still bring requests. Slack sends an event again after a 503.
      fetch: (request, env) =>
        stopping ? new Response(null, { status: 503, headers: { connection: 'close' } }) : app.fetch(request, env),
    },
    (info) => listening?.(info.port),
  );

  /** Lets what runs end, then closes the database. After `answersMs` those who still wait are told to ask again. */
  async function stop(answersMs = 20_000, totalMs = 25_000): Promise<void> {
    stopping = true;
    // close() ends the connections that are idle now; one whose last answer comes later would stay for 5 s.
    const idle = setInterval(() => 'closeIdleConnections' in server && server.closeIdleConnections(), 200);
    const closed = new Promise<void>((resolve) => server.close(() => resolve())).finally(() => clearInterval(idle));
    const ended = closed.then(answersDone).then(() => db.close());
    const within = (ms: number, work: Promise<unknown>) => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const timer = setTimeout(resolve, ms, false);
      return Promise.race([work.then(() => true), promise]).finally(() => clearTimeout(timer));
    };
    if (!(await within(answersMs, ended))) await within(totalMs - answersMs, apologise());
  }
  return { server, stop };
}
