import type { Hono } from 'hono';
import * as oidc from 'openid-client';
import { ApiError, type ErrorCode } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { paths, signInErrorLink } from '../contracts/paths.ts';
import { log } from '../lib/log.ts';
import { cookies, startSession } from './session.ts';

const FLOW = 'pulse_google';

export function googleRoutes(app: Hono, { db, env }: AppDeps) {
  let discovered: Promise<oidc.Configuration> | undefined;
  function configuration() {
    if (!env.google) throw new ApiError('not_found');
    return (discovered ??= oidc
      .discovery(new URL('https://accounts.google.com'), env.google.clientId, env.google.clientSecret, undefined, {
        // Without this the ID token's signature is not checked: TLS alone is trusted.
        execute: [oidc.enableNonRepudiationChecks],
      })
      .catch((error) => {
        discovered = undefined; // try again next time
        throw error;
      }));
  }

  /** Every failure goes back to the sign-in page (R37). */
  function turnAway(error: unknown) {
    const refusal =
      error instanceof ApiError ||
      [oidc.ClientError, oidc.AuthorizationResponseError, oidc.ResponseBodyError, oidc.WWWAuthenticateChallengeError].some(
        (kind) => error instanceof kind,
      );
    const code: ErrorCode = error instanceof ApiError ? error.code : refusal ? 'unauthenticated' : 'internal';
    // A refusal is logged by its kind only: the rest can quote tokens. Anything else is our fault (R20).
    if (refusal) log.info('google sign-in refused', { reason: (error as { code?: string }).code, kind: (error as Error).name });
    else log.error('google sign-in failed', { error });
    return signInErrorLink(env.baseUrl, code);
  }

  // Not read at registration: tests build the app without settings.
  const redirectUri = () => `${env.baseUrl}/auth/google/callback`;

  app.get('/auth/google', async (c) => {
    try {
      const config = await configuration();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      cookies.set(c, env, FLOW, `${state}.${nonce}.${verifier}`, 600);
      const to = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri(),
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
      });
      return c.redirect(to.href);
    } catch (error) {
      return c.redirect(turnAway(error));
    }
  });

  app.get('/auth/google/callback', async (c) => {
    try {
      const [state, nonce, verifier] = cookies.get(c, env, FLOW)?.split('.') ?? [];
      cookies.delete(c, env, FLOW);
      if (!state || !nonce || !verifier) throw new ApiError('unauthenticated');
      const tokens = await oidc.authorizationCodeGrant(await configuration(), new URL(redirectUri() + new URL(c.req.url).search), {
        expectedState: state,
        expectedNonce: nonce,
        pkceCodeVerifier: verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims()!;
      if (claims.email_verified !== true || typeof claims.email !== 'string') throw new ApiError('unauthenticated');
      // Checked before lowercasing, which turns some other characters into plain letters (R82).
      if (!/^[\x21-\x7e]+$/.test(claims.email)) throw new ApiError('unauthenticated');
      const email = claims.email.toLowerCase();
      // Only then does Google answer for who holds the address today.
      const authoritative = email.endsWith('@gmail.com') || !!claims.hd;
      const name = typeof claims.name === 'string' && claims.name ? claims.name : email;

      await db.asPlatform(async (tx) => {
        const [known] = await tx.query<{ id: string }>('SELECT id FROM accounts WHERE google_sub = $1 FOR SHARE', [
          claims.sub,
        ]);
        if (known) return startSession(tx, env, c, known.id);
        // Nothing on conflict: a first sign-in that arrives twice finds the row the other one made.
        const [created] = await tx.query<{ id: string }>(
          `INSERT INTO accounts (email, name, google_sub, email_verified_at) VALUES ($1, $2, $3, now())
           ON CONFLICT DO NOTHING RETURNING id`,
          [email, name, claims.sub],
        );
        if (created) return startSession(tx, env, c, created.id);
        const [account] = await tx.query<{ id: string; verified: boolean; google_sub: string | null }>(
          'SELECT id, email_verified_at IS NOT NULL AS verified, google_sub FROM accounts WHERE email = $1 FOR UPDATE',
          [email],
        );
        if (!account) throw new ApiError('conflict');
        if (account.google_sub === claims.sub) return startSession(tx, env, c, account.id);
        // Another Google identity already holds this account, or Google cannot say the address is still this person's.
        if (account.verified && (account.google_sub || !authoritative)) throw new ApiError('conflict');
        if (!account.verified) {
          // Whoever signed up with this address never proved it: nothing of theirs stays.
          await tx.query('UPDATE accounts SET password_hash = NULL, name = $2, email_verified_at = now() WHERE id = $1', [
            account.id,
            name,
          ]);
          await tx.query('DELETE FROM sessions WHERE account_id = $1', [account.id]);
          await tx.query('DELETE FROM account_tokens WHERE account_id = $1', [account.id]);
        }
        await tx.query('UPDATE accounts SET google_sub = $2 WHERE id = $1', [account.id, claims.sub]);
        await startSession(tx, env, c, account.id);
      });
      return c.redirect(`${env.baseUrl}${paths.home}`);
    } catch (error) {
      return c.redirect(turnAway(error));
    }
  });
}
