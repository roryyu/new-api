import { describe, expect, it } from '@jest/globals';

import { CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_DEEPSEEK, CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_OPENROUTER, CHANNEL_TYPE_XAI } from '../common/constants';
import { defaultRelayModelSettings } from '../model/relay-model';
import { RelayError } from '../relay/errors';
import { parseModelModifiers } from '../relaykit/relayconvert/reasoning';
import type { ClaudeSettings } from '../setting/claude-settings';
import { billingModelNameCandidates } from '../setting/model-settings';
import { resolvePricing, type PricingSettings } from '../setting/ratio-setting/pricing';
import { applyRelayModelRequest, resolveRelayModel, type RelayModelRequestFormat } from './relay-reasoning';

const claudeSettings: ClaudeSettings = {
  defaultMaxTokens: { default: 8192 },
  modelHeaders: {},
  thinkingAdapterEnabled: true,
  thinkingAdapterBudgetTokensPercentage: 0.8,
};

function convert(
  origin: string,
  request: Record<string, unknown>,
  format: RelayModelRequestFormat,
  channelType = CHANNEL_TYPE_DEEPSEEK,
  mapped = origin,
  settings = defaultRelayModelSettings(),
  channelPassThroughBodyEnabled = false,
) {
  const resolution = resolveRelayModel(origin, mapped, settings, true, false, channelPassThroughBodyEnabled);
  return applyRelayModelRequest(resolution, request, format, channelType, claudeSettings);
}

describe('relay model modifiers', () => {
  it('parses only a contiguous trailing modifier chain and keeps opaque @ segments', () => {
    expect(parseModelModifiers('vendor/model@opaque@Effort:low@topp:0.8')).toEqual({
      raw: 'vendor/model@opaque@Effort:low@topp:0.8',
      base: 'vendor/model@opaque',
      modifiers: [
        { key: 'effort', value: 'low' },
        { key: 'topp', value: '0.8' },
      ],
    });
    expect(parseModelModifiers('model@effort:low@opaque').base).toBe('model@effort:low@opaque');
    expect(parseModelModifiers('@effort:low').base).toBe('@effort:low');
  });

  it('uses the rightmost duplicate and rejects invalid supported values', () => {
    const result = convert('gpt-5@effort:bogus@effort:low@temperature:0.3', {}, 'chat', CHANNEL_TYPE_OPENAI);
    expect(result.request).toEqual({ model: 'gpt-5', reasoning_effort: 'low', temperature: 0.3 });
    for (const model of [
      'gpt-5@thinking:-2',
      'gpt-5@effort:',
      'gpt-5@temperature:NaN',
      'gpt-5@topp:Infinity',
      'gpt-5@unknown:value',
    ]) {
      expect(() => convert(model, {}, 'chat', CHANNEL_TYPE_OPENAI)).toThrow(RelayError);
      try {
        convert(model, {}, 'chat', CHANNEL_TYPE_OPENAI);
      } catch (error) {
        expect(error).toMatchObject({ status: 400 });
        expect((error as Error).message).toContain('Models that skip thinking suffix processing');
      }
    }
  });

  it('combines thinking and effort modifiers in Go order', () => {
    expect(convert('deepseek-v4-pro@thinking:1024@thinking:on', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
    });
    expect(convert('deepseek-v4-pro@effort:low@thinking:on', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
      output_config: { effort: 'low' },
    });
    expect(convert('deepseek-v4-pro@effort:low@thinking:off', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'disabled' },
    });
    expect(convert('deepseek-v4-pro@thinking:off@effort:max', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
      output_config: { effort: 'max' },
    });
  });

  it('applies mapped controls over origin controls without discarding unspecified origin controls', () => {
    const result = convert(
      'alias@effort:low@temperature:0.3',
      {},
      'claude',
      CHANNEL_TYPE_DEEPSEEK,
      'deepseek-v4-pro@effort:max@topp:0.9',
    );
    expect(result.request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
      output_config: { effort: 'max' },
      temperature: 0.3,
      top_p: 0.9,
    });
  });

  it('honors full-name and base-name blacklist semantics', () => {
    const settings = {
      ...defaultRelayModelSettings(),
      thinkingModelBlacklist: ['deepseek-v4-pro-max@effort:low', 're:^vendor/'],
    };
    expect(convert('deepseek-v4-pro-max@effort:low', { thinking: { type: 'enabled' } }, 'claude', CHANNEL_TYPE_DEEPSEEK, undefined, settings).request).toEqual({
      model: 'deepseek-v4-pro-max@effort:low',
      thinking: { type: 'enabled' },
    });
    expect(convert('deepseek-v4-pro@effort:low', {}, 'claude', CHANNEL_TYPE_DEEPSEEK, undefined, {
      ...settings,
      thinkingModelBlacklist: ['deepseek-v4-pro'],
    }).request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
      output_config: { effort: 'low' },
    });
    expect(convert('vendor/deepseek-v4-pro-max@effort:low', {}, 'claude', CHANNEL_TYPE_DEEPSEEK, undefined, settings).request.model)
      .toBe('vendor/deepseek-v4-pro-max@effort:low');
  });

  it('bypasses all modifier processing for global or channel pass-through', () => {
    const request = { model: 'ignored', thinking: { type: 'enabled' }, temperature: 1 };
    expect(convert('deepseek-v4-pro@effort:low', request, 'claude', CHANNEL_TYPE_DEEPSEEK, undefined, {
      ...defaultRelayModelSettings(),
      passThroughRequestEnabled: true,
    }).request).toEqual(request);
    expect(convert('deepseek-v4-pro@effort:low', request, 'claude', CHANNEL_TYPE_DEEPSEEK, undefined, defaultRelayModelSettings(), true).request)
      .toEqual(request);
  });

  it('parses legacy suffixes only for supported model families and preserves real effort-tail IDs', () => {
    expect(convert('gpt-5-max', {}, 'chat', CHANNEL_TYPE_OPENAI).request).toEqual({
      model: 'gpt-5',
      reasoning_effort: 'max',
    });
    expect(convert('gpt-5.1-codex-max', {}, 'chat', CHANNEL_TYPE_OPENAI).request.model).toBe('gpt-5.1-codex-max');
    expect(convert('vendor/gpt-5-none', {}, 'chat', CHANNEL_TYPE_OPENAI).request).toEqual({
      model: 'vendor/gpt-5',
      reasoning_effort: 'none',
    });
    expect(convert('deepseek-chat-max', {}, 'chat', CHANNEL_TYPE_DEEPSEEK).request.model).toBe('deepseek-chat-max');
  });

  it('applies xAI search and Grok mini controls in adaptor order', () => {
    expect(convert('grok-4-search', { messages: [] }, 'chat', CHANNEL_TYPE_XAI).request).toEqual({
      model: 'grok-4',
      messages: [],
      search_parameters: { mode: 'on' },
    });
    expect(convert('grok-3-mini-high', { max_tokens: 64 }, 'chat', CHANNEL_TYPE_XAI)).toEqual({
      request: { model: 'grok-3-mini', max_completion_tokens: 64, reasoning_effort: 'high' },
      reasoningEffort: 'high',
    });
    expect(convert('grok-3-mini-low', { max_tokens: 64, max_completion_tokens: 32 }, 'chat', CHANNEL_TYPE_XAI).request)
      .toEqual({ model: 'grok-3-mini', max_tokens: 64, max_completion_tokens: 32, reasoning_effort: 'low' });
    expect(convert('grok-3-mini-low@effort:max', {}, 'chat', CHANNEL_TYPE_XAI).request)
      .toEqual({ model: 'grok-3-mini', reasoning_effort: 'low' });
  });

  it('preserves xAI Grok mini suffixes when configured and leaves Responses unchanged', () => {
    const settings = {
      ...defaultRelayModelSettings(),
      thinkingModelBlacklist: ['grok-3-mini-high'],
    };
    expect(convert('grok-3-mini-high', { max_tokens: 64 }, 'chat', CHANNEL_TYPE_XAI, undefined, settings).request)
      .toEqual({ model: 'grok-3-mini-high', max_completion_tokens: 64 });
    expect(convert('grok-4-search', { input: 'hello' }, 'responses', CHANNEL_TYPE_XAI).request)
      .toEqual({ model: 'grok-4-search', input: 'hello' });
  });
});

describe('OpenRouter reasoning conversion', () => {
  it('merges native fields with top-level effort precedence and preserves unknown reasoning members', () => {
    const result = convert('openai/gpt-5', {
      messages: [{ role: 'system', content: 'hello' }],
      reasoning_effort: 'low',
      reasoning: { enabled: true, effort: 'high', max_tokens: 2048, exclude: true, format: { type: 'json_schema' } },
    }, 'chat', CHANNEL_TYPE_OPENROUTER);
    expect(result).toEqual({
      request: {
        model: 'openai/gpt-5',
        messages: [{ role: 'system', content: 'hello' }],
        reasoning: { enabled: true, max_tokens: 2048, exclude: true, format: { type: 'json_schema' } },
      },
      reasoningEffort: 'medium',
    });
  });

  it('lets model modifiers override request strength while retaining thought visibility', () => {
    expect(convert('openai/gpt-5@thinking:1024@effort:low', {
      reasoning_effort: 'high',
      reasoning: { effort: 'max', exclude: false },
    }, 'chat', CHANNEL_TYPE_OPENROUTER)).toEqual({
      request: {
        model: 'openai/gpt-5',
        reasoning: { enabled: true, max_tokens: 1024, exclude: false },
      },
      reasoningEffort: 'low',
    });
    expect(convert('openai/gpt-5@thinking:on', {
      reasoning_effort: 'low',
    }, 'chat', CHANNEL_TYPE_OPENROUTER).request).toEqual({
      model: 'openai/gpt-5',
      reasoning: { enabled: true, effort: 'low' },
    });
  });

  it('strips legacy effort tails and applies OpenAI chat capabilities', () => {
    const result = convert('gpt-5-high', {
      messages: [{ role: 'system', content: 'hello' }, { role: 'user', content: 'next' }],
      reasoning_effort: 'low',
      max_tokens: 64,
      temperature: 0.2,
      top_p: 0.8,
      logprobs: false,
      top_logprobs: 2,
    }, 'chat', CHANNEL_TYPE_OPENROUTER);
    expect(result).toEqual({
      request: {
        model: 'gpt-5',
        messages: [{ role: 'developer', content: 'hello' }, { role: 'user', content: 'next' }],
        reasoning: { enabled: true, effort: 'high' },
        max_completion_tokens: 64,
      },
      reasoningEffort: 'high',
    });
  });

  it('renders disabled intent and lets a numeric budget override a disabling mode', () => {
    expect(convert('openai/gpt-5', {
      reasoning_effort: 'none',
      reasoning: { enabled: true, effort: 'max', max_tokens: 4096, exclude: false },
    }, 'chat', CHANNEL_TYPE_OPENROUTER).request).toEqual({
      model: 'openai/gpt-5',
      reasoning: { enabled: false, exclude: false },
    });
    expect(convert('openai/gpt-5', {
      reasoning: { enabled: false, effort: 'high', max_tokens: 1024 },
    }, 'chat', CHANNEL_TYPE_OPENROUTER).request).toEqual({
      model: 'openai/gpt-5',
      reasoning: { enabled: true, max_tokens: 1024 },
    });
  });

  it('keeps empty or unknown-only reasoning objects and rejects invalid native controls', () => {
    expect(convert('openai/gpt-5', {
      reasoning: {},
    }, 'chat', CHANNEL_TYPE_OPENROUTER).request).toEqual({
      model: 'openai/gpt-5',
      reasoning: {},
    });
    expect(convert('openai/gpt-5', {
      reasoning: { custom: true },
    }, 'chat', CHANNEL_TYPE_OPENROUTER).request).toEqual({
      model: 'openai/gpt-5',
      reasoning: { custom: true },
    });
    for (const reasoning of [
      'invalid',
      { enabled: 'yes' },
      { effort: 'bogus' },
      { max_tokens: 1.5 },
      { exclude: 'yes' },
    ]) {
      expect(() => convert('openai/gpt-5', { reasoning }, 'chat', CHANNEL_TYPE_OPENROUTER)).toThrow(RelayError);
      try {
        convert('openai/gpt-5', { reasoning }, 'chat', CHANNEL_TYPE_OPENROUTER);
      } catch (error) {
        expect(error).toMatchObject({ status: 400 });
      }
    }
  });
});

describe('DeepSeek reasoning conversion', () => {
  it.each([
    ['deepseek-flash', undefined, 'deepseek-flash', undefined, undefined],
    ['deepseek-flash-none', undefined, 'deepseek-flash', 'disabled', undefined],
    ['deepseek-flash-low', undefined, 'deepseek-flash', 'enabled', 'low'],
    ['deepseek-flash-max', undefined, 'deepseek-flash', 'enabled', 'max'],
    ['deepseek-v4-pro-none', undefined, 'deepseek-v4-pro', 'disabled', undefined],
    ['deepseek-v4-pro-low', undefined, 'deepseek-v4-pro', 'enabled', 'low'],
    ['deepseek-v4-pro-max', undefined, 'deepseek-v4-pro', 'enabled', 'max'],
    ['deepseek-chat-max', undefined, 'deepseek-chat-max', undefined, undefined],
  ])('converts Claude model %s', (model, _unused, base, type, effort) => {
    const result = convert(model as string, { max_tokens: 64 }, 'claude');
    expect(result.request.model).toBe(base);
    expect(result.request.max_tokens).toBe(64);
    expect(result.request.thinking).toEqual(type === undefined ? undefined : { type });
    expect(result.request.output_config).toEqual(effort === undefined ? undefined : { effort });
  });

  it.each([
    ['@thinking:on', 'enabled', undefined, 'high'],
    ['@thinking:adaptive', 'enabled', undefined, 'high'],
    ['@thinking:off', 'disabled', undefined, 'none'],
    ['@thinking:0', 'disabled', undefined, 'none'],
    ['@effort:none', 'disabled', undefined, 'none'],
    ['@effort:low', 'enabled', 'low', 'low'],
    ['@effort:medium', 'enabled', 'medium', 'high'],
    ['@effort:xhigh', 'enabled', 'xhigh', 'high'],
    ['@effort:max', 'enabled', 'max', 'max'],
    ['@thinking:8192', 'enabled', 'medium', 'high'],
  ])('applies Claude modifier %s', (modifier, type, effort, runtimeEffort) => {
    const result = convert(`deepseek-v4-pro${modifier}`, {
      max_tokens: 64,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    }, 'claude');
    expect(result.request).toEqual({
      model: 'deepseek-v4-pro',
      max_tokens: 64,
      thinking: { type },
      output_config: effort === undefined ? { format: { type: 'json_schema' } } : { effort, format: { type: 'json_schema' } },
    });
    expect(result.reasoningEffort).toBe(runtimeEffort);
  });

  it('lets explicit intent win over a DeepSeek suffix while stripping the suffix', () => {
    expect(convert('deepseek-v4-pro-max@effort:low', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'enabled' },
      output_config: { effort: 'low' },
    });
    expect(convert('deepseek-v4-pro-low@thinking:off', {}, 'claude').request).toEqual({
      model: 'deepseek-v4-pro',
      thinking: { type: 'disabled' },
    });
  });

  it('applies temperature and topp without changing max_tokens', () => {
    expect(convert('deepseek-v4-pro@temperature:0.3@topp:0.7', { max_tokens: 64, temperature: 1, top_p: 1 }, 'claude').request)
      .toEqual({ model: 'deepseek-v4-pro', max_tokens: 64, temperature: 0.3, top_p: 0.7 });
  });

  it('converts OpenAI chat and Responses fields and preserves unrelated members', () => {
    expect(convert('deepseek-v4-pro@thinking:1024', {
      messages: [{ role: 'developer', content: 'hello' }],
      reasoning: { exclude: true },
      reasoning_effort: 'low',
    }, 'chat').request).toEqual({
      model: 'deepseek-v4-pro',
      messages: [{ role: 'developer', content: 'hello' }],
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
    });
    expect(convert('deepseek-v4-pro-none', { reasoning: { summary: 'auto', effort: 'max' } }, 'responses').request).toEqual({
      model: 'deepseek-v4-pro',
      reasoning: { summary: 'auto', effort: 'none' },
    });
    expect(convert('deepseek-v4-pro@thinking:on', { reasoning: { summary: 'auto', effort: 'max' } }, 'responses').request).toEqual({
      model: 'deepseek-v4-pro',
      reasoning: { summary: 'auto', effort: '' },
    });
  });
});

describe('Claude reasoning rendering', () => {
  it('renders manual budgets and raises max_tokens only when required', () => {
    expect(convert('claude-sonnet-4-5@thinking:1024', { max_tokens: 64 }, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-sonnet-4-5',
      max_tokens: 1280,
      thinking: { type: 'enabled', budget_tokens: 1024 },
    });
    expect(convert('claude-sonnet-4-5-thinking-2048', {}, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-sonnet-4-5',
      max_tokens: 8192,
      thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
    });
  });

  it('renders adaptive effort and model-specific thinking-off behavior', () => {
    expect(convert('claude-opus-4-6@thinking:adaptive', { max_tokens: 64 }, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-opus-4-6',
      max_tokens: 64,
      thinking: { type: 'adaptive' },
    });
    expect(convert('claude-sonnet-5-5@thinking:off', {}, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-sonnet-5-5',
      max_tokens: 8192,
      thinking: { type: 'between_tools' },
    });
    expect(convert('claude-opus-5-5@thinking:off', { temperature: 1, top_p: 1, top_k: 10 }, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 8192,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
  });

  it('keeps native request effort usable when thinking is disabled', () => {
    expect(convert('claude-opus-4-5@thinking:off', {
      output_config: { effort: 'high', format: { type: 'json_schema' } },
    }, 'claude', CHANNEL_TYPE_ANTHROPIC).request).toEqual({
      model: 'claude-opus-4-5',
      max_tokens: 8192,
      thinking: { type: 'disabled' },
      output_config: { effort: 'high', format: { type: 'json_schema' } },
    });
  });
});

describe('reasoning billing model resolution', () => {
  const settings = defaultRelayModelSettings();

  it('orders canonical thinking prices before the unsuffixed base', () => {
    expect(billingModelNameCandidates('gpt-5@thinking:on@effort:high', settings, true, false)).toEqual([
      'gpt-5@effort:high@thinking:on',
      'gpt-5@thinking:on',
      'gpt-5',
    ]);
    expect(billingModelNameCandidates('gpt-5@thinking:off', settings, true, false)).toEqual([
      'gpt-5@thinking:off',
      'gpt-5',
    ]);
    expect(billingModelNameCandidates('gpt-5-high', settings, true, false)).toEqual([
      'gpt-5-high',
      'gpt-5@effort:high@thinking:on',
      'gpt-5@thinking:on',
      'gpt-5',
    ]);
  });

  it('falls back from DeepSeek thinking tails and respects blacklist boundaries', () => {
    expect(billingModelNameCandidates('deepseek-v4-flash-max@effort:low', settings, true, false)).toEqual([
      'deepseek-v4-flash-max@effort:low@thinking:on',
      'deepseek-v4-flash-max@thinking:on',
      'deepseek-v4-flash',
      'deepseek-v4-flash-max',
    ]);
    const blacklisted = { ...settings, thinkingModelBlacklist: ['deepseek-v4-flash-max'] };
    expect(billingModelNameCandidates('deepseek-v4-flash-max@effort:low', blacklisted, true, false)).toEqual([
      'deepseek-v4-flash-max@effort:low@thinking:on',
      'deepseek-v4-flash-max@thinking:on',
      'deepseek-v4-flash-max',
    ]);
    expect(billingModelNameCandidates('deepseek-v4-flash-max@effort:low', {
      ...settings,
      thinkingModelBlacklist: ['deepseek-v4-flash-max@effort:low'],
    }, true, false)).toEqual(['deepseek-v4-flash-max@effort:low']);
  });

  it('uses the most specific configured price without billing the mapped model', () => {
    const configured = {
      'gpt-5': 2,
      'gpt-5@thinking:on': 3,
      'gpt-5@effort:high@thinking:on': 4,
    };
    const pricing: PricingSettings = {
      billingModes: {},
      billingExprs: {},
      modelPrices: {},
      modelRatios: configured,
      completionRatios: {},
      cacheRatios: {},
      createCacheRatios: {},
      imageRatios: {},
      audioRatios: {},
      audioCompletionRatios: {},
      configuredModelRatios: new Set(Object.keys(configured)),
      configuredModelPrices: new Set(),
      relayModelSettings: settings,
    };
    expect(resolvePricing('gpt-5@effort:high@thinking:on', 1, pricing)).toMatchObject({
      kind: 'token',
      modelName: 'gpt-5@effort:high@thinking:on',
      legacy: { modelRatio: 4 },
    });
    expect(resolvePricing('gpt-5@thinking:adaptive', 1, pricing)).toMatchObject({
      kind: 'token',
      modelName: 'gpt-5@thinking:on',
      legacy: { modelRatio: 3 },
    });
    expect(resolvePricing('gpt-5@temperature:0.2', 1, pricing)).toMatchObject({
      kind: 'token',
      modelName: 'gpt-5',
      legacy: { modelRatio: 2 },
    });
  });
});
