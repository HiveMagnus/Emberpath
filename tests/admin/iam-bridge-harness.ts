// A fake Oathweave and HiveMem (one loopback HTTPS server) and a signed-in operator, for the
// EMBERPATH_IAM_BRIDGE tests. Every request that reaches the fake is recorded.
import { vi } from 'vitest';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import { loopbackTls } from '../fixtures/loopback-tls.js';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';

export interface BridgeHarness {
  /** Requests that reached the fake Oathweave admin API (`/api/v1/…`), token requests included. */
  oathweaveCalls: () => string[];
  /** Requests that reached the fake HiveMem (`/v1/…`). */
  hiveMemCalls: () => string[];
  reset: () => void;
  /** Adds an enrolled actor with an Oathweave service account, a router client key and a HiveMem agent. */
  enrollActor: (actorId: string) => Promise<void>;
  actorState: (actorId: string) => Promise<{ enrollmentStatus: string | undefined; keyEnabled: boolean | undefined }>;
  app: () => Promise<{ request: (path: string, init?: RequestInit) => Response | Promise<Response> }>;
  cookie: () => string;
  close: () => Promise<void>;
}

export async function startBridgeHarness(bridge: 'legacy' | 'off' | undefined): Promise<BridgeHarness> {
  const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];
  const tls = loopbackTls();
  const server: Server = createServer({ cert: tls.cert, key: tls.key }, (request, response) => {
    seen.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url?.startsWith('/dashboard/')) {
        response.setHeader('cache-control', 'no-store');
        response.setHeader('link', '</v1/capabilities>; rel="help"');
        if (request.url === '/dashboard/login') {
          response.statusCode = 303;
          response.setHeader('location', '/dashboard');
          response.setHeader('set-cookie', ['hivemem_dash=fresh; HttpOnly', 'hivemem_old=; Max-Age=0']);
        }
        if (request.method === 'DELETE') response.statusCode = 403;
        return response.end(JSON.stringify({ cookie: request.headers.cookie }));
      }
      if (request.url === '/api/v1/oauth/token') return response.end(JSON.stringify({ access_token: 'synthetic-proxy-token', expires_in: 300, token_type: 'Bearer' }));
      if (request.url === '/v1/capabilities') return response.end(JSON.stringify({ credential_expiry: 'absolute-deadline' }));
      if (request.method === 'POST' && request.url === '/api/v1/service-accounts') return response.end(JSON.stringify({ id: 'sa-new', apiKey: 'synthetic-service-account-key' }));
      return response.end(JSON.stringify({ ok: true, users: [], serviceAccounts: [], systemUsers: [], agents: [], token: 'synthetic-memory-token' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const directory = mkdtempSync(join(tmpdir(), 'emberpath-iam-bridge-'));
  const secret = randomBytes(48).toString('hex');
  vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'router.db'));
  vi.stubEnv('HIVE_HOME', directory);
  vi.stubEnv('DATA_DIR', directory);
  vi.stubEnv('TRACE_DIR', join(directory, 'traces'));
  vi.stubEnv('HIVE_ROUTER_SECRET', secret);
  vi.stubEnv('HIVE_IAM_INTERNAL_URL', baseUrl);
  vi.stubEnv('HIVEMEM_INTERNAL_URL', baseUrl);
  vi.stubEnv('HIVE_ROUTER_IAM_CA_CERT_PATH', tls.caPath);
  vi.stubEnv('HIVEMEM_CA_CERT_PATH', tls.caPath);
  vi.stubEnv('HIVE_ROUTER_MEMORY_PROXY_TOKEN', 'synthetic-memory-proxy-token');
  // The bridge needs the Router's client secret; with the bridge off it must stay unset.
  if (bridge !== 'off') vi.stubEnv('HIVE_ROUTER_IAM_CLIENT_SECRET', 'synthetic-router-client-secret-0123456789');
  if (bridge) vi.stubEnv('EMBERPATH_IAM_BRIDGE', bridge);

  const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
  await ensureSqliteSchema();
  const { prisma } = await import('../../src/storage/client.js');
  const { createAdminApp } = await import('../../src/admin/app.js');

  const user = await prisma.adminUser.create({ data: { username: 'admin', passwordHash: 'obviously-fake-password-hash' } });
  await prisma.adminSession.create({ data: { sessionId: 'operator-session', userId: user.id, expiresAt: new Date(Date.now() + 600_000) } });
  const cookie = 'hive_router_admin=' + await new SignJWT({ sid: 'operator-session', username: 'admin', roles: [], permissions: ['*'], authMode: 'os' })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuedAt().setExpirationTime('10m').sign(new TextEncoder().encode(secret));
  await prisma.actorEnrollment.create({ data: { actorId: 'agent-1', ownerId: user.id, requestHash: 'synthetic', requestJson: '{}', iamId: 'sa-1', memoryId: 'agent-1', status: 'active' } });

  return {
    oathweaveCalls: () => seen.filter((entry) => entry.url.startsWith('/api/v1/')).map((entry) => `${entry.method} ${entry.url}`),
    hiveMemCalls: () => seen.filter((entry) => entry.url.startsWith('/v1/')).map((entry) => `${entry.method} ${entry.url}`),
    reset: () => { seen.length = 0; },
    enrollActor: async (actorId) => {
      await prisma.clientApiKey.create({ data: { id: `actor-key-${actorId}`, name: actorId, keyPrefix: 'sk-fake0', keyHash: 'obviously-fake-key-hash', metadataJson: JSON.stringify({ actorId }) } });
      await prisma.actorEnrollment.create({ data: { actorId, ownerId: user.id, requestHash: 'synthetic', requestJson: '{}', iamId: `sa-${actorId}`, routerKeyId: `actor-key-${actorId}`, memoryId: actorId, status: 'completed' } });
    },
    actorState: async (actorId) => ({
      enrollmentStatus: (await prisma.actorEnrollment.findUnique({ where: { actorId } }))?.status,
      keyEnabled: (await prisma.clientApiKey.findUnique({ where: { id: `actor-key-${actorId}` } }))?.enabled,
    }),
    app: async () => createAdminApp(),
    cookie: () => cookie,
    close: async () => {
      server.close();
      await prisma.$disconnect();
      globalThis.__hiveRouterPrisma = undefined;
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
      tls.cleanup();
    },
  };
}

export const actorEnrollment = {
  agentId: 'agent-2',
  displayName: 'Synthetic agent',
  iamClientId: 'synthetic-agent-client',
};
