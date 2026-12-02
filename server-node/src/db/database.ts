/**
 * The runtime half of the data layer: the two clients the gateway's `DB` and
 * `LOG_DB` become.
 *
 * Three rules carried over from `model/main.go`, because they are what a
 * deployment depends on:
 *
 * - The engine is decided by the DSN, not by a build flag, and ClickHouse is
 *   log-only. A primary database on ClickHouse is refused with the gateway's own
 *   sentence, since the failure mode is otherwise a silent second SQLite file.
 * - Only the master node migrates. A slave connecting to the same database
 *   while another node runs `ALTER TABLE` is how an upgrade becomes a outage.
 * - A row lock is `FOR UPDATE` on MySQL and PostgreSQL and nothing on SQLite,
 *   where the single-writer lock plus `_txlock=immediate` already serialises it.
 *   `lockForUpdate` is the only place that decision lives, which is exactly why
 *   the gateway has `model/lock.go`'s helper rather than repeated clauses.
 */

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { Injectable, Optional } from '@nestjs/common';
import { createRequire } from 'node:module';
import type { PrismaClient } from '../../generated/sqlite';
import type { PrismaClient as LogPrismaClient } from '../../generated/log/sqlite';
import { clickHouseClientUrl, migrateClickHouseLogDatabase } from './clickhouse';
import { loadEnv, type ServerEnv } from '../config/env';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import { resolveDataSource, type DatabaseEngine, type DataSource } from './dsn';

/** `model/main.go:279` `userQuotaColumns` — the wallet a 32-bit column cannot hold. */
const USER_QUOTA_COLUMNS = ['quota', 'used_quota', 'aff_quota', 'aff_history'];

/** The engines that a Prisma client can drive. */
const PRISMA_DIALECTS = ['sqlite', 'mysql', 'postgres'] as const;
type PrismaDialect = (typeof PRISMA_DIALECTS)[number];

export interface DatabaseClients {
  main: PrismaClient;
  /** `null` when ClickHouse holds the logs, because no Prisma client exists. */
  log: LogPrismaClient | null;
  /** Set only when `LOG_SQL_DSN` names ClickHouse, the one engine allowing it. */
  clickHouseLog: ClickHouseClient | null;
  mainSource: DataSource;
  logSource: DataSource;
  /** False when the log database is the primary one, as it is by default. */
  separateLogDatabase: boolean;
}

/**
 * Build a client for a dialect. The generated trees are per engine, so this is
 * the one place that knows a runtime DSN selects compile-time code.
 *
 * The adapters do not agree on how the DSN arrives: `PrismaBetterSqlite3` takes
 * `{ url }`, while `PrismaPg` and `PrismaMariaDb` take a connection string, a
 * pool, or a pool config as their first argument. `{ url }` is silently ignored
 * by the latter two, which then fall back to the driver's own defaults and
 * connect to a database no one configured — the failure this line exists to
 * avoid, proven by the PostgreSQL suite in `test/database.postgres.e2e-spec.ts`.
 */
function loadPrismaClient(dialect: PrismaDialect, url: string, database: 'main'): PrismaClient;
function loadPrismaClient(dialect: PrismaDialect, url: string, database: 'log'): LogPrismaClient;
function loadPrismaClient(
  dialect: PrismaDialect,
  url: string,
  database: 'main' | 'log',
): PrismaClient | LogPrismaClient {
  const require = createRequire(__filename);
  const clientModule = require(database === 'main'
    ? `../../generated/${dialect}`
    : `../../generated/log/${dialect}`);
  const adapterModule = require(adapterPackageName(dialect));
  const Adapter = adapterModule[adapterExportName(dialect)];
  const adapter =
    dialect === 'sqlite' ? new Adapter({ url }) : new Adapter(url);
  return new clientModule.PrismaClient({ adapter });
}

function adapterPackageName(dialect: PrismaDialect): string {
  if (dialect === 'sqlite') return '@prisma/adapter-better-sqlite3';
  if (dialect === 'postgres') return '@prisma/adapter-pg';
  return '@prisma/adapter-mariadb';
}

/** The wallet column names as a SQL `IN` list, kept in step with the constant. */
function quotedColumnList(): string {
  return USER_QUOTA_COLUMNS.map((column) => `'${column}'`).join(', ');
}

/** `model/main.go:is64BitIntegerType` — the type names each engine uses for 64 bits. */
function is64BitIntegerType(engine: DatabaseEngine, dataType: string): boolean {
  const normalized = dataType.trim().toLowerCase();
  // MySQL reports `bigint(20) unsigned` in `COLUMN_TYPE`, where Go's driver
  // reported `bigint`; both spellings begin with the same word.
  if (engine === 'mysql') return normalized.startsWith('bigint');
  if (engine === 'postgres') return normalized === 'bigint' || normalized === 'int8';
  return false;
}

function adapterExportName(dialect: PrismaDialect): string {
  if (dialect === 'sqlite') return 'PrismaBetterSqlite3';
  if (dialect === 'postgres') return 'PrismaPg';
  return 'PrismaMariaDb';
}

@Injectable()
export class DatabaseService implements DatabaseClients {
  main!: PrismaClient;
  log: LogPrismaClient | null = null;
  clickHouseLog: ClickHouseClient | null = null;
  mainSource!: DataSource;
  logSource!: DataSource;
  separateLogDatabase!: boolean;
  private lastPingAt = 0;

  // `ServerEnv` is a type, so Nest has no token to resolve and the parameter is
  // optional; a test that wants another environment passes one in.
  constructor(@Optional() env?: ServerEnv) {
    this.env = env ?? loadEnv();
  }

  private readonly env: ServerEnv;

  /** `model/main.go:186` `InitDB`, including the log-database defaulting. */
  async onModuleInit(): Promise<void> {
    const { database } = this.env;
    this.mainSource = resolveDataSource(database.sqlDsn, {
      isLog: false,
      envName: 'SQL_DSN',
      sqlitePath: withSqliteConcurrencyPragmas(database.sqlitePath),
    });
    // `LOG_SQL_DSN` empty means the log database *is* the primary one.
    this.logSource =
      database.logSqlDsn === ''
        ? this.mainSource
        : resolveDataSource(database.logSqlDsn, {
            isLog: true,
            envName: 'LOG_SQL_DSN',
            sqlitePath: withSqliteConcurrencyPragmas(database.sqlitePath),
          });
    this.separateLogDatabase = this.logSource !== this.mainSource;
    // `model/main.go:147-181` prints these through `common.SysLog`, so the engine
    // a deployment chose appears in the gateway's log file in the operator's own
    // language rather than as a framework prefix next to an English sentence.
    sysLog(logText(this.mainSource.notice));
    if (this.separateLogDatabase) sysLog(logText(this.logSource.notice));

    // `resolveDataSource` already refused ClickHouse for the primary database.
    this.main = loadPrismaClient(this.mainSource.engine as PrismaDialect, this.mainSource.url, 'main');
    if (this.logSource.engine === 'clickhouse') {
      // `model/main.go:246` `InitLogDB` opens ClickHouse with its own driver and
      // then runs `migrateLOGDB`, which is DDL and a TTL change rather than a
      // Prisma migration. A slave skips it exactly as Go skips it, so two nodes
      // never race an `ALTER TABLE … MODIFY TTL` on a shared table.
      this.clickHouseLog = createClient({ url: clickHouseClientUrl(this.logSource.url) });
      if (this.env.server.isMasterNode) {
        sysLog(logText('database migration started'));
        await migrateClickHouseLogDatabase(this.clickHouseLog, this.env.database.logSqlClickhouseTtlDays);
      }
    } else {
      this.log = loadPrismaClient(this.logSource.engine as PrismaDialect, this.logSource.url, 'log');
    }
    await this.applySqlitePragmas();
    await this.ensureUserQuotaColumns();
  }

  /**
   * `model/main.go:284` — refuse to start against a legacy 32-bit wallet. A
   * wallet that saturates is a billing fault that reads like a balance, and the
   * build deliberately does not upgrade one on its own: the operator migrates it
   * first. SQLite is skipped exactly as Go skips it, where a column type is an
   * affinity hint rather than a width.
   */
  private async ensureUserQuotaColumns(): Promise<void> {
    if (this.env.database.skip64bitQuotaSchemaCheck) {
      sysLog(logText('SKIP_64BIT_QUOTA_SCHEMA_CHECK=true; skipping user quota schema check'));
      return;
    }
    if (this.mainSource.engine === 'sqlite') return;
    // GORM's migrator answers both questions at once; a fresh database has no
    // `users` table yet and no rows come back, which is a pass.
    const columns: { name: string; type: string }[] =
      this.mainSource.engine === 'postgres'
        ? // `to_regclass` resolves the table through `search_path` and returns
          // nothing when it is absent, so one query covers both checks.
          await this.main.$queryRawUnsafe(
            `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
               FROM pg_attribute a
              WHERE a.attrelid = to_regclass('users')
                AND a.attname IN (${quotedColumnList()})`,
          )
        : await this.main.$queryRawUnsafe(
            `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type
               FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE()
                AND TABLE_NAME = 'users'
                AND COLUMN_NAME IN (${quotedColumnList()})`,
          );
    for (const column of columns) {
      if (!is64BitIntegerType(this.mainSource.engine, column.type)) {
        throw new Error(`users.${column.name} uses ${column.type}; 32-bit is not supported`);
      }
    }
  }

  /**
   * The pragmas the gateway puts in its SQLite DSN. Prisma's better-sqlite3
   * adapter takes a URL only, so they are issued on the connection instead —
   * which is the same thing the Go driver does when it parses `_pragma=`.
   *
   * `_txlock=immediate` has no equivalent here and is not applied: SQLite
   * without it can fail a deferred write transaction with SQLITE_BUSY_SNAPSHOT
   * when another process commits in between. Within this process the adapter
   * serialises its single handle, so the exposure is a second node sharing one
   * SQLite file — a deployment the gateway supports but does not recommend. It
   * is recorded rather than hidden because the failure would surface as a lost
   * write under billing load.
   */
  private async applySqlitePragmas(): Promise<void> {
    for (const [source, client] of [[this.mainSource, this.main], [this.logSource, this.log]] as const) {
      if (source.engine !== 'sqlite' || !source.pragmas || !client) continue;
      const { busyTimeoutMs, journalMode } = source.pragmas;
      if (journalMode) await client.$executeRawUnsafe(`PRAGMA journal_mode=${journalMode}`);
      await client.$executeRawUnsafe(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.main.$disconnect();
    if (this.log) await this.log.$disconnect();
    if (this.clickHouseLog) await this.clickHouseLog.close();
  }

  /**
   * `model/main.go:PingDB` — a throttled reachability probe, so a health check
   * that is polled does not become a load generator.
   */
  async ping(intervalMs = 10_000): Promise<void> {
    const now = Date.now();
    if (now - this.lastPingAt < intervalMs) return;
    this.lastPingAt = now;
    await this.main.$queryRaw`SELECT 1`;
  }

  /**
   * The gateway's `lockForUpdate(tx)`: a row lock on MySQL and PostgreSQL, and
   * no clause on SQLite, where `FOR UPDATE` is a syntax error and the immediate
   * transaction lock already holds the write.
   */
  lockClause(): 'FOR UPDATE' | '' {
    return this.mainSource.engine === 'sqlite' ? '' : 'FOR UPDATE';
  }
}

/**
 * `common.SQLitePath`'s parameters. A configured `SQLITE_PATH` that already
 * carries a query string is used as written, which is how an operator overrides
 * the busy timeout.
 */
export function withSqliteConcurrencyPragmas(sqlitePath: string): string {
  if (sqlitePath.includes('?')) return sqlitePath;
  return `${sqlitePath}?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate`;
}
