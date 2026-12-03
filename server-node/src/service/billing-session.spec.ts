import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { exprHashString, type BillingSnapshot } from '../billingexpr/types';
import { MAX_QUOTA, setQuotaClampListener } from '../common/quota-math';
import type { DatabaseService } from '../db/database';
import { emptyUsage } from '../relaykit/dto/billing-usage';
import type { Usage } from '../relaykit/dto/openai-response';
import type { RelayAccess } from './relay-access';
import {
  TOOL_PRICE_OPTION_KEY,
  getToolPriceForModel,
  isBuiltInToolPriceKey,
  loadToolPriceSettings,
  loadToolPricesFromJSONString,
  validateToolPricesJSON,
} from '../setting/tool-price-setting';
import type { LegacyPricing, ResolvedPricing } from '../setting/ratio-setting/pricing';
import { BillingSession, type PreparedBilling } from './billing-session';
import { BatchUpdateService } from './batch-update';
import { upstreamUsageFromJson } from './billing-usage';

jest.mock('@nestjs/common', () => ({ Injectable: () => () => undefined }));
jest.mock('../db/database', () => ({ DatabaseService: class DatabaseService {} }));
jest.mock('../common/sys-log', () => ({ sysError: jest.fn(), sysLog: jest.fn() }));

const access = {
  user: { id: 1 },
  token: { id: 2, unlimited_quota: true },
} as unknown as RelayAccess;

const legacyPricing: LegacyPricing = {
  modelRatio: 2,
  completionRatio: 4,
  cacheRatio: 1,
  createCacheRatio: 1.25,
  imageRatio: 1,
  audioRatio: 1,
  audioCompletionRatio: 1,
};

beforeEach(() => {
  loadToolPricesFromJSONString('{}');
  setQuotaClampListener(() => {});
  jest.clearAllMocks();
});

describe('upstream usage normalization', () => {
  it('aliases top-level Responses tokens while preserving billing metadata', () => {
    const usage = upstreamUsageFromJson({
      input_tokens: 10,
      output_tokens: 4,
      billing_usage: {
        source: 'oai_responses',
        semantic: 'openai',
        openai_usage: { input_tokens: 10, output_tokens: 4 },
      },
    });
    expect(usage).toMatchObject({
      promptTokens: 10,
      inputTokens: 10,
      completionTokens: 4,
      outputTokens: 4,
      totalTokens: 14,
      billingUsage: { source: 'oai_responses', semantic: 'openai' },
    });
  });

  it('keeps explicit Chat token families and totals unchanged', () => {
    expect(upstreamUsageFromJson({
      prompt_tokens: 7,
      completion_tokens: 3,
      input_tokens: 99,
      output_tokens: 88,
      total_tokens: 10,
    })).toMatchObject({
      promptTokens: 7,
      completionTokens: 3,
      inputTokens: 99,
      outputTokens: 88,
      totalTokens: 10,
    });
  });
});

describe('tool price settings', () => {
  const defaults: Array<[string, string, number]> = [
    ['web_search', '', 10],
    ['web_search_preview', '', 10],
    ['file_search', '', 2.5],
    ['google_search', '', 14],
    ['image_generation', '', 150],
    ['web_search_preview', 'gpt-4o-2024-11-20', 25],
    ['web_search_preview', 'gpt-4.1-mini', 25],
    ['google_search', 'gemini-3.7-flash', 14],
    ['google_search_grounded_prompt', 'gemini-3.7-flash', 0],
    ['google_search', 'gemini-2.5-flash', 0],
    ['google_search', 'gemini-2.0-flash', 0],
    ['google_search', 'gemini-1.5-pro', 0],
    ['google_search_grounded_prompt', 'gemini-2.5-flash', 35],
    ['google_search_grounded_prompt', 'gemini-2.0-flash', 35],
    ['google_search_grounded_prompt', 'gemini-1.5-pro', 35],
    ['search_std', '', 10],
    ['search_pro', '', 30],
    ['search_pro_sogou', '', 50],
    ['search_pro_quark', '', 50],
    ['search_strategy_turbo', '', 3],
    ['search_strategy_max', '', 4],
    ['search_strategy_agent', '', 4],
    ['search_strategy_agent_max', '', 4],
    ['bing_web_search', '', 14],
    ['web_search', 'grok-4', 5],
    ['x_search_posts', '', 5],
    ['x_search_profiles', '', 10],
    ['deepseek_search', '', 0.75],
    ['deepseek_fetch', '', 0.75],
    ['deepseek_search', 'claude-sonnet-4-5', 0.75],
  ];

  it.each(defaults)('uses the fallback for %s on %s', (tool, model, price) => {
    expect(getToolPriceForModel(tool, model)).toBe(price);
  });

  it('distinguishes seeded names from operator-only names', () => {
    expect(isBuiltInToolPriceKey('web_search')).toBe(true);
    expect(isBuiltInToolPriceKey('google_search_grounded_prompt')).toBe(true);
    expect(isBuiltInToolPriceKey('bing_web_search')).toBe(true);
    loadToolPricesFromJSONString('{"lookup_customer":5}');
    expect(getToolPriceForModel('lookup_customer', 'any-model')).toBe(5);
    expect(isBuiltInToolPriceKey('lookup_customer')).toBe(false);
  });

  it('uses the longest prefix, exact defaults, custom prices, and terminal zero', () => {
    loadToolPricesFromJSONString(`{
      "image_generation": 0,
      "web_search_preview": 0,
      "web_search_preview:gpt-4o*": 30,
      "web_search_preview:gpt-4o-mini*": 0,
      "web_search_preview:custom-model*": 7
    }`);
    expect(getToolPriceForModel('image_generation', '')).toBe(0);
    expect(getToolPriceForModel('web_search_preview', 'o1')).toBe(0);
    expect(getToolPriceForModel('web_search_preview', 'gpt-4o')).toBe(30);
    expect(getToolPriceForModel('web_search_preview', 'gpt-4o-mini')).toBe(0);
    expect(getToolPriceForModel('web_search_preview', 'gpt-4.1')).toBe(25);
    expect(getToolPriceForModel('web_search_preview', 'custom-model-v2')).toBe(7);
    expect(getToolPriceForModel('web_search', 'gpt-4o-mini')).toBe(10);
  });

  it('validates complete drafts and replaces runtime maps while ignoring bad entries', () => {
    for (const value of ['{}', '{"web_search":0}', '{"web_search":10,"custom_fn":2.5}']) {
      expect(() => validateToolPricesJSON(value)).not.toThrow();
    }
    for (const value of [
      'null',
      '[]',
      '{"web_search":null}',
      '{"web_search":true}',
      '{"web_search":"0"}',
      '{"web_search":-1}',
      '{"web_search":1e999}',
      '{"web_search":',
    ]) {
      expect(() => validateToolPricesJSON(value)).toThrow();
    }

    loadToolPricesFromJSONString(`{
      "web_search": 0,
      "custom_fn": 3,
      "file_search": null,
      "google_search": -1,
      "image_generation": "0"
    }`);
    expect(getToolPriceForModel('web_search', '')).toBe(0);
    expect(getToolPriceForModel('custom_fn', '')).toBe(3);
    expect(getToolPriceForModel('file_search', '')).toBe(2.5);
    expect(getToolPriceForModel('google_search', '')).toBe(14);
    expect(getToolPriceForModel('image_generation', '')).toBe(150);

    loadToolPricesFromJSONString('{"image_generation":0}');
    expect(getToolPriceForModel('web_search', '')).toBe(10);
    expect(getToolPriceForModel('custom_fn', '')).toBe(0);
    expect(getToolPriceForModel('image_generation', '')).toBe(0);
  });

  it('keeps the current map on malformed complete input and loads from the main client', async () => {
    loadToolPricesFromJSONString('{"custom_fn":9}');
    for (const value of ['null', '[]', '{"custom_fn":']) {
      expect(() => loadToolPricesFromJSONString(value)).not.toThrow();
      expect(getToolPriceForModel('custom_fn', '')).toBe(9);
    }

    const fake = fakeDatabase('null');
    await loadToolPriceSettings(fake.database.main);
    expect(fake.findUnique).toHaveBeenCalledWith({ where: { key: TOOL_PRICE_OPTION_KEY } });
    expect(getToolPriceForModel('custom_fn', '')).toBe(9);

    fake.findUnique.mockResolvedValue(null);
    await loadToolPriceSettings(fake.database.main);
    expect(getToolPriceForModel('custom_fn', '')).toBe(0);
    expect(getToolPriceForModel('web_search', '')).toBe(10);
  });
});

describe('BillingSession tool surcharges', () => {
  const cases: Array<[string, ResolvedPricing, number]> = [
    ['tiered token', { kind: 'expression', modelName: 'gpt-4o', expression: 'tier("base", p * 2 + c * 4)', groupRatio: 2 }, 24_000],
    ['tiered fixed', { kind: 'expression', modelName: 'gpt-4o', expression: 'tier("request", fixed(0.01))', groupRatio: 2 }, 30_000],
    ['legacy token', { kind: 'token', modelName: 'gpt-4o', legacy: legacyPricing, groupRatio: 2 }, 32_000],
    ['legacy fixed', { kind: 'request', modelName: 'gpt-4o', price: 0.01, groupRatio: 2 }, 30_000],
  ];

  it.each(cases)('adds tools after the %s base charge', async (_name, pricing, expectedQuota) => {
    const fake = fakeDatabase('{}');
    const session = new BillingSession(preparedBilling(pricing), access, 7, 1_000, new BatchUpdateService(fake.database));
    const settlement = await session.settle(
      tokenUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map([['web_search', 2]]),
    );
    expect(settlement.quota).toBe(expectedQuota);
    expect(settlement.logInfo.tool_surcharges).toEqual([{ name: 'web_search', count: 2, price: 10 }]);
    expect(fake.userUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        quota: { decrement: BigInt(expectedQuota - 1_000) },
        used_quota: { increment: BigInt(expectedQuota - 1_000) },
      }),
    }));
  });

  it('rounds tool surcharges from the original implementation decimal arithmetic instead of binary float error', async () => {
    const fake = fakeDatabase('{"precise_tool":0.0383}');
    const pricing: ResolvedPricing = {
      kind: 'token',
      modelName: 'gpt-4o',
      legacy: legacyPricing,
      groupRatio: 2.6109660574412533e-5,
    };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 0, new BatchUpdateService(fake.database)).settle(
      emptyUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map([['precise_tool', 1000]]),
    );
    expect(settlement.quota).toBe(1);
    expect(settlement.logInfo.tool_surcharges).toEqual([{ name: 'precise_tool', count: 1000, price: 0.0383 }]);
  });

  it('bills tool-only usage without changing canonical token gating', async () => {
    const fake = fakeDatabase('{}');
    const pricing: ResolvedPricing = { kind: 'token', modelName: 'gpt-4o', legacy: legacyPricing, groupRatio: 2 };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 0, new BatchUpdateService(fake.database)).settle(
      emptyUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map([['web_search', 1]]),
    );
    expect(settlement.quota).toBe(10_000);
    expect(settlement.billingUsage?.totalTokens).toBe(0);
  });

  it('resolves the prepared model, clamps counts, ignores invalid items, and sorts log lines', async () => {
    const fake = fakeDatabase(`{
      "custom_fn": 1,
      "other_fn": 1,
      "web_search": 12,
      "web_search_preview:gpt-4o-mini*": 0,
      "free_fn": 0
    }`);
    const pricing: ResolvedPricing = { kind: 'token', modelName: 'gpt-4o-mini', legacy: legacyPricing, groupRatio: 1 };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 0, new BatchUpdateService(fake.database)).settle(
      emptyUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map<string, number>([
        ['web_search', 1],
        ['other_fn', Infinity],
        ['', 4],
        ['custom_fn', 10_001],
        ['web_search_preview', 3],
        ['free_fn', 2],
        ['negative', -1],
        ['nan', NaN],
      ]),
    );
    expect(settlement.quota).toBe(10_006_000);
    expect(settlement.logInfo.tool_surcharges).toEqual([
      { name: 'custom_fn', count: 10_000, price: 1 },
      { name: 'other_fn', count: 10_000, price: 1 },
      { name: 'web_search', count: 1, price: 12 },
    ]);
  });

  it('keeps quota saturation auditable when a tool surcharge overflows', async () => {
    const fake = fakeDatabase('{"custom_fn":1000}');
    const pricing: ResolvedPricing = { kind: 'token', modelName: 'gpt-4o', legacy: legacyPricing, groupRatio: 1 };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 0, new BatchUpdateService(fake.database)).settle(
      emptyUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map([['custom_fn', 10_000]]),
    );
    expect(settlement.quota).toBe(MAX_QUOTA);
    expect(settlement.clamp).toEqual(expect.objectContaining({ op: 'QuotaFromDecimal', kind: 'overflow' }));
    expect(settlement.logInfo.quota_saturation).toEqual(expect.objectContaining({
      op: 'QuotaFromDecimal',
      kind: 'overflow',
      clamped: MAX_QUOTA,
    }));
  });

  it('retains only the reservation when expression settlement fails', async () => {
    const fake = fakeDatabase('{}');
    const pricing: ResolvedPricing = {
      kind: 'expression',
      modelName: 'gpt-4o',
      expression: 'tier("base", p * )',
      groupRatio: 1,
    };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 1_234, new BatchUpdateService(fake.database)).settle(
      tokenUsage(),
      fake.database,
      undefined,
      false,
      null,
      new Map([['web_search', 1]]),
    );
    expect(settlement.quota).toBe(1_234);
    expect(settlement.logInfo.evaluation_failed).toBe(true);
    expect(settlement.logInfo.tool_surcharges).toBeUndefined();
    expect(fake.findUnique).not.toHaveBeenCalled();
  });

  it('leaves existing five-argument callers free of tool-price loading', async () => {
    const fake = fakeDatabase('{}');
    const pricing: ResolvedPricing = { kind: 'token', modelName: 'gpt-4o', legacy: legacyPricing, groupRatio: 2 };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 0, new BatchUpdateService(fake.database)).settle(
      tokenUsage(),
      fake.database,
      undefined,
      false,
      null,
    );
    expect(settlement.quota).toBe(12_000);
    expect(settlement.logInfo.tool_surcharges).toBeUndefined();
    expect(fake.findUnique).not.toHaveBeenCalled();
  });
});

describe('BillingSession settlement in batch mode', () => {
  it('keeps the wallet decrement transactional and buffers the aggregates', async () => {
    process.env['BATCH_UPDATE_ENABLED'] = 'true';
    const fake = fakeDatabase('{}');
    const batch = new BatchUpdateService(fake.database);
    const pricing: ResolvedPricing = { kind: 'token', modelName: 'gpt-4o', legacy: legacyPricing, groupRatio: 2 };
    const settlement = await new BillingSession(preparedBilling(pricing), access, 7, 1_000, batch).settle(
      tokenUsage(),
      fake.database,
    );
    expect(settlement.quota).toBe(12_000);
    // The wallet and token rows move transactionally (no quota cache here, so
    // the decrement is the overdraft guard); used quota, request count and the
    // channel total are buffered.
    expect(fake.userUpdateMany).toHaveBeenCalledWith({
      where: { id: access.user.id, deleted_at: null },
      data: { quota: { decrement: 11_000n } },
    });
    expect(fake.channelUpdateMany).not.toHaveBeenCalled();
    await batch.flush();
    expect(fake.mainUserUpdateMany).toHaveBeenCalledWith({
      where: { id: access.user.id },
      data: { used_quota: { increment: 11_000n }, request_count: { increment: 1 } },
    });
    expect(fake.mainChannelUpdateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { used_quota: { increment: 12_000n } },
    });
    delete process.env['BATCH_UPDATE_ENABLED'];
  });
});

function preparedBilling(pricing: ResolvedPricing): PreparedBilling {
  let snapshot: BillingSnapshot | null = null;
  if (pricing.kind === 'expression') {
    const fixed = pricing.expression.includes('fixed(');
    snapshot = {
      billingMode: 'tiered_expr',
      modelName: pricing.modelName,
      exprString: pricing.expression,
      exprHash: exprHashString(pricing.expression),
      groupRatio: pricing.groupRatio,
      estimatedPromptTokens: 1_000,
      estimatedCompletionTokens: 0,
      preConsumeMultiplier: 1,
      estimatedQuotaBeforeGroup: 0,
      estimatedQuotaAfterGroup: 1_000,
      estimatedTier: fixed ? 'request' : 'base',
      estimatedBillingUnit: fixed ? 'request' : 'token',
      estimatedFixedPrice: fixed ? 0.01 : null,
      quotaPerUnit: 500_000,
      exprVersion: 1,
      estimatedImageCount: null,
    };
  }
  return {
    pricing,
    snapshot,
    requestInput: { headers: {}, body: null, usage: null },
    estimatedPromptTokens: 1_000,
    estimatedQuota: 1_000,
    imageCount: null,
    imagePriceRatio: 1,
  };
}

function tokenUsage(): Usage {
  const usage = emptyUsage();
  usage.promptTokens = 1_000;
  usage.inputTokens = 1_000;
  usage.completionTokens = 500;
  usage.outputTokens = 500;
  usage.totalTokens = 1_500;
  return usage;
}

function fakeDatabase(optionValue: string | null) {
  const findUnique = jest.fn(async (_args: unknown): Promise<{ value: string } | null> =>
    optionValue === null ? null : { value: optionValue },
  );
  const userUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const tokenUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const channelUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const mainUserUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const mainChannelUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const tx = {
    user: { updateMany: userUpdateMany },
    token: { updateMany: tokenUpdateMany },
    channel: { updateMany: channelUpdateMany },
  };
  const main = {
    option: { findUnique },
    user: { updateMany: mainUserUpdateMany },
    channel: { updateMany: mainChannelUpdateMany },
    $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  return {
    database: { main } as unknown as DatabaseService,
    findUnique,
    userUpdateMany,
    tokenUpdateMany,
    channelUpdateMany,
    mainUserUpdateMany,
    mainChannelUpdateMany,
  };
}
