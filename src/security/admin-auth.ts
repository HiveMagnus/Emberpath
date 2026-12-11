import type { AdminUser } from '../generated/prisma/client.js';
import { SignJWT, jwtVerify } from 'jose';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Context, Next } from 'hono';
import { clientAddress } from './client-address.js';
import { createHash, randomUUID } from 'node:crypto';
import { configuredOathweaveVerifier, linkedLocalId, parseAccountLinks, type OathweaveIdentity } from './admin-identity.js';
import { audienceServerId, oathweaveAudience } from './oathweave-audience.js';
import { loadEnv } from '../config/env.js';
import { expandAdminPermissions } from './admin-permissions.js';
import { authenticateIamOidcUser, endIamOperatorSession, type IamMfaRequired, type IamOperatorSession, type IamSignInOptions } from './iam-oidc.js';
import { forgetOperatorSubject, rememberOperatorSubject } from './iam-operator-token.js';
import { EXTERNALLY_MANAGED_PASSWORD_HASH, authenticateOsUser, isAllowedAdminUser } from './os-auth.js';
import { prisma } from '../storage/client.js';
import type { AppVariables } from '../types/app.js';

const SESSION_COOKIE = 'hive_router_admin';
const SESSION_TTL_SECONDS = 60 * 60 * 24;

function configuredAgentServer(): string | undefined {
  return audienceServerId(oathweaveAudience(process.env.OATHWEAVE_AUDIENCE));
}

async function resolveResourceUser(identity: OathweaveIdentity): Promise<AdminUser | null> {
  const agentServer = configuredAgentServer();
  if (agentServer && identity.agentServerId !== agentServer) return null;
  const links = parseAccountLinks(process.env.EMBERPATH_OATHWEAVE_IDENTITIES_JSON ?? '[]');
  const mapped = links.find(link => link.issuer === identity.issuer && link.subject === identity.subject);
  if (mapped) return prisma.adminUser.findUnique({ where: { id: linkedLocalId(links, identity) } });
  if (!agentServer || !identity.permissions.some(permission => permission.startsWith('router:'))) return null;
  // Only a verified, scoped Ops identity can create a linked actor. It has no local password.
  const digest = createHash('sha256').update(JSON.stringify([identity.issuer, identity.subject])).digest('hex');
  const id = 'oathweave-' + digest;
  const username = 'oathweave-' + digest.slice(0, 22);
  const user = await prisma.adminUser.upsert({ where: { id }, update: {},
    create: { id, username, displayName: identity.displayName.slice(0, 200), passwordHash: EXTERNALLY_MANAGED_PASSWORD_HASH } });
  return user.username === username && user.passwordHash === EXTERNALLY_MANAGED_PASSWORD_HASH ? user : null;
}

export interface AuthenticatedAdmin {
  user: AdminUser;
  roles: string[];
  permissions: string[];
  authMode: 'os' | 'iam-oidc';
  /** The IAM user id (`sub`) behind an iam-oidc session; IAM uses it to check the acting person. */
  iamSubject?: string;
  sessionId?: string;
  authenticatedAt?: number;
  /** Direct resource credentials cannot invoke retained suite proxy/coordinator APIs. */
  resourceAuthorization?: boolean;
  /**
   * Only on the result of a fresh iam-oidc sign-in: the Oathweave session it opened.
   * `createAdminSession` keeps it on the server for the admin session it creates.
   */
  iamOperatorSession?: IamOperatorSession;
}

function getJwtSecret(): Uint8Array {
  return new TextEncoder().encode(loadEnv().HIVE_ROUTER_SECRET);
}

/** End an Oathweave session nobody will use; never lets a sign-in or sign-out fail. */
function endOperatorSession(session: IamOperatorSession): void {
  void endIamOperatorSession(session).catch(() => undefined);
}


export async function createAdminSession(principal: AuthenticatedAdmin, context: Context<{ Variables: AppVariables }>): Promise<void> {
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  await prisma.adminSession.create({
    data: {
      sessionId,
      userId: principal.user.id,
      expiresAt,
      ipAddress: (await clientAddress(context, loadEnv().EMBERPATH_TRUSTED_PROXIES)) ?? null,
      userAgent: context.req.header('user-agent') ?? null,
    },
  });
  // The operator's Oathweave session stays on the server, tied to this admin session and never
  // in the cookie. Identity administration exchanges it for a token that acts for this person.
  if (principal.iamOperatorSession) rememberOperatorSubject(sessionId, principal.iamOperatorSession, expiresAt.getTime(), endOperatorSession);

  const permissions = expandAdminPermissions(principal.authMode, principal.roles, principal.permissions);
  const token = await new SignJWT({ sid: sessionId, username: principal.user.username, roles: principal.roles, permissions, authMode: principal.authMode, ...(principal.iamSubject ? { iamSub: principal.iamSubject } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(principal.user.id)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(getJwtSecret());

  setCookie(context, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Strict',
    secure: loadEnv().NODE_ENV !== 'development',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

export async function destroyAdminSession(context: Context<{ Variables: AppVariables }>): Promise<void> {
  const token = getCookie(context, SESSION_COOKIE);
  if (token) {
    try {
      const verified = await jwtVerify(token, getJwtSecret());
      const sessionId = typeof verified.payload.sid === 'string' ? verified.payload.sid : null;
      if (sessionId) {
        await prisma.adminSession.updateMany({
          where: { sessionId },
          data: { revokedAt: new Date() },
        });
        const operatorSession = forgetOperatorSubject(sessionId);
        if (operatorSession) endOperatorSession(operatorSession);
      }
    } catch {
      // Ignore invalid cookies during logout.
    }
  }

  deleteCookie(context, SESSION_COOKIE, { path: '/' });
}

export function isMfaRequired(result: AuthenticatedAdmin | IamMfaRequired | null): result is IamMfaRequired {
  return result !== null && 'mfaRequired' in result;
}

export async function authenticateAdmin(
  username: string,
  password: string,
  options: IamSignInOptions = {},
): Promise<AuthenticatedAdmin | IamMfaRequired | null> {
  if (configuredAgentServer()) return null;
  const env = loadEnv();
  if (env.HIVE_ROUTER_AUTH_MODE === 'iam-oidc') {
    const iamUser = await authenticateIamOidcUser(username, password, env, { ...options, keepSession: true });
    if (iamUser && 'mfaRequired' in iamUser) {
      // Only the allowlist decides who may continue; do not reveal more to anyone else.
      return isAllowedAdminUser(username) ? iamUser : null;
    }
    if (!iamUser || !isAllowedAdminUser(iamUser.username)) {
      if (iamUser?.operatorSession) endOperatorSession(iamUser.operatorSession);
      return null;
    }

    const user = await prisma.adminUser.upsert({
      where: { username: iamUser.username },
      update: {
        displayName: iamUser.displayName,
      },
      create: {
        username: iamUser.username,
        displayName: iamUser.displayName,
        passwordHash: EXTERNALLY_MANAGED_PASSWORD_HASH,
      },
    });
    return {
      user,
      roles: iamUser.roles,
      permissions: expandAdminPermissions('iam-oidc', iamUser.roles, iamUser.permissions),
      authMode: 'iam-oidc',
      iamSubject: iamUser.subject,
      ...(iamUser.operatorSession ? { iamOperatorSession: iamUser.operatorSession } : {}),
    };
  }

  if (!(await authenticateOsUser(username, password))) {
    return null;
  }

  const user = await prisma.adminUser.upsert({
    where: { username },
    update: {
      displayName: username,
    },
    create: {
      username,
      displayName: username,
      passwordHash: EXTERNALLY_MANAGED_PASSWORD_HASH,
    },
  });
  return {
    user,
    roles: ['router-admin'],
    permissions: ['*'],
    authMode: 'os',
  };
}

export async function requireAdminAuth(
  context: Context<{ Variables: AppVariables }>,
  next: Next,
): Promise<Response | void> {
  const user = await verifyAdminSession(context);
  if (!user) {
    return context.json({ error: 'Unauthorized' }, 401);
  }
  if (user.resourceAuthorization && context.req.path.startsWith('/api-docs/')) {
    return context.json({ error: 'PRODUCT_API_REQUIRED', message: 'Use the permission-protected /api/docs routes.' }, 403);
  }

  context.set('adminUser', user.user);
  context.set('adminRoles', user.roles);
  context.set('adminPermissions', user.permissions);
  await next();
}

export async function verifyAdminSession(
  context: Context<{ Variables: AppVariables }>,
): Promise<AuthenticatedAdmin | null> {
  const authorization = context.req.header('authorization');
  if (authorization) {
    try {
      if (!authorization.startsWith('Bearer ')) return null;
      const verify = configuredOathweaveVerifier();
      if (!verify) return null;
      const identity = await verify(authorization.slice(7));
      const user = await resolveResourceUser(identity);
      if(!user)return null;
      return {user,roles:identity.roles,permissions:identity.permissions,authMode:'iam-oidc',iamSubject:identity.subject,resourceAuthorization:true,
        sessionId:identity.sessionId,...(identity.authenticatedAt!==undefined?{authenticatedAt:identity.authenticatedAt}:{})};
    } catch { return null; }
  }
  if (configuredAgentServer()) return null;
  const token = getCookie(context, SESSION_COOKIE);
  if (!token) {
    return null;
  }

  try {
    const verified = await jwtVerify(token, getJwtSecret());
    const sessionId = typeof verified.payload.sid === 'string' ? verified.payload.sid : null;
    const userId = typeof verified.payload.sub === 'string' ? verified.payload.sub : null;
    if (!sessionId || !userId) {
      return null;
    }

    const session = await prisma.adminSession.findFirst({
      where: {
        sessionId,
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      include: { user: true },
    });

    if (!session) {
      return null;
    }

    const roles = Array.isArray(verified.payload.roles) ? verified.payload.roles.filter((role): role is string => typeof role === 'string') : [];
    const permissions = Array.isArray(verified.payload.permissions) ? verified.payload.permissions.filter((permission): permission is string => typeof permission === 'string') : [];
    const authMode = verified.payload.authMode === 'iam-oidc' ? 'iam-oidc' : 'os';
    const iamSubject = authMode === 'iam-oidc' && typeof verified.payload.iamSub === 'string' ? verified.payload.iamSub : undefined;
    return {
      user: session.user,
      sessionId,
      authenticatedAt: session.createdAt.getTime(),
      roles,
      permissions: expandAdminPermissions(authMode, roles, permissions),
      authMode,
      ...(iamSubject ? { iamSubject } : {}),
    };
  } catch {
    return null;
  }
}
