import { parseVersion, releaseSchema, type Release } from './manifest.js';

export function registryUrl(env = process.env): string {
  const url = new URL(env.HIVE_UPDATE_REGISTRY || 'https://registry.npmjs.org');
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw new Error(
      'Registry must use HTTPS (HTTP allowed only on loopback), without URL credentials',
    );
  return url.toString().replace(/\/$/, '');
}
export async function catalog(registry = registryUrl()): Promise<Release[]> {
  const releases: Release[] = [];
  const response = await fetch(`${registry}/@hivemagnus%2fhive`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Registry lookup failed (${response.status})`);
  const doc = (await response.json()) as { versions: Record<string, { hiveRelease?: unknown }> };
  for (const [v, pkg] of Object.entries(doc.versions))
    if (pkg.hiveRelease) {
      const manifest = releaseSchema.parse(pkg.hiveRelease);
      if (manifest.version !== v) throw new Error('Registry release version mismatch');
      try {
        parseVersion(v);
        releases.push(manifest);
      } catch {
        /* never choose prereleases */
      }
    }
  return releases;
}

/** Registry history is cumulative: skipping a release must not hide required settings or risk. */
export function releaseChanges(path: Release[]) {
  const required = new Map<string, Release['newRequiredEnv'][number]>();
  const optional = new Map<string, Release['newOptionalEnv'][number]>();
  const removed = new Map<string, Release['removedEnv'][number]>();
  const migrations = new Map<string, Release['migrations'][number]>();
  for (const release of path) {
    for (const entry of release.removedEnv) {
      const key = `${entry.component}:${entry.name}`;
      required.delete(key);
      optional.delete(key);
      removed.set(key, entry);
    }
    for (const entry of release.newRequiredEnv) {
      const key = `${entry.component}:${entry.name}`;
      optional.delete(key);
      removed.delete(key);
      required.set(key, entry);
    }
    for (const entry of release.newOptionalEnv) {
      const key = `${entry.component}:${entry.name}`;
      required.delete(key);
      removed.delete(key);
      optional.set(key, entry);
    }
    for (const entry of release.migrations) {
      const key = `${entry.component}:${entry.id}`;
      if (migrations.has(key) && migrations.get(key)!.checksum !== entry.checksum)
        throw new Error(`Immutable migration checksum changed: ${key}`);
      migrations.set(key, entry);
    }
  }
  return {
    newRequiredEnv: [...required.values()],
    newOptionalEnv: [...optional.values()],
    removedEnv: [...removed.values()],
    migrations: [...migrations.values()],
  };
}
