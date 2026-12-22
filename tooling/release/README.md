# Product migration runtime

This private build workspace packages the local migration and recovery helpers used by this
server. Run `npm --prefix tooling/release test` from the repository root after bootstrap.
The tests exercise the built exports, the retained CLI handoff and storage safety, using
isolated fixtures.

`src/common.ts` is the exact HiveCommon `src/release/index.ts` snapshot at
`54ad8006c3d608eb99bec70ce222b0ebdf544c22`
under Apache-2.0. The build checks its SHA-256 before bundling. Until all supported builds
can depend on a published release containing the subpath, refresh the snapshot only from
a reviewed immutable revision, update its digest in `scripts/build-release-runtime.mjs`,
and run both the tooling and product checks. No sibling checkout is needed at build time.
The product owns its migration list and its reader floors. The recovery driver loads
the product's pinned SQLite library and verifies its embedded SQLite version.

The historical npm launcher still owns adoption, candidate staging, service management,
upgrade transactions and rollback. See its [versioned procedures](https://github.com/HiveMagnus/Hive/blob/v1.2.2/UPGRADING.md).
Server commands delegate to the enrolled project's pinned launcher. The product build
does not ship its own copy of the launcher or an unattended scheduler. The old update
opt-in and maintenance markers are retained for those installations.
