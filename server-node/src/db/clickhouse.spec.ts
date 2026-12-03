/**
 * The ClickHouse DDL port, checked as text.
 *
 * These strings are the compatibility surface for a log store that already has
 * rows in it: the partition key, the ordering and the column list are what make
 * history written by the original implementation gateway readable by this one, so they are asserted
 * rather than eyeballed.
 */

import { describe, expect, it } from '@jest/globals';
import {
  clickHouseAuditCreateTableSql,
  clickHouseCreateTableHasTtl,
  clickHouseLogCreateTableSql,
  clickHouseLogTtlExpression,
  clickHouseLogTtlDays,
} from './clickhouse';

describe('clickHouseLogTtlDays', () => {
  it.each([
    ['30', 30],
    ['0', 0],
    ['-1', 0],
    ['', 0],
    ['not-a-number', 0],
    [undefined, 0],
  ])('reads %s as %s', (raw, days) => {
    expect(clickHouseLogTtlDays(raw)).toBe(days);
  });
});

describe('the logs table', () => {
  const ddl = clickHouseLogCreateTableSql(0);

  it('partitions by month and orders for a time range scan', () => {
    expect(ddl).toContain('ENGINE = MergeTree()');
    expect(ddl).toContain('PARTITION BY toYYYYMM(toDateTime(created_at))');
    expect(ddl).toContain('ORDER BY (created_at, request_id)');
  });

  it('quotes the reserved group column and keeps the gateway column list', () => {
    expect(ddl).toContain("`group` String DEFAULT ''");
    const columns = ddl.slice(ddl.indexOf('(') + 1, ddl.indexOf('\n)')).split('\n').filter((line) => line.trim());
    expect(columns).toHaveLength(20);
    expect(columns.map((line) => line.trim().split(' ')[0])).toEqual([
      'id',
      'user_id',
      'created_at',
      'type',
      'content',
      'username',
      'token_name',
      'model_name',
      'quota',
      'prompt_tokens',
      'completion_tokens',
      'use_time',
      'is_stream',
      'channel_id',
      'token_id',
      '`group`',
      'ip',
      'request_id',
      'upstream_request_id',
      'other',
    ]);
  });

  it('carries a TTL only when one was asked for', () => {
    expect(clickHouseLogCreateTableSql(0)).not.toContain('TTL');
    expect(clickHouseLogCreateTableSql(7)).toContain('TTL toDateTime(created_at) + INTERVAL 7 DAY DELETE');
    expect(clickHouseLogTtlExpression(7)).toBe('toDateTime(created_at) + INTERVAL 7 DAY DELETE');
    expect(clickHouseLogTtlExpression(0)).toBe('');
  });
});

describe('the audit table', () => {
  it('is retained independently of the usage logs', () => {
    const ddl = clickHouseAuditCreateTableSql();
    expect(ddl).not.toContain('TTL');
    expect(ddl).toContain('ORDER BY (created_at, event_id)');
    expect(ddl).toContain('other JSON');
    // The bearer credential never reaches this table, only its fingerprint.
    expect(ddl).not.toMatch(/token(?!_ref)\b/);
  });
});

describe('clickHouseCreateTableHasTtl', () => {
  it.each([
    ['CREATE TABLE logs (\n)\nTTL toDateTime(created_at)', true],
    ['CREATE TABLE logs (`id` Int64) TTL x', true],
    ['CREATE TABLE logs (`id` Int64)', false],
  ])('detects %s as %s', (ddl, hasTtl) => {
    expect(clickHouseCreateTableHasTtl(ddl)).toBe(hasTtl);
  });
});
