/**
 * The whole persisted schema in one place.
 *
 * `mainTables` mirrors the model list in `model/main.go`'s `migrateDB`, in that
 * order, plus `subscription_plans`, which the gateway migrates separately for
 * SQLite, and `audit_logs`, which `migrateLOGDB` also creates when the log
 * database is the primary one. `logTables` is the narrow schema for a separate
 * log database: the audit table and its copy of `logs`.
 */

import { identityTables } from './identity';
import { relayTables } from './relay';
import { billingTables, logTable } from './billing';
import { auditLogTable } from './logs';
import type { Table } from '../columns';

export const mainTables: Table[] = [...identityTables, ...relayTables, ...billingTables, auditLogTable];

/**
 * The tables `LOG_DB` holds. `logs` appears in both datasources because the
 * gateway puts it in the primary database and, when a separate log database is
 * configured, migrates it there too.
 */
export const logTables: Table[] = [auditLogTable, logTable];

export { identityTables, relayTables, billingTables, auditLogTable, logTable };
