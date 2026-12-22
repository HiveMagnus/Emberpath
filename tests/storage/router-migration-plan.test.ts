import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it('plans only Router formats and accepts the existing format-3 state unchanged', async () => {
  // SHA-256 of the ordered [id, checksum] pairs for managed-format-1 through -3.
  // Including any of the other products in the digest would force a spurious migration.
  const checksum = '16bb46a897194ed11585e35c3412cc8e2d9f4586a988eef93db996496d6ab0a1';
  const dir = mkdtempSync(join(tmpdir(), 'emberpath-plan-'));
  const state = join(dir, '.hive-router-schema.json');
  const marker = JSON.stringify({ schema: 1, checksum, version: '1.2.2', readableBy: '^1.0.3' });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    vi.stubEnv('HIVE_HOME', dir);
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('DATABASE_URL', 'file:' + join(dir, 'router.db'));
    const { routerMigration } = await import('../../src/upgrade.js');
    const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
    const plan = async () => {
      output.mockClear();
      await routerMigration(['--plan']);
      expect(output).toHaveBeenCalledTimes(1);
      return JSON.parse(output.mock.calls[0]![0]);
    };
    expect(await plan()).toEqual({ pending: [checksum], dataChanged: true, warnings: [] });
    await ensureSqliteSchema();
    writeFileSync(state, marker);
    expect(await plan()).toEqual({ pending: [], dataChanged: false, warnings: [] });
    expect(readFileSync(state, 'utf8')).toBe(marker);
  } finally {
    output.mockRestore();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
