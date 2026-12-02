/**
 * Port of `model/locking.go:20` `lockForUpdate`.
 *
 * GORM attaches a `FOR UPDATE` clause to the next SELECT and skips it entirely
 * on SQLite, where the syntax does not exist and the `_txlock=immediate`
 * transaction the gateway opens already holds the write lock. Prisma's client
 * API has no locking option, so the lock is taken with a raw statement — and a
 * caller that needs the row's values reads it through its delegate after the
 * lock is held, inside the same transaction. That ordering is what `lockForUpdate`
 * meant in Go: the lock precedes the read, not the other way round.
 *
 * The fragment placeholders are written the way SQLite and MySQL want them and
 * rewritten for PostgreSQL on the way out, because those three engines are all
 * supported and a driver that receives `?` from a PostgreSQL connection reports
 * a syntax error rather than a wrong row.
 */

import type { Prisma } from '../../generated/sqlite';

import type { DatabaseEngine } from '../db/dsn';

/**
 * Lock the rows matching `where` and report how many there were, which is how a
 * caller tells "no such row" from "row exists but says the wrong thing" without
 * a second read. `where` must use `?` for each entry of `args`.
 */
export async function lockForUpdate(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
  table: string,
  where: string,
  args: readonly unknown[] = [],
): Promise<number> {
  const lock = engine === 'sqlite' ? '' : ' FOR UPDATE';
  const sql = `SELECT 1 AS locked FROM ${quoteIdentifier(engine, table)} WHERE ${
    engine === 'postgres' ? toPositionalPlaceholders(where) : where
  }${lock}`;
  return (await tx.$queryRawUnsafe<unknown[]>(sql, ...args)).length;
}

/** PostgreSQL binds by position; SQLite and MySQL bind by question mark. */
function toPositionalPlaceholders(where: string): string {
  let index = 0;
  return where.replace(/\?/g, () => `$${++index}`);
}

/**
 * MySQL only treats a double-quoted word as an identifier when `ANSI_QUOTES` is
 * on, so backticks are the spelling that is never a string literal. PostgreSQL
 * has no backtick quoting at all and needs the double quotes.
 */
export function quoteIdentifier(engine: DatabaseEngine, name: string): string {
  return engine === 'postgres' ? `"${name}"` : `\`${name}\``;
}
