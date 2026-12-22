import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { catalog, releaseChanges } from './catalog.js';
import {
  compareVersions,
  parseVersion,
  satisfies,
  type Release,
} from './manifest.js';
import { home, json, writeJson, withLock } from './files.js';
export interface UpdateStatus {
  enabled: boolean;
  checkedAt?: string;
  installed: string;
  available?: string;
  notesUrl?: string;
  summary?: string;
  newRequiredEnv?: Release['newRequiredEnv'];
  migrations?: Release['migrations'];
  stale?: boolean;
  error?: string;
}
export async function printUpdateNotice(current: string): Promise<void> {
  if (process.env.HIVE_UPDATE_CHECK !== 'true') return;
  const notice = await updateStatus(current);
  if (notice.available)
    console.log(
      `Update ${notice.available} available: ${notice.notesUrl}\nRequired environment names: ${notice.newRequiredEnv?.map((e) => e.name).join(', ') || 'none'}\nMigration impact: ${[...new Set(notice.migrations?.map((m) => m.impact) || [])].join(', ') || 'none'}\nFix: hive upgrade --to ${notice.available}`,
    );
  else if (notice.error) console.log(notice.error);
}
export async function updateStatus(
  current: string,
  root = home(),
  persist = false,
): Promise<UpdateStatus> {
  const enabled = process.env.HIVE_UPDATE_CHECK === 'true';
  if (!enabled) return { enabled, installed: current };
  if (!persist && existsSync(join(root, 'config/project.json'))) {
    try {
      const cached = json<UpdateStatus>(join(root, 'run/update-check.json'));
      if (cached.installed !== current) return { enabled, installed: current, stale: true };
      return {
        ...cached,
        installed: current,
        enabled: true,
        stale:
          !cached.checkedAt ||
          Date.now() - Date.parse(cached.checkedAt) >= 86_400_000,
      };
    } catch {
      return {
        enabled,
        installed: current,
        stale: true,
        error:
          'Update status is unavailable until the owner coordinator completes its registry check',
      };
    }
  }
  if (persist) {
    try {
      return await withLock(join(root, 'run/update-check.lock'), () =>
        lookupStatus(current, root, true),
      );
    } catch {
      return {
        enabled,
        installed: current,
        stale: true,
        error: 'Update check is in progress or unavailable',
      };
    }
  }
  return lookupStatus(current, root, false);
}
async function lookupStatus(
  current: string,
  root: string,
  persist: boolean,
): Promise<UpdateStatus> {
  const enabled = true;
  const file = join(root, 'run/update-check.json');
  let cached: UpdateStatus | undefined;
  if (existsSync(file)) {
    try {
      cached = json<UpdateStatus>(file);
      if (
        cached.installed === current &&
        cached.checkedAt &&
        Date.now() - Date.parse(cached.checkedAt) < 86_400_000
      )
        return cached;
    } catch {
      /* damaged cache is not a health failure */
    }
  }
  try {
    const releases = (await catalog())
      .filter(
        (r) =>
          parseVersion(r.version)[0] === parseVersion(current)[0] &&
          compareVersions(r.version, current) > 0,
      )
      .sort((a, b) => compareVersions(b.version, a.version));
    const release = releases[0];
    const changes = releaseChanges([...releases].reverse());
    const status: UpdateStatus = {
      enabled,
      installed: current,
      checkedAt: new Date().toISOString(),
      ...(release
        ? {
            available: release.version,
            notesUrl: release.notesUrl,
            summary: release.summary,
            newRequiredEnv: changes.newRequiredEnv,
            migrations: changes.migrations,
          }
        : {}),
    };
    if (persist) writeJson(file, status);
    return status;
  } catch {
    const status = {
      ...(cached?.installed === current ? cached : {}),
      enabled,
      installed: current,
      checkedAt: new Date().toISOString(),
      stale: true,
      error: 'Update registry is unavailable; installed services are unaffected',
    };
    if (persist) writeJson(file, status);
    return status;
  }
}
export function compatibilityWarnings(
  versions: Record<string, string | undefined>,
  release: Release,
): string[] {
  return Object.entries(release.wireCompatibility).flatMap(([service, range]) => {
    const actual = versions[service];
    if (!actual) return [`${service}: version unknown; inspect its check output before upgrading`];
    try {
      return satisfies(actual, range)
        ? []
        : [`${service} ${actual} is outside ${range}; check the installed product compatibility and upgrade guide`];
    } catch {
      return [`${service}: unrecognized version ${actual}`];
    }
  });
}
export function startUpdateChecks(
  current: string,
  root = home(),
  managedOwner = false,
): () => void {
  if (
    process.env.HIVE_UPDATE_CHECK !== 'true' ||
    (process.env.HIVE_MANAGED_PROJECT && !managedOwner)
  )
    return () => {};
  const timer = setTimeout(
    () => {
      void updateStatus(current, root, true);
    },
    Math.floor(Math.random() * 60_000),
  );
  timer.unref();
  const interval = setInterval(() => {
    void updateStatus(current, root, true);
  }, 86_400_000);
  interval.unref();
  return () => {
    clearTimeout(timer);
    clearInterval(interval);
  };
}
