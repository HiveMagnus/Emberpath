import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageRoot } from './config/paths.js';
import type { Release } from './release/runtime.js';

// Historical records retain their original IDs, order, checksums and reader floors.
// Only append new records. The package version is independent of the old Hive launcher.
export const ROUTER_MIGRATIONS: Release['migrations'] = [
  {
    component: 'router',
    id: 'managed-format-1',
    checksum: '9a7c87d16b66aa65a1200c00ba8eca252949bd683d0ae4843fdb2a44c4a4911d',
    impact: 'fast',
    readableBy: '^1.0.3',
    note: 'Adopt existing compatible state and record its format; no destructive conversion.',
  },
  {
    component: 'router',
    id: 'managed-format-2',
    checksum: '52116dfa91f7f4b02dc70538c18354f158fc9a627451bd700befec7db1a1e572',
    impact: 'fast',
    readableBy: '^1.0.3',
    note: 'Add nullable Trace.actorId with actor and client-key time indexes; additive, existing rows keep null.',
  },
  {
    component: 'router',
    id: 'managed-format-3',
    checksum: '9d8fdb8461c2825128033f3a9350524a7341f5be1535b61bc40e56c33f18db85',
    impact: 'fast',
    readableBy: '^1.0.3',
    note: 'Add nullable Trace execution attribution columns with execution-root time and self-ref indexes; additive, existing rows keep null.',
  },
];

// The Router's three formats are additive. Keep the legacy reader range and include the current major.
export function routerRelease(root = packageRoot): Release {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    name: string; version: string; engines: { node: string };
  };
  return {
    schema: 1,
    version: pkg.version,
    engineProtocol: 1,
    engines: { node: pkg.engines.node },
    components: { [pkg.name]: pkg.version },
    optionalComponents: [],
    testedSdks: {},
    minUpgradeFrom: {},
    requiredIntermediates: [],
    newRequiredEnv: [],
    newOptionalEnv: [],
    removedEnv: [],
    migrations: ROUTER_MIGRATIONS,
    wireCompatibility: { memory: '^1.0.0', router: '^2.0.0' },
    dataCompatibility: { router: '^1.0.3 || ^2.0.0' },
    summary: 'Emberpath storage format',
    notesUrl: 'https://github.com/HiveMagnus/Emberpath/releases',
    breaking: false,
  };
}
