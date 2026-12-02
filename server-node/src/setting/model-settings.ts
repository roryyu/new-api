import type { Prisma } from '../../generated/sqlite';
import { unmarshal } from '../common/json';
import {
  defaultRelayModelSettings,
  shouldPreserveThinkingSuffix,
  shouldPreserveEffortTail,
  type RelayModelSettings,
} from '../model/relay-model';
import {
  Effort,
  ReasoningMode,
  parseDeepSeekV4ThinkingSuffix,
  parseExplicitModelModifiers,
  parseLegacyModelSuffix,
  parseModelModifiers,
  type ReasoningIntent,
} from '../relaykit/relayconvert/reasoning';

export async function loadRelayModelSettings(executor: Prisma.TransactionClient): Promise<RelayModelSettings> {
  const settings = defaultRelayModelSettings();
  const option = await executor.option.findUnique({ where: { key: 'global' } });
  if (option === null) return settings;

  let value: unknown;
  try {
    value = unmarshal(option.value);
  } catch {
    return settings;
  }
  if (!isRecord(value)) return settings;
  if (typeof value.pass_through_request_enabled === 'boolean') {
    settings.passThroughRequestEnabled = value.pass_through_request_enabled;
  }
  if (Array.isArray(value.thinking_model_blacklist) && value.thinking_model_blacklist.every((entry) => typeof entry === 'string')) {
    settings.thinkingModelBlacklist = value.thinking_model_blacklist;
  }
  if (Array.isArray(value.effort_tail_model_ids) && value.effort_tail_model_ids.every((entry) => typeof entry === 'string')) {
    settings.effortTailModelIds = value.effort_tail_model_ids;
  }
  return settings;
}

export function billingModelNameCandidates(
  origin: string,
  settings: RelayModelSettings,
  claudeThinkingAdapterEnabled: boolean,
  geminiThinkingAdapterEnabled: boolean,
): string[] {
  if (shouldPreserveThinkingSuffix(origin, settings)) return [origin];
  const candidates: string[] = [];
  const spec = parseModelModifiers(origin);
  if (spec.modifiers.length === 0) candidates.push(origin);
  candidates.push(...canonicalBillingModelNames(origin, settings, claudeThinkingAdapterEnabled, geminiThinkingAdapterEnabled));
  const base = billingBaseModelName(origin, settings, claudeThinkingAdapterEnabled, geminiThinkingAdapterEnabled);
  if (!shouldPreserveThinkingSuffix(base, settings)) {
    const deepSeek = parseDeepSeekV4ThinkingSuffix(base);
    if (deepSeek.found) candidates.push(deepSeek.base);
  }
  candidates.push(base);
  return [...new Set(candidates.filter((name) => name !== ''))];
}

function billingBaseModelName(
  origin: string,
  settings: RelayModelSettings,
  claudeThinkingAdapterEnabled: boolean,
  geminiThinkingAdapterEnabled: boolean,
): string {
  if (shouldPreserveThinkingSuffix(origin, settings)) return origin;
  const base = parseModelModifiers(origin).base;
  if (shouldPreserveThinkingSuffix(base, settings)) return base;
  try {
    return parseLegacyModelSuffix(
      base,
      claudeThinkingAdapterEnabled,
      geminiThinkingAdapterEnabled,
      (name) => shouldPreserveEffortTail(name, settings),
    ).base;
  } catch {
    return base;
  }
}

function canonicalBillingModelNames(
  origin: string,
  settings: RelayModelSettings,
  claudeThinkingAdapterEnabled: boolean,
  geminiThinkingAdapterEnabled: boolean,
): string[] {
  if (shouldPreserveThinkingSuffix(origin, settings)) return [];
  let base = parseModelModifiers(origin).base;
  let intent: ReasoningIntent | undefined;
  let hasThinking = false;
  try {
    const parsed = parseExplicitModelModifiers(origin);
    base = parsed.base;
    intent = parsed.intent;
    hasThinking = parsed.hasThinking;
  } catch {
    return [];
  }
  if (!shouldPreserveThinkingSuffix(base, settings)) {
    try {
      const legacy = parseLegacyModelSuffix(
        base,
        claudeThinkingAdapterEnabled,
        geminiThinkingAdapterEnabled,
        (name) => shouldPreserveEffortTail(name, settings),
      );
      base = legacy.base;
      if (legacy.found && !hasThinking) {
        intent = legacy.intent;
        hasThinking = true;
      }
    } catch {
      return [];
    }
  }
  if (!hasThinking || intent === undefined) return [];
  const disabled = intent.mode === ReasoningMode.Disabled || intent.effort === Effort.None || intent.budgetTokens === 0;
  if (disabled) return [`${base}@thinking:off`];
  if (intent.effort !== '') return [`${base}@effort:${intent.effort}@thinking:on`, `${base}@thinking:on`];
  return [`${base}@thinking:on`];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
