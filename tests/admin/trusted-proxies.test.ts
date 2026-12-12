// The admin sign-in throttle follows the client behind
// a trusted proxy, and the socket peer otherwise.
import { afterAll, describe, expect, it, vi } from 'vitest';

const authenticateOsUser = vi.fn().mockResolvedValue(false);
vi.mock('../../src/security/os-auth.js', async (original) => ({ ...await original<typeof import('../../src/security/os-auth.js')>(), authenticateOsUser }));

const { createAdminApp } = await import('../../src/admin/app.js');
const { loadEnv } = await import('../../src/config/env.js');
const app = createAdminApp();
const login = (peer: string, forwardedFor?: string, username = 'admin') => app.request('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
  body: JSON.stringify({ username, password: 'wrong-password' }),
}, { incoming: { socket: { remoteAddress: peer } } });

describe('admin sign-in behind a proxy', () => {
  afterAll(() => vi.unstubAllEnvs());



  it('throttles each client behind the proxy on its own', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) await login('127.0.0.1', '203.0.113.30', 'throttled');
    const locked = await login('127.0.0.1', '203.0.113.30', 'throttled');
    expect(locked.status).toBe(429);
    const other = await login('127.0.0.1', '203.0.113.31', 'throttled');
    expect(other.status).toBe(401);
  });

  it('ignores the header from every peer with none', async () => {
    const env = loadEnv();
    env.EMBERPATH_TRUSTED_PROXIES = 'none';
    try {
      for (let i = 0; i < 5; i++) await login('127.0.0.1', '203.0.113.12', 'direct');
      expect((await login('127.0.0.1', '203.0.113.13', 'direct')).status).toBe(429);
    } finally {
      env.EMBERPATH_TRUSTED_PROXIES = 'loopback';
    }
  });
});
