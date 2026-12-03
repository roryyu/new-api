/**
 * The table definitions the Prisma schemas are generated from.
 *
 * is the specification: every column here names the ORM tag it
 * reproduces, and `./dialect.ts` renders what `DB.AutoMigrate(...)` would have
 * emitted for SQLite, MySQL and PostgreSQL. Keeping one definition instead of
 * three hand-written `schema.prisma` files is what makes the cross-database
 * requirement reviewable — a column that exists for one dialect and not another
 * is a bug this shape cannot have.
 *
 * Two rules apply throughout, chosen so the port is no looser than the gateway:
 *
 * - A the original implementation field that is not a pointer is `NOT NULL` here. The ORM emitted
 *   `NOT NULL` only when a tag asked for it, but a non-pointer field always
 *   carried a value through the write path, so tightening it loses nothing and
 *   puts the invariant in the schema.
 * - the ORM's `autoCreateTime` / `autoUpdateTime` set `created_at` and
 *   `updated_at` from the process clock, not from a column default. These
 *   definitions carry no default for them and the repository layer sets them,
 * which is what keeps a originally created database and a Prisma-created one equal.
 */

export type Dialect = 'sqlite' | 'mysql' | 'postgres';

/** Which of the gateway's two databases holds the table. */
export type Database = 'main' | 'log';

/**
 * The original type of a column, named after what the ORM tag says rather than
 * after SQL, because that is the thing being ported.
 */
export type ColumnKind =
  /** `int`/`int64`: `bigint` on MySQL and PostgreSQL, `INTEGER` on SQLite. */
  | { kind: 'bigint' }
  /** A column whose tag pinned `type:int`. */
  | { kind: 'int' }
  /** `float64`. */
  | { kind: 'float' }
  /** `decimal(p, s)`. */
  | { kind: 'decimal'; precision: number; scale: number }
  /** `bool`. */
  | { kind: 'bool' }
  | { kind: 'varchar'; length: number }
  | { kind: 'char'; length: number }
  /**
   * A `string` with no size in its tag. The ORM gave it the engine's default
   * spelling, which is also Prisma's: `varchar(191)` on MySQL, `text` on
   * PostgreSQL and SQLite.
   */
  | { kind: 'string' }
  /** `text`, which `LongText` also becomes outside MySQL. */
  | { kind: 'text' }
  /** `LongText`: `longtext` on MySQL, `text` elsewhere. */
  | { kind: 'longtext' }
  /** A JSON column holding a value the gateway marshaled. */
  | { kind: 'json' }
  /** `time.Time`, stored as the engine's timestamp type. */
  | { kind: 'timestamp' };

/** Prisma renders a default as `@default(...)`, so the set is deliberately small. */
export type ColumnDefault =
  | { type: 'int'; value: number }
  | { type: 'bool'; value: boolean }
  | { type: 'string'; value: string };

export interface Column {
  /** The database column name: the original implementation field's `column:` tag or its snake_case name. */
  name: string;
  /** The property name in the generated client, when Prisma's default would differ. */
  field?: string;
  type: ColumnKind;
  /** True when the column is nullable, which follows the original implementation pointer type. */
  nullable?: boolean;
  /** A database-level default, as the ORM `default:` tag spelled it. */
  default?: ColumnDefault;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  /** Why this column deviates from the original tag, when it does. */
  note?: string;
}

/**
 * A single-column or composite index. `name` is the identifier the ORM tag
 * gave it, so a database created by the gateway and one created by these
 * migrations carry the same index names.
 */
export interface Index {
  name: string;
  columns: string[];
  unique?: boolean;
  /**
   * The ORM's `where:deleted_at IS NULL`. PostgreSQL can express it; MySQL and
   * SQLite cannot, and `./dialect.ts` renders it only where it is valid.
   */
  whereDeletedAtIsNull?: boolean;
}

export interface Table {
  /** The original implementation struct name, kept so a reader can find the source. */
  model: string;
  /** The table the ORM would create, from `TableName` or its naming strategy. */
  table: string;
  columns: Column[];
  indexes?: Index[];
  database?: Database;
}

/** A NOT NULL column. */
export function required(name: string, type: ColumnKind, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type, ...options };
}

/** A nullable column, matching an original pointer field or an absent `not null` tag. */
export function optional(name: string, type: ColumnKind, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type, nullable: true, ...options };
}

/** The primary key on an integer key the ORM auto-increments. */
export function id(name = 'id'): Column {
  return { name, type: { kind: 'int' }, primaryKey: true, autoIncrement: true };
}

/** The primary key on a 64-bit key the ORM auto-increments. */
export function bigId(name = 'id'): Column {
  return { name, type: { kind: 'bigint' }, primaryKey: true, autoIncrement: true };
}

/** The original implementation's `int`/`int64`, which is 64-bit in the gateway. */
export function int64(name: string, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type: { kind: 'bigint' }, ...options };
}

/** A column tagged `type:int`. */
export function int32(name: string, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type: { kind: 'int' }, ...options };
}

export function varchar(name: string, length: number, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type: { kind: 'varchar', length }, ...options };
}

/** A `string` whose tag carried no size. */
export function string(name: string, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type: { kind: 'string' }, ...options };
}

export function text(name: string, options: Omit<Column, 'name' | 'type'> = {}): Column {
  return { name, type: { kind: 'text' }, ...options };
}

/** The soft-delete column soft-delete column. */
export function deletedAt(): Column {
  return { name: 'deleted_at', type: { kind: 'timestamp' }, nullable: true };
}
