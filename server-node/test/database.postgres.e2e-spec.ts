/**
 * The PostgreSQL half of the data layer, against a real server.
 *
 * Two things are only checkable here, and both are the kind that show up as money:
 *
 * - `model/main.go:284` refuses to start on a legacy 32-bit wallet. SQLite is
 *   skipped by that guard on purpose, and MySQL is not reachable from every
 *   developer's machine, so PostgreSQL is where the rule is proven.
 * - The schema this port generates is what the gateway's own queries expect, so
 *   the same database is pushed twice and diffed, which is how a drift between
 *   `src/db/schema/tables/` and the emitted `schema.prisma` would surface.
 *
 * Set `TEST_PG_ADMIN_DSN` to a superuser URL such as
 * `postgresql://na_verify:verify@localhost:5432/postgres` to run it. Without it the
 * suite skips itself out loud: one dialect is not evidence for three.
 *
 * Run with `bun run test:e2e`.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';

import { loadEnv, type ServerEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';

const adminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';
const scratchDatabase = `na_quota_check_${process.pid}_${randomUUID().slice(0, 8)}`;

/** The admin URL with its database swapped for the scratch one this suite owns. */
function scratchDsn(): string {
  const url = new URL(adminDsn);
  url.pathname = `/${scratchDatabase}`;
  return url.toString();
}

let admin: Client;

beforeAll(async () => {
  if (adminDsn === '') return;
  admin = new Client({ connectionString: adminDsn });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${JSON.stringify(scratchDatabase)}`);
  // The schema a fresh deployment gets, through the same command the release runs.
  execFileSync('node', [join(__dirname, '..', 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'postgres', 'main'], {
    cwd: join(__dirname, '..'),
    env: { ...process.env, SQL_DSN: scratchDsn() },
    stdio: 'pipe',
  });
});

afterAll(async () => {
  if (!admin) return;
  await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(scratchDatabase)}`);
  await admin.end();
});

/** The index names PostgreSQL knows for one table. */
async function indexNames(table: string): Promise<string[]> {
  const client = new Client({ connectionString: scratchDsn() });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname',
      [table],
    );
    return rows.map((row: { indexname: string }) => row.indexname);
  } finally {
    await client.end();
  }
}

/** A service pointed at the scratch database, closed whatever the assertion does. */
async function openDatabase(mutate?: (database: ServerEnv['database']) => void) {
  const env = loadEnv();
  env.database.sqlDsn = scratchDsn();
  env.database.logSqlDsn = '';
  mutate?.(env.database);
  const service = new DatabaseService(env);
  try {
    await service.onModuleInit();
    return service;
  } catch (error) {
    await service.onModuleDestroy();
    throw error;
  }
}

// Printed rather than only skipped, because a green run that verified nothing is
// the failure mode worth shouting about.
if (adminDsn === '') {
  console.warn('TEST_PG_ADMIN_DSN is not set: the PostgreSQL data layer was NOT verified in this run');
}

const describeDatabase = adminDsn === '' ? describe.skip : describe;

describeDatabase('the PostgreSQL data layer', () => {
  it('starts against the 64-bit wallet the generated schema creates', async () => {
    const service = await openDatabase();
    try {
      // The same catalog read the startup guard performs, asserted directly.
      const [column] = await service.main.$queryRaw<{ type: string }[]>`
        SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
         WHERE attrelid = to_regclass('users') AND attname = 'quota'`;
      expect(column.type).toBe('bigint');
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('refuses to start when a wallet column is still 32-bit', async () => {
    // A legacy database created before the 64-bit-only build.
    const adminScratch = new Client({ connectionString: scratchDsn() });
    await adminScratch.connect();
    try {
      await adminScratch.query('ALTER TABLE users ALTER COLUMN used_quota TYPE integer');
      await expect(openDatabase()).rejects.toThrow(
        'users.used_quota uses integer; 32-bit is not supported',
      );

      // The escape hatch the gateway documents, with the same effect it has there.
      const skipped = await openDatabase((database) => {
        database.skip64bitQuotaSchemaCheck = true;
      });
      await skipped.onModuleDestroy();
    } finally {
      await adminScratch.query('ALTER TABLE users ALTER COLUMN used_quota TYPE bigint');
      await adminScratch.end();
    }
  });

  it('applies the schema twice with nothing left to change', async () => {
    const diff = execFileSync(
      'node',
      [join(__dirname, '..', 'scripts', 'prisma-multi-dialect.mjs'), 'diff', 'postgres', 'main'],
      { cwd: join(__dirname, '..'), env: { ...process.env, SQL_DSN: scratchDsn() }, encoding: 'utf8' },
    );
    // Prisma's own words for "nothing to change", with the comments stripped so
    // the assertion is about statements rather than about its banner.
    const statements = diff
      .split('\n')
      .filter((line) => line.trim() !== '' && !line.startsWith('--'));
    expect(statements).toEqual([]);
  });

  it('keeps the partial soft-delete index that a schema file cannot carry', async () => {
    expect(await indexNames('prefill_groups')).toContain('uk_prefill_name');
  });

  it('names the anonymous composite index the way the GORM namer does', async () => {
    // `model/system_task.go:39,41` tags `index:,composite:type_id`, and GORM
    // v1.25.12 `schema/index.go` turns an empty index name into
    // `namer.IndexName(table, composite)` = `idx_<table>_<composite>`, hashed
    // only past 64 bytes. 25 bytes here, so the literal name is what the
    // gateway created and what a `map:` must reproduce.
    expect(await indexNames('system_tasks')).toContain('idx_system_tasks_type_id');
  });
});
