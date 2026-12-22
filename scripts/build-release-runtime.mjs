import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, copyFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
const workspace = join(root, 'tooling/release');
// The source snapshot is pinned to HiveCommon. See tooling/release/README.md.
const expected = '518c5d5a286266cb617a0156780bcdfcb0ef7dc862bd08cb81d0256130559428';
if (createHash('sha256').update(readFileSync(join(workspace, 'src/common.ts'))).digest('hex') !== expected)
  throw new Error('HiveCommon release helper snapshot differs from its reviewed source');
const require = createRequire(join(workspace, 'package.json'));
const { build } = require('esbuild');
const target = join(root, ".");
const out = join(target, 'src/release');
if (process.argv.includes('--copy')) {
  const dist = join(target, "dist/src/release");
  mkdirSync(dist, { recursive: true });
  copyFileSync(join(out, 'runtime.js'), join(dist, 'runtime.js'));
  copyFileSync(join(dirname(require.resolve('zod/package.json', { paths: [target] })), 'LICENSE'), join(dist, 'ZOD_LICENSE'));
} else {
  // Drop stale generated declarations after removing a launcher-only export.
  for (const dir of [join(workspace, 'dist'), out]) {
    mkdirSync(dir, { recursive: true });
    for (const file of readdirSync(dir)) if (file.endsWith('.d.ts')) rmSync(join(dir, file));
  }
  const result = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(workspace, 'tsconfig.json'), '--emitDeclarationOnly'], {stdio:'inherit'});
  if (result.status !== 0) process.exit(result.status || 1);
  await build({ entryPoints:[join(workspace,'src/index.ts')], outfile:join(out,'runtime.js'), bundle:true, format:'esm', platform:'node', target:'node24', external:['zod'], alias:{'node:sqlite':join(workspace,'src/sqlite-native.ts')} });
  for (const file of readdirSync(join(workspace,'dist')).filter(f=>f.endsWith('.d.ts')))
    copyFileSync(join(workspace,'dist',file), join(out,file==='index.d.ts'?'runtime.d.ts':file));
}
