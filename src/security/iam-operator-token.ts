/**
 * Oathweave tokens for console operators who are Oathweave users (`iam-oidc` sign-in).
 *
 * Identity administration through the console must run as the person at the console, and that
 * cannot rest on anything Emberpath merely says about them. So Emberpath asks Oathweave for a
 * token that acts for that person: OAuth 2.0 Token Exchange (RFC 8693), with the person's own
 * refresh token from their console sign-in as the subject, Emberpath's `hive-router` client as
 * the authenticated actor, and Oathweave's API (`oathweave`) as the audience. Oathweave narrows
 * the token to what the person holds now, records Emberpath as the actor, and ends it with the
 * person's session.
 *
 * The subject is kept here, per admin session, in memory only: not in the session cookie, the
 * database or a log. It is gone when Emberpath restarts or the admin session ends; the operator
 * then signs in again. Without a subject, or when Oathweave refuses the exchange, there is no
 * token. Emberpath never falls back to its own client token for such an operator.
 */
import { SERVICE_TOKEN_EXPIRY_MARGIN_MS, SERVICE_TOKEN_FAILURE_BACKOFF_MS } from '@hivemagnus/hive-common/oathweave';
import type { Env } from '../config/env.js';
import type { IamOperatorSession } from './iam-oidc.js';
import { oathweaveFetch, oathweaveTokenUrl, oathweaveTokenUrlProblem, unverifiedJwtExpiry } from './oathweave-service-token.js';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const REFRESH_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:refresh_token';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** Oathweave's own API as a token-exchange audience. */
export const IAM_API_AUDIENCE = 'oathweave';
/** Admin sessions whose subject is kept; the oldest is dropped (and ended) beyond this. */
export const MAX_OPERATOR_SUBJECTS = 500;
const REQUEST_TIMEOUT_MS = 15_000;

export type OperatorTokenRefusal =
  /** No subject is held for this admin session: the operator signs in again. */
  | 'sign-in-required'
  /** Oathweave refused the exchange: the reason is in `oauthError`. */
  | 'refused'
  /** Oathweave could not be asked (network, TLS, 5xx, rate limit) or the URL is not HTTPS. */
  | 'unavailable';

export type OperatorTokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: OperatorTokenRefusal; oauthError?: string; message: string };

const BRIDGE_OFF: OperatorTokenResult = { ok: false, reason: 'unavailable', message: 'The Oathweave bridge is off (EMBERPATH_IAM_BRIDGE=off): operator tokens are not exchanged.' };

interface Entry {
  subject: IamOperatorSession;
  /** When the admin session ends (epoch ms): the subject is not kept beyond it. */
  expiresAt: number;
  token?: { value: string; expiresAt: number };
  refusal?: { result: OperatorTokenResult; until: number };
  pending?: Promise<OperatorTokenResult>;
}

export interface OperatorTokenOptions {
  /** For tests; defaults to `oathweaveFetch(env)` (the pinned Oathweave CA). */
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests only: accept a plain-HTTP token URL on a loopback address. */
  allowInsecureLoopback?: boolean;
}

const subjects = new Map<string, Entry>();

/** Called with each subject dropped because its admin session ran out or the store was full. */
type Dropped = (subject: IamOperatorSession) => void;

function prune(now: number, dropped?: Dropped): void {
  for (const [sessionId, entry] of subjects) {
    if (entry.expiresAt > now) continue;
    subjects.delete(sessionId);
    dropped?.(entry.subject);
  }
  while (subjects.size > MAX_OPERATOR_SUBJECTS) {
    const oldest = subjects.entries().next().value;
    if (!oldest) break;
    subjects.delete(oldest[0]);
    dropped?.(oldest[1].subject);
  }
}

/** Keep the Oathweave session of a console sign-in for the admin session it opened. */
export function rememberOperatorSubject(sessionId: string, subject: IamOperatorSession, expiresAt: number, dropped?: Dropped, now = Date.now()): void {
  subjects.delete(sessionId);
  subjects.set(sessionId, { subject, expiresAt });
  prune(now, dropped);
}

/** Stop keeping the subject of an admin session; returns it so its Oathweave session can be ended. */
export function forgetOperatorSubject(sessionId: string): IamOperatorSession | undefined {
  const entry = subjects.get(sessionId);
  subjects.delete(sessionId);
  return entry?.subject;
}

/** For tests. */
export function resetOperatorSubjects(): void {
  subjects.clear();
}

const SIGN_IN_REQUIRED: OperatorTokenResult = {
  ok: false,
  reason: 'sign-in-required',
  message: 'Sign in again to administer identity. Emberpath holds no Oathweave session for this console session; it is kept in memory and ends when Emberpath restarts.',
};

function refusalMessage(oauthError: string): string {
  switch (oauthError) {
    case 'invalid_scope':
      return 'Your Oathweave account holds none of the identity permissions that can be used through this console.';
    case 'unauthorized_client':
    case 'unsupported_grant_type':
    case 'invalid_target':
      return 'Oathweave does not let Emberpath obtain a token for a console operator. Upgrade Oathweave to a release with the built-in hive-router token-exchange policy, or add that policy to IAM_TOKEN_EXCHANGE_POLICIES.';
    case 'invalid_client':
      return 'Oathweave refused Emberpath\'s client credentials (HIVE_ROUTER_IAM_CLIENT_ID and HIVE_ROUTER_IAM_CLIENT_SECRET).';
    default:
      return 'Oathweave no longer accepts this console sign-in. Sign in again to administer identity.';
  }
}

async function exchange(entry: Entry, env: Env, options: OperatorTokenOptions, now: () => number): Promise<OperatorTokenResult> {
  const clientSecret = env.HIVE_ROUTER_IAM_CLIENT_SECRET;
  if (!clientSecret) return { ok: false, reason: 'unavailable', message: 'HIVE_ROUTER_IAM_CLIENT_SECRET is not set, so Emberpath cannot obtain a token for a console operator.' };
  const tokenUrl = oathweaveTokenUrl(env.HIVE_IAM_INTERNAL_URL);
  const problem = oathweaveTokenUrlProblem(tokenUrl, options.allowInsecureLoopback ? { allowInsecureLoopback: true } : {});
  if (problem) return { ok: false, reason: 'unavailable', message: `The Oathweave token URL ${problem}.` };

  let response: Response;
  let body: unknown;
  try {
    response = await (options.fetch ?? oathweaveFetch(env))(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: env.HIVE_ROUTER_IAM_CLIENT_ID,
        client_secret: clientSecret,
        subject_token: entry.subject.refreshToken,
        subject_token_type: REFRESH_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        audience: IAM_API_AUDIENCE,
        // The same ceiling an operator set for the proxy's client token. Oathweave grants the
        // ones its policy lists and the person holds.
        scope: env.HIVE_ROUTER_IAM_PROXY_SCOPES,
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.json().catch(() => null);
  } catch {
    return { ok: false, reason: 'unavailable', message: 'Oathweave could not be reached to obtain a token for the console operator.' };
  }
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (response.ok) {
    const value = record['access_token'];
    if (typeof value !== 'string' || !value) return { ok: false, reason: 'unavailable', message: 'Oathweave answered the token exchange without a token.' };
    const lifetime = typeof record['expires_in'] === 'number' && Number.isFinite(record['expires_in']) ? now() + record['expires_in'] * 1000 : null;
    entry.token = { value, expiresAt: lifetime ?? unverifiedJwtExpiry(value) ?? now() + 60_000 };
    return { ok: true, token: value };
  }
  // 4xx with an OAuth error is Oathweave's decision; anything else is an outage.
  const oauthError = typeof record['error'] === 'string' ? record['error'].toLowerCase() : undefined;
  if (!oauthError || response.status >= 500 || response.status === 429) {
    return { ok: false, reason: 'unavailable', message: 'Oathweave could not issue a token for the console operator right now.' };
  }
  return { ok: false, reason: 'refused', oauthError, message: refusalMessage(oauthError) };
}

/**
 * The token Oathweave issued for the operator of this admin session, exchanged on first use and
 * reused until shortly before it expires. Concurrent callers share one exchange, and a refusal
 * is remembered for a few seconds so a page of requests does not become a page of exchanges.
 */
export async function operatorIamToken(sessionId: string | undefined, env: Env, options: OperatorTokenOptions = {}): Promise<OperatorTokenResult> {
  // No token exchange without the Oathweave bridge: nothing is sent to Oathweave.
  if (env.EMBERPATH_IAM_BRIDGE === 'off') return BRIDGE_OFF;
  const now = options.now ?? (() => Date.now());
  const entry = sessionId ? subjects.get(sessionId) : undefined;
  if (!sessionId || !entry) return SIGN_IN_REQUIRED;
  if (entry.expiresAt <= now()) {
    subjects.delete(sessionId);
    return SIGN_IN_REQUIRED;
  }
  if (entry.token && entry.token.expiresAt - SERVICE_TOKEN_EXPIRY_MARGIN_MS > now()) return { ok: true, token: entry.token.value };
  if (entry.refusal && entry.refusal.until > now()) return entry.refusal.result;
  entry.pending ??= exchange(entry, env, options, now).then((result) => {
    delete entry.pending;
    delete entry.refusal;
    if (result.ok) return result;
    delete entry.token;
    entry.refusal = { result, until: now() + SERVICE_TOKEN_FAILURE_BACKOFF_MS };
    // Oathweave says the subject itself is no good (expired, revoked, session ended): it will
    // not become good again, so it is not kept.
    if (result.reason === 'refused' && result.oauthError === 'invalid_request' && subjects.get(sessionId) === entry) subjects.delete(sessionId);
    return result;
  });
  return entry.pending;
}

/** Oathweave answered 401 to this token: exchange again on the next call. */
export function rejectOperatorIamToken(sessionId: string | undefined, token: string): void {
  const entry = sessionId ? subjects.get(sessionId) : undefined;
  if (entry?.token?.value === token) delete entry.token;
}
