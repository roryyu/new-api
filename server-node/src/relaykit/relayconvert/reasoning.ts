export const EFFORT_SUFFIXES = ['-max', '-xhigh', '-high', '-medium', '-low', '-minimal'] as const;
export const OPENAI_EFFORT_SUFFIXES = [...EFFORT_SUFFIXES, '-none'] as const;
export const DEEPSEEK_V4_EFFORT_SUFFIXES = ['-none', '-low', '-max'] as const;

export const Effort = {
  None: 'none',
  Minimal: 'minimal',
  Low: 'low',
  Medium: 'medium',
  High: 'high',
  XHigh: 'xhigh',
  Max: 'max',
} as const;
export type Effort = (typeof Effort)[keyof typeof Effort];

export const ReasoningMode = {
  Unset: '',
  Enabled: 'enabled',
  Adaptive: 'adaptive',
  Disabled: 'disabled',
} as const;
export type ReasoningMode = (typeof ReasoningMode)[keyof typeof ReasoningMode];

export type ReasoningSource = 'explicit' | 'native' | 'suffix' | 'pivot';

export interface ReasoningIntent {
  mode: ReasoningMode;
  effort: Effort | '';
  budgetTokens?: number;
  includeThoughts?: boolean;
  source?: ReasoningSource;
  budgetSource?: ReasoningSource;
}

export interface ModelModifier {
  key: string;
  value: string;
}

export interface ModelModifierSpec {
  raw: string;
  base: string;
  modifiers: ModelModifier[];
}

export interface ParsedModelModifiers {
  base: string;
  intent: ReasoningIntent;
  hasThinking: boolean;
  temperature?: number;
  topP?: number;
  hasTemperature: boolean;
  hasTopP: boolean;
}

export class ReasoningClientError extends Error {
  constructor(message: string) {
    super(`${message}. If this segment is part of the real model name, add the model to the "Models that skip thinking suffix processing" setting (re: regex entries are supported)`);
    this.name = 'ReasoningClientError';
  }
}

export function emptyIntent(): ReasoningIntent {
  return { mode: ReasoningMode.Unset, effort: '' };
}

export function parseEffort(raw: string): Effort | '' {
  const value = raw.trim().toLowerCase();
  if (value === '') return '';
  if (Object.values(Effort).includes(value as Effort)) return value as Effort;
  throw new ReasoningClientError(`unsupported reasoning effort: ${JSON.stringify(raw)}`);
}

export function parseThinkingModifier(raw: string): ReasoningIntent | null {
  const value = raw.trim().toLowerCase();
  if (value === 'on') return { mode: ReasoningMode.Enabled, effort: '', source: 'suffix' };
  if (value === 'adaptive') return { mode: ReasoningMode.Adaptive, effort: '', source: 'suffix' };
  if (value === 'off') return { mode: ReasoningMode.Disabled, effort: Effort.None, source: 'suffix' };
  if (!/^[+-]?\d+$/.test(value)) return null;
  const budget = Number(value);
  if (!Number.isSafeInteger(budget) || budget < -1) return null;
  if (budget === 0) return { mode: ReasoningMode.Disabled, effort: Effort.None, source: 'suffix' };
  return { mode: ReasoningMode.Enabled, effort: '', budgetTokens: budget, source: 'suffix', budgetSource: 'suffix' };
}

export function parseModelModifiers(modelName: string): ModelModifierSpec {
  const parts = modelName.split('@');
  let firstModifier = parts.length;
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const segment = parts[index];
    const colon = segment.indexOf(':');
    if (colon <= 0) break;
    const key = segment.slice(0, colon);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) break;
    firstModifier = index;
  }
  if (firstModifier === parts.length) return { raw: modelName, base: modelName, modifiers: [] };
  const base = parts.slice(0, firstModifier).join('@');
  if (base === '') return { raw: modelName, base: modelName, modifiers: [] };
  const modifiers = parts.slice(firstModifier).map((segment) => {
    const colon = segment.indexOf(':');
    return { key: segment.slice(0, colon).toLowerCase(), value: segment.slice(colon + 1) };
  });
  return { raw: modelName, base, modifiers };
}

export function parseExplicitModelModifiers(modelName: string): ParsedModelModifiers {
  const spec = parseModelModifiers(modelName);
  const parsed: ParsedModelModifiers = {
    base: spec.base,
    intent: emptyIntent(),
    hasThinking: false,
    hasTemperature: false,
    hasTopP: false,
  };
  const last = new Map<string, number>();
  spec.modifiers.forEach((modifier, index) => last.set(modifier.key, index));
  spec.modifiers.forEach((modifier, index) => {
    if (last.get(modifier.key) !== index) return;
    switch (modifier.key) {
      case 'thinking': {
        const intent = parseThinkingModifier(modifier.value);
        if (intent === null) {
          throw new ReasoningClientError(`invalid thinking modifier value ${JSON.stringify(modifier.value)}`);
        }
        if (parsed.hasThinking && intent.mode !== ReasoningMode.Disabled && intent.budgetTokens === undefined) {
          parsed.intent.mode = intent.mode;
        } else if (parsed.hasThinking && intent.mode !== ReasoningMode.Disabled) {
          parsed.intent.mode = intent.mode;
          parsed.intent.budgetTokens = intent.budgetTokens;
        } else {
          parsed.intent = intent;
        }
        parsed.hasThinking = true;
        break;
      }
      case 'effort': {
        let effort: Effort | '';
        try {
          effort = parseEffort(modifier.value);
        } catch {
          throw new ReasoningClientError(`invalid effort modifier value ${JSON.stringify(modifier.value)}: must be one of none/low/medium/high/xhigh/max`);
        }
        if (effort === '') {
          throw new ReasoningClientError(`invalid effort modifier value ${JSON.stringify(modifier.value)}: must be one of none/low/medium/high/xhigh/max`);
        }
        if (effort === Effort.None) {
          parsed.intent = { mode: ReasoningMode.Disabled, effort: Effort.None, source: 'suffix' };
        } else {
          if (parsed.intent.mode === ReasoningMode.Unset || parsed.intent.mode === ReasoningMode.Disabled) {
            parsed.intent.mode = ReasoningMode.Enabled;
          }
          parsed.intent.effort = effort;
        }
        parsed.intent.source = 'suffix';
        parsed.hasThinking = true;
        break;
      }
      case 'temperature': {
        const value = parseFiniteFloat(modifier.value);
        if (value === null) {
          throw new ReasoningClientError(`invalid temperature modifier value ${JSON.stringify(modifier.value)}: must be a finite number`);
        }
        parsed.temperature = value;
        parsed.hasTemperature = true;
        break;
      }
      case 'topp': {
        const value = parseFiniteFloat(modifier.value);
        if (value === null) {
          throw new ReasoningClientError(`invalid topp modifier value ${JSON.stringify(modifier.value)}: must be a finite number`);
        }
        parsed.topP = value;
        parsed.hasTopP = true;
        break;
      }
      default:
        throw new ReasoningClientError(`unsupported model modifier ${JSON.stringify(modifier.key)}`);
    }
  });
  return parsed;
}

export function parseLegacyModelSuffix(
  modelName: string,
  allowClaudeThinkingAlias: boolean,
  allowGeminiThinkingAlias: boolean,
  preserveEffortTail: (name: string) => boolean,
): { base: string; intent: ReasoningIntent; found: boolean } {
  const slash = modelName.lastIndexOf('/');
  const prefix = slash < 0 ? '' : modelName.slice(0, slash + 1);
  const bare = slash < 0 ? modelName : modelName.slice(slash + 1);
  if (bare.startsWith('claude-')) {
    return withNamespace(prefix, validProviderSuffix(parseProviderModelSuffix(bare, 'claude-', allowClaudeThinkingAlias, true), bare, 'claude-'));
  }
  if (bare.startsWith('gemini-')) {
    return withNamespace(prefix, validProviderSuffix(parseProviderModelSuffix(bare, 'gemini-', allowGeminiThinkingAlias, true), bare, 'gemini-'));
  }
  if (!/^(gpt-[a-z0-9][a-z0-9._-]*|o[1-9][a-z0-9._-]*)$/.test(bare) || preserveEffortTail(bare)) {
    return { base: modelName, intent: emptyIntent(), found: false };
  }
  const suffix = OPENAI_EFFORT_SUFFIXES.find((candidate) => bare.endsWith(candidate));
  if (suffix === undefined) return { base: modelName, intent: emptyIntent(), found: false };
  const base = bare.slice(0, -suffix.length);
  if (!/^(gpt-[a-z0-9][a-z0-9._-]*|o[1-9][a-z0-9._-]*)$/.test(base)) {
    return { base: modelName, intent: emptyIntent(), found: false };
  }
  const effort = suffix.slice(1) as Effort;
  return {
    base: prefix + base,
    intent: {
      mode: effort === Effort.None ? ReasoningMode.Disabled : ReasoningMode.Enabled,
      effort,
      source: 'suffix',
    },
    found: true,
  };
}

export function parseDeepSeekV4ThinkingSuffix(modelName: string): {
  base: string;
  thinkingType: 'enabled' | 'disabled';
  effort: Effort | '';
  found: boolean;
} {
  const suffix = DEEPSEEK_V4_EFFORT_SUFFIXES.find((candidate) => modelName.endsWith(candidate));
  if (suffix === undefined) return { base: modelName, thinkingType: 'enabled', effort: '', found: false };
  const base = modelName.slice(0, -suffix.length);
  if (base !== 'deepseek-flash' && !base.startsWith('deepseek-v4-')) {
    return { base: modelName, thinkingType: 'enabled', effort: '', found: false };
  }
  if (suffix === '-none') return { base, thinkingType: 'disabled', effort: '', found: true };
  return { base, thinkingType: 'enabled', effort: suffix.slice(1) as Effort, found: true };
}

export function normalizeIntent(intent: ReasoningIntent): ReasoningIntent {
  if (![ReasoningMode.Unset, ReasoningMode.Enabled, ReasoningMode.Adaptive, ReasoningMode.Disabled].includes(intent.mode)) {
    throw new Error(`unsupported reasoning mode: ${JSON.stringify(intent.mode)}`);
  }
  const effort = intent.effort === '' ? '' : parseEffort(intent.effort);
  const normalized = { ...intent, effort };
  if (normalized.budgetTokens !== undefined) {
    const budget = Math.max(-1, normalized.budgetTokens);
    if (budget === 0) {
      normalized.mode = ReasoningMode.Disabled;
      normalized.effort = Effort.None;
    } else if (normalized.mode === ReasoningMode.Disabled || normalized.effort === Effort.None) {
      normalized.mode = ReasoningMode.Enabled;
      normalized.effort = '';
    } else if (normalized.mode === ReasoningMode.Unset) {
      normalized.mode = ReasoningMode.Enabled;
    }
  }
  if (normalized.effort === Effort.None) normalized.mode = ReasoningMode.Disabled;
  return normalized;
}

export function reasoningIntentFromClaude(request: Record<string, unknown>, diagnostics?: string[]): ReasoningIntent {
  const intent = { ...emptyIntent(), source: 'native' as const };
  const thinking = request.thinking;
  if (thinking !== undefined && thinking !== null) {
    if (!isRecord(thinking)) throw new Error('Claude thinking must be a JSON object');
    switch (thinking.type ?? '') {
      case '':
      case ReasoningMode.Enabled:
        intent.mode = ReasoningMode.Enabled;
        break;
      case ReasoningMode.Adaptive:
        intent.mode = ReasoningMode.Adaptive;
        break;
      case ReasoningMode.Disabled:
        intent.mode = ReasoningMode.Disabled;
        intent.effort = Effort.None;
        break;
      default:
        intent.mode = ReasoningMode.Enabled;
        diagnostics?.push(`claude_thinking_type_coerced: unsupported Claude thinking type ${JSON.stringify(thinking.type ?? '')} was treated as enabled`);
        break;
    }
    if (thinking.budget_tokens !== undefined && thinking.budget_tokens !== null) {
      if (!Number.isSafeInteger(thinking.budget_tokens)) throw new Error('Claude thinking budget_tokens must be an integer');
      intent.budgetTokens = thinking.budget_tokens as number;
      intent.budgetSource = 'native';
    }
    if (thinking.display === 'summarized') intent.includeThoughts = true;
    else if (thinking.display === 'omitted') intent.includeThoughts = false;
  }
  const outputConfig = request.output_config;
  if (outputConfig !== undefined && outputConfig !== null) {
    if (!isRecord(outputConfig)) throw new Error('Claude output_config must be a JSON object');
    if (outputConfig.effort !== undefined && outputConfig.effort !== null && outputConfig.effort !== '') {
      if (typeof outputConfig.effort !== 'string') throw new Error('Claude output_config.effort must be a string');
      intent.effort = parseEffort(outputConfig.effort);
    }
  }
  if (intent.mode === ReasoningMode.Disabled && intent.effort !== '' && intent.effort !== Effort.None) return intent;
  if (intent.budgetTokens !== undefined && intent.budgetTokens < -1) {
    diagnostics?.push(`reasoning_budget_adjusted: thinking budget ${intent.budgetTokens} is below -1; using the dynamic budget -1`);
  }
  if (intent.budgetTokens === 0 && (intent.mode === ReasoningMode.Enabled || intent.mode === ReasoningMode.Adaptive ||
    (intent.effort !== '' && intent.effort !== Effort.None))) {
    diagnostics?.push('explicit_fields_conflict: a zero thinking budget disables thinking; the enabling mode or effort was ignored');
  } else if (intent.budgetTokens !== undefined && intent.budgetTokens !== 0 &&
    (intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None)) {
    diagnostics?.push(`explicit_fields_conflict: a non-zero thinking budget ${intent.budgetTokens} enables thinking; the disabling mode or effort was ignored`);
  }
  if (intent.effort === Effort.None && (intent.mode === ReasoningMode.Enabled || intent.mode === ReasoningMode.Adaptive)) {
    diagnostics?.push('explicit_fields_conflict: effort none disables thinking; the enabling mode was ignored');
  }
  return normalizeIntent(intent);
}

export function reasoningIntentFromOpenAiChat(request: Record<string, unknown>): ReasoningIntent {
  let intent = { ...emptyIntent(), source: 'explicit' as const };
  const effort = request.reasoning_effort;
  if (effort !== undefined && effort !== null && effort !== '') {
    if (typeof effort !== 'string') throw new Error('OpenAI reasoning_effort must be a string');
    intent.effort = parseOpenAiReasoningEffort(effort);
    intent.mode = intent.effort === Effort.None ? ReasoningMode.Disabled : ReasoningMode.Enabled;
  }

  const reasoning = request.reasoning;
  if (reasoning === undefined || reasoning === null) return normalizeIntent(intent);
  if (!isRecord(reasoning)) throw new Error('OpenAI reasoning must be a JSON object');
  const nested = { ...emptyIntent(), source: 'explicit' as const, budgetSource: 'explicit' as const };
  if (reasoning.enabled !== undefined && reasoning.enabled !== null) {
    if (typeof reasoning.enabled !== 'boolean') throw new Error('OpenAI reasoning.enabled must be a boolean');
    nested.mode = reasoning.enabled ? ReasoningMode.Enabled : ReasoningMode.Disabled;
    if (!reasoning.enabled) nested.effort = Effort.None;
  }
  if (reasoning.effort !== undefined && reasoning.effort !== null && reasoning.effort !== '') {
    if (typeof reasoning.effort !== 'string') throw new Error('OpenAI reasoning.effort must be a string');
    nested.effort = parseOpenAiReasoningEffort(reasoning.effort);
    if (nested.effort === Effort.None) nested.mode = ReasoningMode.Disabled;
    else if (nested.mode === ReasoningMode.Unset) nested.mode = ReasoningMode.Enabled;
  }
  if (reasoning.max_tokens !== undefined && reasoning.max_tokens !== null) {
    if (!Number.isSafeInteger(reasoning.max_tokens)) {
      throw new Error('OpenAI reasoning.max_tokens must be an integer');
    }
    nested.budgetTokens = reasoning.max_tokens as number;
  }
  if (reasoning.exclude !== undefined && reasoning.exclude !== null) {
    if (typeof reasoning.exclude !== 'boolean') throw new Error('OpenAI reasoning.exclude must be a boolean');
    nested.includeThoughts = !reasoning.exclude;
  }
  return mergeExplicit(intent, nested);
}

export function reasoningIntentFromOpenAiResponses(request: Record<string, unknown>): ReasoningIntent {
  let intent: ReasoningIntent = { mode: ReasoningMode.Unset, effort: '' };
  const reasoning = request.reasoning;
  if (reasoning !== undefined && reasoning !== null) {
    if (!isRecord(reasoning)) throw new Error('OpenAI reasoning must be a JSON object');
    intent.source = 'explicit';
    if (reasoning.effort !== undefined && reasoning.effort !== null && reasoning.effort !== '') {
      if (typeof reasoning.effort !== 'string') throw new Error('OpenAI reasoning.effort must be a string');
      intent.effort = parseOpenAiReasoningEffort(reasoning.effort);
      intent.mode = intent.effort === Effort.None ? ReasoningMode.Disabled : ReasoningMode.Enabled;
    }
    if (reasoning.summary !== undefined && reasoning.summary !== null && typeof reasoning.summary !== 'string') {
      throw new Error('OpenAI reasoning.summary must be a string');
    }
    if (typeof reasoning.summary === 'string' && reasoning.summary !== '') intent.includeThoughts = true;
  }
  const conversion = request.reasoning_conversion;
  if (conversion === undefined || conversion === null) return normalizeIntent(intent);
  if (!isRecord(conversion)) throw new Error('OpenAI reasoning_conversion must be a JSON object');
  const mode = conversion.mode ?? conversion.Mode ?? '';
  const effort = conversion.effort ?? conversion.Effort ?? '';
  const budget = conversion.budget_tokens ?? conversion.budgetTokens;
  const includeThoughts = conversion.include_thoughts ?? conversion.includeThoughts;
  if (typeof mode !== 'string') throw new Error('OpenAI reasoning_conversion.mode must be a string');
  if (typeof effort !== 'string') throw new Error('OpenAI reasoning_conversion.effort must be a string');
  if (budget !== undefined && budget !== null && !Number.isSafeInteger(budget)) {
    throw new Error('OpenAI reasoning_conversion budget must be an integer');
  }
  if (includeThoughts !== undefined && includeThoughts !== null && typeof includeThoughts !== 'boolean') {
    throw new Error('OpenAI reasoning_conversion.include_thoughts must be a boolean');
  }
  const pivot: ReasoningIntent = {
    mode: mode as ReasoningMode,
    effort: effort as Effort,
    ...(budget === undefined || budget === null ? {} : { budgetTokens: budget as number }),
    ...(typeof includeThoughts === 'boolean' ? { includeThoughts } : {}),
    source: 'pivot',
    budgetSource: 'pivot',
  };
  if (intent.effort !== '' && intent.effort === effectiveEffort(pivot)) {
    intent.effort = '';
    intent.mode = ReasoningMode.Unset;
  }
  return mergeExplicit(intent, pivot);
}

export function mergeExplicit(primary: ReasoningIntent, secondary: ReasoningIntent): ReasoningIntent {
  const first = normalizeIntent(primary);
  const second = normalizeIntent(secondary);
  if (intentIsEmpty(first)) return second;
  if (intentIsEmpty(second)) return first;
  if (hasIntentStrength(first) && hasIntentStrength(second) && intentIsDisabled(first) !== intentIsDisabled(second)) {
    if (first.includeThoughts === undefined) first.includeThoughts = second.includeThoughts;
    return first;
  }
  const merged = { ...second };
  if (first.mode !== ReasoningMode.Unset) merged.mode = first.mode;
  if (first.effort !== '') merged.effort = first.effort;
  if (first.budgetTokens !== undefined) {
    merged.budgetTokens = first.budgetTokens;
    merged.budgetSource = first.budgetSource;
  }
  if (first.includeThoughts !== undefined) merged.includeThoughts = first.includeThoughts;
  return normalizeIntent(merged);
}

export function mergeExplicitAndSuffix(
  explicit: ReasoningIntent,
  suffix: ReasoningIntent,
): ReasoningIntent {
  const requestIntent = normalizeIntent(explicit);
  const suffixIntent = normalizeIntent(suffix);
  if (!hasIntentStrength(requestIntent)) {
    if (requestIntent.includeThoughts !== undefined) suffixIntent.includeThoughts = requestIntent.includeThoughts;
    return suffixIntent;
  }
  if (!hasIntentStrength(suffixIntent)) {
    if (requestIntent.includeThoughts === undefined) requestIntent.includeThoughts = suffixIntent.includeThoughts;
    return requestIntent;
  }
  if (intentIsDisabled(requestIntent) !== intentIsDisabled(suffixIntent) || intentIsDisabled(suffixIntent)) {
    if (requestIntent.includeThoughts !== undefined) suffixIntent.includeThoughts = requestIntent.includeThoughts;
    return suffixIntent;
  }
  if (suffixIntent.mode === ReasoningMode.Enabled && requestIntent.mode === ReasoningMode.Adaptive) {
    suffixIntent.mode = ReasoningMode.Adaptive;
  }
  if (suffixIntent.effort === '' && suffixIntent.budgetTokens === undefined) {
    suffixIntent.effort = requestIntent.effort;
    suffixIntent.budgetTokens = requestIntent.budgetTokens;
    suffixIntent.budgetSource = requestIntent.budgetSource;
  }
  if (requestIntent.includeThoughts !== undefined) suffixIntent.includeThoughts = requestIntent.includeThoughts;
  return suffixIntent;
}

export function effectiveEffort(intent: ReasoningIntent): Effort | '' {
  const normalized = normalizeIntent(intent);
  if (normalized.mode === ReasoningMode.Disabled) return Effort.None;
  if (normalized.effort !== '') return normalized.effort;
  if (normalized.budgetTokens !== undefined) return effortFromBudget(normalized.budgetTokens);
  if (normalized.mode === ReasoningMode.Enabled || normalized.mode === ReasoningMode.Adaptive) return Effort.High;
  return '';
}

export function effortFromBudget(budget: number): Effort {
  if (budget === 0) return Effort.None;
  if (budget < 0) return Effort.High;
  if (budget <= 1024) return Effort.Low;
  if (budget <= 8192) return Effort.Medium;
  return Effort.High;
}

function parseOpenAiReasoningEffort(raw: string): Effort | '' {
  const effort = raw.trim().toLowerCase();
  if (effort === '') return '';
  if (Object.values(Effort).includes(effort as Effort)) return effort as Effort;
  throw new Error(`unsupported reasoning effort: ${JSON.stringify(raw)}`);
}

function hasIntentStrength(intent: ReasoningIntent): boolean {
  return intent.mode !== ReasoningMode.Unset || intent.effort !== '' || intent.budgetTokens !== undefined;
}

function intentIsEmpty(intent: ReasoningIntent): boolean {
  return !hasIntentStrength(intent) && intent.includeThoughts === undefined;
}

function intentIsDisabled(intent: ReasoningIntent): boolean {
  return intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseFiniteFloat(raw: string): number | null {
  const value = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseProviderModelSuffix(
  modelName: string,
  requiredPrefix: string,
  allowSuffixAlias: boolean,
  includeThoughts: boolean,
): { base: string; intent: ReasoningIntent; found: boolean } {
  if (!allowSuffixAlias || !modelName.startsWith(requiredPrefix)) {
    return { base: modelName, intent: emptyIntent(), found: false };
  }
  const marker = modelName.lastIndexOf('-thinking-');
  if (marker >= 0) {
    const base = modelName.slice(0, marker);
    const rawBudget = modelName.slice(marker + '-thinking-'.length);
    if (!base.startsWith(requiredPrefix)) return { base: modelName, intent: emptyIntent(), found: false };
    if (!/^[+-]?\d+$/.test(rawBudget)) {
      throw new ReasoningClientError(`invalid thinking budget suffix on model ${JSON.stringify(modelName)}`);
    }
    const budgetTokens = Number(rawBudget);
    if (!Number.isSafeInteger(budgetTokens)) {
      throw new ReasoningClientError(`invalid thinking budget suffix on model ${JSON.stringify(modelName)}`);
    }
    return {
      base,
      intent: { mode: ReasoningMode.Unset, effort: '', budgetTokens, includeThoughts, source: 'suffix', budgetSource: 'suffix' },
      found: true,
    };
  }
  for (const [suffix, mode] of [['-nothinking', ReasoningMode.Disabled], ['-thinking', ReasoningMode.Enabled]] as const) {
    if (!modelName.endsWith(suffix)) continue;
    const base = modelName.slice(0, -suffix.length);
    return {
      base,
      intent: mode === ReasoningMode.Disabled
        ? { mode, effort: Effort.None, source: 'suffix' }
        : { mode, effort: '', includeThoughts, source: 'suffix' },
      found: true,
    };
  }
  const suffix = OPENAI_EFFORT_SUFFIXES.find((candidate) => modelName.endsWith(candidate));
  if (suffix === undefined) return { base: modelName, intent: emptyIntent(), found: false };
  const base = modelName.slice(0, -suffix.length);
  if (!base.startsWith(requiredPrefix)) return { base: modelName, intent: emptyIntent(), found: false };
  const effort = suffix.slice(1) as Effort;
  return {
    base,
    intent: {
      mode: effort === Effort.None ? ReasoningMode.Disabled : ReasoningMode.Enabled,
      effort,
      includeThoughts: effort === Effort.None ? undefined : includeThoughts,
      source: 'suffix',
    },
    found: true,
  };
}

function withNamespace(
  prefix: string,
  parsed: { base: string; intent: ReasoningIntent; found: boolean },
): { base: string; intent: ReasoningIntent; found: boolean } {
  return { ...parsed, base: prefix + parsed.base };
}

function validProviderSuffix(
  parsed: { base: string; intent: ReasoningIntent; found: boolean },
  original: string,
  prefix: string,
): { base: string; intent: ReasoningIntent; found: boolean } {
  if (!parsed.found || !new RegExp(`^${prefix}[a-z0-9][a-z0-9._-]*$`).test(parsed.base)) {
    return { base: original, intent: emptyIntent(), found: false };
  }
  return parsed;
}
