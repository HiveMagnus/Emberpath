// The storage boundary shared by the suite products: @photostructure/sqlite bundles patched SQLite
// independently of the host Node version, and HiveCommon enforces the suite's minimum version.
// Keep transaction ownership on the same connection.
import { SqliteDatabase } from '@hivemagnus/hive-common/sqlite';

export { assertPatchedSqliteVersion } from '@hivemagnus/hive-common/sqlite';
export { SqliteDatabase as Database };
export default SqliteDatabase;
