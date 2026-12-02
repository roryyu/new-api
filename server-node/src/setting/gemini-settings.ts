import type { Prisma } from '../../generated/sqlite';
import { unmarshal } from '../common/json';

const VALID_SAFETY_THRESHOLDS = new Set([
  'OFF',
  'BLOCK_NONE',
  'BLOCK_ONLY_HIGH',
  'BLOCK_MEDIUM_AND_ABOVE',
  'BLOCK_LOW_AND_ABOVE',
  'HARM_BLOCK_THRESHOLD_UNSPECIFIED',
]);

export interface GeminiSettings {
  safetySettings: Record<string, string>;
  versionSettings: Record<string, string>;
  thinkingAdapterEnabled: boolean;
  thinkingAdapterBudgetTokensPercentage: number;
  functionCallThoughtSignatureEnabled: boolean;
  removeFunctionResponseIdEnabled: boolean;
}

export async function loadGeminiSettings(executor: Prisma.TransactionClient): Promise<GeminiSettings> {
  const settings: GeminiSettings = {
    safetySettings: { default: 'OFF' },
    versionSettings: { default: 'v1beta', 'gemini-1.0-pro': 'v1' },
    thinkingAdapterEnabled: false,
    thinkingAdapterBudgetTokensPercentage: 0.6,
    functionCallThoughtSignatureEnabled: true,
    removeFunctionResponseIdEnabled: true,
  };
  const option = await executor.option.findUnique({ where: { key: 'gemini' } });
  if (option === null) return settings;

  let value: unknown;
  try {
    value = unmarshal(option.value);
  } catch {
    return settings;
  }
  if (!isRecord(value)) return settings;
  settings.safetySettings = stringMap(value.safety_settings, settings.safetySettings, VALID_SAFETY_THRESHOLDS);
  settings.versionSettings = stringMap(value.version_settings, settings.versionSettings);
  if (typeof value.thinking_adapter_enabled === 'boolean') {
    settings.thinkingAdapterEnabled = value.thinking_adapter_enabled;
  }
  if (typeof value.thinking_adapter_budget_tokens_percentage === 'number' && Number.isFinite(value.thinking_adapter_budget_tokens_percentage)) {
    settings.thinkingAdapterBudgetTokensPercentage = value.thinking_adapter_budget_tokens_percentage;
  }
  if (typeof value.function_call_thought_signature_enabled === 'boolean') {
    settings.functionCallThoughtSignatureEnabled = value.function_call_thought_signature_enabled;
  }
  if (typeof value.remove_function_response_id_enabled === 'boolean') {
    settings.removeFunctionResponseIdEnabled = value.remove_function_response_id_enabled;
  }
  return settings;
}

export function geminiVersion(settings: GeminiSettings, model: string): string {
  return settings.versionSettings[model] ?? settings.versionSettings.default ?? '';
}

function stringMap(
  value: unknown,
  fallback: Record<string, string>,
  allowed?: ReadonlySet<string>,
): Record<string, string> {
  if (!isRecord(value)) return fallback;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string' || (allowed !== undefined && item !== '' && !allowed.has(item))) return fallback;
    result[key] = item;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
