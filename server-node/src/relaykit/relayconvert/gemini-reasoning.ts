import {
  Effort,
  ReasoningMode,
  effectiveEffort,
  effortFromBudget,
  mergeExplicit,
  mergeExplicitAndSuffix,
  normalizeIntent,
  parseEffort,
  type Effort as EffortValue,
  type ReasoningIntent,
} from './reasoning';

export interface GeminiReasoningDiagnostic {
  code: string;
  path: string;
  message: string;
  severity: 'warning';
}

export interface GeminiThinkingRender {
  config?: Record<string, unknown>;
  effectiveEffort: EffortValue | '';
  diagnostics: GeminiReasoningDiagnostic[];
}

export interface GeminiThinkingApplyOptions {
  sourceIntent?: ReasoningIntent;
  suffixIntent?: ReasoningIntent;
  preserveSuffix?: boolean;
  diagnostics?: GeminiReasoningDiagnostic[];
}

interface GeminiCapabilities {
  kind: 'unknown' | 'unsupported' | 'budget' | 'level';
  supportsDisable: boolean;
  supportsIncludeThoughts: boolean;
  minBudget: number;
  maxBudget: number;
}

export interface GeminiThinkingSettings {
  thinkingAdapterBudgetTokensPercentage: number;
}

export function renderGemini(
  model: string,
  source: ReasoningIntent,
  maxOutputTokens?: number,
  adapterBudgetPercentage = 0.6,
): GeminiThinkingRender {
  const intent = normalizeIntent(source);
  const diagnostics: GeminiReasoningDiagnostic[] = [];
  if (intentIsEmpty(intent)) return { effectiveEffort: '', diagnostics };

  const capabilities = geminiCapabilitiesFor(model);
  if (capabilities.kind === 'unsupported') {
    if (capabilities.supportsIncludeThoughts && intent.includeThoughts !== undefined) {
      return { config: { includeThoughts: intent.includeThoughts }, effectiveEffort: Effort.High, diagnostics };
    }
    if (hasIntentStrength(intent) || (intent.includeThoughts !== undefined && !capabilities.supportsIncludeThoughts)) {
      addDiagnostic(diagnostics, 'gemini_thinking_unsupported',
        `model ${JSON.stringify(model)} does not support configurable thinking; the requested thinking controls were dropped`);
    }
    return { effectiveEffort: '', diagnostics };
  }
  if (capabilities.kind === 'unknown') {
    if (hasIntentStrength(intent)) {
      addDiagnostic(diagnostics, 'gemini_unknown_capability',
        `model ${JSON.stringify(model)} has no known Gemini thinking configuration; the requested thinking strength was not applied`);
    }
    return {
      config: intent.includeThoughts === undefined ? undefined : { includeThoughts: intent.includeThoughts },
      effectiveEffort: '',
      diagnostics,
    };
  }

  const config: Record<string, unknown> = {};
  if (intent.includeThoughts !== undefined) config.includeThoughts = intent.includeThoughts;
  const disabled = intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None;
  if (capabilities.kind === 'budget') {
    if (disabled) {
      let budget = 0;
      let effort: EffortValue = Effort.None;
      if (!capabilities.supportsDisable) {
        addDiagnostic(diagnostics, 'gemini_thinking_disable_unsupported',
          `model ${JSON.stringify(model)} cannot disable thinking; using its minimum thinking budget ${capabilities.minBudget}`);
        budget = capabilities.minBudget;
        effort = effortFromBudget(budget);
      }
      config.thinkingBudget = budget;
      return { config, effectiveEffort: effort, diagnostics };
    }

    let budget: number | undefined;
    if (intent.budgetTokens !== undefined) {
      budget = intent.budgetTokens;
      if (budget !== -1) {
        const clamped = clamp(budget, capabilities.minBudget, capabilities.maxBudget);
        if (clamped !== budget) {
          addDiagnostic(diagnostics, 'gemini_budget_clamped',
            `thinking budget ${budget} is outside the supported range [${capabilities.minBudget},${capabilities.maxBudget}] for model ${JSON.stringify(model)}; using ${clamped}`);
          budget = clamped;
        }
      }
    } else if (intent.effort !== '') {
      budget = gemini25BudgetForEffort(intent.effort, capabilities.maxBudget);
    } else if (intent.mode !== ReasoningMode.Unset && maxOutputTokens !== undefined && maxOutputTokens > 0) {
      if (!Number.isSafeInteger(maxOutputTokens)) throw new Error('max_output_tokens is too large for a thinking budget');
      const percentage = adapterBudgetPercentage <= 0 ? 0.6 : Math.min(adapterBudgetPercentage, 1);
      budget = clamp(Math.round(maxOutputTokens * percentage), capabilities.minBudget, capabilities.maxBudget);
    }
    if (budget !== undefined) config.thinkingBudget = budget;
    let effort = intent.effort;
    if (budget !== undefined) effort = effortFromBudget(budget);
    else if (intent.mode === ReasoningMode.Enabled || intent.mode === ReasoningMode.Adaptive) effort = geminiDefaultEffort(model);
    return { config, effectiveEffort: effort, diagnostics };
  }

  if (disabled) {
    const level = geminiLevelForEffort(model, Effort.Minimal);
    addDiagnostic(diagnostics, 'gemini_thinking_disable_unsupported',
      `model ${JSON.stringify(model)} cannot disable thinking; using its lowest thinking level ${JSON.stringify(level)}`);
    config.thinkingLevel = level;
    return { config, effectiveEffort: level as EffortValue, diagnostics };
  }
  let effort = intent.effort;
  if (effort === '' && intent.budgetTokens !== undefined) {
    effort = effortFromBudget(intent.budgetTokens);
    addDiagnostic(diagnostics, 'gemini_budget_to_level',
      `model ${JSON.stringify(model)} uses thinkingLevel; thinking budget ${intent.budgetTokens} was converted to effort ${JSON.stringify(effort)}`);
  }
  if (effort !== '') {
    const level = geminiLevelForEffort(model, effort);
    if (level.toLowerCase() !== effort.toLowerCase()) {
      addDiagnostic(diagnostics, 'gemini_level_adjusted',
        `model ${JSON.stringify(model)} does not support thinking level ${JSON.stringify(effort)}; using ${JSON.stringify(level)}`);
    }
    config.thinkingLevel = level;
    return { config, effectiveEffort: level as EffortValue, diagnostics };
  }
  if (intent.mode === ReasoningMode.Enabled || intent.mode === ReasoningMode.Adaptive) {
    return { config, effectiveEffort: geminiDefaultEffort(model), diagnostics };
  }
  return { config, effectiveEffort: '', diagnostics };
}

export function applyGeminiThinkingConfig(
  request: Record<string, unknown>,
  model: string,
  intent: ReasoningIntent,
  hasThinking: boolean,
  settings: GeminiThinkingSettings,
  options: GeminiThinkingApplyOptions = {},
): string {
  const diagnostics = options.diagnostics ?? [];
  const generation = asRecord(request.generationConfig);
  let suffix = options.suffixIntent ?? (hasThinking ? intent : { mode: ReasoningMode.Unset, effort: '' });
  if (options.preserveSuffix === true) suffix = { mode: ReasoningMode.Unset, effort: '' };
  const source = options.sourceIntent ?? { mode: ReasoningMode.Unset, effort: '' };
  const crossProtocol = options.sourceIntent !== undefined;

  if (!crossProtocol && intentIsEmpty(suffix)) return nativePortableEffort(generation);

  const nextGeneration = { ...generation };
  const nativeEffort = normalizeGeminiThinkingConfig(nextGeneration, model, diagnostics);
  const native = reasoningIntentFromGemini({ generationConfig: { thinkingConfig: thinkingConfigOf(nextGeneration) } });
  let standard = source;
  if (hasIntentStrength(native) && hasIntentStrength(standard)) {
    if (standard.effort !== '' || standard.budgetTokens !== undefined) {
      const equivalent = equivalentGeminiStrength(model, native, standard);
      if (!equivalent) {
        addDiagnostic(diagnostics, 'native_overrode_standard',
          `model ${JSON.stringify(model)}: Gemini thinking_config effort ${JSON.stringify(effectiveEffort(native))} overrides the standard reasoning effort ${JSON.stringify(effectiveEffort(standard))}`);
      }
    }
    if (native.includeThoughts === undefined) native.includeThoughts = standard.includeThoughts;
    standard = { mode: ReasoningMode.Unset, effort: '' };
  }

  const explicit = mergeExplicit(native, standard);
  if (hasIntentStrength(explicit) && hasIntentStrength(suffix)) {
    if (equivalentGeminiStrength(model, explicit, suffix)) {
      if (explicit.includeThoughts !== undefined) suffix.includeThoughts = explicit.includeThoughts;
      suffix = { mode: ReasoningMode.Unset, effort: '' };
    }
  }
  const requested = resolveGeminiEnabledDefault(
    model,
    mergeExplicitAndSuffix(explicit, suffix),
    nextGeneration.maxOutputTokens ?? nextGeneration.max_output_tokens,
  );

  if (hasIntentStrength(native) && !hasIntentStrength(suffix)) {
    const config = thinkingConfigOf(nextGeneration);
    if (config !== undefined && explicit.includeThoughts !== undefined) {
      setThinkingConfig(nextGeneration, { ...config, includeThoughts: explicit.includeThoughts });
    }
    request.generationConfig = nextGeneration;
    return nativeEffort;
  }
  if (intentIsEmpty(requested)) {
    request.generationConfig = nextGeneration;
    return '';
  }

  const maxOutputTokens = nextGeneration.maxOutputTokens ?? nextGeneration.max_output_tokens;
  const rendered = renderGemini(
    model,
    requested,
    typeof maxOutputTokens === 'number' ? maxOutputTokens : undefined,
    settings.thinkingAdapterBudgetTokensPercentage,
  );
  diagnostics.push(...rendered.diagnostics);
  setThinkingConfig(nextGeneration, rendered.config);
  request.generationConfig = nextGeneration;
  return rendered.effectiveEffort;
}

export function reasoningIntentFromGemini(request: Record<string, unknown>): ReasoningIntent {
  const generation = asRecord(request.generationConfig);
  const config = thinkingConfigOf(generation);
  if (config === undefined) return { mode: ReasoningMode.Unset, effort: '' };
  const budgetValue = config.thinkingBudget ?? config.thinking_budget;
  const levelValue = config.thinkingLevel ?? config.thinking_level;
  const includeValue = config.includeThoughts ?? config.include_thoughts;
  const hasBudget = budgetValue !== undefined && budgetValue !== null;
  const level = levelValue ?? '';
  if (hasBudget && level !== '') throw new Error('Gemini thinkingBudget and thinkingLevel cannot both be set');
  if (hasBudget && (typeof budgetValue !== 'number' || !Number.isSafeInteger(budgetValue))) {
    throw new Error('Gemini thinkingBudget must be an integer');
  }
  if (level !== '' && typeof level !== 'string') throw new Error('Gemini thinkingLevel must be a string');
  if (includeValue !== undefined && includeValue !== null && typeof includeValue !== 'boolean') {
    throw new Error('Gemini includeThoughts must be a boolean');
  }
  let effort: EffortValue | '' = '';
  if (level !== '') effort = parseEffort(level as string);
  const intent: ReasoningIntent = {
    mode: effort === Effort.None ? ReasoningMode.Disabled : effort !== '' ? ReasoningMode.Enabled : ReasoningMode.Unset,
    effort,
    ...(hasBudget ? { budgetTokens: budgetValue as number } : {}),
    ...(typeof includeValue === 'boolean' ? { includeThoughts: includeValue } : {}),
    source: 'native',
    budgetSource: 'native',
  };
  return normalizeIntent(intent);
}

export function normalizeGeminiThinkingConfig(
  generation: Record<string, unknown>,
  model: string,
  diagnostics: GeminiReasoningDiagnostic[] = [],
): EffortValue | '' {
  const config = thinkingConfigOf(generation);
  if (config === undefined) return '';
  const capabilities = geminiCapabilitiesFor(model);
  const budgetValue = config.thinkingBudget ?? config.thinking_budget;
  const levelValue = config.thinkingLevel ?? config.thinking_level;
  const includeValue = config.includeThoughts ?? config.include_thoughts;
  const hasBudget = budgetValue !== undefined && budgetValue !== null;
  const level = levelValue ?? '';
  const next: Record<string, unknown> = {};
  if (typeof includeValue === 'boolean') next.includeThoughts = includeValue;

  if (hasBudget && level !== '') {
    if (capabilities.kind === 'budget') {
      addDiagnostic(diagnostics, 'gemini_budget_level_conflict',
        `model ${JSON.stringify(model)} uses thinkingBudget; thinkingLevel ${JSON.stringify(level)} was dropped because both were set`);
    } else if (capabilities.kind === 'level') {
      addDiagnostic(diagnostics, 'gemini_budget_level_conflict',
        `model ${JSON.stringify(model)} uses thinkingLevel; thinkingBudget ${budgetValue} was dropped because both were set`);
    }
  }

  if (capabilities.kind === 'unsupported') {
    if (hasBudget || level !== '' || (includeValue !== undefined && !capabilities.supportsIncludeThoughts)) {
      addDiagnostic(diagnostics, 'gemini_thinking_unsupported',
        `model ${JSON.stringify(model)} does not support configurable thinking; the thinking configuration was dropped`);
    }
    setThinkingConfig(generation, capabilities.supportsIncludeThoughts && typeof includeValue === 'boolean' ? next : undefined);
    return capabilities.supportsIncludeThoughts && typeof includeValue === 'boolean' ? Effort.High : '';
  }

  const intentConfig = { ...config };
  if (hasBudget && level !== '' && capabilities.kind === 'budget') {
    delete intentConfig.thinkingLevel;
    delete intentConfig.thinking_level;
  }
  if (hasBudget && level !== '' && capabilities.kind === 'level') {
    delete intentConfig.thinkingBudget;
    delete intentConfig.thinking_budget;
  }
  const intent = reasoningIntentFromGemini({ generationConfig: { thinkingConfig: intentConfig } });
  if (capabilities.kind === 'unknown') {
    setThinkingConfig(generation, config);
    return effectiveEffort(intent);
  }

  if (capabilities.kind === 'budget') {
    let budget: number | undefined;
    if (level !== '') {
      budget = gemini25BudgetForEffort(intent.effort, capabilities.maxBudget);
      addDiagnostic(diagnostics, 'gemini_level_to_budget',
        `model ${JSON.stringify(model)} uses thinkingBudget; thinkingLevel ${JSON.stringify(level)} was converted to budget ${budget}`);
    } else if (hasBudget) {
      budget = budgetValue as number;
      if (budget < -1) budget = -1;
      else if (budget === 0 && !capabilities.supportsDisable) {
        addDiagnostic(diagnostics, 'gemini_thinking_disable_unsupported',
          `model ${JSON.stringify(model)} cannot disable thinking; using its minimum thinking budget ${capabilities.minBudget}`);
        budget = capabilities.minBudget;
      } else if (budget !== 0 && budget !== -1) {
        const clamped = clamp(budget, capabilities.minBudget, capabilities.maxBudget);
        if (clamped !== budget) {
          addDiagnostic(diagnostics, 'gemini_budget_clamped',
            `thinking budget ${budget} is outside the supported range [${capabilities.minBudget},${capabilities.maxBudget}] for model ${JSON.stringify(model)}; using ${clamped}`);
          budget = clamped;
        }
      }
    }
    if (budget !== undefined) next.thinkingBudget = budget;
    setThinkingConfig(generation, next);
    return budget === undefined ? effectiveEffort(intent) : effortFromBudget(budget);
  }

  if (hasBudget && level === '') {
    let budget = budgetValue as number;
    if (budget === 0) {
      const adjusted = geminiLevelForEffort(model, Effort.Minimal);
      addDiagnostic(diagnostics, 'gemini_thinking_disable_unsupported',
        `model ${JSON.stringify(model)} cannot disable thinking; using its lowest thinking level ${JSON.stringify(adjusted)}`);
      next.thinkingLevel = adjusted;
      setThinkingConfig(generation, next);
      return adjusted as EffortValue;
    }
    const adjusted = geminiLevelForEffort(model, effortFromBudget(budget));
    addDiagnostic(diagnostics, 'gemini_budget_to_level',
      `model ${JSON.stringify(model)} uses thinkingLevel; thinkingBudget ${budget} was converted to thinkingLevel ${JSON.stringify(adjusted)}`);
    next.thinkingLevel = adjusted;
    setThinkingConfig(generation, next);
    return adjusted as EffortValue;
  }
  if (level === '') {
    setThinkingConfig(generation, next);
    return '';
  }
  if (intent.effort === Effort.None) {
    const adjusted = geminiLevelForEffort(model, Effort.Minimal);
    addDiagnostic(diagnostics, 'gemini_thinking_disable_unsupported',
      `model ${JSON.stringify(model)} cannot disable thinking; using its lowest thinking level ${JSON.stringify(adjusted)}`);
    next.thinkingLevel = adjusted;
    setThinkingConfig(generation, next);
    return adjusted as EffortValue;
  }
  const adjusted = geminiLevelForEffort(model, intent.effort || Effort.High);
  if (adjusted !== intent.effort) {
    addDiagnostic(diagnostics, 'gemini_level_adjusted',
      `model ${JSON.stringify(model)} does not support thinkingLevel ${JSON.stringify(level)}; using ${JSON.stringify(adjusted)}`);
  }
  next.thinkingLevel = adjusted;
  setThinkingConfig(generation, next);
  return adjusted as EffortValue;
}

export function resolveGeminiDefault(model: string, source: ReasoningIntent): ReasoningIntent {
  const intent = { ...source };
  if (hasIntentStrength(intent)) return intent;
  const capabilities = geminiCapabilitiesFor(model);
  if (capabilities.kind === 'budget') {
    const flashLite = model.toLowerCase().startsWith('gemini-2.5-flash-lite');
    intent.mode = flashLite ? ReasoningMode.Disabled : ReasoningMode.Enabled;
    if (flashLite) intent.effort = Effort.None;
    intent.budgetTokens = flashLite ? 0 : -1;
    intent.budgetSource = 'native';
    return intent;
  }
  if (capabilities.kind !== 'level') return intent;
  const effort = geminiDefaultEffort(model);
  if (effort === '') return intent;
  intent.mode = ReasoningMode.Enabled;
  intent.effort = effort;
  return intent;
}

export function equivalentGeminiStrength(model: string, left: ReasoningIntent, right: ReasoningIntent): boolean {
  const leftRendered = renderGemini(model, left);
  const rightRendered = renderGemini(model, right);
  if (leftRendered.config === undefined || rightRendered.config === undefined) {
    return leftRendered.config === undefined && rightRendered.config === undefined;
  }
  if (leftRendered.config.thinkingLevel !== rightRendered.config.thinkingLevel) return false;
  const leftBudget = leftRendered.config.thinkingBudget;
  const rightBudget = rightRendered.config.thinkingBudget;
  if ((leftBudget === undefined) !== (rightBudget === undefined)) return false;
  return leftBudget === undefined || leftBudget === rightBudget;
}

function resolveGeminiEnabledDefault(model: string, source: ReasoningIntent, maxOutputTokens: unknown): ReasoningIntent {
  const intent = { ...source };
  if (intent.mode !== ReasoningMode.Enabled || intent.effort !== '' || intent.budgetTokens !== undefined) return intent;
  const capabilities = geminiCapabilitiesFor(model);
  if (capabilities.kind === 'budget') {
    if (intent.source === 'suffix' && typeof maxOutputTokens === 'number' && maxOutputTokens > 0) return intent;
    intent.budgetTokens = -1;
    intent.budgetSource = 'suffix';
  } else if (capabilities.kind === 'level') {
    intent.effort = geminiDefaultEffort(model);
  }
  return intent;
}

function geminiCapabilitiesFor(model: string): GeminiCapabilities {
  const name = model.toLowerCase();
  if (name.startsWith('gemini-2.5-flash-native-audio') || name.startsWith('gemini-live-2.5-flash-preview-native-audio')) {
    return { kind: 'budget', supportsDisable: true, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 24576 };
  }
  if (name.startsWith('gemini-2.5-flash-image') || name.includes('-tts') || name.includes('-native-audio') || name.includes('-live')) {
    return { kind: 'unsupported', supportsDisable: false, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 0 };
  }
  if (name.startsWith('gemini-3-pro-image') || name.startsWith('nano-banana-pro')) {
    return { kind: 'unsupported', supportsDisable: false, supportsIncludeThoughts: true, minBudget: 0, maxBudget: 0 };
  }
  if (name === 'gemini-flash-latest' || name === 'gemini-flash-lite-latest' || name === 'gemini-pro-latest') {
    return { kind: 'level', supportsDisable: false, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 0 };
  }
  if (name.startsWith('gemini-2.5-pro')) {
    return { kind: 'budget', supportsDisable: false, supportsIncludeThoughts: false, minBudget: 128, maxBudget: 32768 };
  }
  if (name.startsWith('gemini-2.5-flash-lite')) {
    return { kind: 'budget', supportsDisable: true, supportsIncludeThoughts: false, minBudget: 512, maxBudget: 24576 };
  }
  if (name.startsWith('gemini-2.5-')) {
    return { kind: 'budget', supportsDisable: true, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 24576 };
  }
  if (name.startsWith('gemini-3') || name.startsWith('gemini-4-')) {
    return { kind: 'level', supportsDisable: false, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 0 };
  }
  return { kind: 'unknown', supportsDisable: false, supportsIncludeThoughts: false, minBudget: 0, maxBudget: 0 };
}

function geminiDefaultEffort(model: string): EffortValue | '' {
  const name = model.toLowerCase();
  if (name.startsWith('gemini-4-argon-cyber-permissive')) return Effort.High;
  if (name.startsWith('gemini-4-argon')) return Effort.Medium;
  if (name === 'gemini-flash-latest' ||
    (name.startsWith('gemini-3.5-flash') && !name.startsWith('gemini-3.5-flash-lite')) ||
    name.startsWith('gemini-3.6-flash')) return Effort.Medium;
  if (name === 'gemini-flash-lite-latest' || name.startsWith('gemini-3.5-flash-lite') || name.startsWith('gemini-3.1-flash-lite')) {
    return Effort.Minimal;
  }
  if (name === 'gemini-pro-latest' || name.startsWith('gemini-3.1-pro') || name.startsWith('gemini-3-pro') || name.startsWith('gemini-3-flash')) {
    return Effort.High;
  }
  return '';
}

function gemini25BudgetForEffort(effort: EffortValue | '', maxBudget: number): number {
  switch (effort) {
    case Effort.Minimal:
    case Effort.Low:
      return 1024;
    case Effort.Medium:
      return 8192;
    case Effort.High:
      return 24576;
    case Effort.XHigh:
    case Effort.Max:
      return maxBudget;
    default:
      return 0;
  }
}

function geminiLevelForEffort(model: string, effort: EffortValue): string {
  const name = model.toLowerCase();
  if (name.startsWith('gemini-3.1-flash-image') || name.startsWith('gemini-3.1-flash-lite-image')) {
    return effort === Effort.Minimal || effort === Effort.Low ? Effort.Minimal : Effort.High;
  }
  if (name.startsWith('gemini-3-pro') && !name.startsWith('gemini-3.1-pro')) {
    return effort === Effort.Minimal || effort === Effort.Low ? Effort.Low : Effort.High;
  }
  if (name.startsWith('gemini-4-')) {
    if (effort === Effort.Minimal) return Effort.Low;
    if ((effort === Effort.XHigh || effort === Effort.Max) &&
      (name.startsWith('gemini-4-neon') || name.startsWith('gemini-4-hydrogen'))) return Effort.XHigh;
  }
  if ((name.startsWith('gemini-3.1-pro') || name === 'gemini-pro-latest') && effort === Effort.Minimal) return Effort.Low;
  switch (effort) {
    case Effort.Minimal:
    case Effort.Low:
    case Effort.Medium:
    case Effort.High:
      return effort;
    case Effort.XHigh:
    case Effort.Max:
      return Effort.High;
    default:
      throw new Error(`unsupported reasoning effort: ${JSON.stringify(effort)}`);
  }
}

function thinkingConfigOf(generation: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = generation.thinkingConfig ?? generation.thinking_config;
  return config !== null && typeof config === 'object' && !Array.isArray(config)
    ? config as Record<string, unknown>
    : undefined;
}

function setThinkingConfig(generation: Record<string, unknown>, config: Record<string, unknown> | undefined): void {
  delete generation.thinking_config;
  if (config === undefined) delete generation.thinkingConfig;
  else generation.thinkingConfig = config;
}

function nativePortableEffort(generation: Record<string, unknown>): string {
  const config = thinkingConfigOf(generation);
  if (config === undefined) return '';
  const level = config.thinkingLevel ?? config.thinking_level;
  if (typeof level === 'string' && level !== '') {
    try {
      return parseEffort(level);
    } catch {
      return level;
    }
  }
  const budget = config.thinkingBudget ?? config.thinking_budget;
  return typeof budget === 'number' ? effortFromBudget(budget) : '';
}

function hasIntentStrength(intent: ReasoningIntent): boolean {
  return intent.mode !== ReasoningMode.Unset || intent.effort !== '' || intent.budgetTokens !== undefined;
}

function intentIsEmpty(intent: ReasoningIntent): boolean {
  return !hasIntentStrength(intent) && intent.includeThoughts === undefined;
}

function addDiagnostic(
  diagnostics: GeminiReasoningDiagnostic[],
  code: string,
  message: string,
): void {
  diagnostics.push({ code, path: 'generationConfig.thinkingConfig', message, severity: 'warning' });
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
