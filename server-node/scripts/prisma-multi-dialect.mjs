/**
 * The Prisma toolchain for this port, driven from one table definition.
 *
 * Prisma migrates one datasource at a time, and the gateway has two databases
 * (`SQL_DSN` and `LOG_SQL_DSN`) on three possible engines, so there is no single
 * `schema.prisma` to point at. This script writes the six combinations from
 * `src/db/schema/tables`, and each command names the pair it acts on:
 *
 *   emit                         write every schema file, config and SQL extra
 *   generate [dialect]           emit, then build the client for each database
 *   sql <dialect> <main|log>     print the DDL that creates the schema from empty
 *   push <dialect> <main|log>    apply the schema to the configured database
 *   diff <dialect> <main|log>    print what the live database is missing
 *   migrate <dialect> <main|log> <name>   record that difference as a migration
 *   deploy <dialect> <main|log>  apply recorded migrations
 *   partial <dialect> <main|log> apply the indexes Prisma cannot express
 *
 * `partial` exists because a `WHERE deleted_at IS NULL` predicate is not something
 * a `schema.prisma` can hold; leaving it out of the datamodel keeps `diff` from
 * reporting drift, so the statement lives in a SQL file applied beside it.
 *
 * The schema definitions are TypeScript, so they are transpiled into
 * `.cache/schema` and loaded from there rather than duplicated as data.
 */

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const cacheDir = path.join(root, '.cache', 'db');
const prismaDir = path.join(root, 'prisma');
const dialects = ['sqlite', 'mysql', 'postgres'];
const databases = ['main', 'log'];

/** Transpile `src/db/schema/**\/*.ts` and load the table registry. */
function loadDbModule() {
  // `src/db` as a whole, because the DSN rules the script uses are the ones the
  // service uses; a second copy of them here would be a second truth.
  const sourceRoot = path.join(root, 'src', 'db');
  for (const file of walk(sourceRoot, '.ts')) {
    const target = path.join(cacheDir, path.relative(sourceRoot, file)).replace(/\.ts$/, '.js');
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  const require = createRequire(import.meta.url);
  delete require.cache[path.join(cacheDir, 'tables', 'index.js')];
  return {
    ...require(path.join(cacheDir, 'schema', 'tables', 'index.js')),
    ...require(path.join(cacheDir, 'schema', 'schema-text.js')),
    ...require(path.join(cacheDir, 'dsn.js')),
  };
}

function* walk(dir, extension) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full, extension);
    else if (entry.name.endsWith(extension)) yield full;
  }
}

/**
 * The datasource for one of the two databases, by the gateway's rules: an empty
 * `SQL_DSN` (or one starting `local`) means SQLite at `SQLITE_PATH`, and an empty
 * `LOG_SQL_DSN` means the log database *is* the primary one.
 */
function sourceFor(database, env, resolveDataSource) {
  const dsn = database === 'log' ? env.LOG_SQL_DSN || env.SQL_DSN : env.SQL_DSN || '';
  return resolveDataSource(dsn, {
    isLog: database === 'log',
    envName: database === 'log' ? 'LOG_SQL_DSN' : 'SQL_DSN',
    sqlitePath: withPragmas(env.SQLITE_PATH || 'one-api.db'),
  });
}

function schemaDatabaseFor(database, env, resolveDataSource) {
  if (database === 'main') return 'main';
  const main = sourceFor('main', env, resolveDataSource);
  const log = sourceFor('log', env, resolveDataSource);
  return main.engine === log.engine && main.url === log.url ? 'main' : 'log';
}

function withPragmas(sqlitePath) {
  return sqlitePath.includes('?') ? sqlitePath : `${sqlitePath}?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate`;
}

function emitAll(schemaModule) {
  const files = [];
  for (const dialect of dialects) {
    for (const database of databases) {
      const tables = database === 'log' ? schemaModule.logTables : schemaModule.mainTables;
      const dir = path.join(prismaDir, dialect, database);
      fs.mkdirSync(dir, { recursive: true });
      const schemaPath = path.join(dir, 'schema.prisma');
      fs.writeFileSync(schemaPath, schemaModule.emitSchema(dialect, tables, database));
      const partials = schemaModule.emitPartialIndexSql(dialect, tables);
      fs.writeFileSync(path.join(dir, 'partial-indexes.sql'), partials.join('\n') + (partials.length ? '\n' : ''));
      files.push({ dialect, database, schemaPath });
    }
  }
  return files;
}

/**
 * One Prisma config per (dialect, database). Prisma 7 reads the datasource URL
 * from the config rather than the schema, so a generated schema carries no
 * secret, and the URL is resolved from the environment at run time with the
 * gateway's own variable names. SQLite gets the file part only: the pragmas in
 * `SQLitePath` belong to the driver, not to the datasource.
 */
function writeConfig(dialect, database, schemaDatabase = database) {
  const dir = path.join(prismaDir, dialect, database);
  const configPath = path.join(dir, 'prisma.config.mjs');
  // The rules are the gateway's, restated here because Prisma reads this file
  // without Node having loaded the port: an empty or `local` DSN is SQLite at
  // `SQLITE_PATH`, relative to the process working directory, which is where the
  // Go driver opened the file. The pragmas in `SQLitePath` belong to the driver,
  // not to a datasource URL, so only the path is used.
  const sqlite = dialect === 'sqlite';
  const readDsn =
    database === 'log'
      ? "const dsnValue = process.env.LOG_SQL_DSN || process.env.SQL_DSN || '';"
      : "const dsnValue = process.env.SQL_DSN || '';";
  const lines = [
    ...(sqlite ? ["import path from 'node:path';"] : []),
    "import { defineConfig } from 'prisma/config';",
    '',
    '// Generated by scripts/prisma-multi-dialect.mjs. Do not edit.',
    '// Prisma resolves the schema and migration paths relative to this file.',
    readDsn,
  ];
  lines.push(
    sqlite
      ? `const file = (dsnValue === '' || dsnValue.startsWith('local') ? process.env.SQLITE_PATH || 'one-api.db' : dsnValue).split('?')[0];
const url = 'file:' + path.resolve(file);`
      : `const url = dsnValue || (process.env.SQLITE_PATH ?? 'one-api.db');`,
  );
  const schema = schemaDatabase === database ? './schema.prisma' : '../main/schema.prisma';
  lines.push('export default defineConfig({', `  schema: '${schema}',`, '  datasource: { url },', "  migrations: { path: './migrations' },", '});', '');
  const body = lines.join('\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath, body);
  return configPath;
}

function configFor(dialect, database) {
  return path.join(prismaDir, dialect, database, 'prisma.config.mjs');
}

function schemaPath(dialect, database) {
  return path.join(prismaDir, dialect, database, 'schema.prisma');
}

function runPrisma(args, cwd = root) {
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules', 'prisma', 'build', 'index.js'), ...args], {
    cwd,
    encoding: 'utf8',
    env: process.env,
  });
  if (result.status !== 0) {
    process.stderr.write(`${result.stdout ?? ''}${result.stderr ?? ''}`);
    throw new Error(`prisma ${args.join(' ')} failed with code ${result.status}`);
  }
  return result.stdout;
}

function parseArgs(argv) {
  const [command, dialect, database, ...rest] = argv;
  if (!command) throw new Error('usage: prisma-multi-dialect.mjs <command> [dialect] [main|log] [...]');
  if (command === 'emit' || command === 'generate') return { command, rest: [dialect, database, ...rest].filter(Boolean) };
  if (!dialects.includes(dialect)) throw new Error(`dialect must be one of ${dialects.join(', ')}`);
  if (!databases.includes(database)) throw new Error('database must be main or log');
  return { command, dialect, database, rest };
}

const main = async () => {
  const parsed = parseArgs(process.argv.slice(2));
  const schemaModule = loadDbModule();
  emitAll(schemaModule);

  switch (parsed.command) {
    case 'emit':
      for (const dialect of dialects) for (const database of databases) writeConfig(dialect, database);
      process.stdout.write(`emitted ${dialects.length * databases.length} schemas under ${path.relative(root, prismaDir)}\n`);
      return;
    case 'generate': {
      for (const dialect of dialects) for (const database of databases) writeConfig(dialect, database);
      const wanted = parsed.rest.length ? parsed.rest : dialects;
      for (const dialect of wanted) {
        for (const database of databases) {
          process.stdout.write(runPrisma(['generate', '--config', configFor(dialect, database)]));
        }
      }
      return;
    }
    case 'sql': {
      const config = writeConfig(parsed.dialect, parsed.database);
      process.stdout.write(runPrisma(['migrate', 'diff', '--config', config, '--from-empty', '--to-schema', schemaPath(parsed.dialect, parsed.database), '--script']));
      return;
    }
    case 'push': {
      const target = schemaDatabaseFor(parsed.database, process.env, schemaModule.resolveDataSource);
      const config = writeConfig(parsed.dialect, parsed.database, target);
      process.stdout.write(runPrisma(['db', 'push', '--config', config]));
      process.stdout.write(await applyPartialIndexes(parsed.dialect, target, sourceFor(parsed.database, process.env, schemaModule.resolveDataSource)))
      return;
    }
    case 'diff': {
      const target = schemaDatabaseFor(parsed.database, process.env, schemaModule.resolveDataSource);
      const config = writeConfig(parsed.dialect, parsed.database, target);
      process.stdout.write(runPrisma(['migrate', 'diff', '--config', config, '--from-config-datasource', '--to-schema', schemaPath(parsed.dialect, target), '--script']));
      return;
    }
    case 'migrate': {
      const target = schemaDatabaseFor(parsed.database, process.env, schemaModule.resolveDataSource);
      const config = writeConfig(parsed.dialect, parsed.database, target);
      const name = parsed.rest[0] ?? 'migration';
      const dir = path.join(prismaDir, parsed.dialect, parsed.database, 'migrations');
      fs.mkdirSync(dir, { recursive: true });
      const diff = runPrisma(['migrate', 'diff', '--config', config, '--from-migrations', dir, '--to-schema', schemaPath(parsed.dialect, target), '--shadow-database-url', process.env.SHADOW_DATABASE_URL ?? sourceFor(parsed.database, process.env, schemaModule.resolveDataSource).url, '--script']);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '');
      const migrationDir = path.join(dir, `${stamp}_${name}`);
      fs.mkdirSync(migrationDir, { recursive: true });
      fs.writeFileSync(path.join(migrationDir, 'migration.sql'), diff);
      process.stdout.write(`wrote ${path.relative(root, migrationDir)}\n`);
      return;
    }
    case 'deploy': {
      const target = schemaDatabaseFor(parsed.database, process.env, schemaModule.resolveDataSource);
      const config = writeConfig(parsed.dialect, parsed.database, target);
      process.stdout.write(runPrisma(['migrate', 'deploy', '--config', config]));
      process.stdout.write(await applyPartialIndexes(parsed.dialect, target, sourceFor(parsed.database, process.env, schemaModule.resolveDataSource)))
      return;
    }
    case 'partial': {
      const target = schemaDatabaseFor(parsed.database, process.env, schemaModule.resolveDataSource);
      process.stdout.write(await applyPartialIndexes(parsed.dialect, target, sourceFor(parsed.database, process.env, schemaModule.resolveDataSource)))
      return;
    }
      return;
    default:
      throw new Error(`unknown command ${parsed.command}`);
  }
};

/** Run the indexes the datamodel cannot carry, against the live database. */
async function applyPartialIndexes(dialect, database, source) {
  const file = path.join(prismaDir, dialect, database, 'partial-indexes.sql');
  const sql = fs.readFileSync(file, 'utf8').trim();
  if (!sql) return `${dialect}/${database}: no partial indexes\n`;
  const require = createRequire(import.meta.url);

  if (dialect === 'postgres') {
    const { Client } = require('pg');
    const client = new Client({ connectionString: source.url });
    await client.connect();
    try {
      for (const statement of sql.split('\n').filter((line) => line.trim())) await client.query(statement);
    } finally {
      await client.end();
    }
    return `${dialect}/${database}: partial indexes applied\n`;
  }

  if (dialect === 'sqlite') {
    const Database = require('better-sqlite3');
    const db = new Database(source.url.replace(/^file:/, ''));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    return `${dialect}/${database}: partial indexes applied\n`;
  }

  // MySQL has no partial index. The gateway's queries carry the soft-delete
  // predicate themselves, so the unique guarantee is weaker there, exactly as
  // it is for a database the Go gateway created.
  return `${dialect}/${database}: partial indexes skipped — MySQL has no equivalent\n`;
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
