// Public surface of the product runtime. The legacy launcher runs in its own process.
export { NATIVE_POLICY, releaseSchema, type Release } from './manifest.js';
export { metadata, satisfies } from './common.js';
export { hash, home } from './files.js';
export { backupSqlite, storeSpec } from './backup.js';
export {
  commonEnv, delegate, guardedMigration, maintenanceActive, migrationFlags, migrationReview,
  schemaCommit, schemaPlan,
} from './migration.js';
export { printUpdateNotice, startUpdateChecks, updateStatus, compatibilityWarnings } from './updates.js';
export { coordinatorRequest, projectFile } from './coordinator.js';
export { durableUpgradeStatus } from './status.js';
