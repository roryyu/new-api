/**
 * The registry contract, mirrored from the original
 * tests (`MapReplacement`, `EmptyMapClearsAll`, `ScalarFieldsUnchanged`) and
 * extended with the per-kind decode rules an operator's typo exercises.
 */

import {
  ConfigManager,
  configToMap,
  formatGoFloat,
  updateConfigFromMap,
  type ConfigSchema,
} from './config-manager';


interface TestConfig {
  modes: Record<string, string>;
  exprs: Record<string, string>;
  name: string;
  retry: number;
  ratio: number;
  enabled: boolean;
  tags: string[];
  limits: { rpm: number; tpm: number };
  window: { seconds: number } | null;
}

const schema = {
  modes: { key: 'modes', kind: 'map' },
  exprs: { key: 'exprs', kind: 'map' },
  name: { key: 'name', kind: 'string' },
  retry: { key: 'retry', kind: 'int' },
  ratio: { key: 'ratio', kind: 'float' },
  enabled: { key: 'enabled', kind: 'bool' },
  tags: { key: 'tags', kind: 'array' },
  limits: { key: 'limits', kind: 'struct' },
  window: { key: 'window', kind: 'ptr' },
} as const satisfies ConfigSchema<TestConfig>;

function fixture(): TestConfig {
  return {
    modes: { 'model-a': 'tiered_expr', 'model-b': 'tiered_expr' },
    exprs: { 'model-a': 'p * 5 + c * 25', 'model-b': 'p * 10 + c * 50' },
    name: 'billing',
    retry: 3,
    ratio: 1.5,
    enabled: true,
    tags: ['a', 'b'],
    limits: { rpm: 60, tpm: 1000 },
    window: { seconds: 30 },
  };
}

describe('updateConfigFromMap', () => {
  it('replaces a map field so a key the new value dropped disappears', () => {
    const config = fixture();
    updateConfigFromMap(config, schema, {
      modes: '{"model-b": "tiered_expr"}',
      exprs: '{"model-b": "p * 10 + c * 50"}',
    });
    expect(config.modes).toEqual({ 'model-b': 'tiered_expr' });
    expect(config.exprs).toEqual({ 'model-b': 'p * 10 + c * 50' });
  });

  it('clears a map field for `{}` and for `null`', () => {
    for (const value of ['{}', 'null']) {
      const config = fixture();
      updateConfigFromMap(config, schema, { modes: value });
      expect(config.modes).toEqual({});
    }
  });

  it('leaves a field untouched when the map carries no key for it', () => {
    const config = fixture();
    updateConfigFromMap(config, schema, { name: 'new' });
    expect(config.name).toBe('new');
    expect(config.modes['model-a']).toBe('tiered_expr');
    expect(Object.keys(config.modes)).toHaveLength(2);
    expect(Object.keys(config.exprs)).toHaveLength(2);
  });

  it('skips a value its kind cannot parse, keeping the previous one', () => {
    const config = fixture();
    updateConfigFromMap(config, schema, {
      enabled: 'yes',
      retry: 'many',
      ratio: 'wide',
      tags: '{"a":1}',
      modes: '[1,2]',
      name: 'kept',
    });
    // `name` parses as a string, so only the malformed kinds are unchanged.
    expect(config.name).toBe('kept');
    expect(config.enabled).toBe(true);
    expect(config.retry).toBe(3);
    expect(config.ratio).toBe(1.5);
    expect(config.tags).toEqual(['a', 'b']);
    expect(Object.keys(config.modes)).toHaveLength(2);
    // Neither ParseInt nor ParseFloat tolerates surrounding spaces.
    const spaced = fixture();
    updateConfigFromMap(spaced, schema, { retry: ' 9 ', ratio: ' 1.5 ' });
    expect(spaced.retry).toBe(3);
    expect(spaced.ratio).toBe(1.5);
  });

  it('accepts strconv.ParseBool spellings and truncates a float into an integer', () => {
    const cases: [string, boolean][] = [
      ['1', true],
      ['t', true],
      ['T', true],
      ['TRUE', true],
      ['true', true],
      ['True', true],
      ['0', false],
      ['f', false],
      ['F', false],
      ['FALSE', false],
      ['false', false],
      ['False', false],
    ];
    for (const [value, expected] of cases) {
      const config = fixture();
      updateConfigFromMap(config, schema, { enabled: value });
      expect(config.enabled).toBe(expected);
    }
    for (const [value, expected] of [
      ['2.000000', 2],
      ['7.9', 7],
      ['-7.9', -7],
      ['+8', 8],
    ] as [string, number][]) {
      const config = fixture();
      updateConfigFromMap(config, schema, { retry: value });
      // The original implementation casts the float to int64, which truncates toward zero.
      expect(config.retry).toBe(expected);
    }
  });

  it('rejects a negative for an unsigned field and keeps a float exact', () => {
    interface UintConfig {
      retry: number;
    }
    const unsigned = { retry: { key: 'retry', kind: 'uint' } } as const satisfies ConfigSchema<UintConfig>;
    for (const value of ['-1', '-0.5']) {
      const config: UintConfig = { retry: 3 };
      updateConfigFromMap(config, unsigned, { retry: value });
      expect(config.retry).toBe(3);
    }
    for (const [value, expected] of [
      ['4', 4],
      ['+4', 4],
      ['6.9', 6],
    ] as [string, number][]) {
      const config: UintConfig = { retry: 3 };
      updateConfigFromMap(config, unsigned, { retry: value });
      // ParseUint takes the bare digits; a float is truncated toward zero.
      expect(config.retry).toBe(expected);
    }
    for (const [value, expected] of [
      ['0.25', 0.25],
      ['2.000000', 2],
      ['1e3', 1000],
      ['-1.5', -1.5],
    ] as [string, number][]) {
      const config = fixture();
      updateConfigFromMap(config, schema, { ratio: value });
      expect(config.ratio).toBe(expected);
    }
  });

  it('replaces a slice and merges a struct the way the decoders do', () => {
    const config = fixture();
    updateConfigFromMap(config, schema, {
      tags: '["only"]',
      limits: '{"rpm":120}',
    });
    expect(config.tags).toEqual(['only']);
    expect(config.limits).toEqual({ rpm: 120, tpm: 1000 });
  });

  it('sets a pointer to nil for `null` and allocates one on a failed decode', () => {
    const cleared = fixture();
    updateConfigFromMap(cleared, schema, { window: 'null' });
    expect(cleared.window).toBeNull();

    // The original implementation allocates the pointee before decoding, so a nil pointer with a value
    // that fails to parse ends up on a fresh empty struct.
    const allocated: TestConfig = { ...fixture(), window: null };
    updateConfigFromMap(allocated, schema, { window: 'not json' });
    expect(allocated.window).toEqual({});

    const merged = fixture();
    updateConfigFromMap(merged, schema, { window: '{"seconds":5}' });
    expect(merged.window).toEqual({ seconds: 5 });
  });
});

describe('configToMap', () => {
  it('formats each kind the way the original implementation writes an option value', () => {
    const config: TestConfig = {
      ...fixture(),
      modes: { 'b/k': 'p<1>&2', 'a/k': 'x' },
      retry: -2,
      ratio: 1e-7,
      enabled: false,
      window: null,
    };
    expect(configToMap(config, schema)).toEqual({
      modes: '{"a/k":"x","b/k":"p\\u003c1\\u003e\\u00262"}',
      exprs: '{"model-a":"p * 5 + c * 25","model-b":"p * 10 + c * 50"}',
      name: 'billing',
      retry: '-2',
      ratio: '0.0000001',
      enabled: 'false',
      tags: '["a","b"]',
      limits: '{"rpm":60,"tpm":1000}',
      window: 'null',
    });
  });
});

describe('formatGoFloat', () => {
  it('writes the shortest digits in plain decimal', () => {
    expect(formatGoFloat(0)).toBe('0');
    expect(formatGoFloat(-0)).toBe('-0');
    expect(formatGoFloat(0.1)).toBe('0.1');
    expect(formatGoFloat(1e-7)).toBe('0.0000001');
    expect(formatGoFloat(1.25e-9)).toBe('0.00000000125');
    // A magnitude this large is expanded here; a trailing-zero trim must not
    // turn it back into `1`. No gateway setting reaches this size.
    expect(formatGoFloat(1e21)).toBe('1000000000000000000000');
    expect(formatGoFloat(NaN)).toBe('NaN');
    expect(formatGoFloat(Infinity)).toBe('+Inf');
    expect(formatGoFloat(-Infinity)).toBe('-Inf');
  });
});

describe('ConfigManager', () => {
  it('routes `<name>.<key>` options to the config that registered them', async () => {
    const manager = new ConfigManager();
    const billing = fixture();
    const other: TestConfig = fixture();
    manager.register('billing_setting', billing, schema);
    manager.register('other_setting', other, schema);

    manager.loadFromDb({
      'billing_setting.name': 'from db',
      'billing_setting.retry': '2.000000',
      'other_setting.name': 'second',
      'unregistered.name': 'ignored',
    });

    expect(billing.name).toBe('from db');
    expect(billing.retry).toBe(2);
    expect(other.name).toBe('second');
    expect(other.retry).toBe(3);
    expect(manager.names()).toEqual(['billing_setting', 'other_setting']);
    expect(manager.get<TestConfig>('billing_setting')).toBe(billing);

    const exported = manager.exportAllConfigs();
    expect(exported['billing_setting.name']).toBe('from db');
    expect(exported['other_setting.name']).toBe('second');

    const written: Record<string, string> = {};
    await manager.saveToDb((key, value) => void (written[key] = value));
    expect(written['billing_setting.retry']).toBe('2');
    // Nine fields per config, each keyed by its registered name.
    expect(Object.keys(written)).toHaveLength(18);
  });
});
