/**
 * Port of `model/main.go`'s `chooseDB`, `isClickHouseDSN` and
 * `normalizeClickHouseDSN`.
 *
 * The gateway decides an engine from the shape of `SQL_DSN` / `LOG_SQL_DSN`, and
 * that decision is configuration, not a hint: a deployment that has run on
 * `user:pass@tcp(host)/db` must land on the same engine here with the same
 * database on the other side. So the rules are reproduced in order, including
 * the rejections — ClickHouse is log-database only, and saying so is what keeps
 * a typo in `SQL_DSN` from silently creating a second SQLite file next to the
 * real database.
 *
 * Two translations happen on the way out, because the Go driver and Prisma
 * spell the same connection differently:
 *
 * - A MySQL DSN in Go's `user:pass@tcp(host:port)/db?params` form becomes a URL.
 *   `parseTime=true` is dropped rather than carried over: the Go driver needed it
 *   to scan `DATETIME` into `time.Time`, while Prisma returns `Date` on its own.
 * - The `local` prefix that means SQLite is matched literally, so
 *   `localhost:3306/db` selects SQLite. That is the gateway's behaviour and is
 *   kept, because changing it would move an existing deployment's data.
 * - SQLite's pragmas are returned separately, because Prisma's datasource URL
 *   is a file path and the pragmas have to be issued on the connection. The
 *   values are the ones `common/database.go` explains at length: a 30s busy
 *   timeout and WAL for concurrent writers, and `BEGIN IMMEDIATE`, which is what
 *   turns a lost write conflict into a wait instead of an error.
 */

export type DatabaseEngine = 'sqlite' | 'mysql' | 'postgres' | 'clickhouse';

export interface SqlitePragmas {
  /** Milliseconds a writer waits for the database lock. */
  busyTimeoutMs: number;
  /** `journal_mode`, which the gateway always sets to WAL. */
  journalMode: string;
  /** `_txlock`, which the gateway always sets to immediate. */
  txlock: string;
}

export interface DataSource {
  engine: DatabaseEngine;
  /** The URL to hand Prisma or the ClickHouse client. */
  url: string;
  /** The DSN as configured, kept for logs that must read like the gateway's. */
  dsn: string;
  pragmas?: SqlitePragmas;
  /** What the gateway logged for this decision, in its own words. */
  notice: string;
}

/** `model/main.go:120` — the four prefixes that mean ClickHouse. */
export function isClickHouseDsn(dsn: string): boolean {
  return (
    dsn.startsWith('clickhouse://') ||
    dsn.startsWith('tcp://') ||
    dsn.startsWith('http://') ||
    dsn.startsWith('https://')
  );
}

/**
 * `model/main.go:127` — an `https://` ClickHouse DSN gets `secure=true` unless
 * the operator already said something about it.
 */
export function normalizeClickHouseDsn(dsn: string): string {
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    return dsn;
  }
  if (parsed.protocol !== 'https:') return dsn;
  if (!parsed.searchParams.has('secure')) {
    parsed.searchParams.set('secure', 'true');
  }
  return parsed.toString();
}

/**
 * Resolve one of the gateway's two DSNs.
 *
 * `sqlitePath` is `SQLITE_PATH` as `common.SQLitePath` carries it, used when the
 * DSN is empty or begins with `local`.
 */
export function resolveDataSource(
  dsn: string,
  options: { isLog: boolean; sqlitePath: string; envName: string },
): DataSource {
  const { isLog, envName } = options;
  if (dsn !== '') {
    if (isClickHouseDsn(dsn)) {
      if (!isLog) {
        throw new Error(
          `${envName} does not support ClickHouse; use SQLite, MySQL, or PostgreSQL for the primary database and LOG_SQL_DSN for ClickHouse logs`,
        );
      }
      return {
        engine: 'clickhouse',
        url: normalizeClickHouseDsn(dsn),
        dsn,
        notice: 'using ClickHouse as log database',
      };
    }
    if (dsn.startsWith('postgres://') || dsn.startsWith('postgresql://')) {
      return { engine: 'postgres', url: dsn, dsn, notice: 'using PostgreSQL as database' };
    }
    if (dsn.startsWith('local')) {
      return sqliteDataSource(options.sqlitePath, 'SQL_DSN not set, using SQLite as database');
    }
    return {
      engine: 'mysql',
      url: mysqlDataSourceUrl(dsn),
      dsn,
      notice: 'using MySQL as database',
    };
  }
  return sqliteDataSource(options.sqlitePath, 'SQL_DSN not set, using SQLite as database');
}

/**
 * Go's MySQL DSN (`user:pass@tcp(host:port)/db?params`, or `address` shorthand)
 * as a URL. A value that is already a URL passes through untouched.
 */
export function mysqlDataSourceUrl(dsn: string): string {
  if (dsn.startsWith('mysql://') || dsn.startsWith('mariadb://')) return withoutParseTime(dsn);
  const queryIndex = dsn.indexOf('?');
  const body = queryIndex === -1 ? dsn : dsn.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : dsn.slice(queryIndex + 1);
  // The database is the segment after the first `/` that follows the address,
  // because a `unix(/path)` address contains slashes of its own.
  const slash = body.indexOf('/', body.lastIndexOf(')') + 1);
  if (slash === -1) throw new Error(`unrecognized MySQL DSN: ${dsn}`);
  const prefix = body.slice(0, slash);
  const database = body.slice(slash + 1);
  const address = parseGoNetAddress(prefix);
  // `parseTime=true` is what the Go driver needed to scan a DATETIME into
  // `time.Time`; Prisma returns a Date without being told to.
  const params = new URLSearchParams(query);
  params.delete('parseTime');
  const search = params.toString();
  const credentials = address.user ? `${address.user}${address.password ? `:${address.password}` : ''}@` : '';
  return `mysql://${credentials}${address.host}/${database}${search ? `?${search}` : ''}`;
}

/** `user:pass@tcp(host:port)` / `user@unix(/path)` / `tcp(host:port)` / bare host. */
function parseGoNetAddress(prefix: string): { user: string; password: string; host: string } {
  const at = prefix.lastIndexOf('@');
  const credentials = at === -1 ? '' : prefix.slice(0, at);
  const networkPart = at === -1 ? prefix : prefix.slice(at + 1);
  const [user, password] = credentials.includes(':') ? credentials.split(':', 2) : [credentials, ''];
  const proto = /^([a-z]+)\((.*)\)$/.exec(networkPart);
  if (proto && proto[1] !== 'tcp') {
    // A socket path has no URL spelling that Prisma's MySQL adapter accepts, so
    // refuse it here rather than connect somewhere the gateway never was.
    throw new Error(`MySQL DSN over ${proto[1]} is not supported, use a tcp(host:port) address: ${prefix}`);
  }
  return { user, password: password ?? '', host: proto ? proto[2] : networkPart };
}

function withoutParseTime(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('parseTime');
  return parsed.toString();
}

/**
 * A SQLite DSN — a path, optionally with the gateway's `_pragma=` and `_txlock`
 * parameters — into a Prisma file URL plus the pragmas to issue on connect.
 */
export function sqliteDataSource(sqlitePath: string, notice = ''): DataSource {
  const [file, query = ''] = sqlitePath.split('?');
  const params = new URLSearchParams(query);
  const pragmas: SqlitePragmas = { busyTimeoutMs: 5000, journalMode: '', txlock: '' };
  for (const entry of params.getAll('_pragma')) {
    const [name, value = ''] = entry.split('(');
    const key = name.trim().toLowerCase();
    const cleaned = value.replace(/\)$/, '');
    if (key === 'busy_timeout') pragmas.busyTimeoutMs = Number(cleaned) || pragmas.busyTimeoutMs;
    if (key === 'journal_mode') pragmas.journalMode = cleaned;
  }
  pragmas.txlock = (params.get('_txlock') ?? '').toLowerCase();
  return {
    engine: 'sqlite',
    url: `file:${file}`,
    dsn: sqlitePath,
    pragmas,
    notice: notice || 'SQL_DSN not set, using SQLite as database',
  };
}
