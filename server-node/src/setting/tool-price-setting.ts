import type { Prisma } from '../../generated/sqlite';
import { unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';

/** `operation_setting.ToolPriceOptionKey`. */
export const TOOL_PRICE_OPTION_KEY = 'tool_price_setting.prices';

/** `seedHardcodedToolPrices`, in the vendor's list currency per 1K calls. */
const HARDCODED_TOOL_PRICES: ReadonlyMap<string, number> = new Map([
  ['web_search', 10],
  ['web_search_preview', 10],
  ['file_search', 2.5],
  ['google_search', 14],
  ['image_generation', 150],
  ['web_search_preview:gpt-4o*', 25],
  ['web_search_preview:gpt-4.1*', 25],
  ['web_search_preview:gpt-4o-mini*', 25],
  ['web_search_preview:gpt-4.1-mini*', 25],
  ['google_search:gemini-2.5*', 0],
  ['google_search:gemini-2.0*', 0],
  ['google_search:gemini-1.5*', 0],
  ['google_search_grounded_prompt:gemini-2.5*', 35],
  ['google_search_grounded_prompt:gemini-2.0*', 35],
  ['google_search_grounded_prompt:gemini-1.5*', 35],
  ['search_std', 10],
  ['search_pro', 30],
  ['search_pro_sogou', 50],
  ['search_pro_quark', 50],
  ['search_strategy_turbo', 3],
  ['search_strategy_max', 4],
  ['search_strategy_agent', 4],
  ['search_strategy_agent_max', 4],
  ['bing_web_search', 14],
  ['web_search:grok*', 5],
  ['x_search_posts', 5],
  ['x_search_profiles', 10],
  ['deepseek_search', 0.75],
  ['deepseek_fetch', 0.75],
]);

const BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...HARDCODED_TOOL_PRICES.keys()].map((key) => {
    const colon = key.indexOf(':');
    return colon < 0 ? key : key.slice(0, colon);
  }),
);

interface PrefixPrice {
  prefix: string;
  price: number;
}

interface ToolPriceIndex {
  defaults: ReadonlyMap<string, number>;
  prefixes: ReadonlyMap<string, readonly PrefixPrice[]>;
}

function isValidToolPrice(price: unknown): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price >= 0;
}

function buildToolPriceIndex(prices: ReadonlyMap<string, number>): ToolPriceIndex {
  const merged = new Map(HARDCODED_TOOL_PRICES);
  for (const [key, price] of prices) {
    if (isValidToolPrice(price)) merged.set(key, price);
  }

  const defaults = new Map<string, number>();
  const prefixes = new Map<string, PrefixPrice[]>();
  for (const [key, price] of merged) {
    const colon = key.indexOf(':');
    if (colon < 0) {
      defaults.set(key, price);
      continue;
    }
    const toolName = key.slice(0, colon);
    const modelPart = key.slice(colon + 1);
    const prefix = modelPart.endsWith('*') ? modelPart.slice(0, -1) : modelPart;
    const entries = prefixes.get(toolName) ?? [];
    entries.push({ prefix, price });
    prefixes.set(toolName, entries);
  }
  for (const entries of prefixes.values()) {
    entries.sort((left, right) => {
      if (left.prefix.length !== right.prefix.length) return right.prefix.length - left.prefix.length;
      return left.prefix < right.prefix ? -1 : left.prefix > right.prefix ? 1 : 0;
    });
  }
  return { defaults, prefixes };
}

function decodeToolPricesJSON(value: string, ignoreInvalidEntries: boolean): Map<string, number> {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch (error) {
    throw new Error(`Failed to parse tool prices: ${errorMessage(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool prices must be a JSON object');
  }

  const prices = new Map<string, number>();
  for (const [name, price] of Object.entries(parsed)) {
    if (isValidToolPrice(price)) {
      prices.set(name, price);
      continue;
    }
    const message = `Tool price "${name}" must be a finite non-negative number`;
    if (!ignoreInvalidEntries) throw new Error(message);
    sysError(message);
  }
  return prices;
}

/** `ValidateToolPricesJSON` rejects a complete draft containing any invalid entry. */
export function validateToolPricesJSON(value: string): void {
  decodeToolPricesJSON(value, false);
}

/** The live index matches the original implementation's process-wide tool-price setting. */
export class ToolPriceSetting {
  private index = buildToolPriceIndex(new Map<string, number>());

  /** Replace the complete operator map; malformed complete input leaves it unchanged. */
  loadFromJSONString(value: string): void {
    let prices: Map<string, number>;
    try {
      prices = decodeToolPricesJSON(value, true);
    } catch (error) {
      sysError(`failed to load tool prices, keeping current settings: ${errorMessage(error)}`);
      return;
    }
    this.index = buildToolPriceIndex(prices);
  }

  getToolPriceForModel(toolName: string, modelName: string): number {
    if (modelName !== '') {
      for (const entry of this.index.prefixes.get(toolName) ?? []) {
        if (modelName.startsWith(entry.prefix)) return entry.price;
      }
    }
    return this.index.defaults.get(toolName) ?? 0;
  }
}

export const toolPriceSetting = new ToolPriceSetting();

/** `LoadToolPricesFromJSONString`, including per-entry tolerance for legacy data. */
export function loadToolPricesFromJSONString(value: string): void {
  toolPriceSetting.loadFromJSONString(value);
}

export function getToolPriceSetting(): ToolPriceSetting {
  return toolPriceSetting;
}

/** `GetToolPriceForModel`: longest model prefix, then the exact tool default, then zero. */
export function getToolPriceForModel(toolName: string, modelName: string): number {
  return toolPriceSetting.getToolPriceForModel(toolName, modelName);
}

export function getToolPrice(toolName: string): number {
  return getToolPriceForModel(toolName, '');
}

/** Built-in status comes only from the compile-time seed, never operator prices. */
export function isBuiltInToolPriceKey(name: string): boolean {
  return BUILT_IN_TOOL_NAMES.has(name);
}

/** Load the main database's option row into the live index. */
export async function loadToolPriceSettings(executor: Prisma.TransactionClient): Promise<ToolPriceSetting> {
  const option = await executor.option.findUnique({ where: { key: TOOL_PRICE_OPTION_KEY } });
  loadToolPricesFromJSONString(option?.value ?? '{}');
  return toolPriceSetting;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
