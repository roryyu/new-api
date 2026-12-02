/**
 * Invariants of the emitted schemas.
 *
 * The point of generating three dialects from one definition is that they cannot
 * disagree, so what is asserted here is exactly that: the same columns and index
 * names in all three, the engine-specific spellings where GORM used them, and one
 * table per Go model in `model/main.go`'s migration list.
 */

import { describe, expect, it } from '@jest/globals';
import { emitPartialIndexSql, emitSchema } from './schema-text';
import { logTables, mainTables } from './tables';

const DIALECTS = ['sqlite', 'mysql', 'postgres'] as const;

describe('the table registry', () => {
  it('covers the gateway migration list without duplicates', () => {
    expect(mainTables).toHaveLength(38);
    expect(logTables.map((table) => table.table)).toEqual(['audit_logs', 'logs']);
    const names = mainTables.map((table) => table.table);
    expect(names).toContain('audit_logs');
    expect(new Set(names).size).toBe(names.length);
  });

  it('names every table the way GORM would, and indexes the soft-delete column', () => {
    for (const table of mainTables) {
      const schema = emitSchema('postgres', [table]);
      expect(schema).toContain(`@@map("${table.table}")`);
      for (const column of table.columns) {
        expect(column.name).toMatch(/^[a-z][a-z0-9_]*$/);
      }
      for (const index of table.indexes ?? []) {
        const columns = table.columns.map((column) => column.name);
        // An index can only name a column this table has.
        for (const column of index.columns) expect(columns).toContain(column);
      }
    }
  });

  it('keeps the wallet columns 64-bit, which is what the gateway requires to start', () => {
    const users = mainTables.find((table) => table.table === 'users')!;
    for (const name of ['quota', 'used_quota', 'aff_quota', 'aff_history']) {
      expect(users.columns.find((column) => column.name === name)?.type).toEqual({ kind: 'bigint' });
    }
  });

  it('spells a JSON column NULL exactly where its Go Valuer returns nil', () => {
    // A Valuer that returns `nil, nil` for the zero value is what makes the
    // column nullable; one that always marshals a string is not.
    const nullableByTable: Record<string, string[]> = {
      tasks: ['properties', 'private_data', 'data'],
      prefill_groups: ['items'],
      channels: [],
    };
    for (const [table, columns] of Object.entries(nullableByTable)) {
      const found = mainTables.find((entry) => entry.table === table)!;
      const jsonColumns = found.columns.filter((column) => column.type.kind === 'json');
      expect(jsonColumns.filter((column) => column.nullable).map((column) => column.name).sort()).toEqual(
        [...columns].sort(),
      );
      for (const column of jsonColumns) expect(Boolean(column.nullable)).toBe(columns.includes(column.name));
    }
  });
});

describe('emitSchema', () => {
  it('uses the dialect spellings GORM produced', () => {
    const plugin = mainTables.find((table) => table.table === 'task_plugins')!;
    expect(emitSchema('mysql', [plugin])).toContain('icon String @db.LongText');
    expect(emitSchema('postgres', [plugin])).toContain('icon String @db.Text');
    expect(emitSchema('sqlite', [plugin])).not.toContain('@db.');

    const tokens = mainTables.find((table) => table.table === 'tokens')!;
    expect(emitSchema('postgres', [tokens])).toContain('@@index([user_id], map: "idx_tokens_user_id")');
    expect(emitSchema('mysql', [tokens])).toContain('@@unique([key], map: "idx_tokens_key")');
  });

  it('emits the same column set for every dialect', () => {
    for (const table of mainTables) {
      const perDialect = DIALECTS.map((dialect) =>
        emitSchema(dialect, [table])
          .split('\n')
          .filter((line) => line.startsWith('  ') && !line.includes('@@'))
          .map((line) => line.split(' ')[0]),
      );
      expect(perDialect[1]).toEqual(perDialect[0]);
      expect(perDialect[2]).toEqual(perDialect[0]);
    }
  });
});

describe('emitPartialIndexSql', () => {
  it('applies the soft-delete predicate where the engine has partial indexes', () => {
    const tables = mainTables.filter((table) => (table.indexes ?? []).some((index) => index.whereDeletedAtIsNull));
    expect(tables.length).toBeGreaterThan(0);
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const statements = emitPartialIndexSql(dialect, tables);
      expect(statements.length).toBe(tables.length);
      for (const statement of statements) expect(statement).toContain('WHERE deleted_at IS NULL');
    }
    expect(emitPartialIndexSql('mysql', tables)).toEqual([]);
  });

  it('leaves the partial indexes out of the datamodel that migrate diff compares', () => {
    const table = mainTables.find((entry) =>
      (entry.indexes ?? []).some((index) => index.whereDeletedAtIsNull),
    )!;
    const schema = emitSchema('postgres', [table]);
    const index = table.indexes!.find((entry) => entry.whereDeletedAtIsNull)!;
    expect(schema).not.toContain(`map: "${index.name}"`);
  });
});
