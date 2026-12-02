import type { Prisma } from '../../../generated/sqlite';

import { unmarshal } from '../../common/json';

export interface GroupSettings {
  ratios: Record<string, number>;
  userGroupRatios: Record<string, Record<string, number>>;
  specialUsableGroups: Record<string, Record<string, string>>;
  usableGroups: Record<string, string>;
  autoGroups: string[];
  maxTokenAutoGroups: number;
}

const DEFAULT_RATIOS: Record<string, number> = { default: 1, vip: 1, svip: 1 };
const DEFAULT_USABLE_GROUPS: Record<string, string> = { default: 'Default group', vip: 'VIP group' };

export async function loadGroupSettings(executor: Prisma.TransactionClient): Promise<GroupSettings> {
  const rows = await executor.option.findMany({
    where: {
      key: {
        in: [
          'GroupRatio',
          'GroupGroupRatio',
          'group_ratio_setting.group_ratio',
          'group_ratio_setting.group_group_ratio',
          'group_ratio_setting.group_special_usable_group',
          'UserUsableGroups',
          'AutoGroups',
          'MaxTokenAutoGroups',
        ],
      },
    },
    select: { key: true, value: true },
  });
  const options = new Map(rows.map((row) => [row.key, row.value]));
  return {
    ratios: numberMap(options.get('group_ratio_setting.group_ratio') ?? options.get('GroupRatio'), DEFAULT_RATIOS),
    userGroupRatios: nestedNumberMap(
      options.get('group_ratio_setting.group_group_ratio') ?? options.get('GroupGroupRatio'),
      { vip: { edit_this: 0.9 } },
    ),
    specialUsableGroups: nestedStringMap(options.get('group_ratio_setting.group_special_usable_group'), {}),
    usableGroups: stringMap(options.get('UserUsableGroups'), DEFAULT_USABLE_GROUPS),
    autoGroups: stringArray(options.get('AutoGroups'), ['default']),
    maxTokenAutoGroups: positiveInteger(options.get('MaxTokenAutoGroups'), 5),
  };
}

export function userUsableGroups(userGroup: string, settings: GroupSettings): Set<string> {
  const groups = new Map(Object.entries(settings.usableGroups));
  const special = settings.specialUsableGroups[userGroup] ?? {};
  for (const [name, description] of Object.entries(special)) {
    if (name.startsWith('-:')) groups.delete(name.slice(2));
    else if (name.startsWith('+:')) groups.set(name.slice(2), description);
    else groups.set(name, description);
  }
  if (userGroup !== '' && !groups.has(userGroup)) groups.set(userGroup, 'User group');
  return new Set(groups.keys());
}

export function isSelectableGroup(userGroup: string, group: string, settings: GroupSettings): boolean {
  return (
    group !== '' &&
    group !== 'auto' &&
    userUsableGroups(userGroup, settings).has(group) &&
    Object.hasOwn(settings.ratios, group)
  );
}

export function groupRatio(userGroup: string, usingGroup: string, settings: GroupSettings): number {
  const specific = settings.userGroupRatios[userGroup]?.[usingGroup];
  if (specific !== undefined) return specific;
  return settings.ratios[usingGroup] ?? 1;
}

export function filterTokenAutoGroups(
  userGroup: string,
  groups: readonly string[],
  settings: GroupSettings,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!isSelectableGroup(userGroup, group, settings) || seen.has(group)) continue;
    seen.add(group);
    result.push(group);
    if (result.length === settings.maxTokenAutoGroups) break;
  }
  return result;
}

function optionObject(value: string | undefined): Record<string, unknown> {
  if (value === undefined) return {};
  const parsed = unmarshal(value);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('relay group setting must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function numberMap(value: string | undefined, defaults: Record<string, number>): Record<string, number> {
  if (value === undefined) return { ...defaults };
  const result: Record<string, number> = {};
  for (const [name, raw] of Object.entries(optionObject(value))) {
    const number = finiteNonNegative(raw);
    if (number === null) throw new Error(`invalid group ratio for ${name}`);
    result[name] = number;
  }
  return result;
}

function nestedNumberMap(
  value: string | undefined,
  defaults: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  if (value === undefined) {
    for (const [name, ratios] of Object.entries(defaults)) result[name] = { ...ratios };
    return result;
  }
  for (const [name, raw] of Object.entries(optionObject(value))) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`invalid user group ratios for ${name}`);
    }
    const ratios: Record<string, number> = {};
    for (const [group, ratio] of Object.entries(raw as Record<string, unknown>)) {
      const number = finiteNonNegative(ratio);
      if (number === null) throw new Error(`invalid group ratio for ${name}/${group}`);
      ratios[group] = number;
    }
    result[name] = ratios;
  }
  return result;
}

function nestedStringMap(
  value: string | undefined,
  defaults: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  for (const [name, groups] of Object.entries(defaults)) result[name] = { ...groups };
  for (const [name, raw] of Object.entries(optionObject(value))) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`invalid special usable groups for ${name}`);
    }
    const groups: Record<string, string> = {};
    for (const [group, description] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof description !== 'string') throw new Error(`invalid usable group description for ${group}`);
      groups[group] = description;
    }
    result[name] = groups;
  }
  return result;
}

function stringMap(value: string | undefined, defaults: Record<string, string>): Record<string, string> {
  if (value === undefined) return { ...defaults };
  const result: Record<string, string> = {};
  for (const [name, description] of Object.entries(optionObject(value))) {
    if (typeof description !== 'string') throw new Error(`invalid usable group description for ${name}`);
    result[name] = description;
  }
  return result;
}

function stringArray(value: string | undefined, defaults: string[]): string[] {
  if (value === undefined) return [...defaults];
  const parsed = unmarshal(value);
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new Error('auto groups must be a JSON string array');
  }
  return parsed as string[];
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error('MaxTokenAutoGroups must be a positive integer');
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error('MaxTokenAutoGroups is too large');
  return number;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}
