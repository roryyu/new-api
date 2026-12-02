/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * Port of `setting/billing_setting/tiered_billing.go` (lines 20-385) — the
 * billing_setting constants, the `plugin::model` option-key helpers and the
 * pre-save expression smoke tests. `src/service/task-plugin-pricing.ts` already
 * ports the two read-side compatibility predicates (`TaskExprCompatible`,
 * `TaskPriceExpr`) next to the pricing views that use them, so this file keeps
 * only what the option write path needs.
 *
 * Numeric formatting follows Go where the message is user-visible (`%f` keeps
 * six decimals); the `%g` vector labels use JavaScript's shortest form, which
 * differs only in scientific notation for very large values.
 */

import { compileFromCache, usedUsageKeys, usesChatQuantities, usesFixedPricing } from '../../billingexpr/compile';
import { MAX_IMAGE_N, runExprWithRequest } from '../../billingexpr/run';
import { emptyTokenParams, type RequestInput, type TokenParams } from '../../billingexpr/types';
import { MAX_QUOTA } from '../../common/quota-math';

/** `billing_setting.BillingModeRatio`. */
export const BILLING_MODE_RATIO = 'ratio';
/** `billing_setting.BillingModeTieredExpr`. */
export const BILLING_MODE_TIERED_EXPR = 'tiered_expr';
/** `billing_setting.PluginBillingExprOption` (line 25). */
export const PLUGIN_BILLING_EXPR_OPTION = 'billing_setting.plugin_billing_expr';
/** `billing_setting.maxTaskExprSmokeTests` (line 26). */
const MAX_TASK_EXPR_SMOKE_TESTS = 64;
/** `relaycommon.MaxTaskDurationSeconds`. */
const MAX_TASK_DURATION_SECONDS = 3600;

/** `billing_setting.PluginBillingExprKey` (line 86). */
export function pluginBillingExprKey(pluginKey: string, model: string): string {
  return `${pluginKey}::${model}`;
}

/**
 * `billing_setting.SplitPluginBillingExprKey` (line 90). The plugin half must
 * match `pkg/jsplugin/registry.go:40-46` (`^[a-z0-9][a-z0-9_-]*$`, at most 30
 * characters) and the model half must be non-blank.
 */
export function splitPluginBillingExprKey(key: string): { plugin: string; model: string } | null {
  const separator = key.indexOf('::');
  if (separator < 0) return null;
  const plugin = key.slice(0, separator);
  const model = key.slice(separator + 2);
  if (!validPluginKey(plugin) || model.trim() === '') return null;
  return { plugin, model };
}

function validPluginKey(key: string): boolean {
  return key.length <= 30 && /^[a-z0-9][a-z0-9_-]*$/.test(key);
}

/**
 * `billing_setting.SmokeTestExpr` (line 204): compile, reject task-usage keys
 * that no schema backs them, then run every token vector against every smoke
 * request and require a finite, non-negative price.
 */
export function smokeTestExpr(expression: string): void {
  compileFromCache(expression);
  const usageKeys = usedUsageKeys(expression);
  if (usageKeys !== null && usageKeys.size > 0) {
    const sorted = [...usageKeys].sort();
    throw new Error(`expression references usage keys [${sorted.join(' ')}] but the model has no task plugin usage schema`);
  }
  const vectors: TokenParams[] = [
    { ...emptyTokenParams(), p: 0, c: 0, len: 0 },
    { ...emptyTokenParams(), p: 1000, c: 1000, len: 1000 },
    { ...emptyTokenParams(), p: 100000, c: 100000, len: 100000 },
    { ...emptyTokenParams(), p: 1000000, c: 1000000, len: 1000000 },
    { ...emptyTokenParams(), p: 300, c: 100, len: 1000, cr: 100, img: 400, imgCr: 200 },
    { ...emptyTokenParams(), p: 800, c: 50, len: 1000, ai: 200, ao: 50 },
    { ...emptyTokenParams(), len: MAX_QUOTA, imgCr: MAX_QUOTA },
  ];
  for (const vector of vectors) {
    for (const request of billingExprSmokeRequests()) {
      let result: number;
      try {
        [result] = runExprWithRequest(expression, vector, request);
      } catch (error) {
        throw new Error(`vector {p=${vector.p}, c=${vector.c}}: run failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!Number.isFinite(result) || result < 0) {
        throw new Error(`vector {p=${vector.p}, c=${vector.c}}: result must be finite and non-negative, got ${result.toFixed(6)}`);
      }
    }
  }
}

/**
 * `billing_setting.SmokeTestTaskExpr` (line 249): the same run over the usage
 * facts a plugin declares, so a price cannot depend on a field the provider
 * never reports.
 */
export function smokeTestTaskExpr(expression: string, schema: Record<string, unknown>): void {
  compileFromCache(expression);
  if (usesFixedPricing(expression)) throw new Error('fixed pricing is not supported for task usage expressions');
  if (usesChatQuantities(expression)) {
    throw new Error('task usage expressions cannot read chat request quantities such as token counts or image_count');
  }
  const usageKeys = usedUsageKeys(expression);
  for (const key of usageKeys ?? []) {
    if (!Object.hasOwn(schema, key)) {
      throw new Error(`usage key ${JSON.stringify(key)} is not declared by the task plugin`);
    }
  }
  for (const usage of taskUsageSmokeVectors(schema)) {
    for (const base of billingExprSmokeRequests()) {
      const request: RequestInput = { ...base, usage };
      let result: number;
      try {
        [result] = runExprWithRequest(expression, emptyTokenParams(), request);
      } catch (error) {
        throw new Error(`usage vector ${formatUsageVector(usage)}: run failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!Number.isFinite(result) || result < 0) {
        throw new Error(`usage vector ${formatUsageVector(usage)}: result must be finite and non-negative, got ${result.toFixed(6)}`);
      }
    }
  }
}

interface UsageSmokeDimension {
  name: string;
  values: (string | boolean | number)[];
}

/**
 * `billing_setting.taskUsageSmokeVectors` (line 285): enum and boolean fields
 * contribute their declared values, numeric fields 0 / 1 / their protocol
 * ceiling, and the cross product is capped at 64 vectors with the last one
 * replaced by the all-maximum combination.
 */
export function taskUsageSmokeVectors(schema: Record<string, unknown>): Record<string, unknown>[] {
  const dimensions: UsageSmokeDimension[] = [];
  for (const name of Object.keys(schema).sort()) {
    const field = (schema[name] ?? {}) as Record<string, unknown>;
    const enumValues = Array.isArray(field['enum']) ? (field['enum'] as (string | boolean | number)[]) : [];
    if (enumValues.length > 0) {
      dimensions.push({ name, values: [...enumValues] });
      continue;
    }
    if (field['type'] === 'boolean') {
      dimensions.push({ name, values: [false, true] });
      continue;
    }
    let limit: number = MAX_TASK_DURATION_SECONDS;
    if (field['unit'] === 'count') limit = MAX_IMAGE_N;
    else if (field['unit'] === 'token' || field['unit'] === 'credit') limit = MAX_QUOTA;
    dimensions.push({ name, values: [0, 1, limit] });
  }

  if (usageSmokeCombinationCount(dimensions, MAX_TASK_EXPR_SMOKE_TESTS) > MAX_TASK_EXPR_SMOKE_TESTS) {
    dimensions.forEach((dimension, index) => {
      const field = (schema[dimension.name] ?? {}) as Record<string, unknown>;
      const enumValues = Array.isArray(field['enum']) ? (field['enum'] as (string | boolean | number)[]) : [];
      if (enumValues.length <= 2) return;
      dimensions[index] = { name: dimension.name, values: [enumValues[0], enumValues[enumValues.length - 1]] };
    });
  }

  const vectors: Record<string, unknown>[] = [];
  const current: Record<string, unknown> = {};
  const append = (index: number): void => {
    if (vectors.length >= MAX_TASK_EXPR_SMOKE_TESTS) return;
    if (index === dimensions.length) {
      vectors.push({ ...current });
      return;
    }
    for (const value of dimensions[index].values) {
      current[dimensions[index].name] = value;
      append(index + 1);
    }
    delete current[dimensions[index].name];
  };
  append(0);

  if (usageSmokeCombinationCount(dimensions, MAX_TASK_EXPR_SMOKE_TESTS) > MAX_TASK_EXPR_SMOKE_TESTS && vectors.length > 0) {
    const last: Record<string, unknown> = {};
    for (const dimension of dimensions) last[dimension.name] = dimension.values[dimension.values.length - 1];
    vectors[vectors.length - 1] = last;
  }
  return vectors;
}

/** `billing_setting.usageSmokeCombinationCount` (line 361). */
function usageSmokeCombinationCount(dimensions: UsageSmokeDimension[], stopAfter: number): number {
  let count = 1;
  for (const dimension of dimensions) {
    if (dimension.values.length === 0) return 0;
    if (count > Math.trunc(stopAfter / dimension.values.length)) return stopAfter + 1;
    count *= dimension.values.length;
  }
  return count;
}

/** `billing_setting.billingExprSmokeRequests` (line 375). */
export function billingExprSmokeRequests(): RequestInput[] {
  return [
    { headers: {}, body: null, usage: null },
    {
      headers: { 'anthropic-beta': 'fast-mode-2026-02-01' },
      body: '{"service_tier":"fast","stream_options":{"include_usage":true},"messages":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21]}',
      usage: null,
    },
  ];
}

function formatUsageVector(usage: Record<string, unknown>): string {
  const parts = Object.keys(usage)
    .sort()
    .map((key) => `${key}:${String(usage[key])}`);
  return `map[${parts.join(' ')}]`;
}
