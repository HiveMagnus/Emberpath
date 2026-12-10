// The token Emberpath obtains for a console operator who is an Oathweave user: exchanged from the
// person's own token, cached, shared, and never replaced by anything else when it cannot be had.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/config/env.js';
import {
  MAX_OPERATOR_SUBJECTS,
  forgetOperatorSubject,
  operatorIamToken,
  rejectOperatorIamToken,
  rememberOperatorSubject,
  resetOperatorSubjects,
} from '../../src/security/iam-operator-token.js';

const env = {
  NODE_ENV: 'test',
  HIVE_IAM_INTERNAL_URL: 'https://identity.example.com',
  HIVE_ROUTER_IAM_CLIENT_ID: 'hive-router',
  HIVE_ROUTER_IAM_CLIENT_SECRET: 'synthetic-router-client-secret-0123456789',
  HIVE_ROUTER_IAM_PROXY_SCOPES: 'iam:users:read iam:users:write',
  HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS: false,
  HIVE_ROUTER_IAM_CA_CERT_PATH: undefined,
} as unknown as Env;

let clock = 1_800_000_000_000;
const now = () => clock;
const subject = { refreshToken: 'synthetic-person-refresh' };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const issued = (token: string, expiresIn = 300) => answer(200, { access_token: token, token_type: 'Bearer', expires_in: expiresIn });

beforeEach(() => {
  clock = 1_800_000_000_000;
  resetOperatorSubjects();
  rememberOperatorSubject('session-1', subject, clock + 86_400_000, undefined, clock);
});

describe('the operator token', () => {
  it('is not exchanged at all when EMBERPATH_IAM_BRIDGE=off', async () => {
    const fetch = vi.fn(async () => issued('delegated-1'));
    const result = await operatorIamToken('session-1', { ...env, EMBERPATH_IAM_BRIDGE: 'off' } as Env, { fetch, now });
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(fetch).not.toHaveBeenCalled();
    // legacy (the default) still exchanges.
    expect(await operatorIamToken('session-1', { ...env, EMBERPATH_IAM_BRIDGE: 'legacy' } as Env, { fetch, now })).toEqual({ ok: true, token: 'delegated-1' });
  });

  it('is exchanged from the person\'s refresh token for Oathweave\'s API, with Emberpath\'s client as the caller', async () => {
    const fetch = vi.fn(async () => issued('delegated-1'));
    expect(await operatorIamToken('session-1', env, { fetch, now })).toEqual({ ok: true, token: 'delegated-1' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://identity.example.com/api/v1/oauth/token');
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      client_id: 'hive-router',
      client_secret: 'synthetic-router-client-secret-0123456789',
      subject_token: 'synthetic-person-refresh',
      subject_token_type: 'urn:ietf:params:oauth:token-type:refresh_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'oathweave',
      // No more than the operator allowed the proxy (HIVE_ROUTER_IAM_PROXY_SCOPES).
      scope: 'iam:users:read iam:users:write',
    });
  });

  it('is cached until shortly before it expires, and shared by concurrent callers', async () => {
    let count = 0;
    const fetch = vi.fn(async () => issued(`delegated-${++count}`, 300));
    const results = await Promise.all([1, 2, 3].map(() => operatorIamToken('session-1', env, { fetch, now })));
    expect(results.map((result) => result.ok && result.token)).toEqual(['delegated-1', 'delegated-1', 'delegated-1']);
    clock += 290_000;
    expect(await operatorIamToken('session-1', env, { fetch, now })).toEqual({ ok: true, token: 'delegated-1' });
    expect(fetch).toHaveBeenCalledTimes(1);
    clock += 6_000;
    expect(await operatorIamToken('session-1', env, { fetch, now })).toEqual({ ok: true, token: 'delegated-2' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('is exchanged again after Oathweave refused the one in hand', async () => {
    let count = 0;
    const fetch = vi.fn(async () => issued(`delegated-${++count}`));
    await operatorIamToken('session-1', env, { fetch, now });
    rejectOperatorIamToken('session-1', 'some-other-token');
    expect(await operatorIamToken('session-1', env, { fetch, now })).toEqual({ ok: true, token: 'delegated-1' });
    rejectOperatorIamToken('session-1', 'delegated-1');
    expect(await operatorIamToken('session-1', env, { fetch, now })).toEqual({ ok: true, token: 'delegated-2' });
  });

  it('is per admin session: another session gets nothing from this one\'s subject', async () => {
    const fetch = vi.fn(async () => issued('delegated-1'));
    await operatorIamToken('session-1', env, { fetch, now });
    for (const other of ['session-2', undefined]) {
      expect(await operatorIamToken(other, env, { fetch, now })).toMatchObject({ ok: false, reason: 'sign-in-required' });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('when no token can be had', () => {
  it('asks for a sign-in without contacting Oathweave when no subject is held', async () => {
    const fetch = vi.fn();
    forgetOperatorSubject('session-1');
    expect(await operatorIamToken('session-1', env, { fetch, now })).toMatchObject({ ok: false, reason: 'sign-in-required' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports Oathweave\'s refusal, keeps the subject, and does not ask again for a few seconds', async () => {
    const fetch = vi.fn(async () => answer(400, { error: 'invalid_scope', error_description: 'None of the requested permissions can be delegated' }));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await operatorIamToken('session-1', env, { fetch, now })).toMatchObject({ ok: false, reason: 'refused', oauthError: 'invalid_scope' });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    clock += 5_001;
    await operatorIamToken('session-1', env, { fetch, now });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['unauthorized_client', 'unsupported_grant_type', 'invalid_target'])('explains %s as an Oathweave that does not allow the exchange', async (error) => {
    const result = await operatorIamToken('session-1', env, { fetch: async () => answer(400, { error }), now });
    expect(result).toMatchObject({ ok: false, reason: 'refused', oauthError: error });
    expect(!result.ok && result.message).toMatch(/Upgrade Oathweave/);
  });

  it('drops a subject Oathweave no longer accepts', async () => {
    const fetch = vi.fn(async () => answer(400, { error: 'invalid_request', error_description: 'subject_token is invalid, expired or revoked' }));
    expect(await operatorIamToken('session-1', env, { fetch, now })).toMatchObject({ ok: false, reason: 'refused', oauthError: 'invalid_request' });
    expect(forgetOperatorSubject('session-1')).toBeUndefined();
    clock += 60_000;
    expect(await operatorIamToken('session-1', env, { fetch, now })).toMatchObject({ ok: false, reason: 'sign-in-required' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('treats an outage as an outage, and keeps the subject', async () => {
    for (const fetch of [
      async () => { throw new Error('connect ECONNREFUSED'); },
      async () => answer(503, { error: 'unavailable' }),
      async () => answer(429, { error: 'rate_limited' }),
      async () => answer(200, { token_type: 'Bearer' }),
      async () => new Response('<html>', { status: 400 }),
    ]) {
      clock += 6_000;
      expect(await operatorIamToken('session-1', env, { fetch: fetch as typeof globalThis.fetch, now })).toMatchObject({ ok: false, reason: 'unavailable' });
    }
    clock += 6_000;
    expect(await operatorIamToken('session-1', env, { fetch: async () => issued('delegated-1'), now })).toEqual({ ok: true, token: 'delegated-1' });
  });

  it('never sends the subject or the client secret over plain HTTP', async () => {
    const fetch = vi.fn();
    const plain = { ...env, HIVE_IAM_INTERNAL_URL: 'http://127.0.0.1:4200' } as Env;
    const result = await operatorIamToken('session-1', plain, { fetch, now });
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(!result.ok && result.message).toMatch(/HTTPS/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never puts a token, the subject or the secret in what it reports', async () => {
    const results = [
      await operatorIamToken('session-1', env, { fetch: async () => answer(400, { error: 'invalid_scope', error_description: 'synthetic-person-refresh' }), now }),
      await operatorIamToken('missing', env, { now }),
    ];
    expect(JSON.stringify(results)).not.toMatch(/synthetic-person-refresh|synthetic-router-client-secret/);
  });
});

describe('the subjects Emberpath keeps', () => {
  it('end with the admin session they belong to', async () => {
    const dropped: string[] = [];
    rememberOperatorSubject('short', { refreshToken: 'short-refresh' }, clock + 1_000, undefined, clock);
    clock += 2_000;
    const fetch = vi.fn();
    expect(await operatorIamToken('short', env, { fetch, now })).toMatchObject({ ok: false, reason: 'sign-in-required' });
    expect(fetch).not.toHaveBeenCalled();
    // Storing another subject sweeps the ones whose session ran out, and hands them back to be ended.
    rememberOperatorSubject('expired', { refreshToken: 'expired-refresh' }, clock - 1, (subject) => dropped.push(subject.refreshToken), clock);
    expect(dropped).toEqual(['expired-refresh']);
  });

  it('are bounded: the oldest is dropped and handed back to be ended', () => {
    resetOperatorSubjects();
    const dropped: string[] = [];
    for (let index = 0; index <= MAX_OPERATOR_SUBJECTS; index += 1) {
      rememberOperatorSubject(`session-${index}`, { refreshToken: `refresh-${index}` }, clock + 86_400_000, (subject) => dropped.push(subject.refreshToken), clock);
    }
    expect(dropped).toEqual(['refresh-0']);
    expect(forgetOperatorSubject('session-0')).toBeUndefined();
    expect(forgetOperatorSubject(`session-${MAX_OPERATOR_SUBJECTS}`)).toEqual({ refreshToken: `refresh-${MAX_OPERATOR_SUBJECTS}` });
  });
});
