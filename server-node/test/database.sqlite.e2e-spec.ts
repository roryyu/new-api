/**
 * The data layer against a real database.
 *
 * This is the check that the schema and the client actually work together: the
 * generated migration is applied to a real SQLite file, a row is written and read
 * back through Prisma, and the pragmas that `common/database.go` argues for are
 * confirmed on the live connection rather than assumed from the DSN.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { DatabaseService } from '../src/db/database';
import { loadEnv } from '../src/config/env';
import { sqliteDataSource } from '../src/db/dsn';

const root = path.resolve(__dirname, '..');

/**
 * Every column the schema makes `NOT NULL` without a default. The gateway always
 * writes a whole struct, so those columns are only optional in Go's source, and
 * a test insert has to say the same thing the write path does.
 */
const EMPTY_USER = {
  username: 'placeholder',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: '',
  linux_do_id: '',
  setting: '',
  remark: '',
  stripe_customer: '',
  created_at: 1,
};

const EMPTY_TOKEN = {
  user_id: 1,
  key: 'placeholder',
  name: '',
  created_time: 1,
  accessed_time: 1,
  expired_time: -1,
  remain_quota: 0,
  used_quota: 0,
  unlimited_quota: false,
  model_limits_enabled: false,
  model_limits: '',
  group: '',
  cross_group_retry: false,
  auto_groups: '',
  allow_user_quota_query: false,
};
let directory = '';
let dsn = '';
let service: DatabaseService;

describe('the SQLite data layer', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-db-'));
    dsn = path.join(directory, 'one-api.db');
    process.env.SQL_DSN = '';
    process.env.LOG_SQL_DSN = '';
    process.env.SQLITE_PATH = dsn;
    process.chdir(directory);
    // The gateway's own migration step, run the way an operator would.
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: '', SQLITE_PATH: dsn },
      stdio: 'pipe',
    });
    service = new DatabaseService(loadEnv());
    await service.onModuleInit();
  }, 120_000);

  afterAll(async () => {
    process.chdir(root);
    await service.onModuleDestroy();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('opens the engine the DSN selects and locks rows the SQLite way', () => {
    expect(service.mainSource.engine).toBe('sqlite');
    expect(service.logSource).toBe(service.mainSource);
    expect(service.separateLogDatabase).toBe(false);
    // `FOR UPDATE` is a syntax error on SQLite, where the immediate transaction
    // lock already serialises writers.
    expect(service.lockClause()).toBe('');
  });

  it('writes and reads a wallet value wider than 32 bits', async () => {
    const created = await service.main.user.create({
      // The generated client keeps the gateway's column names, so a ported
      // query reads like the Go it came from.
      data: { ...EMPTY_USER, username: 'wallet', quota: 100000000n, used_quota: 0n },
    });
    expect(created.quota).toBe(100000000n);
    const row = await service.main.user.findUnique({ where: { id: created.id } });
    expect(row?.quota).toBe(100000000n);
    expect(row?.role).toBe(1);
  });

  it('keeps primary tables when the shared log schema is pushed', async () => {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'log'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: '', LOG_SQL_DSN: '', SQLITE_PATH: dsn },
      stdio: 'pipe',
    });
    expect(await service.main.user.findUnique({ where: { id: 1 } })).not.toBeNull();
    expect(await service.log!.auditLog.count()).toBe(0);
    const diff = execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'diff', 'sqlite', 'log'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: '', LOG_SQL_DSN: '', SQLITE_PATH: dsn },
      encoding: 'utf8',
    });
    expect(diff).not.toContain('DROP TABLE');
  }, 120_000);

  it('reaches the live connection with the gateway ping', async () => {
    await expect(service.ping()).resolves.toBeUndefined();
    // A second call inside the throttle window must not issue another query.
    const before = (service as unknown as { lastPingAt: number }).lastPingAt;
    await service.ping();
    expect((service as unknown as { lastPingAt: number }).lastPingAt).toBe(before);
  });

  it('runs in WAL mode, which is what makes a reader wait for no writer', async () => {
    const [{ journal_mode }] = await service.main.$queryRaw<{ journal_mode: string }[]>`PRAGMA journal_mode`;
    expect(journal_mode).toBe('wal');
    // `PRAGMA busy_timeout` names its column `timeout`, and the driver reports it
    // as a number or a BigInt depending on what else the connection has seen.
    const [{ timeout }] = await service.main.$queryRaw<{ timeout: number | bigint }[]>`PRAGMA busy_timeout`;
    expect(Number(timeout)).toBe(30000);
  });

  it('keeps a unique token key out of two rows, as the gateway index does', async () => {
    const key = 'sk-e2e-shared-key';
    await service.main.token.create({ data: { ...EMPTY_TOKEN, user_id: 1, key, name: 'a' } });
    await expect(
      service.main.token.create({ data: { ...EMPTY_TOKEN, user_id: 2, key, name: 'b' } }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it('opens ClickHouse as the log database without a Prisma client', async () => {
    // The ClickHouse branch of `model/main.go:246` `InitLogDB`. A slave is used
    // on purpose: `migrateLOGDB` is what needs a live server, and this checks
    // the part that does not — that the engine chooses a ClickHouse client and
    // that nothing asks Prisma to drive a database it cannot drive. The DDL
    // itself is asserted in `src/db/clickhouse.spec.ts`.
    const env = loadEnv();
    env.server.isMasterNode = false;
    env.database.logSqlDsn = 'http://127.0.0.1:8123/new_api';
    const clickHouse = new DatabaseService(env);
    await clickHouse.onModuleInit();
    try {
      expect(clickHouse.logSource.engine).toBe('clickhouse');
      expect(clickHouse.separateLogDatabase).toBe(true);
      expect(clickHouse.log).toBeNull();
      expect(clickHouse.clickHouseLog).not.toBeNull();
    } finally {
      await clickHouse.onModuleDestroy();
    }
  });

  it('refuses a native-protocol ClickHouse DSN instead of misconnecting', async () => {
    const env = loadEnv();
    env.server.isMasterNode = false;
    env.database.logSqlDsn = 'clickhouse://127.0.0.1:9000/new_api';
    const native = new DatabaseService(env);
    await expect(native.onModuleInit()).rejects.toThrow(/connects over HTTP/);
    await native.onModuleDestroy();
  });

  it('resolves the default file path the way the gateway does', () => {
    const source = sqliteDataSource('one-api.db?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate');
    expect(source.url).toBe('file:one-api.db');
  });
});
