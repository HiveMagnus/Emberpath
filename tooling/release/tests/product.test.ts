import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const target = join(import.meta.dirname, '../../..', '.');
const runtime = await import(pathToFileURL(join(target, 'src/release/runtime.js')).href);
const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));

test('the product ships migration and recovery without a second launcher', async () => {
  for (const name of ['upgrade', 'rollback', 'planUpgrade', 'serveCoordinator', 'scheduledUpgrade', 'ComposeController'])
    assert.equal(name in runtime, false, name);
  assert.deepEqual(runtime.metadata(target), { version: pkg.version, release: pkg.version, protocol: 1 });
  for (const name of ['delegate', 'maintenanceActive', 'guardedMigration', 'backupSqlite', 'updateStatus'])
    assert.equal(typeof runtime[name], 'function', name);
});

test('managed paths, maintenance and launcher delegation survive an interrupted upgrade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-project-'));
  const previous = { ...process.env };
  try {
    process.env.HIVE_HOME = root;
    process.env.HIVE_UPDATE_CHECK = 'true';
    process.env.HIVE_MANAGED_PROJECT = 'example';
    const spec = runtime.storeSpec('router', { HIVE_MANAGED_PROJECT: 'example', DATABASE_URL: 'file:data/db?mode=rwc', TLS_KEY_PATH: 'tls/key' }, root);
    assert.deepEqual(spec.sqlite, [join(root, 'data/db')]);
    await assert.rejects(runtime.delegate(['upgrade']), /not enrolled/);
    const marker = join(root, 'run/maintenance.json');
    mkdirSync(join(root, 'run'));
    mkdirSync(join(root, 'config'));
    writeFileSync(marker, '{}');
    assert.equal(runtime.maintenanceActive('/admin'), true);
    assert.equal(runtime.maintenanceActive('/health/ready'), false);
    assert.equal(runtime.maintenanceActive('/api/hive/upgrades/status'), false);
    const project = join(root, 'config/project.json');
    writeFileSync(project, JSON.stringify({ launcher: '@hivemagnus/hive' }));
    writeFileSync(join(root, 'run/update-check.json'), JSON.stringify({ installed: '0.1.0', available: '0.1.1' }));
    assert.deepEqual(await runtime.updateStatus(pkg.version), { enabled: true, installed: pkg.version, stale: true });
    const directory = join(root, 'current/node_modules/@hivemagnus/hive/dist/src');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'cli.js'), `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      fs.writeFileSync(path.join(process.env.HIVE_HOME, 'receipt'), JSON.stringify(args));
      if (args[0] === 'upgrade') process.exitCode = 1;
    `);
    await assert.rejects(runtime.delegate(['upgrade', '--dry-run']), /failed/);
    const receipt = () => JSON.parse(readFileSync(join(root, 'receipt'), 'utf8'));
    assert.deepEqual(receipt(), ['upgrade', '--dry-run']);
    assert.equal(existsSync(marker), true);
    assert.equal(await runtime.delegate(['rollback', '--dry-run']), 0);
    assert.deepEqual(receipt(), ['rollback', '--dry-run']);
    await assert.rejects(runtime.delegate(['install']), /Unsupported launcher/);
    assert.deepEqual(receipt(), ['rollback', '--dry-run']);
    assert.equal(existsSync(marker), true);
  } finally {
    for (const name of ['HIVE_HOME', 'HIVE_UPDATE_CHECK', 'HIVE_MANAGED_PROJECT'])
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    rmSync(root, { recursive: true, force: true });
  }
});

test('the Router can query its local coordinator without starting an upgrade server', async () => {
  const { createServer } = await import('node:http');
  const root = mkdtempSync(join(tmpdir(), 'release-socket-'));
  const previous = process.env.HIVE_COORDINATOR_SOCKET;
  const socket = join(root, 'coordinator.sock');
  process.env.HIVE_COORDINATOR_SOCKET = socket;
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/status' ? 200 : 403);
    response.end(JSON.stringify(request.url === '/status' ? { busy: false } : { error: 'Denied' }));
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    assert.deepEqual(await runtime.coordinatorRequest(root, 'status'), { busy: false });
    await assert.rejects(runtime.coordinatorRequest(root, 'apply'), /Denied/);
    assert.deepEqual(runtime.durableUpgradeStatus(root), { state: 'unmanaged', busy: false });
  } finally {
    server.close();
    if (previous === undefined) delete process.env.HIVE_COORDINATOR_SOCKET; else process.env.HIVE_COORDINATOR_SOCKET = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
