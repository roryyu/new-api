const DEFAULT_THINKING_BLACKLIST = ['moonshotai/kimi-k2-thinking', 'kimi-k2-thinking'];
const DEFAULT_EFFORT_TAIL_IDS = [
  'gpt-5.1-codex-max',
  'qwen-image-edit-max',
  'qwen-max',
  'stable-diffusion-3-medium',
  'yi-medium',
];
const EFFORT_SUFFIXES = ['-max', '-xhigh', '-high', '-medium', '-low', '-minimal', '-none'];

export interface RelayModelSettings {
  passThroughRequestEnabled: boolean;
  thinkingModelBlacklist: readonly string[];
  effortTailModelIds: readonly string[];
  claudeThinkingAdapterEnabled: boolean;
  geminiThinkingAdapterEnabled: boolean;
}

export function defaultRelayModelSettings(): RelayModelSettings {
  return {
    passThroughRequestEnabled: false,
    thinkingModelBlacklist: DEFAULT_THINKING_BLACKLIST,
    effortTailModelIds: DEFAULT_EFFORT_TAIL_IDS,
    claudeThinkingAdapterEnabled: true,
    geminiThinkingAdapterEnabled: false,
  };
}

export function formatMatchingModelName(name: string): string {
  for (const prefix of ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro']) {
    if (name.startsWith(prefix) && name.includes('-thinking-')) return `${prefix}-thinking-*`;
  }
  if (name.startsWith('gpt-4-gizmo')) return 'gpt-4-gizmo-*';
  if (name.startsWith('gpt-4o-gizmo')) return 'gpt-4o-gizmo-*';
  return name;
}

export function routingMatchModelName(
  name: string,
  settings: RelayModelSettings = defaultRelayModelSettings(),
): string {
  if (shouldPreserveThinkingSuffix(name, settings)) return name;
  const base = baseModelName(name, settings);
  return formatMatchingModelName(base);
}

export function tokenModelLimitAllows(
  limits: ReadonlySet<string>,
  model: string,
  settings: RelayModelSettings = defaultRelayModelSettings(),
): boolean {
  return (
    limits.has(model) ||
    limits.has(formatMatchingModelName(model)) ||
    limits.has(routingMatchModelName(model, settings))
  );
}

export function shouldPreserveThinkingSuffix(name: string, settings: RelayModelSettings): boolean {
  const target = name.trim();
  if (target === '') return false;
  return settings.thinkingModelBlacklist.some((rawEntry) => {
    const entry = rawEntry.trim();
    if (entry === '') return false;
    if (entry.startsWith('re:')) {
      try {
        return new RegExp(entry.slice(3)).test(target);
      } catch {
        return false;
      }
    }
    return entry === target;
  });
}

export function shouldPreserveEffortTail(name: string, settings: RelayModelSettings): boolean {
  const target = name.trim();
  const bare = target.slice(target.lastIndexOf('/') + 1);
  return settings.effortTailModelIds.some((rawEntry) => {
    const entry = rawEntry.trim();
    return entry !== '' && (entry === target || entry === bare);
  });
}

export function baseModelName(name: string, settings: RelayModelSettings): string {
  const parts = name.split('@');
  let firstModifier = parts.length;
  for (let index = parts.length - 1; index > 0; index -= 1) {
    if (!isModelModifier(parts[index])) break;
    firstModifier = index;
  }
  const base = firstModifier === parts.length ? name : parts.slice(0, firstModifier).join('@');
  if (base === '' || shouldPreserveThinkingSuffix(base, settings)) return base === '' ? name : base;
  return stripLegacyAlias(base, settings);
}

function isModelModifier(segment: string): boolean {
  const colon = segment.indexOf(':');
  if (colon <= 0) return false;
  return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(segment.slice(0, colon));
}

function stripLegacyAlias(name: string, settings: RelayModelSettings): string {
  const slash = name.lastIndexOf('/');
  const prefix = slash < 0 ? '' : name.slice(0, slash + 1);
  const bare = slash < 0 ? name : name.slice(slash + 1);
  if (bare.startsWith('claude-') && settings.claudeThinkingAdapterEnabled) {
    const thinking = /-thinking-(-?\d+)$/.exec(bare);
    if (thinking !== null) return prefix + bare.slice(0, thinking.index);
    for (const suffix of ['-nothinking', '-thinking']) {
      if (bare.endsWith(suffix)) return prefix + bare.slice(0, -suffix.length);
    }
    return prefix + trimEffortSuffix(bare);
  }
  if (bare.startsWith('gemini-') && settings.geminiThinkingAdapterEnabled) {
    const thinking = /-thinking-(-?\d+)$/.exec(bare);
    if (thinking !== null) return prefix + bare.slice(0, thinking.index);
    for (const suffix of ['-nothinking', '-thinking']) {
      if (bare.endsWith(suffix)) return prefix + bare.slice(0, -suffix.length);
    }
    return prefix + trimEffortSuffix(bare);
  }
  if (!/^(gpt-[a-z0-9][a-z0-9._-]*|o[1-9][a-z0-9._-]*)$/.test(bare)) return name;
  const barePreserved = shouldPreserveEffortTail(name, settings);
  return barePreserved ? name : prefix + trimEffortSuffix(bare);
}

function trimEffortSuffix(name: string): string {
  for (const suffix of EFFORT_SUFFIXES) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  return name;
}
