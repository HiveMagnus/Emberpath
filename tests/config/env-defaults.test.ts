import { describe, expect, it } from 'vitest';
import { ConfigError, hiveMemInternalUrlProblem, inspectEnv, parseEnv, envSchema } from '../../src/config/env.js';
import { buildEnvSchemaDocument, routerEnvCatalog } from '../../src/config/env-catalog.js';

const secret = 'test-secret-0123456789abcdef0123456789';

describe('environment defaults for a fresh install', () => {
  it('uses unprivileged ports and keeps state under HIVE_HOME/router', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret, HIVE_HOME: '/srv/hive-home' });

    expect(env.API_PORT).toBe(4020);
    expect(env.ADMIN_PORT).toBe(9443);
    expect(env.DATA_DIR).toBe('/srv/hive-home/router');
    expect(env.DATABASE_URL).toBe('file:/srv/hive-home/router/router.db');
    expect(env.TRACE_DIR).toBe('/srv/hive-home/router/traces');
    expect(env.PUBLIC_API_URL).toBe('http://localhost:4020');
    expect(env.PUBLIC_ADMIN_URL).toBe('http://localhost:9443');
    expect(env.HIVE_UI_PUBLIC_URL).toBe('http://localhost:9443');
    expect(env.HIVE_IAM_PUBLIC_URL).toBe('http://localhost:9443/iam');
    expect(env.HIVE_ROUTER_IAM_REDIRECT_URI).toBe('http://localhost:9443/api/auth/oidc/callback');
  });

  it('keeps explicit deployment values unchanged', () => {
    const env = parseEnv({
      HIVE_ROUTER_SECRET: secret,
      API_PORT: '4020',
      ADMIN_PORT: '443',
      PUBLIC_API_URL: 'https://hive.example.com:4020',
      PUBLIC_ADMIN_URL: 'https://hive.example.com',
      HIVEMEM_PUBLIC_URL: 'https://memory.example.com',
      DATABASE_URL: 'file:/opt/hive-router/shared/data/router.db',
      DATA_DIR: '/opt/hive-router/shared/data',
      TRACE_DIR: '/opt/hive-router/shared/data/traces',
    });

    expect(env.ADMIN_PORT).toBe(443);
    expect(env.PUBLIC_API_URL).toBe('https://hive.example.com:4020');
    expect(env.HIVE_UI_PUBLIC_URL).toBe('https://hive.example.com');
    expect(env.HIVE_IAM_PUBLIC_URL).toBe('https://hive.example.com/iam');
    expect(env.HIVEMEM_PUBLIC_URL).toBe('https://memory.example.com');
    expect(env.DATABASE_URL).toBe('file:/opt/hive-router/shared/data/router.db');
    expect(env.TRACE_DIR).toBe('/opt/hive-router/shared/data/traces');
  });

  it('derives DATABASE_URL and TRACE_DIR from an explicit DATA_DIR', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret, DATA_DIR: '/var/lib/hive-router' });
    expect(env.DATABASE_URL).toBe('file:/var/lib/hive-router/router.db');
    expect(env.TRACE_DIR).toBe('/var/lib/hive-router/traces');
  });
});

describe('defaults that bound how long one client can hold provider capacity', () => {
  it('bound the provider wait queue, a key\'s requests in flight and a stalled stream', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret });
    expect(env.EMBERPATH_PROVIDER_QUEUE_MAX).toBe(512);
    expect(env.EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS).toBe(3_600_000);
    expect(env.EMBERPATH_KEY_MAX_IN_FLIGHT).toBe(64);
    expect(env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS).toBe(120_000);
    // No fixed lifetime by default: a long generation whose client keeps reading is never cut.
    expect(env.EMBERPATH_STREAM_MAX_LIFETIME_MS).toBe(0);
  });

  it('can each be turned off with 0', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret, EMBERPATH_PROVIDER_QUEUE_MAX: '0', EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS: '0', EMBERPATH_KEY_MAX_IN_FLIGHT: '0', EMBERPATH_CLIENT_STALL_TIMEOUT_MS: '0' });
    expect([env.EMBERPATH_PROVIDER_QUEUE_MAX, env.EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS, env.EMBERPATH_KEY_MAX_IN_FLIGHT, env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS]).toEqual([0, 0, 0, 0]);
  });
});

describe('configuration errors', () => {
  it('names the missing secret and how to create one, on a single line', () => {
    const { env, problems } = inspectEnv({});
    expect(env).toBeNull();
    expect(problems).toHaveLength(1);
    expect(problems[0]?.variable).toBe('HIVE_ROUTER_SECRET');
    expect(problems[0]?.message).toMatch(/^HIVE_ROUTER_SECRET is not set\..*openssl rand -hex 32/u);
    expect(problems[0]?.message).not.toContain('\n');
  });

  it('reports a short secret without echoing it', () => {
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: 'short-value' });
    expect(problems[0]?.message).toMatch(/too short.*at least 32 random characters/u);
    expect(problems[0]?.message).not.toContain('short-value');
  });

  it('explains how to fix production without TLS', () => {
    expect(() => parseEnv({ HIVE_ROUTER_SECRET: secret, NODE_ENV: 'production' })).toThrow(ConfigError);
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, NODE_ENV: 'production' });
    expect(problems.map((problem) => problem.variable)).toEqual(['TLS_CERT_PATH']);
    expect(problems[0]?.message).toMatch(/NODE_ENV=production.*TLS_CERT_PATH and TLS_KEY_PATH.*openssl req -x509/u);
  });

  it('keeps the production JWKS timings and refuses a stale window over a day', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret, HIVE_ROUTER_IAM_JWKS_REFRESH_MS: '300000', HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS: '900000' });
    expect([env.HIVE_ROUTER_IAM_JWKS_REFRESH_MS, env.HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS]).toEqual([300_000, 900_000]);
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, HIVE_ROUTER_IAM_JWKS_REFRESH_MS: '300000', HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS: String(300_000 + 86_400_000) }).problems).toEqual([]);
    const { env: refused, problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, HIVE_ROUTER_IAM_JWKS_REFRESH_MS: '300000', HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS: String(300_000 + 86_400_001) });
    expect(refused).toBeNull();
    expect(problems.map((problem) => problem.variable)).toEqual(['HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS']);
    expect(problems[0]?.message).toMatch(/at most one day/u);
  });

  it('rejects half a TLS configuration and missing files', () => {
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, TLS_CERT_PATH: '/nonexistent/server.crt' });
    expect(problems.map((problem) => problem.variable)).toEqual(['TLS_KEY_PATH', 'TLS_CERT_PATH']);
  });

  it('refuses the retired static security-export fallback switch when it is on', () => {
    const { env, problems } = inspectEnv({
      HIVE_ROUTER_SECRET: secret,
      HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED: 'true',
    });
    expect(env).toBeNull();
    expect(problems.map((problem) => problem.variable)).toEqual(['HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED']);
    expect(problems[0]?.message).toMatch(/is retired.*security-exporter Oathweave client/u);
  });

  it('ignores the retired static security-export settings otherwise and never parses them', () => {
    const env = parseEnv({
      HIVE_ROUTER_SECRET: secret,
      HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED: 'false',
      HIVE_ROUTER_SECURITY_EXPORT_TOKEN_HASH: 'salt:hash',
    });
    expect(env).not.toHaveProperty('HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED');
    expect(env).not.toHaveProperty('HIVE_ROUTER_SECURITY_EXPORT_TOKEN_HASH');
    expect(Object.keys(envSchema.in.shape).filter((name) => name.startsWith('HIVE_ROUTER_SECURITY_EXPORT_'))).toEqual([]);
  });

  it('reports invalid ports by name', () => {
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, ADMIN_PORT: '70000' });
    expect(problems[0]?.message).toMatch(/^ADMIN_PORT must be a TCP port between 1 and 65535\./u);
    expect(problems[0]?.message).not.toContain('70000');
  });

  it('refuses a plain-HTTP HiveMem address in production while a HiveMem credential is configured', () => {
    const credential = { HIVE_ROUTER_MEMORY_PROXY_TOKEN: 'fixture-memory-proxy-token' };
    const production = { HIVE_ROUTER_SECRET: secret, NODE_ENV: 'production', TLS_CERT_PATH: import.meta.filename, TLS_KEY_PATH: import.meta.filename };
    const refused = inspectEnv({ ...production, ...credential, HIVEMEM_INTERNAL_URL: 'http://memory.example.com:18790' });
    expect(refused.problems.map((problem) => problem.variable)).toEqual(['HIVEMEM_INTERNAL_URL']);
    expect(refused.problems[0]?.message).toMatch(/must use HTTPS, or plain HTTP on a loopback address/u);
    expect(refused.problems[0]?.message).not.toContain('memory.example.com');
    // HTTPS, a loopback address, and an address no credential is sent to are all accepted.
    for (const settings of [
      { ...credential, HIVEMEM_INTERNAL_URL: 'https://memory.example.com:18790' },
      { ...credential, HIVEMEM_INTERNAL_URL: 'http://127.0.0.1:18790' },
      { ...credential },
      { HIVEMEM_INTERNAL_URL: 'http://memory.example.com:18790' },
    ]) expect(inspectEnv({ ...production, ...settings }).problems, JSON.stringify(settings)).toEqual([]);
    // Outside production it starts (with a warning), so a development stack keeps working.
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, ...credential, HIVEMEM_INTERNAL_URL: 'http://memory.example.com:18790' }).problems).toEqual([]);
    expect(hiveMemInternalUrlProblem({ ...credential, HIVEMEM_INTERNAL_URL: 'http://memory.example.com:18790', EMBERPATH_HIVEMEM_CLIENT_ID: undefined })).toBeDefined();
  });

  const hiveMemClient = { EMBERPATH_HIVEMEM_CLIENT_ID: 'fake-emberpath-hivemem', EMBERPATH_HIVEMEM_CLIENT_SECRET: 'fake-hivemem-client-secret-0123456789abcdef' };
  const iamClient = { HIVE_ROUTER_IAM_CLIENT_SECRET: 'fake-iam-client-secret-0123456789abcdef' };

  it('refuses a plain-HTTP Oathweave token endpoint off loopback in any mode, without echoing it', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const { env, problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, NODE_ENV, ...hiveMemClient, EMBERPATH_HIVEMEM_TOKEN_URL: 'http://oathweave:4200/api/v1/oauth/token' });
      expect(env).toBeNull();
      expect(problems.map((problem) => problem.variable)).toEqual(['EMBERPATH_HIVEMEM_TOKEN_URL']);
      expect(problems[0]?.message).toMatch(/^EMBERPATH_HIVEMEM_TOKEN_URL must use HTTPS \(plain HTTP is refused, also on a loopback address/u);
      expect(problems[0]?.message).not.toContain('http://oathweave');
      expect(problems[0]?.message).not.toContain(hiveMemClient.EMBERPATH_HIVEMEM_CLIENT_SECRET);
    }
    // The default endpoint follows HIVE_IAM_INTERNAL_URL.
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, ...hiveMemClient, HIVE_IAM_INTERNAL_URL: 'http://oathweave:4200' }).problems.map((problem) => problem.variable))
      .toEqual(['EMBERPATH_HIVEMEM_TOKEN_URL']);
  });

  it('refuses a plain-HTTP Oathweave base URL off loopback when the Router client secret is set', () => {
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, ...iamClient, HIVE_IAM_INTERNAL_URL: 'http://oathweave:4200' });
    expect(problems.map((problem) => problem.variable)).toEqual(['HIVE_IAM_INTERNAL_URL']);
    expect(problems[0]?.message).toMatch(/^HIVE_IAM_INTERNAL_URL must use HTTPS .* while HIVE_ROUTER_IAM_CLIENT_SECRET is set/u);
    expect(problems[0]?.message).not.toContain(iamClient.HIVE_ROUTER_IAM_CLIENT_SECRET);
    // Without a client secret nothing secret is sent there, so the URL is not checked.
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, HIVE_IAM_INTERNAL_URL: 'http://oathweave:4200' }).problems).toEqual([]);
  });

  it('refuses plain HTTP on loopback too, including the default Oathweave URL, once a client secret is set', () => {
    for (const url of [undefined, 'http://127.0.0.1:4200', 'http://localhost:4200', 'http://[::1]:4200']) {
      const source = { HIVE_ROUTER_SECRET: secret, ...hiveMemClient, ...iamClient, ...(url ? { HIVE_IAM_INTERNAL_URL: url } : {}) };
      const { env, problems } = inspectEnv(source);
      expect(env, String(url)).toBeNull();
      expect(problems.map((problem) => problem.variable), String(url)).toEqual(['EMBERPATH_HIVEMEM_TOKEN_URL', 'HIVE_IAM_INTERNAL_URL']);
      expect(problems[1]?.message).toMatch(/^HIVE_IAM_INTERNAL_URL must use HTTPS \(plain HTTP is refused, also on a loopback address/u);
    }
    // Without a client secret nothing secret is sent, so the loopback default still starts.
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret }).problems).toEqual([]);
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, ...hiveMemClient, ...iamClient, HIVE_IAM_INTERNAL_URL: 'https://127.0.0.1:4200' }).problems).toEqual([]);
  });

  it('accepts the Hive suite configuration: HTTPS Oathweave on the suite network with the suite CA', () => {
    const existing = new URL(import.meta.url).pathname;
    const { problems } = inspectEnv({
      HIVE_ROUTER_SECRET: secret,
      NODE_ENV: 'production',
      TLS_CERT_PATH: existing,
      TLS_KEY_PATH: existing,
      NODE_EXTRA_CA_CERTS: existing,
      HIVE_IAM_INTERNAL_URL: 'https://oathweave:4200',
      HIVE_ROUTER_IAM_CA_CERT_PATH: existing,
      HIVEMEM_INTERNAL_URL: 'https://hivemem:18790',
      HIVEMEM_CA_CERT_PATH: existing,
      HIVE_ROUTER_AUTH_MODE: 'iam-oidc',
      ...iamClient,
      ...hiveMemClient,
      EMBERPATH_HIVEMEM_TOKEN_URL: 'https://oathweave:4200/api/v1/oauth/token',
    });
    expect(problems).toEqual([]);
  });
});

describe('suite v4 settings: OATHWEAVE_AUDIENCE and EMBERPATH_IAM_BRIDGE', () => {
  it('default to today\'s behaviour when unset', () => {
    const env = parseEnv({ HIVE_ROUTER_SECRET: secret });
    expect(env.OATHWEAVE_AUDIENCE).toBe('emberpath');
    expect(env.EMBERPATH_IAM_BRIDGE).toBe('legacy');
    expect(parseEnv({ HIVE_ROUTER_SECRET: secret, OATHWEAVE_AUDIENCE: '  ' }).OATHWEAVE_AUDIENCE).toBe('emberpath');
  });

  it('accept one audience, product-wide or per server', () => {
    expect(parseEnv({ HIVE_ROUTER_SECRET: secret, OATHWEAVE_AUDIENCE: 'emberpath@lab-agents-1' }).OATHWEAVE_AUDIENCE).toBe('emberpath@lab-agents-1');
    const longest = `emberpath@${'a'.repeat(48)}`;
    expect(parseEnv({ HIVE_ROUTER_SECRET: secret, OATHWEAVE_AUDIENCE: longest }).OATHWEAVE_AUDIENCE).toBe(longest);
    // Another product's audience would make Emberpath accept that product's tokens.
    const otherProducts = ['hivemem', 'oathweave', 'hive-registry', 'hive-router', 'hiveskills@lab-1', 'hivemem@lab-agents-1', 'emberpath-x', 'xemberpath'];
    const malformed = ['emberpath hivemem', 'emberpath,hivemem', 'Emberpath', 'https://emberpath.example.com', 'emberpath@', 'emberpath@a--b', 'emberpath@srv-', 'emberpath@1srv', 'emberpath@a@b', `emberpath@${'a'.repeat(49)}`];
    for (const value of [...otherProducts, ...malformed]) {
      const { env, problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, OATHWEAVE_AUDIENCE: value });
      expect(env, value).toBeNull();
      expect(problems.map((problem) => problem.variable), value).toEqual(['OATHWEAVE_AUDIENCE']);
      expect(problems[0]?.message).toMatch(/^OATHWEAVE_AUDIENCE must be emberpath or emberpath@<serverId>/u);
    }
  });

  it('accept only legacy or off for the bridge', () => {
    expect(parseEnv({ HIVE_ROUTER_SECRET: secret, EMBERPATH_IAM_BRIDGE: 'off' }).EMBERPATH_IAM_BRIDGE).toBe('off');
    const { problems } = inspectEnv({ HIVE_ROUTER_SECRET: secret, EMBERPATH_IAM_BRIDGE: 'none' });
    expect(problems.map((problem) => problem.variable)).toEqual(['EMBERPATH_IAM_BRIDGE']);
  });

  it('refuse iam-oidc sign-in and the Router client secret with the bridge off', () => {
    const iamOidc = { HIVE_ROUTER_SECRET: secret, HIVE_ROUTER_AUTH_MODE: 'iam-oidc', HIVE_IAM_INTERNAL_URL: 'https://oathweave:4200', HIVE_ROUTER_IAM_CLIENT_SECRET: 'fake-iam-client-secret-0123456789abcdef' };
    expect(inspectEnv(iamOidc).problems).toEqual([]);
    expect(inspectEnv({ ...iamOidc, EMBERPATH_IAM_BRIDGE: 'legacy' }).problems).toEqual([]);
    const off = inspectEnv({ ...iamOidc, EMBERPATH_IAM_BRIDGE: 'off' });
    expect(off.env).toBeNull();
    expect(off.problems.map((problem) => problem.variable)).toEqual(['HIVE_ROUTER_AUTH_MODE', 'HIVE_ROUTER_IAM_CLIENT_SECRET']);
    expect(off.problems[1]?.message).not.toContain('fake-iam-client-secret');
    const secretOnly = inspectEnv({ HIVE_ROUTER_SECRET: secret, HIVE_IAM_INTERNAL_URL: 'https://oathweave:4200', HIVE_ROUTER_IAM_CLIENT_SECRET: 'fake-iam-client-secret-0123456789abcdef', EMBERPATH_IAM_BRIDGE: 'off' });
    expect(secretOnly.problems.map((problem) => problem.variable)).toEqual(['HIVE_ROUTER_IAM_CLIENT_SECRET']);
    expect(inspectEnv({ HIVE_ROUTER_SECRET: secret, EMBERPATH_IAM_BRIDGE: 'off' }).problems).toEqual([]);
  });
});

describe('env-schema document', () => {
  it('describes the service for launchers', () => {
    const document = buildEnvSchemaDocument();
    expect(document).toMatchObject({
      service: 'router',
      package: '@hivemagnus/emberpath',
      defaultPort: 4020,
      adminPort: 9443,
      healthPath: '/health',
    });
    expect(document.dependencies.map((dependency) => dependency.service)).toEqual(['iam', 'memory']);
    expect(document.env.filter((entry) => entry.required).map((entry) => entry.name)).toEqual(['HIVE_ROUTER_SECRET']);
    expect(document.env.find((entry) => entry.name === 'HIVE_ROUTER_SECRET')).toMatchObject({ secret: true, generate: 'hex32' });
  });

  it('only lists variables the Router actually reads', () => {
    const known = new Set(Object.keys(envSchema.in.shape));
    const unknown = routerEnvCatalog.map((entry) => entry.name).filter((name) => !known.has(name));
    expect(unknown).toEqual([]);
    for (const dependency of buildEnvSchemaDocument().dependencies) {
      expect(dependency.env.filter((name) => !known.has(name))).toEqual([]);
      for (const shared of [...dependency.sharedSecrets, ...dependency.issuedTokens]) {
        expect(dependency.env).toContain(shared.name);
      }
    }
  });

  it('describes the HiveMem proxy token as minted by hivemem-server issue-token', () => {
    const memory = buildEnvSchemaDocument().dependencies.find((dependency) => dependency.service === 'memory');
    expect(memory?.sharedSecrets).toEqual([]);
    expect(memory?.issuedTokens).toEqual([
      expect.objectContaining({
        name: 'HIVE_ROUTER_MEMORY_PROXY_TOKEN',
        command: 'hivemem-server issue-token',
        args: ['--subject', 'emberpath', '--role', 'admin'],
        signedWith: 'HIVEMEM_JWT_SECRET',
      }),
    ]);
    const iam = buildEnvSchemaDocument().dependencies.find((dependency) => dependency.service === 'iam');
    expect(iam?.sharedSecrets).toEqual([{ name: 'HIVE_ROUTER_IAM_CLIENT_SECRET', peerEnv: 'SEED_HIVE_ROUTER_CLIENT_SECRET' }]);
  });
});
