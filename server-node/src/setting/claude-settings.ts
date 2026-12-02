import type { Prisma } from '../../generated/sqlite';
import { unmarshal } from '../common/json';

export interface ClaudeSettings {
  defaultMaxTokens: Record<string, number>;
  modelHeaders: Record<string, Record<string, string[]>>;
  thinkingAdapterEnabled: boolean;
  thinkingAdapterBudgetTokensPercentage: number;
}

export async function loadClaudeSettings(executor: Prisma.TransactionClient): Promise<ClaudeSettings> {
  const option = await executor.option.findUnique({ where: { key: 'claude' } });
  const settings: ClaudeSettings = {
    defaultMaxTokens: { default: 8192 },
    modelHeaders: {},
    thinkingAdapterEnabled: true,
    thinkingAdapterBudgetTokensPercentage: 0.8,
  };
  if (option === null) return settings;

  let value: unknown;
  try {
    value = unmarshal(option.value);
  } catch {
    return settings;
  }
  if (!isRecord(value)) return settings;
  if (typeof value.thinking_adapter_enabled === 'boolean') {
    settings.thinkingAdapterEnabled = value.thinking_adapter_enabled;
  }
  if (typeof value.thinking_adapter_budget_tokens_percentage === 'number' && Number.isFinite(value.thinking_adapter_budget_tokens_percentage)) {
    settings.thinkingAdapterBudgetTokensPercentage = value.thinking_adapter_budget_tokens_percentage;
  }
  if (isRecord(value.default_max_tokens)) {
    const defaults: Record<string, number> = {};
    for (const [model, tokens] of Object.entries(value.default_max_tokens)) {
      if (!Number.isSafeInteger(tokens) || (tokens as number) < 0) return settings;
      defaults[model] = tokens as number;
    }
    defaults.default ??= 8192;
    settings.defaultMaxTokens = defaults;
  }
  if (isRecord(value.model_headers_settings)) {
    const headers: Record<string, Record<string, string[]>> = {};
    for (const [model, entries] of Object.entries(value.model_headers_settings)) {
      if (!isRecord(entries)) continue;
      const modelHeaders: Record<string, string[]> = {};
      for (const [name, values] of Object.entries(entries)) {
        if (!Array.isArray(values) || !values.every((item) => typeof item === 'string')) continue;
        modelHeaders[name] = values;
      }
      headers[model] = modelHeaders;
    }
    settings.modelHeaders = headers;
  }
  return settings;
}

export function claudeDefaultMaxTokens(settings: ClaudeSettings, model: string): number {
  return settings.defaultMaxTokens[model] ?? settings.defaultMaxTokens.default ?? 8192;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
