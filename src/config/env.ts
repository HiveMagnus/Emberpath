import { OATHWEAVE_JWKS_MAX_STALE_MS } from '@hivemagnus/hive-common/oathweave';
import { EMBERPATH_OATHWEAVE_AUDIENCE, isOathweaveAudience, OATHWEAVE_AUDIENCE_ERROR } from '../security/oathweave-audience.js';
import { config as loadDotEnv } from 'dotenv';
import { DEFAULT_TRUSTED_PROXIES, isValidTrustedProxies, TRUSTED_PROXIES_ERROR } from '../security/client-address.js';
import { oathweaveTokenUrl, oathweaveTokenUrlProblem } from '../security/oathweave-service-token.js';
import { endpointProblem } from '@hivemagnus/hive-common/oathweave';
import { join, resolve } from 'node:path';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { z } from 'zod';
import { explicitEnvFileLoaded } from './env-file.js';
import { DEFAULT_ADMIN_PORT, DEFAULT_API_PORT } from './defaults.js';
import { defaultDataDir } from './paths.js';
import { SQLITE_DATABASE_URL_ERROR } from '../storage/sqlite-path.js';

// Without an explicit --env-file, keep the historical lookup of `.env` (and the
// overriding `.env.apikeys`) in the working directory.
if (!explicitEnvFileLoaded()) {
  const envPath = resolve(process.cwd(), '.env');
  const secretEnvPath = resolve(process.cwd(), '.env.apikeys');
  loadDotEnv({ path: envPath, quiet: true });
  if (existsSync(secretEnvPath)) {
    loadDotEnv({ path: secretEnvPath, override: true, quiet: true });
  }
}

export { DEFAULT_ADMIN_PORT, DEFAULT_API_PORT };

const portSchema = z.coerce.number().int().min(1).max(65535);
const byteLimitSchema = z.coerce.number().int().min(1024);
const optionalUrlSchema = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.url().optional(),
);
const optionalSecretSchema = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(24).optional(),
);
const optionalProxyTokenSchema = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(8).optional(),
);
const optionalStringSchema = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().optional(),
);
/**
 * HIVEXUI_URL: where the retired UI paths redirect. It must be an absolute
 * http(s) URL without credentials or a fragment; the normalized form is stored.
 */
export const HIVEXUI_URL_ERROR = 'HIVEXUI_URL must be an absolute http(s) URL';
export function normalizeHiveXuiUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.hash || value.includes('#')) return null;
  return url.toString();
}
const hiveXuiUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().transform((value, context) => {
    const normalized = normalizeHiveXuiUrl(value.trim());
    if (normalized === null) {
      context.addIssue({ code: 'custom', message: HIVEXUI_URL_ERROR });
      return z.NEVER;
    }
    return normalized;
  }).optional(),
);
const booleanStringSchema = z
  .string()
  .optional()
  .transform((value) => value === 'true');

const defaultIamProxyScopes = [
  'iam:policy:write',
  'iam:users:read',
  'iam:users:write',
  'iam:users:delete',
  'iam:roles:read',
  'iam:roles:write',
  'iam:sa:read',
  'iam:sa:write',
  'iam:sa:delete',
  'iam:clients:read',
  'iam:clients:write',
  'iam:groups:read',
  'iam:groups:write',
  'iam:audit:read',
  'iam:sessions:revoke',
  'iam:system:login',
  'iam:tokens:introspect',
].join(' ');

export const envSchema = z.object({
  HIVE_REHEARSAL: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  HIVE_AUTO_MIGRATE: z.string().default('false'),
  HIVE_UPDATE_CHECK: z.string().default('false'),
  HIVE_AUTO_UPGRADE: z.string().default('false'),
  HIVE_UI_UPGRADE: z.string().default('false'),
  HIVE_COMPOSE_UPGRADE_SUPERVISOR: z.string().default('false'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  HOST: z.string().default('127.0.0.1'),
  API_HOST: z.string().optional(),
  ADMIN_HOST: z.string().optional(),
  API_PORT: portSchema.default(DEFAULT_API_PORT),
  ADMIN_PORT: portSchema.default(DEFAULT_ADMIN_PORT),
  // Public URLs default to localhost on the configured ports, with the scheme
  // following the TLS configuration (see the transform below).
  PUBLIC_API_URL: optionalUrlSchema,
  PUBLIC_ADMIN_URL: optionalUrlSchema,
  HIVE_UI_PUBLIC_URL: optionalUrlSchema,
  HIVEXUI_URL: hiveXuiUrlSchema,
  HIVE_SKILLS_INTERNAL_URL: z.url().optional(),
  HIVE_SKILLS_PUBLIC_URL: z.url().optional(),
  HIVEMEM_INTERNAL_URL: z.url().default('http://127.0.0.1:18790'),
  HIVEMEM_PUBLIC_URL: optionalUrlSchema,
  HIVEMEM_CA_CERT_PATH: z.string().optional(),
  HIVE_ROUTER_MEMORY_PROXY_TOKEN: optionalProxyTokenSchema,
  // Self-renewing HiveMem credential: an Oathweave machine client whose short-lived
  // client_credentials tokens (audience hivemem) are fetched and refreshed in-process.
  EMBERPATH_HIVEMEM_CLIENT_ID: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u, { error: 'must be an Oathweave client ID' }).optional(),
  ),
  EMBERPATH_HIVEMEM_CLIENT_SECRET: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(32).max(512).optional(),
  ),
  EMBERPATH_HIVEMEM_SCOPE: z.string().trim().min(1).default('hivemem:admin:all'),
  EMBERPATH_HIVEMEM_TOKEN_URL: optionalUrlSchema,
  HIVE_IAM_INTERNAL_URL: z.url().default('http://127.0.0.1:4200'),
  HIVE_IAM_PUBLIC_URL: optionalUrlSchema,
  HIVE_STATUS_ALLOW_INSECURE_TLS: booleanStringSchema.prefault('false'),
  HIVE_ROUTER_AUTH_MODE: z.enum(['os', 'iam-oidc']).default('os'),
  // The one audience accepted on Oathweave user tokens for the admin API (emberpath@<serverId> on a v4 Agent server).
  OATHWEAVE_AUDIENCE: z.preprocess(
    (value) => (typeof value === 'string' ? (value.trim() === '' ? undefined : value.trim()) : value),
    z.string().refine(isOathweaveAudience, { error: OATHWEAVE_AUDIENCE_ERROR }).default(EMBERPATH_OATHWEAVE_AUDIENCE),
  ),
  // Emberpath's bridge into Oathweave's admin API (the /api/iam/* proxy, actor service accounts,
  // operator token exchange, password relay). `off` removes it, as a suite v4 Agent server needs.
  EMBERPATH_IAM_BRIDGE: z.enum(['legacy', 'off']).default('legacy'),
  // Deprecated Oathweave password relay (iam-oidc /api/auth/login, /api/auth/reauthenticate). Off: both answer 410.
  EMBERPATH_PASSWORD_RELAY: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EMBERPATH_STEP_UP_MAX_AGE_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
  // How long a sign-in (or step-up) counts as recent for credential and policy changes. Reads never need one.
  EMBERPATH_RECENT_AUTH_SECONDS: z.coerce.number().int().min(60).max(43200).default(900),
  EMBERPATH_STEP_UP_AUDIENCES: z.string().optional().refine(
    value => value === undefined || value.split(',').map(item => item.trim()).filter(Boolean).every(item => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item)),
    { error: 'EMBERPATH_STEP_UP_AUDIENCES must be comma-separated Oathweave client IDs' },
  ),
  HIVE_ROUTER_IAM_CLIENT_ID: z.string().min(1).default('hive-router'),
  HIVE_ROUTER_IAM_CLIENT_SECRET: optionalSecretSchema,
  HIVE_ROUTER_IAM_REDIRECT_URI: optionalUrlSchema,
  HIVE_ROUTER_IAM_SCOPES: z.string().default('openid profile email'),
  HIVE_ROUTER_IAM_PROXY_SCOPES: z.string().default(defaultIamProxyScopes),
  HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS: booleanStringSchema.prefault('false'),
  HIVE_ROUTER_IAM_CA_CERT_PATH: z.string().optional(),
  HIVE_ROUTER_IAM_JWKS_REFRESH_MS: z.coerce.number().int().min(1_000).default(5 * 60_000),
  HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS: z.coerce.number().int().min(1_000).default(15 * 60_000),
  HIVE_ROUTER_IAM_ISSUER: z.string().min(1).default('hive-iam'),
  HIVE_ROUTER_IAM_AUDIENCE: z.string().min(1).default('hive-router'),
  HIVE_ROUTER_SECURITY_EXPORTER_CLIENT_ID: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).default('security-exporter'),
  // Router state defaults to ${HIVE_HOME:-~/.hive}/router (see the transform).
  HIVE_HOME: optionalStringSchema,
  DATABASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().startsWith('file:', { error: SQLITE_DATABASE_URL_ERROR }).optional(),
  ),
  DATA_DIR: optionalStringSchema,
  TRACE_DIR: optionalStringSchema,
  TLS_CERT_PATH: optionalStringSchema,
  TLS_KEY_PATH: optionalStringSchema,
  REQUIRE_TLS: booleanStringSchema,
  HIVE_ROUTER_SECRET: z.string().min(32),
  HIVE_ROUTER_ADMIN_USERS: z.string().default('admin'),
  EMBERPATH_INITIAL_ADMIN_IDENTITIES_JSON: z.string().optional(),
  HIVE_ROUTER_OS_AUTH_COMMAND: z.string().optional(),
  HIVE_ROUTER_METRICS_TOKEN: optionalSecretSchema,
  HIVE_ROUTER_CLI_TOKEN: z.string().optional(),
  SEED_CLIENT_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  HIVE_TYPESAFE_AI_KEY: z.string().trim().min(1).optional(),
  HIVE_TYPESAFE_AI_MODEL: z.string().trim().min(1).default("jev-latest"),
  HIVE_ROUTER_OPENROUTER_KEY: z.string().trim().min(1).optional(),
  HIVE_ROUTER_DECISION_MODEL: z.string().min(1).default("~typesafe/jev-latest"),
  HIVE_ROUTER_DECISION_MODE: z.enum(["off", "shadow"]).default("shadow"),
  HIVE_ROUTER_DECISION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  // Public POST /v1/decisions only (unrelated to the shadow decision model above):
  // when true, startup seeds Jev provider records from the shadow keys.
  EMBERPATH_DECISIONS_JEV_ENABLED: booleanStringSchema.prefault('false'),
  // Inference plane: no provider retry, backoff wait or failover starts later than this many
  // milliseconds after the request arrived (an earlier x-hive-execution deadline_ms wins).
  EMBERPATH_REQUEST_DEADLINE_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(300_000),
  // Proxies whose X-Forwarded-For names the admin client (sign-in throttling, session records,
  // the address forwarded to Oathweave and HiveMem): IPs, CIDRs, host names, loopback or none.
  EMBERPATH_TRUSTED_PROXIES: z.string().default(DEFAULT_TRUSTED_PROXIES).refine(isValidTrustedProxies, { error: TRUSTED_PROXIES_ERROR }),
  // Per-provider wait queue for a concurrency slot: at most this many waiting requests and this
  // long a wait (0 = no limit). A request turned away tries the next candidate.
  EMBERPATH_PROVIDER_QUEUE_MAX: z.coerce.number().int().min(0).max(1_000_000).default(512),
  EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(0).max(3_600_000).default(3_600_000),
  // Requests one client key may have running at once (waiting for a provider slot included)
  // when its metadata sets no quota.maxInFlight; 0 = no limit.
  EMBERPATH_KEY_MAX_IN_FLIGHT: z.coerce.number().int().min(0).max(1_000_000).default(64),
  // A relayed stream is cut when its client takes no data for this long (0 = never). The
  // timer runs only while data is waiting for the client, never while the provider generates.
  EMBERPATH_CLIENT_STALL_TIMEOUT_MS: z.coerce.number().int().min(0).max(3_600_000).default(120_000),
  // Longest a relayed stream may run at all (0 = no limit, the default).
  EMBERPATH_STREAM_MAX_LIFETIME_MS: z.coerce.number().int().min(0).max(86_400_000).default(0),
  // Circuit breaker: this many failures within the window open a provider's circuit for the
  // open period; then one trial request decides whether it closes or opens again.
  EMBERPATH_CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(1_000).default(3),
  EMBERPATH_CIRCUIT_WINDOW_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(60_000),
  EMBERPATH_CIRCUIT_OPEN_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(30_000),
  // Upstream response headers relayed to API clients: `allowlist` (content and retry headers,
  // plus the upstream request ID and rate limits renamed under x-emberpath-upstream-) or
  // `passthrough` (every header except hop-by-hop ones and cookies, the 2.7.0 behaviour).
  EMBERPATH_UPSTREAM_RESPONSE_HEADERS: z.enum(['allowlist', 'passthrough']).default('allowlist'),
  EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW: z.string().default(''),
  // Client request headers forwarded to providers: `allowlist` (content negotiation, user
  // agent, idempotency, trace context and the provider APIs' own option headers) or
  // `passthrough` (every header except credentials, hop-by-hop, proxy and suite-internal
  // ones, the behaviour before this setting).
  EMBERPATH_UPSTREAM_REQUEST_HEADERS: z.enum(['allowlist', 'passthrough']).default('allowlist'),
  EMBERPATH_UPSTREAM_REQUEST_HEADER_ALLOW: z.string().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrlSchema,
  PROMETHEUS_PREFIX: z.string().default('hive_router_'),
  DEFAULT_TRACE_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
  MAX_REQUEST_BODY_BYTES: byteLimitSchema.default(64 * 1024 * 1024),
  MAX_ADMIN_BODY_BYTES: byteLimitSchema.default(2 * 1024 * 1024),
  MAX_TRACE_BODY_BYTES: byteLimitSchema.default(1024 * 1024),
  CAPTURE_BINARY_MEDIA: booleanStringSchema,
  CAPTURE_REQUEST_BODIES: booleanStringSchema.prefault('false'),
  CAPTURE_RESPONSE_BODIES: booleanStringSchema.prefault('false'),
  // A client key that passed its (slow, scrypt) check is matched by digest for this long; the
  // key's row is still read on every request, so disabling or rotating it applies at once.
  EMBERPATH_API_KEY_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(60_000),
  // Failed client key checks allowed per minute for one key prefix and client address before
  // further unproven keys for that prefix are refused without the (slow) check; 0 = no limit.
  EMBERPATH_KEY_CHECK_FAILURE_LIMIT: z.coerce.number().int().min(0).max(1_000_000).default(10),
  // A client key's lastUsedAt is written at most this often (0: on every request).
  EMBERPATH_KEY_LAST_USED_INTERVAL_MS: z.coerce.number().int().min(0).max(86_400_000).default(60_000),
  // GET /v1/models keeps a provider's live model list this long (0: ask on every call).
  EMBERPATH_MODELS_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(5_000),
  // Exact-match response cache for deterministic, non-streaming requests (temperature 0 and
  // embeddings), per client key, in memory: TTL (0 = off, the default), entries and bytes.
  EMBERPATH_RESPONSE_CACHE_TTL_MS: z.coerce.number().int().min(0).max(86_400_000).default(0),
  EMBERPATH_RESPONSE_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(1_000_000).default(1_000),
  EMBERPATH_RESPONSE_CACHE_MAX_BYTES: byteLimitSchema.default(64 * 1024 * 1024),
}).transform((env) => {
  const tls = Boolean(env.TLS_CERT_PATH && env.TLS_KEY_PATH);
  const scheme = tls ? 'https' : 'http';
  const publicAdminUrl = env.PUBLIC_ADMIN_URL ?? `${scheme}://localhost:${env.ADMIN_PORT}`;
  const dataDir = env.DATA_DIR
    ? resolve(process.cwd(), env.DATA_DIR)
    : defaultDataDir(env.HIVE_HOME ? { HIVE_HOME: env.HIVE_HOME } : {});
  return {
    ...env,
    API_HOST: env.API_HOST ?? env.HOST,
    ADMIN_HOST: env.ADMIN_HOST ?? env.HOST,
    PUBLIC_API_URL: env.PUBLIC_API_URL ?? `${scheme}://localhost:${env.API_PORT}`,
    PUBLIC_ADMIN_URL: publicAdminUrl,
    HIVE_UI_PUBLIC_URL: env.HIVE_UI_PUBLIC_URL ?? publicAdminUrl,
    HIVEMEM_PUBLIC_URL: env.HIVEMEM_PUBLIC_URL ?? publicAdminUrl,
    HIVE_IAM_PUBLIC_URL: env.HIVE_IAM_PUBLIC_URL ?? `${publicAdminUrl.replace(/\/$/, '')}/iam`,
    DATA_DIR: dataDir,
    DATABASE_URL: env.DATABASE_URL ?? `file:${join(dataDir, 'router.db')}`,
    TRACE_DIR: env.TRACE_DIR ? resolve(process.cwd(), env.TRACE_DIR) : join(dataDir, 'traces'),
    TLS_CERT_PATH: env.TLS_CERT_PATH ? resolve(process.cwd(), env.TLS_CERT_PATH) : undefined,
    TLS_KEY_PATH: env.TLS_KEY_PATH ? resolve(process.cwd(), env.TLS_KEY_PATH) : undefined,
    HIVE_ROUTER_IAM_REDIRECT_URI: env.HIVE_ROUTER_IAM_REDIRECT_URI ?? `${publicAdminUrl.replace(/\/$/, '')}/api/auth/oidc/callback`,
    EMBERPATH_HIVEMEM_TOKEN_URL: env.EMBERPATH_HIVEMEM_TOKEN_URL ?? `${env.HIVE_IAM_INTERNAL_URL.replace(/\/$/, '')}/api/v1/oauth/token`,
    HIVE_ROUTER_IAM_CA_CERT_PATH: env.HIVE_ROUTER_IAM_CA_CERT_PATH
      ? resolve(process.cwd(), env.HIVE_ROUTER_IAM_CA_CERT_PATH)
      : undefined,
  };
});

export type Env = z.infer<typeof envSchema>;

/** A seeded client key shorter than this is not created: it would be a guessable API key. */
export const MIN_SEED_CLIENT_API_KEY_LENGTH = 32;

/**
 * Why Emberpath should not send its HiveMem credential to HIVEMEM_INTERNAL_URL, or undefined
 * when it may (or holds no such credential): the admin token for `/api/memory/*` must travel
 * over HTTPS, or plain HTTP on a loopback address. The value is never echoed.
 */
export function hiveMemInternalUrlProblem(env: Pick<Env, 'HIVEMEM_INTERNAL_URL' | 'HIVE_ROUTER_MEMORY_PROXY_TOKEN' | 'EMBERPATH_HIVEMEM_CLIENT_ID'>): string | undefined {
  if (!env.HIVE_ROUTER_MEMORY_PROXY_TOKEN && !env.EMBERPATH_HIVEMEM_CLIENT_ID) return undefined;
  return endpointProblem(env.HIVEMEM_INTERNAL_URL, { allowInsecureLoopback: true }) === undefined
    ? undefined
    : 'must use HTTPS, or plain HTTP on a loopback address such as 127.0.0.1, while a HiveMem credential is configured';
}

export interface ConfigProblem {
  /** The environment variable to fix. */
  variable: string;
  /** One line that names the variable and says how to fix it. */
  message: string;
}

/** Invalid configuration. `message` holds one line per problem, no stack needed. */
export class ConfigError extends Error {
  readonly problems: ConfigProblem[];

  constructor(problems: ConfigProblem[]) {
    super(problems.map((problem) => problem.message).join('\n'));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const FIX_HINT = 'in the environment or the --env-file';
/**
 * Retired switch for the static security-export credential, removed after its
 * 2026-09-30 expiry. `true` is refused so an operator never believes the old
 * credential still works; any other value, and the old
 * HIVE_ROUTER_SECURITY_EXPORT_TOKEN_HASH, are ignored.
 */
export const RETIRED_STATIC_EXPORTER_FALLBACK = 'HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED';
const SELF_SIGNED_HINT = 'openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj /CN=localhost -keyout key.pem -out cert.pem';

function describeIssue(variable: string, source: NodeJS.ProcessEnv): string {
  if (variable === 'HIVE_ROUTER_SECRET') {
    const problem = source[variable] ? 'is too short' : 'is not set';
    return `HIVE_ROUTER_SECRET ${problem}. Set it ${FIX_HINT} to at least 32 random characters (for example: openssl rand -hex 32).`;
  }
  if (source[variable] === undefined) {
    return `${variable} is not set. Set it ${FIX_HINT}.`;
  }
  if (variable === 'HIVEXUI_URL') {
    // Never echo the value: it may carry credentials.
    return `${HIVEXUI_URL_ERROR} without credentials or a fragment, or unset. Fix it ${FIX_HINT}.`;
  }
  if (variable === 'DATABASE_URL') return `${SQLITE_DATABASE_URL_ERROR}. Fix it ${FIX_HINT}.`;
  if (variable === 'OATHWEAVE_AUDIENCE') return `${OATHWEAVE_AUDIENCE_ERROR}, or unset for emberpath. Fix it ${FIX_HINT}.`;
  if (variable === 'EMBERPATH_IAM_BRIDGE') return `EMBERPATH_IAM_BRIDGE must be legacy or off. Fix it ${FIX_HINT}.`;
  if (variable === 'EMBERPATH_TRUSTED_PROXIES') return `${TRUSTED_PROXIES_ERROR}. Fix it ${FIX_HINT}.`;
  if (variable.endsWith('_PORT')) {
    return `${variable} must be a TCP port between 1 and 65535. Fix it ${FIX_HINT}.`;
  }
  return `${variable} is invalid. Run "hive-router env-schema" for accepted values. Fix it ${FIX_HINT}.`;
}

/**
 * Validate the environment without touching the filesystem beyond existence
 * checks. Returns every problem found, so `hive-router check` can report them
 * all; `parseEnv`/`loadEnv` throw them as one ConfigError.
 */
export function inspectEnv(source: NodeJS.ProcessEnv = process.env): { env: Env | null; problems: ConfigProblem[] } {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const seen = new Set<string>();
    const problems: ConfigProblem[] = [];
    for (const issue of parsed.error.issues) {
      const variable = String(issue.path[0] ?? 'environment');
      if (seen.has(variable)) continue;
      seen.add(variable);
      problems.push({ variable, message: describeIssue(variable, source) });
    }
    return { env: null, problems };
  }

  const env = parsed.data;
  const problems: ConfigProblem[] = [];
  const add = (variable: string, message: string) => problems.push({ variable, message });

  if (Boolean(source['TLS_CERT_PATH']) !== Boolean(source['TLS_KEY_PATH'])) {
    const missing = source['TLS_CERT_PATH'] ? 'TLS_KEY_PATH' : 'TLS_CERT_PATH';
    add(missing, `${missing} is not set but ${missing === 'TLS_KEY_PATH' ? 'TLS_CERT_PATH' : 'TLS_KEY_PATH'} is. Set both to enable TLS, or neither for plain HTTP.`);
  }
  if (env.TLS_CERT_PATH && !existsSync(env.TLS_CERT_PATH)) {
    add('TLS_CERT_PATH', 'TLS_CERT_PATH does not exist. Set it to a PEM certificate file.');
  }
  if (env.TLS_KEY_PATH && !existsSync(env.TLS_KEY_PATH)) {
    add('TLS_KEY_PATH', 'TLS_KEY_PATH does not exist. Set it to the PEM private key for TLS_CERT_PATH.');
  }
  if (env.HIVE_ROUTER_IAM_CA_CERT_PATH && !existsSync(env.HIVE_ROUTER_IAM_CA_CERT_PATH)) {
    add('HIVE_ROUTER_IAM_CA_CERT_PATH', 'HIVE_ROUTER_IAM_CA_CERT_PATH does not exist. Set it to the CA certificate that signed the IAM certificate, or unset it.');
  }
  if (env.HIVEMEM_CA_CERT_PATH && !existsSync(env.HIVEMEM_CA_CERT_PATH)) {
    add('HIVEMEM_CA_CERT_PATH', 'HIVEMEM_CA_CERT_PATH does not exist. Set it to the CA certificate that signed the HiveMem certificate, or unset it.');
  }
  if (env.HIVE_ROUTER_IAM_JWKS_REFRESH_MS > env.HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS) {
    add('HIVE_ROUTER_IAM_JWKS_REFRESH_MS', 'HIVE_ROUTER_IAM_JWKS_REFRESH_MS must not exceed HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS. Lower the refresh interval or raise the maximum age.');
  }
  // The last good keys serve a failed refresh for the maximum age less one refresh interval, and
  // HiveCommon's verifier allows that for a day at most (OATHWEAVE_JWKS_MAX_STALE_MS).
  if (env.HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS - env.HIVE_ROUTER_IAM_JWKS_REFRESH_MS > OATHWEAVE_JWKS_MAX_STALE_MS) {
    add('HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS', 'HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS may exceed HIVE_ROUTER_IAM_JWKS_REFRESH_MS by at most one day (86400000 ms): the security exporter never trusts keys from a failed refresh for longer. Lower the maximum age or raise the refresh interval.');
  }
  if (env.HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS && env.NODE_ENV === 'production') {
    add('HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS', 'HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS is forbidden in production. Set it to false and trust the IAM certificate with HIVE_ROUTER_IAM_CA_CERT_PATH.');
  }
  if (env.HIVE_STATUS_ALLOW_INSECURE_TLS && env.NODE_ENV === 'production') {
    add('HIVE_STATUS_ALLOW_INSECURE_TLS', 'HIVE_STATUS_ALLOW_INSECURE_TLS is forbidden in production. Set it to false and trust the HiveMem certificate with HIVEMEM_CA_CERT_PATH.');
  }
  if (source[RETIRED_STATIC_EXPORTER_FALLBACK] === 'true') {
    add(RETIRED_STATIC_EXPORTER_FALLBACK, `${RETIRED_STATIC_EXPORTER_FALLBACK} is retired: the static security-export credential was removed after its 2026-09-30 expiry. Remove the setting (or set it to false) and use the security-exporter Oathweave client.`);
  }
  if ((env.NODE_ENV === 'production' || env.REQUIRE_TLS) && (!env.TLS_CERT_PATH || !env.TLS_KEY_PATH)) {
    const reason = env.NODE_ENV === 'production' ? 'NODE_ENV=production' : 'REQUIRE_TLS=true';
    add('TLS_CERT_PATH', `TLS is required because ${reason}, but TLS_CERT_PATH and TLS_KEY_PATH are not set. Point both at a PEM certificate and private key (self-signed for testing: ${SELF_SIGNED_HINT}), or use NODE_ENV=development with REQUIRE_TLS=false for plain HTTP on a trusted network.`);
  }
  if (Boolean(env.EMBERPATH_HIVEMEM_CLIENT_ID) !== Boolean(env.EMBERPATH_HIVEMEM_CLIENT_SECRET)) {
    const missing = env.EMBERPATH_HIVEMEM_CLIENT_ID ? 'EMBERPATH_HIVEMEM_CLIENT_SECRET' : 'EMBERPATH_HIVEMEM_CLIENT_ID';
    add(missing, `${missing} is not set. Set EMBERPATH_HIVEMEM_CLIENT_ID and EMBERPATH_HIVEMEM_CLIENT_SECRET together to the Oathweave machine client Emberpath uses for HiveMem, or neither.`);
  }
  // Emberpath sends Oathweave client secrets (and, for sign-in, passwords) to these endpoints,
  // so they must be HTTPS. Plain HTTP was accepted for a loopback address up to 2.11 and is
  // refused now, as HiveCommon's service-token provider does. Values are never echoed: a URL
  // may carry credentials.
  const hiveMemTokenUrlProblem = env.EMBERPATH_HIVEMEM_CLIENT_ID ? oathweaveTokenUrlProblem(env.EMBERPATH_HIVEMEM_TOKEN_URL) : undefined;
  if (hiveMemTokenUrlProblem) {
    add('EMBERPATH_HIVEMEM_TOKEN_URL', `EMBERPATH_HIVEMEM_TOKEN_URL ${hiveMemTokenUrlProblem}, because Emberpath sends its HiveMem client secret there. Point it, or HIVE_IAM_INTERNAL_URL, at the Oathweave HTTPS endpoint (for example https://oathweave:4200/api/v1/oauth/token) and trust its certificate with HIVE_ROUTER_IAM_CA_CERT_PATH or NODE_EXTRA_CA_CERTS.`);
  }
  const iamTokenUrlProblem = env.HIVE_ROUTER_IAM_CLIENT_SECRET ? oathweaveTokenUrlProblem(oathweaveTokenUrl(env.HIVE_IAM_INTERNAL_URL)) : undefined;
  if (iamTokenUrlProblem) {
    add('HIVE_IAM_INTERNAL_URL', `HIVE_IAM_INTERNAL_URL ${iamTokenUrlProblem} while HIVE_ROUTER_IAM_CLIENT_SECRET is set, because Emberpath sends that client secret and sign-in passwords there. Point it at the Oathweave HTTPS endpoint (for example https://oathweave:4200) and trust its certificate with HIVE_ROUTER_IAM_CA_CERT_PATH or NODE_EXTRA_CA_CERTS.`);
  }
  // Refused in production; elsewhere startup logs a warning (see startServer).
  const hiveMemUrlProblem = hiveMemInternalUrlProblem(env);
  if (hiveMemUrlProblem && env.NODE_ENV === 'production') {
    add('HIVEMEM_INTERNAL_URL', `HIVEMEM_INTERNAL_URL ${hiveMemUrlProblem}, because Emberpath sends its HiveMem admin credential there. Point it at the HiveMem HTTPS endpoint (for example https://hivemem:18790) and trust its certificate with HIVEMEM_CA_CERT_PATH.`);
  }
  if (env.EMBERPATH_IAM_BRIDGE === 'off') {
    if (env.HIVE_ROUTER_AUTH_MODE === 'iam-oidc') {
      add('HIVE_ROUTER_AUTH_MODE', 'HIVE_ROUTER_AUTH_MODE=iam-oidc needs the Oathweave bridge, which EMBERPATH_IAM_BRIDGE=off removes. Use HIVE_ROUTER_AUTH_MODE=os and sign in through Oathweave (HiveXUI), or set EMBERPATH_IAM_BRIDGE=legacy.');
    }
    if (env.HIVE_ROUTER_IAM_CLIENT_SECRET) {
      add('HIVE_ROUTER_IAM_CLIENT_SECRET', 'HIVE_ROUTER_IAM_CLIENT_SECRET must be unset when EMBERPATH_IAM_BRIDGE=off: with the bridge off Emberpath holds no Oathweave admin client. Remove it, or set EMBERPATH_IAM_BRIDGE=legacy.');
    }
  }
  if (env.HIVE_ROUTER_AUTH_MODE === 'iam-oidc' && !env.HIVE_ROUTER_IAM_CLIENT_SECRET) {
    add('HIVE_ROUTER_IAM_CLIENT_SECRET', 'HIVE_ROUTER_IAM_CLIENT_SECRET is required when HIVE_ROUTER_AUTH_MODE=iam-oidc. Set it to the hive-router client secret registered in Hive IAM (at least 24 characters), or use HIVE_ROUTER_AUTH_MODE=os.');
  }

  return { env: problems.length === 0 ? env : null, problems };
}

/** Parse and validate without creating directories. Throws ConfigError. */
export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const { env, problems } = inspectEnv(source);
  if (!env) throw new ConfigError(problems);
  return env;
}

function ensurePrivateDir(variable: string, path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  } catch {
    throw new ConfigError([{
      variable,
      message: `${variable} cannot be created or secured. Point ${variable} at a directory this user can write, or set HIVE_HOME.`,
    }]);
  }
}

let cachedEnv: Env | null = null;

export function loadEnv(): Env {
  if (cachedEnv) {
    return cachedEnv;
  }

  const env = parseEnv(process.env);
  ensurePrivateDir('DATA_DIR', env.DATA_DIR);
  ensurePrivateDir('TRACE_DIR', env.TRACE_DIR);

  cachedEnv = env;
  return env;
}
