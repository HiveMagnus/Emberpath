/** Local product release primitives. No network, installation or service control. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export function metadata(packageRoot: string): { version: string; release: string; protocol: 1 } {
  const pkg: unknown = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (!pkg || typeof pkg !== 'object' || !('version' in pkg) || typeof pkg.version !== 'string'
    || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    throw new Error('Missing or invalid product version');
  }
  return { version: pkg.version, release: pkg.version, protocol: 1 };
}

/** Check the local maintenance marker only for explicitly managed installations. */
export function maintenanceActive(path: string, root: string, managed: boolean): boolean {
  return managed && existsSync(join(root, 'run/maintenance.json')) &&
    !/^\/(?:health(?:\/|$)|ready$|healthz$|v1\/health(?:\/|$)|api\/v1\/health(?:\/|$)|api\/hive\/upgrades\/status$)/.test(path);
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function privateDir(dir: string): void {
  if (existsSync(dir)) return;
  const parent = dirname(dir);
  if (parent !== dir) privateDir(parent);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  syncDirectory(parent);
}

/** Write in the marker's directory. A failure before rename leaves the previous file intact. */
export function writeJson(file: string, data: unknown): void {
  const text = JSON.stringify(data, null, 2);
  if (text === undefined) throw new TypeError('Expected a JSON value');
  privateDir(dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  syncDirectory(dirname(file));
}

/** A kernel lock on Linux. The helper keeps it until its parent closes the pipe or dies. */
export async function withLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  privateDir(dirname(file));
  const child = spawn('flock', [
    '--exclusive', '--nonblock', file, process.execPath, '-e',
    'process.stdout.write("locked\\n");process.stdin.resume()',
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('flock is required for migration and upgrade locks')));
    child.once('exit', () => reject(new Error('Another migration or upgrade holds the lock')));
    child.stdout.once('data', () => resolve());
  });
  try {
    return await task();
  } finally {
    child.stdin.end();
    await new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) done();
      else child.once('exit', () => done());
    });
  }
}

/** Products supply storage-specific checks, backup and mutation, in that order under one lock. */
export async function withMigrationBackup<T>(options: {
  lock: string;
  pending: () => Promise<boolean> | boolean;
  backup: () => Promise<{ completed: boolean }>;
  apply: () => Promise<T>;
}): Promise<T | undefined> {
  return withLock(options.lock, async () => {
    if (!(await options.pending())) return;
    const receipt = await options.backup();
    if (receipt.completed !== true) throw new Error('Migration refused: backup did not complete');
    return options.apply();
  });
}

export function parseVersion(value: string): [number, number, number] {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value))
    throw new Error(`Expected a stable exact version, got ${value}`);
  const parts = value.split('.').map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n)))
    throw new Error('Version contains an unsafe integer');
  return parts as [number, number, number];
}
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a),
    y = parseVersion(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
/** Deliberately bounded grammar: release generation rejects unsupported ranges. */
export function satisfies(value: string, range: string): boolean {
  const actual = parseVersion(value.replace(/^v/, ''));
  return range.split('||').some((part) => {
    const match = /^(\^|>=)?(\d+)\.(\d+)\.(\d+)$/.exec(part.trim());
    if (!match) throw new Error(`Unsupported compatibility range: ${range}`);
    const base = `${match[2]}.${match[3]}.${match[4]}`;
    if (match[1] === '>=') return compareVersions(value.replace(/^v/, ''), base) >= 0;
    if (match[1] === '^')
      return (
        actual[0] === Number(match[2]) &&
        compareVersions(value.replace(/^v/, ''), base) >= 0 &&
        (actual[0] !== 0 ||
          (actual[1] === Number(match[3]) && (actual[1] !== 0 || actual[2] === Number(match[4]))))
      );
    return compareVersions(value.replace(/^v/, ''), base) === 0;
  });
}

/** Compare the existing marker without creating a file or touching migration history. */
export function schemaPlan(file: string, checksum: string, version: string): { pending: string[] } {
  if (!existsSync(file)) return { pending: [checksum] };
  const state: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!state || typeof state !== 'object' || !('checksum' in state) || typeof state.checksum !== 'string'
    || !('version' in state) || typeof state.version !== 'string'
    || !('readableBy' in state) || typeof state.readableBy !== 'string') throw new Error('Invalid storage marker');
  if (state.checksum === checksum) return { pending: [] };
  if (compareVersions(state.version, version) > 0) {
    if (!satisfies(version, state.readableBy))
      throw new Error('Datastore requires newer code; restore explicitly or upgrade the package');
    return { pending: [] };
  }
  return { pending: [checksum] };
}

export function schemaCommit(file: string, checksum: string, version: string, readableBy: string): void {
  parseVersion(version);
  if (!satisfies(version, readableBy)) throw new Error('Product cannot read the storage marker it would write');
  writeJson(file, { schema: 1, checksum, version, readableBy });
}
