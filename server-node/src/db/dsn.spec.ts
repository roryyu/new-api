/**
 * The DSN rules of `chooseDB`, checked as a table.
 *
 * These cases are the deployment contract: the same `SQL_DSN` that put the original implementation
 * gateway on PostgreSQL or SQLite must put this one on the same engine.
 */

import { describe, expect, it } from '@jest/globals';
import {
  isClickHouseDsn,
  mysqlDataSourceUrl,
  normalizeClickHouseDsn,
  resolveDataSource,
  sqliteDataSource,
} from './dsn';

const SQLITE_PATH = 'one-api.db?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate';

function resolveMain(dsn: string) {
  return resolveDataSource(dsn, { isLog: false, envName: 'SQL_DSN', sqlitePath: SQLITE_PATH });
}

function resolveLog(dsn: string) {
  return resolveDataSource(dsn, { isLog: true, envName: 'LOG_SQL_DSN', sqlitePath: SQLITE_PATH });
}

describe('resolveDataSource', () => {
  it.each([
    ['', 'sqlite'],
    ['local', 'sqlite'],
    // The `local` prefix rule of `chooseDB` is literal: a DSN that merely starts
    // with `local` is SQLite here, exactly as it is in the gateway.
    ['localhost:3306/new-api', 'sqlite'],
    ['myhost:3306/new-api', 'mysql'],
    ['user:pass@tcp(127.0.0.1:3306)/new-api', 'mysql'],
    ['postgres://r@h:5432/db', 'postgres'],
    ['postgresql://r@h:5432/db', 'postgres'],
  ])('engine for %s is %s', (dsn, engine) => {
    expect(resolveMain(dsn).engine).toBe(engine);
  });

  it('keeps the gateway sentence for a ClickHouse primary database', () => {
    expect(() => resolveMain('clickhouse://r@h:9000/logs')).toThrow(
      'SQL_DSN does not support ClickHouse; use SQLite, MySQL, or PostgreSQL for the primary database and LOG_SQL_DSN for ClickHouse logs',
    );
  });

  it.each([
    ['clickhouse://r@h:9000/db', 'clickhouse'],
    ['tcp://r@h:9000/db', 'clickhouse'],
    ['http://r@h:8123/db', 'clickhouse'],
    ['https://r@h:8443/db', 'clickhouse'],
  ])('accepts %s as the log engine', (dsn, engine) => {
    expect(resolveLog(dsn).engine).toBe(engine);
  });

  it('adds secure=true to an https ClickHouse DSN only when it is absent', () => {
    expect(normalizeClickHouseDsn('https://r@h:8443/db')).toContain('secure=true');
    expect(normalizeClickHouseDsn('https://r@h:8443/db?secure=false')).toContain('secure=false');
    expect(normalizeClickHouseDsn('clickhouse://r@h:9000/db')).toBe('clickhouse://r@h:9000/db');
  });

  it('recognises only the four ClickHouse prefixes', () => {
    expect(['clickhouse://', 'tcp://', 'http://', 'https://'].map(isClickHouseDsn)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(isClickHouseDsn('postgresql://r@h/db')).toBe(false);
  });
});

describe('mysqlDataSourceUrl', () => {
  it.each([
    ['user:secret@tcp(127.0.0.1:3306)/new-api', 'mysql://user:secret@127.0.0.1:3306/new-api'],
    ['root@tcp(db:3306)/api?charset=utf8mb4&parseTime=true', 'mysql://root@db:3306/api?charset=utf8mb4'],
    ['mysql://user@host/db?parseTime=1', 'mysql://user@host/db'],
  ])('translates %s', (dsn, url) => {
    expect(mysqlDataSourceUrl(dsn)).toBe(url);
  });

  it('refuses a socket address instead of guessing a URL for it', () => {
    expect(() => mysqlDataSourceUrl('user:secret@unix(/tmp/mysql.sock)/new-api')).toThrow(
      'MySQL DSN over unix is not supported',
    );
  });

  it('rejects a DSN with no database segment', () => {
    expect(() => mysqlDataSourceUrl('user:pass@tcp(host:3306)')).toThrow('unrecognized MySQL DSN');
  });
});

describe('sqliteDataSource', () => {
  it('reads the concurrency pragmas out of the gateway DSN', () => {
    const source = sqliteDataSource(SQLITE_PATH);
    expect(source.url).toBe('file:one-api.db');
    expect(source.pragmas).toEqual({ busyTimeoutMs: 30000, journalMode: 'WAL', txlock: 'immediate' });
  });

  it('leaves the driver defaults when the path has no parameters', () => {
    const source = sqliteDataSource('custom.db');
    expect(source.url).toBe('file:custom.db');
    expect(source.pragmas).toEqual({ busyTimeoutMs: 5000, journalMode: '', txlock: '' });
  });
});
