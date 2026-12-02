import { CHANNEL_TYPE_DEEPSEEK, CHANNEL_TYPE_OPENROUTER, CHANNEL_TYPE_XAI } from '../common/constants';
import {
  shouldPreserveEffortTail,
  shouldPreserveThinkingSuffix,
  type RelayModelSettings,
} from '../model/relay-model';
import { invalidRequest } from '../relay/errors';
import {
  Effort,
  ReasoningMode,
  effectiveEffort,
  effortFromBudget,
  mergeExplicitAndSuffix,
  parseDeepSeekV4ThinkingSuffix,
  parseEffort,
  parseExplicitModelModifiers,
  parseLegacyModelSuffix,
  reasoningIntentFromOpenAiChat,
  type ParsedModelModifiers,
  type ReasoningIntent,
} from '../relaykit/relayconvert/reasoning';
import { getOpenAiChatCapabilities } from '../relaykit/dto/openai-request';
import {
  claudeDefaultEffort,
  claudeEffort,
  isKnownClaudeModel,
  renderClaudeReasoning,
} from '../relaykit/relayconvert/claude-reasoning';
import type { ClaudeSettings } from '../setting/claude-settings';

export type RelayModelRequestFormat = 'chat' | 'responses' | 'claude' | 'gemini';

export interface RelayModelResolution {
  model: string;
  originBase: string;
  capabilityModel: string;
  parsed: ParsedModelModifiers;
  preserveThinkingSuffix: boolean;
  bypass: boolean;
}

export interface RelayModelRequestResult {
  request: Record<string, unknown>;
  reasoningEffort: string;
}

export function resolveRelayModel(
  originModel: string,
  mappedModel: string,
  settings: RelayModelSettings,
  claudeThinkingAdapterEnabled: boolean,
  geminiThinkingAdapterEnabled: boolean,
  channelPassThroughBodyEnabled = false,
): RelayModelResolution {
  const bypass = settings.passThroughRequestEnabled || channelPassThroughBodyEnabled;
  if (bypass) {
    const parsed: ParsedModelModifiers = {
      base: mappedModel,
      intent: { mode: ReasoningMode.Unset, effort: '' },
      hasThinking: false,
      hasTemperature: false,
      hasTopP: false,
    };
    return {
      model: mappedModel,
      originBase: originModel,
      capabilityModel: mappedModel,
      parsed,
      preserveThinkingSuffix: true,
      bypass: true,
    };
  }

  const origin = parseRequestModelName(originModel, settings, claudeThinkingAdapterEnabled, geminiThinkingAdapterEnabled);
  const mapped = mappedModel === originModel
    ? origin
    : parseRequestModelName(mappedModel, settings, claudeThinkingAdapterEnabled, geminiThinkingAdapterEnabled);
  const parsed = mappedModel === originModel ? { ...origin } : overlayMappedModelModifiers(origin, mapped);
  const capabilityModel = isKnownClaudeModel(parsed.base) || !isKnownClaudeModel(origin.base)
    ? parsed.base
    : origin.base;
  return {
    model: parsed.base,
    originBase: origin.base,
    capabilityModel,
    parsed,
    preserveThinkingSuffix:
      shouldPreserveThinkingSuffix(originModel, settings) ||
      shouldPreserveThinkingSuffix(mappedModel, settings) ||
      shouldPreserveThinkingSuffix(parsed.base, settings),
    bypass: false,
  };
}

export function applyRequestPluginReasoning(
  resolution: RelayModelResolution,
  effort: string | undefined,
): RelayModelResolution {
  if (effort === undefined) return resolution;
  const parsedEffort = parseEffort(effort);
  if (parsedEffort === '') return resolution;
  const previous = resolution.parsed.intent;
  const intent: ReasoningIntent = parsedEffort === Effort.None
    ? { mode: ReasoningMode.Disabled, effort: Effort.None, source: 'suffix' }
    : {
        ...previous,
        mode: previous.mode === ReasoningMode.Unset || previous.mode === ReasoningMode.Disabled
          ? ReasoningMode.Enabled
          : previous.mode,
        effort: parsedEffort,
        source: 'suffix',
      };
  return { ...resolution, parsed: { ...resolution.parsed, intent, hasThinking: true } };
}

export function applyRelayModelRequest(
  resolution: RelayModelResolution,
  source: Record<string, unknown>,
  format: RelayModelRequestFormat,
  channelType: number,
  claudeSettings?: ClaudeSettings,
): RelayModelRequestResult {
  if (resolution.bypass) return { request: { ...source }, reasoningEffort: '' };
  const request = { ...source };
  const parsed = resolution.parsed;
  if (format === 'gemini') {
    const generation = isRecord(request.generationConfig) ? { ...request.generationConfig } : {};
    if (parsed.hasTemperature) generation.temperature = parsed.temperature;
    if (parsed.hasTopP) generation.topP = parsed.topP;
    if (parsed.hasThinking) {
      delete generation.thinkingConfig;
      delete generation.thinking_config;
    }
    if (Object.keys(generation).length > 0) request.generationConfig = generation;
    return { request, reasoningEffort: parsed.hasThinking ? effectiveEffort(parsed.intent) : '' };
  }
  request.model = resolution.model;
  if (parsed.hasTemperature) request.temperature = parsed.temperature;
  if (parsed.hasTopP) request.top_p = parsed.topP;
  if (channelType === CHANNEL_TYPE_OPENROUTER && format === 'chat') {
    return { request, reasoningEffort: applyOpenRouterReasoning(request, resolution) };
  }

  let intent = parsed.intent;
  const nativeClaudeEffort = format === 'claude' && parsed.hasThinking ? claudeRequestEffort(source) : '';
  if (parsed.hasThinking) intent = withRequestThoughtVisibility(intent, request, format);
  applyModelControls(request, intent, parsed.hasThinking, format);

  let reasoningEffort: string = parsed.hasThinking ? effectiveEffort(intent) : '';
  if (channelType === CHANNEL_TYPE_XAI && format === 'chat') {
    const model = request.model as string;
    if (model.endsWith('-search')) {
      request.model = model.slice(0, -'-search'.length);
      request.search_parameters = { mode: 'on' };
    } else if (model.startsWith('grok-3-mini')) {
      const maxCompletionTokens = typeof request.max_completion_tokens === 'number' ? request.max_completion_tokens : 0;
      const maxTokens = typeof request.max_tokens === 'number' ? request.max_tokens : 0;
      if (maxCompletionTokens === 0 && maxTokens !== 0) {
        request.max_completion_tokens = maxTokens;
        delete request.max_tokens;
      }
      if (!resolution.preserveThinkingSuffix && model.endsWith('-high')) {
        request.reasoning_effort = 'high';
        request.model = model.slice(0, -'-high'.length);
      } else if (!resolution.preserveThinkingSuffix && model.endsWith('-low')) {
        request.reasoning_effort = 'low';
        request.model = model.slice(0, -'-low'.length);
      }
      reasoningEffort = typeof request.reasoning_effort === 'string' ? request.reasoning_effort : '';
    }
  } else if (channelType === CHANNEL_TYPE_DEEPSEEK) {
    const deepSeek = deepSeekThinking(resolution, intent, parsed.hasThinking);
    if (deepSeek.found) {
      request.model = deepSeek.base;
      if (format === 'claude') {
        request.thinking = { type: deepSeek.thinkingType };
        setClaudeOutputEffort(request, deepSeek.effort);
      } else if (format === 'chat') {
        request.thinking = { type: deepSeek.thinkingType };
        if (deepSeek.effort === '') delete request.reasoning_effort;
        else request.reasoning_effort = deepSeek.effort;
        if (parsed.hasThinking) delete request.reasoning;
      } else {
        const effort = deepSeek.thinkingType === 'disabled' ? Effort.None : deepSeek.effort;
        if (effort !== '' && !isRecord(request.reasoning)) request.reasoning = {};
        if (isRecord(request.reasoning)) {
          const reasoning = { ...request.reasoning };
          reasoning.effort = effort;
          request.reasoning = reasoning;
        }
      }
      reasoningEffort = deepSeekRunEffort(deepSeek.thinkingType, deepSeek.effort);
    }
  } else if (format === 'claude' && parsed.hasThinking) {
    reasoningEffort = applyClaudeReasoning(request, resolution, intent, nativeClaudeEffort, claudeSettings);
  }
  return { request, reasoningEffort };
}

function applyOpenRouterReasoning(
  request: Record<string, unknown>,
  resolution: RelayModelResolution,
): string {
  let intent: ReasoningIntent;
  try {
    intent = reasoningIntentFromOpenAiChat(request);
  } catch (error) {
    throw invalidRequest(errorMessage(error), 'reasoning');
  }
  if (resolution.parsed.hasThinking) {
    intent = mergeExplicitAndSuffix(intent, resolution.parsed.intent);
  }
  delete request.reasoning_effort;

  const hasStrength = intent.mode !== ReasoningMode.Unset || intent.effort !== '' || intent.budgetTokens !== undefined;
  if (hasStrength || intent.includeThoughts !== undefined) {
    const reasoning = isRecord(request.reasoning) ? { ...request.reasoning } : {};
    const disabled = intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None;
    if (hasStrength) {
      reasoning.enabled = !disabled;
      if (disabled) {
        delete reasoning.effort;
        delete reasoning.max_tokens;
      }
    }
    if (!disabled && intent.budgetTokens !== undefined) {
      reasoning.max_tokens = intent.budgetTokens;
      delete reasoning.effort;
    } else if (!disabled && intent.effort !== '' && intent.effort !== Effort.None) {
      reasoning.effort = intent.effort;
      delete reasoning.max_tokens;
    }
    if (intent.includeThoughts !== undefined) reasoning.exclude = !intent.includeThoughts;
    if (Object.keys(reasoning).length === 0) delete request.reasoning;
    else request.reasoning = reasoning;
  }

  let reasoningEffort = effectiveEffort(intent);
  if (intent.budgetTokens !== undefined) reasoningEffort = effortFromBudget(intent.budgetTokens);
  const model = request.model as string;
  const capabilities = getOpenAiChatCapabilities(model, reasoningEffort);
  if (capabilities.useMaxCompletionTokens) {
    const maxCompletionTokens = typeof request.max_completion_tokens === 'number' ? request.max_completion_tokens : 0;
    const maxTokens = typeof request.max_tokens === 'number' ? request.max_tokens : 0;
    if (maxCompletionTokens === 0 && maxTokens !== 0) {
      request.max_completion_tokens = maxTokens;
      delete request.max_tokens;
    }
  }
  if (!capabilities.supportsTemperature) delete request.temperature;
  if (!capabilities.supportsTopP) delete request.top_p;
  if (!capabilities.supportsLogProbs) {
    delete request.logprobs;
    delete request.top_logprobs;
  }
  if (capabilities.useDeveloperRole && Array.isArray(request.messages)) {
    const first = request.messages[0];
    if (isRecord(first) && first.role === 'system') {
      request.messages = [{ ...first, role: 'developer' }, ...request.messages.slice(1)];
    }
  }
  return reasoningEffort;
}

function parseRequestModelName(
  name: string,
  settings: RelayModelSettings,
  claudeThinkingAdapterEnabled: boolean,
  geminiThinkingAdapterEnabled: boolean,
): ParsedModelModifiers {
  if (shouldPreserveThinkingSuffix(name, settings)) return emptyParsedModel(name);
  let parsed: ParsedModelModifiers;
  try {
    parsed = parseExplicitModelModifiers(name);
  } catch (error) {
    throw clientError(error);
  }
  if (shouldPreserveThinkingSuffix(parsed.base, settings)) return parsed;
  try {
    const legacy = parseLegacyModelSuffix(
      parsed.base,
      claudeThinkingAdapterEnabled,
      geminiThinkingAdapterEnabled,
      (candidate) => shouldPreserveEffortTail(candidate, settings),
    );
    parsed.base = legacy.base;
    if (legacy.found && !parsed.hasThinking) {
      parsed.intent = legacy.intent;
      parsed.hasThinking = true;
    }
  } catch (error) {
    throw clientError(error);
  }
  return parsed;
}

function overlayMappedModelModifiers(origin: ParsedModelModifiers, mapped: ParsedModelModifiers): ParsedModelModifiers {
  const selected: ParsedModelModifiers = { ...origin, base: mapped.base, intent: { ...origin.intent } };
  if (mapped.hasThinking) {
    selected.intent = { ...mapped.intent };
    selected.hasThinking = true;
  }
  if (mapped.hasTemperature) {
    selected.temperature = mapped.temperature;
    selected.hasTemperature = true;
  }
  if (mapped.hasTopP) {
    selected.topP = mapped.topP;
    selected.hasTopP = true;
  }
  return selected;
}

function applyModelControls(
  request: Record<string, unknown>,
  intent: ReasoningIntent,
  hasThinking: boolean,
  format: RelayModelRequestFormat,
): void {
  if (!hasThinking) return;
  if (format === 'chat') {
    let reasoning: Record<string, unknown> = {};
    if (request.reasoning !== undefined && request.reasoning !== null) {
      if (!isRecord(request.reasoning)) throw invalidRequest('OpenAI reasoning must be a JSON object', 'reasoning');
      reasoning = { ...request.reasoning };
    }
    if (intent.budgetTokens !== undefined) {
      reasoning.enabled = intent.mode !== ReasoningMode.Disabled;
      reasoning.max_tokens = intent.budgetTokens;
      delete reasoning.effort;
      delete request.reasoning_effort;
    } else {
      delete reasoning.enabled;
      delete reasoning.effort;
      delete reasoning.max_tokens;
      if (intent.effort === '') delete request.reasoning_effort;
      else request.reasoning_effort = intent.effort;
    }
    if (Object.keys(reasoning).length === 0) delete request.reasoning;
    else request.reasoning = reasoning;
  } else if (format === 'responses') {
    if (intent.effort !== '') {
      const reasoning = isRecord(request.reasoning) ? { ...request.reasoning } : {};
      reasoning.effort = intent.effort;
      request.reasoning = reasoning;
    } else if (intent.budgetTokens === undefined && isRecord(request.reasoning)) {
      const reasoning = { ...request.reasoning };
      delete reasoning.effort;
      if (Object.keys(reasoning).length === 0) delete request.reasoning;
      else request.reasoning = reasoning;
    }
  } else {
    delete request.thinking;
    if (isRecord(request.output_config)) {
      const outputConfig = { ...request.output_config };
      delete outputConfig.effort;
      if (Object.keys(outputConfig).length === 0) delete request.output_config;
      else request.output_config = outputConfig;
    }
  }
}

function applyClaudeReasoning(
  request: Record<string, unknown>,
  resolution: RelayModelResolution,
  sourceIntent: ReasoningIntent,
  requestEffort: Effort | '',
  settings?: ClaudeSettings,
): string {
  const known = isKnownClaudeModel(resolution.capabilityModel);
  const intent = { ...sourceIntent };
  if (known && intent.mode === ReasoningMode.Disabled &&
    (intent.effort === '' || intent.effort === Effort.None) &&
    requestEffort !== '' && requestEffort !== Effort.None) {
    intent.effort = requestEffort;
  }
  if (!known && intent.mode === ReasoningMode.Adaptive) {
    intent.mode = ReasoningMode.Enabled;
    if (intent.effort === '') intent.effort = Effort.High;
  }

  let maxTokens = typeof request.max_tokens === 'number' && Number.isSafeInteger(request.max_tokens)
    ? request.max_tokens
    : undefined;
  if (maxTokens === undefined && effectiveEffort(intent) !== '') {
    const configuredDefault = settings?.defaultMaxTokens[resolution.capabilityModel] ?? settings?.defaultMaxTokens.default ?? 8192;
    let minimum = configuredDefault > 0 ? configuredDefault : 1280;
    if (intent.budgetTokens !== undefined && intent.budgetTokens >= 0) {
      if (intent.budgetTokens >= Number.MAX_SAFE_INTEGER) throw invalidRequest('thinking budget is too large to derive max_tokens', 'model');
      minimum = Math.max(minimum, intent.budgetTokens + 1);
    }
    maxTokens = minimum;
    request.max_tokens = minimum;
  }

  let rendered;
  try {
    rendered = renderClaudeReasoning(
      resolution.capabilityModel,
      intent,
      maxTokens,
      settings?.thinkingAdapterBudgetTokensPercentage ?? 0.8,
    );
  } catch (error) {
    throw invalidRequest(errorMessage(error), 'model');
  }
  if (rendered.maxTokens !== undefined) request.max_tokens = rendered.maxTokens;
  if (rendered.thinking !== undefined) request.thinking = rendered.thinking;
  let outputEffort = rendered.outputEffort;
  const rewriteRequestEffort = outputEffort === '' && known && requestEffort !== '';
  if (rewriteRequestEffort) outputEffort = claudeEffort(resolution.capabilityModel, requestEffort);
  setClaudeOutputEffort(request, outputEffort);
  if (rendered.clearSampling) {
    delete request.temperature;
    delete request.top_p;
    delete request.top_k;
  } else if (rendered.constrainThinkingSampling) {
    delete request.temperature;
    delete request.top_k;
    if (typeof request.top_p === 'number' && (request.top_p < 0.95 || request.top_p > 1)) delete request.top_p;
  }
  return rendered.effectiveEffort;
}

function deepSeekThinking(
  resolution: RelayModelResolution,
  intent: ReasoningIntent,
  hasThinking: boolean,
): { base: string; thinkingType: 'enabled' | 'disabled'; effort: Effort | ''; found: boolean } {
  const suffix = resolution.preserveThinkingSuffix
    ? { base: resolution.model, thinkingType: 'enabled' as const, effort: '' as Effort | '', found: false }
    : parseDeepSeekV4ThinkingSuffix(resolution.model);
  if (!hasThinking) return suffix;
  const runs = effectiveEffort(intent);
  if (runs === '') return suffix;
  if (runs === Effort.None) return { base: suffix.base, thinkingType: 'disabled', effort: '', found: true };
  if (intent.effort === '' && intent.budgetTokens === undefined) {
    return { base: suffix.base, thinkingType: 'enabled', effort: '', found: true };
  }
  return { base: suffix.base, thinkingType: 'enabled', effort: runs, found: true };
}

function deepSeekRunEffort(thinkingType: string, effort: Effort | ''): string {
  if (thinkingType === 'disabled') return Effort.None;
  if (effort === '' || effort === Effort.Medium || effort === Effort.XHigh) return Effort.High;
  if (effort === Effort.Minimal) return Effort.Low;
  return effort;
}

function withRequestThoughtVisibility(
  intent: ReasoningIntent,
  request: Record<string, unknown>,
  format: RelayModelRequestFormat,
): ReasoningIntent {
  if (intent.includeThoughts !== undefined) return intent;
  let includeThoughts: boolean | undefined;
  if (format === 'claude' && isRecord(request.thinking)) {
    if (request.thinking.display === 'summarized') includeThoughts = true;
    if (request.thinking.display === 'omitted') includeThoughts = false;
  } else if (format === 'chat' && isRecord(request.reasoning) && typeof request.reasoning.exclude === 'boolean') {
    includeThoughts = !request.reasoning.exclude;
  } else if (format === 'responses' && isRecord(request.reasoning) && request.reasoning.summary !== undefined && request.reasoning.summary !== '') {
    includeThoughts = true;
  }
  return includeThoughts === undefined ? intent : { ...intent, includeThoughts };
}

function claudeRequestEffort(request: Record<string, unknown>): Effort | '' {
  if (!isRecord(request.output_config) || typeof request.output_config.effort !== 'string') return '';
  try {
    return parseEffort(request.output_config.effort);
  } catch (error) {
    throw clientError(error);
  }
}

function setClaudeOutputEffort(request: Record<string, unknown>, effort: Effort | ''): void {
  const outputConfig = isRecord(request.output_config) ? { ...request.output_config } : {};
  delete outputConfig.effort;
  if (effort !== '') outputConfig.effort = effort;
  if (Object.keys(outputConfig).length === 0) delete request.output_config;
  else request.output_config = outputConfig;
}

function emptyParsedModel(base: string): ParsedModelModifiers {
  return {
    base,
    intent: { mode: ReasoningMode.Unset, effort: '' },
    hasThinking: false,
    hasTemperature: false,
    hasTopP: false,
  };
}

function clientError(error: unknown): ReturnType<typeof invalidRequest> {
  return invalidRequest(error instanceof Error ? error.message : String(error), 'model');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

