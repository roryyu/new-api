import { unmarshal } from '../common/json';

export interface ModelRequestRateLimitSettings {
  enabled: boolean;
  durationMinutes: number;
  totalCount: number;
  successCount: number;
  groups: Record<string, readonly [number, number]>;
}

export function parseModelRequestRateLimitSettings(
  rows: readonly { key: string; value: string }[],
): ModelRequestRateLimitSettings {
  const options = new Map(rows.map((row) => [row.key, row.value]));
  return {
    enabled: options.get('ModelRequestRateLimitEnabled') === 'true',
    durationMinutes: integerOption(options.get('ModelRequestRateLimitDurationMinutes'), 1),
    totalCount: integerOption(options.get('ModelRequestRateLimitCount'), 0),
    successCount: integerOption(options.get('ModelRequestRateLimitSuccessCount'), 1000),
    groups: groupLimits(options.get('ModelRequestRateLimitGroup')),
  };
}

function integerOption(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[+-]?\d+$/.test(value)) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function groupLimits(value: string | undefined): Record<string, readonly [number, number]> {
  if (value === undefined || value === '') return {};
  try {
    const parsed = unmarshal(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const groups = Object.create(null) as Record<string, readonly [number, number]>;
    for (const [group, limits] of Object.entries(parsed)) {
      if (!Array.isArray(limits) || limits.length !== 2) return {};
      const [total, success] = limits;
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(success)) return {};
      if (total < 0 || success < 1) continue;
      groups[group] = [total, success];
    }
    return groups;
  } catch {
    return {};
  }
}
