import {
  Effort,
  ReasoningMode,
  effortFromBudget,
  normalizeIntent,
  type Effort as EffortValue,
  type ReasoningIntent,
} from './reasoning';

export interface ClaudeThinking {
  type: string;
  budget_tokens?: number;
  display?: 'summarized' | 'omitted';
}

export interface ClaudeReasoningRender {
  thinking?: ClaudeThinking;
  outputEffort: EffortValue | '';
  effectiveEffort: EffortValue | '';
  clearSampling: boolean;
  constrainThinkingSampling: boolean;
  maxTokens?: number;
}

interface ClaudeCapabilities {
  adaptive: boolean;
  supportsManual: boolean;
  defaultThinking: boolean;
  supportsDisable: boolean;
  disableAsBetweenTools: boolean;
  supportsEffort: boolean;
  supportsXHigh: boolean;
  supportsMax: boolean;
  strictSampling: boolean;
  offEffortAtMostHigh: boolean;
  defaultEffort: EffortValue;
}

export function renderClaudeReasoning(
  model: string,
  rawIntent: ReasoningIntent,
  maxTokens: number | undefined,
  adapterBudgetPercentage: number,
): ClaudeReasoningRender {
  let intent = normalizeIntent(rawIntent);
  const capabilities = claudeCapabilitiesFor(model);
  if (!intentHasStrength(intent)) {
    if (intent.includeThoughts !== undefined && capabilities.adaptive && capabilities.defaultThinking) {
      return {
        thinking: displayThinking('adaptive', intent.includeThoughts),
        outputEffort: '',
        effectiveEffort: capabilities.defaultEffort,
        clearSampling: capabilities.strictSampling,
        constrainThinkingSampling: false,
      };
    }
    return {
      outputEffort: '',
      effectiveEffort: capabilities.defaultThinking ? capabilities.defaultEffort : '',
      clearSampling: capabilities.strictSampling,
      constrainThinkingSampling: false,
    };
  }

  if (intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None) {
    let outputEffort: EffortValue | '' = '';
    if (intent.effort !== '' && intent.effort !== Effort.None && (capabilities.supportsDisable || capabilities.disableAsBetweenTools)) {
      outputEffort = claudeEffort(model, intent.effort);
      if (capabilities.offEffortAtMostHigh && (outputEffort === Effort.XHigh || outputEffort === Effort.Max)) {
        outputEffort = Effort.High;
      }
    }
    if (capabilities.disableAsBetweenTools) {
      return {
        thinking: { type: 'between_tools' },
        outputEffort,
        effectiveEffort: Effort.None,
        clearSampling: capabilities.strictSampling,
        constrainThinkingSampling: false,
      };
    }
    if (!capabilities.supportsDisable) {
      if (capabilities.adaptive) {
        const effectiveEffort = capabilities.supportsEffort ? Effort.Low : capabilities.defaultEffort;
        return {
          thinking: displayThinking('adaptive', intent.includeThoughts),
          outputEffort: capabilities.supportsEffort ? Effort.Low : '',
          effectiveEffort,
          clearSampling: capabilities.strictSampling,
          constrainThinkingSampling: false,
        };
      }
      return { outputEffort: '', effectiveEffort: '', clearSampling: capabilities.strictSampling, constrainThinkingSampling: false };
    }
    return {
      thinking: { type: 'disabled' },
      outputEffort,
      effectiveEffort: Effort.None,
      clearSampling: capabilities.strictSampling,
      constrainThinkingSampling: false,
    };
  }

  const preferManual = capabilities.supportsManual && intent.budgetTokens !== undefined && intent.mode !== ReasoningMode.Adaptive;
  if (capabilities.adaptive && !preferManual) {
    let effort: EffortValue | '' = intent.effort;
    if (effort === '' && intent.budgetTokens !== undefined) effort = effortFromBudget(intent.budgetTokens);
    if (effort === '' && intent.mode === ReasoningMode.Enabled) effort = capabilities.defaultEffort;
    effort = normalizeClaudeEffort(effort, capabilities);
    let effectiveEffort = effort;
    if (effectiveEffort === '' && intent.mode === ReasoningMode.Adaptive) effectiveEffort = capabilities.defaultEffort;
    if (intent.mode === ReasoningMode.Unset) {
      return {
        outputEffort: effort,
        effectiveEffort,
        clearSampling: capabilities.strictSampling,
        constrainThinkingSampling: false,
      };
    }
    return {
      thinking: displayThinking('adaptive', intent.includeThoughts),
      outputEffort: effort,
      effectiveEffort,
      clearSampling: capabilities.strictSampling,
      constrainThinkingSampling: !capabilities.strictSampling,
    };
  }

  if (intent.mode === ReasoningMode.Adaptive) {
    intent.mode = ReasoningMode.Enabled;
    if (intent.effort === '') intent.effort = capabilities.defaultEffort;
  }
  if (intent.mode === ReasoningMode.Unset) {
    const effort = isKnownClaudeModel(model) ? claudeEffort(model, intent.effort) : intent.effort;
    return {
      outputEffort: effort,
      effectiveEffort: effort === '' ? Effort.None : effort,
      clearSampling: false,
      constrainThinkingSampling: false,
    };
  }

  let raisedMaxTokens: number | undefined;
  if (maxTokens === undefined || maxTokens <= 1024) {
    let raised = 1280;
    if (intent.budgetTokens !== undefined && intent.budgetTokens >= 0 && intent.budgetTokens < 2_147_483_647 / 2) {
      raised = Math.max(raised, intent.budgetTokens + 1);
    }
    raisedMaxTokens = raised;
    maxTokens = raised;
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw new Error('max_tokens is too large for a thinking budget');

  let budget: number;
  if (intent.budgetTokens !== undefined && intent.budgetTokens >= 0) {
    budget = Math.max(intent.budgetTokens, 1024);
    if (budget >= maxTokens) budget = maxTokens - 1;
  } else {
    const percentage = effortPercentage(intent.effort, adapterBudgetPercentage);
    budget = Math.max(Math.trunc(maxTokens * percentage / 100), 1024);
    if (budget >= maxTokens) budget = maxTokens - 1;
  }

  let effectiveEffort: EffortValue | '' = intent.effort;
  if (intent.budgetTokens !== undefined && !capabilities.supportsEffort) effectiveEffort = effortFromBudget(budget);
  else if (effectiveEffort === '') effectiveEffort = effortFromBudget(budget);
  const outputEffort = claudeEffort(model, intent.effort);
  if (outputEffort !== '') effectiveEffort = outputEffort;
  const thinking: ClaudeThinking = { type: 'enabled', budget_tokens: budget };
  if (intent.includeThoughts !== undefined) thinking.display = intent.includeThoughts ? 'summarized' : 'omitted';
  return {
    thinking,
    outputEffort,
    effectiveEffort,
    clearSampling: false,
    constrainThinkingSampling: true,
    maxTokens: raisedMaxTokens,
  };
}

export function isKnownClaudeModel(modelName: string): boolean {
  let base = modelName.toLowerCase();
  for (const suffix of [...OPENAI_SUFFIXES]) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length);
      break;
    }
  }
  const marker = base.lastIndexOf('-thinking-');
  if (marker >= 0) base = base.slice(0, marker);
  else base = base.replace(/(?:-thinking|-nothinking)$/, '');
  return [
    'claude-fable-5', 'claude-mythos-5', 'claude-mythos-preview',
    'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5', 'claude-opus-4-8',
    'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
    'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5',
    'claude-opus-4-1', 'claude-opus-4-', 'claude-sonnet-4-',
    'claude-3-7-sonnet',
  ].some((prefix) => base.startsWith(prefix));
}

export function claudeDefaultEffort(model: string): EffortValue {
  return claudeCapabilitiesFor(model).defaultEffort;
}

export function resolveClaudeReasoningDefault(model: string, intent: ReasoningIntent): ReasoningIntent {
  const capabilities = claudeCapabilitiesFor(model);
  const hasStrength = intent.mode !== ReasoningMode.Unset || intent.effort !== '' || intent.budgetTokens !== undefined;
  if (!hasStrength) {
    if (!capabilities.defaultThinking) return intent;
    return { ...intent, mode: ReasoningMode.Adaptive, effort: capabilities.defaultEffort };
  }
  if (intent.effort === '' && intent.budgetTokens === undefined &&
    (intent.mode === ReasoningMode.Adaptive || intent.mode === ReasoningMode.Enabled)) {
    return { ...intent, effort: capabilities.defaultEffort };
  }
  return intent;
}

export function claudeEffort(model: string, effort: EffortValue | ''): EffortValue | '' {
  const capabilities = claudeCapabilitiesFor(model);
  if (!capabilities.supportsEffort || effort === '' || effort === Effort.None) return '';
  return normalizeClaudeEffort(effort, capabilities);
}

const OPENAI_SUFFIXES = ['-max', '-xhigh', '-high', '-medium', '-low', '-minimal', '-none'];

function claudeCapabilitiesFor(rawModel: string): ClaudeCapabilities {
  const model = rawModel.toLowerCase();
  const capabilities: ClaudeCapabilities = {
    adaptive: false,
    supportsManual: true,
    defaultThinking: false,
    supportsDisable: true,
    disableAsBetweenTools: false,
    supportsEffort: false,
    supportsXHigh: false,
    supportsMax: false,
    strictSampling: false,
    offEffortAtMostHigh: false,
    defaultEffort: Effort.High,
  };
  if (model.startsWith('claude-fable-5') || model.startsWith('claude-mythos-5')) {
    Object.assign(capabilities, {
      adaptive: true, supportsManual: false, defaultThinking: true, supportsDisable: false,
      supportsEffort: true, supportsXHigh: true, supportsMax: true, strictSampling: true,
    });
  } else if (model.startsWith('claude-mythos-preview')) {
    Object.assign(capabilities, {
      adaptive: true, defaultThinking: true, supportsDisable: false,
      supportsEffort: true, supportsMax: true, strictSampling: true,
    });
  } else if (model.startsWith('claude-opus-5-5') || model.startsWith('claude-sonnet-5-5')) {
    const sonnet = model.startsWith('claude-sonnet-5-5');
    Object.assign(capabilities, {
      adaptive: true, supportsManual: false, defaultThinking: true, supportsDisable: false,
      disableAsBetweenTools: sonnet, offEffortAtMostHigh: sonnet, supportsEffort: true,
      supportsXHigh: true, supportsMax: true, strictSampling: true,
      defaultEffort: model.startsWith('claude-opus-5-5') ? Effort.Medium : Effort.High,
    });
  } else if ([
    'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5', 'claude-opus-4-8', 'claude-opus-4-7',
  ].some((prefix) => model.startsWith(prefix))) {
    Object.assign(capabilities, {
      adaptive: true, supportsManual: false, supportsEffort: true, supportsXHigh: true,
      supportsMax: true, strictSampling: true,
      defaultThinking: model.startsWith('claude-opus-5') || model.startsWith('claude-sonnet-5') || model.startsWith('claude-haiku-5'),
      offEffortAtMostHigh: model.startsWith('claude-opus-5') || model.startsWith('claude-haiku-5'),
      defaultEffort: model.startsWith('claude-haiku-5') ? Effort.Medium : Effort.High,
    });
  } else if (model.startsWith('claude-opus-4-6') || model.startsWith('claude-sonnet-4-6')) {
    Object.assign(capabilities, { adaptive: true, supportsEffort: true, supportsMax: true });
  } else if (model.startsWith('claude-opus-4-5')) {
    capabilities.supportsEffort = true;
  }
  return capabilities;
}

function normalizeClaudeEffort(effort: EffortValue | '', capabilities: ClaudeCapabilities): EffortValue | '' {
  if (effort === Effort.Minimal) return Effort.Low;
  if (effort === Effort.XHigh) {
    if (capabilities.supportsXHigh) return effort;
    return capabilities.supportsMax ? Effort.Max : Effort.High;
  }
  if (effort === Effort.Max && !capabilities.supportsMax) return Effort.High;
  return effort;
}

function effortPercentage(effort: EffortValue | '', adapterBudgetPercentage: number): number {
  switch (effort) {
    case Effort.Minimal: return 5;
    case Effort.Low: return 20;
    case Effort.Medium: return 50;
    case Effort.High: return 80;
    case Effort.XHigh:
    case Effort.Max: return 95;
    default: {
      const percentage = Math.round(adapterBudgetPercentage * 100);
      if (percentage <= 0) return 80;
      if (percentage >= 100) return 99;
      return percentage;
    }
  }
}

function displayThinking(type: string, includeThoughts: boolean | undefined): ClaudeThinking {
  const thinking: ClaudeThinking = { type };
  if (includeThoughts !== undefined) thinking.display = includeThoughts ? 'summarized' : 'omitted';
  return thinking;
}

function intentHasStrength(intent: ReasoningIntent): boolean {
  return intent.mode !== ReasoningMode.Unset || intent.effort !== '' || intent.budgetTokens !== undefined;
}

