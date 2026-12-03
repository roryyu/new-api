/**
 * How a ported column becomes a Prisma field for each supported engine.
 *
 * The left-hand column of every mapping is what the ORM's migrator emitted for the
 * same the original implementation type, so the three dialects stay equivalent in the way `AGENTS.md`
 * requires and a database created by the old gateway matches one created here.
 * Two of the differences are load-bearing and recorded on the mapping:
 *
 * - the original implementation's `int` is 64-bit, so an untagged integer column is `bigint` on
 * MySQL/PostgreSQL and Prisma's `BigInt`, not `Int`.
 *   `ensureUserQuotaColumns` refuses to start against a 32-bit wallet, which is
 *   the proof.
 * - `LongText` is `longtext` only on MySQL; `AGENTS.md`-documented reasoning in
 * says a length-carrying type makes MySQL re-alter the
 *   column on every start.
 */

import type { ColumnDefault, ColumnKind, Dialect } from './columns';

/**
 * The `@db.*` attribute for one dialect, or `null` when the scalar's default
 * mapping is already what the ORM produced.
 */
export function nativeType(dialect: Dialect, type: ColumnKind): string | null {
  // SQLite has type affinity and Prisma rejects every `@db.*` attribute for it,
  // so the emitted columns carry the scalar defaults, exactly as the ORM's SQLite
  // migrator produced `bigint`/`varchar(64)`/`text` names that SQLite treats as
  // affinity hints rather than storage.
  if (dialect === 'sqlite') return null;
  switch (type.kind) {
    case 'bigint':
      return '@db.BigInt';
    case 'int':
      // MySQL and PostgreSQL both default an `Int` to 32-bit, which is what a
      // `type:int` tag asked for.
      return null;
    case 'float':
      return dialect === 'postgres' ? '@db.DoublePrecision' : '@db.Double';
    case 'decimal':
      return `@db.Decimal(${type.precision}, ${type.scale})`;
    case 'bool':
      return null;
    case 'varchar':
      return `@db.VarChar(${type.length})`;
    case 'char':
      return `@db.Char(${type.length})`;
    case 'string':
      // Prisma's own default is what the ORM produced: `varchar(191)` on MySQL,
      // `text` on PostgreSQL.
      return null;
    case 'text':
      return '@db.Text';
    case 'longtext':
      // MySQL needs `longtext` for the 512 KiB plugin icon; PostgreSQL's `text`
      // is already unbounded and the ORM asked for `text` there.
      return dialect === 'mysql' ? '@db.LongText' : '@db.Text';
    case 'json':
      // The ORM wrote a `json` column on PostgreSQL, while Prisma's default for
      // `Json` there is `jsonb`. The gateway only round-trips these values, so
      // the richer `jsonb` is kept and the difference is recorded here.
      return null;
    case 'timestamp':
      return dialect === 'mysql' ? '@db.DateTime(3)' : null;
  }
}

/** The `@default(...)` argument, Prisma's own spelling. */
export function renderDefault(defaultValue: ColumnDefault): string {
  switch (defaultValue.type) {
    case 'int':
      return `@default(${defaultValue.value})`;
    case 'bool':
      return `@default(${defaultValue.value})`;
    case 'string':
      return `@default("${defaultValue.value}")`;
  }
}

/**
 * The index clause of a model. `map:` pins the name the ORM would have used.
 *
 * A partial index is not emitted here: Prisma's `@@index` has no predicate, so
 * `./schema-text.ts` lists those indexes separately and the migration step adds
 * them with raw SQL on the engines that have partial indexes.
 */
export function renderIndex(index: { name: string; columns: string[]; unique?: boolean }): string {
  // The emitted model declares its fields with the database names, so an index
  // refers to `user_id` rather than the camelCase Prisma would invent.
  const columns = `[${index.columns.join(', ')}]`;
  return `  @@${index.unique ? 'unique' : 'index'}(${columns}, map: "${index.name}")`;
}
