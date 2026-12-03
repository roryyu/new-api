/**
 *
 * Image costs follow each provider's published sizing rules, calibrated against
 * measured upstream usage. Two numeric details are load-bearing and therefore
 * spelled out in code: the OpenAI patch multiplier is a **float32** (upstream
 * bills `1225 patches × 1.2` as 1471, not 1470), and Claude's search rounds the
 * height half-to-even.
 */

import { Family, modelFamily, modelVersion } from './family';

export interface Image {
  /** Pixel dimensions. Zero or negative means unknown: 1024×1024 is assumed. */
  width?: number;
  height?: number;
  /**
   * OpenAI detail level (`low`, `high`, `auto`, `original`) or Gemini media
   * resolution (`MEDIA_RESOLUTION_LOW`, `_MEDIUM`, `_HIGH`, `_ULTRA_HIGH`).
   * Empty means the provider default. Each family ignores the other's values.
   */
  detail?: string;
}

const UNKNOWN_IMAGE_SIDE = 1024;
/** Larger sides are scaled down first; every other provider rejects such images. */
const MAX_IMAGE_SIDE = 65535;
/** OpenAI rejects images needing more patches, so no estimate exceeds it. */
const MAX_IMAGE_PATCHES = 30000;
/** Earlier flat estimate, kept for models whose sizing rules are unknown. */
const UNKNOWN_FAMILY_IMAGE_TOKENS = 520;

/** Prompt tokens one image costs on `model`. */
export function imageTokens(model: string, img: Image): number {
  let w = img.width ?? 0;
  let h = img.height ?? 0;
  if (w <= 0 || h <= 0) {
    w = UNKNOWN_IMAGE_SIDE;
    h = UNKNOWN_IMAGE_SIDE;
  }
  if (w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) {
    [w, h] = fitWithin(w, h, MAX_IMAGE_SIDE);
  }

  switch (modelFamily(model)) {
    case Family.OpenAI:
      return openAIImageTokens(openAIImageRuleFor(model, img.detail ?? ''), w, h);
    case Family.Claude: {
      // Standard tier; each image adds 4 tokens of framing (measured).
      const [rw, rh] = claudeResizedSize(w, h, 1568, 1568);
      return ceilDiv(rw, 28) * ceilDiv(rh, 28) + 4;
    }
    case Family.Claude47: {
      // High-resolution tier; each image adds 3 tokens of framing (measured).
      const [rw, rh] = claudeResizedSize(w, h, 2576, 4784);
      return ceilDiv(rw, 28) * ceilDiv(rh, 28) + 3;
    }
    case Family.Gemini:
      if (geminiUsesMediaResolution(model)) return geminiMediaResolutionTokens(img.detail ?? '');
      return geminiTileImageTokens(w, h);
    default:
      return UNKNOWN_FAMILY_IMAGE_TOKENS;
  }
}

/**
 * Whether `imageTokens` depends on the image dimensions for this model and
 * detail. When false, callers can skip reading the image.
 */
export function imageNeedsSize(model: string, detail: string): boolean {
  switch (modelFamily(model)) {
    case Family.OpenAI: {
      const rule = openAIImageRuleFor(model, detail);
      return rule.tileTokens === 0 || !rule.lowDetail;
    }
    case Family.Claude:
    case Family.Claude47:
      return true;
    case Family.Gemini:
      return !geminiUsesMediaResolution(model);
    default:
      return false;
  }
}

/**
 * The sizing rule for one OpenAI model and detail level, from
 * https://developers.openai.com/api/docs/guides/images-vision and measured
 * upstream usage.
 */
interface OpenAIImageRule {
  // Tile-based models cost baseTokens plus tileTokens per 512px tile.
  baseTokens: number;
  tileTokens: number;
  lowDetail: boolean;
  // Patch-based models cost 32px patches times multiplier, a float32 because
  // upstream bills that way.
  multiplier: number;
  maxSide?: number; // fit within maxSide × maxSide
  shortSide?: number; // scale the shortest side down to shortSide
  budget?: number; // resizing patch budget
}

function openAIImageTokens(rule: OpenAIImageRule, w: number, h: number): number {
  if (rule.tileTokens > 0) {
    if (rule.lowDetail) return rule.baseTokens;
    let [tw, th] = fitWithin(w, h, 2048);
    [tw, th] = shrinkShortSide(tw, th, 768);
    return rule.baseTokens + rule.tileTokens * ceilDiv(tw, 512) * ceilDiv(th, 512);
  }

  let width = w;
  let height = h;
  if (rule.maxSide) [width, height] = fitWithin(width, height, rule.maxSide);
  let patches = ceilDiv(width, 32) * ceilDiv(height, 32);

  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (rule.shortSide && short > rule.shortSide) {
    // Upstream keeps the long side unrounded here: 3000x2000 fits to
    // 2048x1365, and 2048 × 768/1365 = 1152.3 needs 37 patch columns.
    patches = ceilDiv(rule.shortSide, 32) * ceilDiv(long * rule.shortSide, short * 32);
  }

  if (rule.budget && patches > rule.budget) {
    let shrink = Math.sqrt((32 * 32 * rule.budget) / (width * height));
    const scaledW = (width * shrink) / 32;
    const scaledH = (height * shrink) / 32;
    shrink *= Math.min(Math.floor(scaledW) / scaledW, Math.floor(scaledH) / scaledH);
    width = Math.max(Math.trunc(width * shrink), 1);
    height = Math.max(Math.trunc(height * shrink), 1);
    patches = ceilDiv(width, 32) * ceilDiv(height, 32);
  }

  patches = Math.min(patches, MAX_IMAGE_PATCHES);
  return Math.ceil(patches * rule.multiplier);
}

/** Float32 constant, matching the original implementation field type. */
const f32 = Math.fround;

function openAIImageRuleFor(model: string, detail: string): OpenAIImageRule {
  const name = model.toLowerCase();
  let level = detail.toLowerCase();
  if (!['low', 'high', 'original'].includes(level)) level = 'auto';
  const version = modelVersion(name, 'gpt-');
  const isGPT = version !== null;
  const major = version?.major ?? 0;
  const minor = version?.minor ?? 0;

  if (isGPT && major >= 6) {
    // gpt-6-astra: auto means original. Upstream fits high within 2048 before
    // the 2,500-patch budget; the documentation omits the 2048 limit.
    switch (level) {
      case 'low':
        return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.2), maxSide: 512 };
      case 'high':
        return {
          baseTokens: 0,
          tileTokens: 0,
          lowDetail: false,
          multiplier: f32(1.2),
          maxSide: 2048,
          budget: 2500,
        };
      default:
        return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.2) };
    }
  }
  if (isGPT && major === 5 && minor >= 5) {
    // gpt-5.5 and gpt-5.6: auto means original. Upstream bills high as fit
    // 2048 then shortest side 768, not the documented 2,500-patch budget.
    if (level === 'low') {
      return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.2), maxSide: 512 };
    }
    if (level === 'high') {
      return {
        baseTokens: 0,
        tileTokens: 0,
        lowDetail: false,
        multiplier: f32(1.2),
        maxSide: 2048,
        shortSide: 768,
      };
    }
    if (minor === 5) {
      return {
        baseTokens: 0,
        tileTokens: 0,
        lowDetail: false,
        multiplier: f32(1.2),
        maxSide: 6000,
        budget: 10000,
      };
    }
    return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.2) };
  }
  if (isGPT && major === 5 && minor === 4) {
    // gpt-5.4: auto means high.
    switch (level) {
      case 'low':
        return {
          baseTokens: 0,
          tileTokens: 0,
          lowDetail: false,
          multiplier: f32(1.2),
          maxSide: 2048,
          budget: 6144,
        };
      case 'original':
        return {
          baseTokens: 0,
          tileTokens: 0,
          lowDetail: false,
          multiplier: f32(1.2),
          maxSide: 6000,
          budget: 10000,
        };
      default:
        return {
          baseTokens: 0,
          tileTokens: 0,
          lowDetail: false,
          multiplier: f32(1.2),
          maxSide: 2048,
          budget: 2500,
        };
    }
  }
  if (isGPT && major === 5 && minor >= 2) {
    return {
      baseTokens: 0,
      tileTokens: 0,
      lowDetail: false,
      multiplier: f32(1.2),
      maxSide: 2048,
      budget: 6144,
    };
  }
  if (isGPT && major === 5 && minor === 0 && name.includes('nano')) {
    return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.5), budget: 1536 };
  }
  if (isGPT && major === 5 && minor === 0 && name.includes('mini')) {
    return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.2), budget: 1536 };
  }
  if (isGPT && major === 5) return { baseTokens: 70, tileTokens: 140, lowDetail: level === 'low', multiplier: 0 };
  if (isGPT && major === 4 && minor === 1 && name.includes('mini')) {
    return {
      baseTokens: 0,
      tileTokens: 0,
      lowDetail: false,
      multiplier: f32(1.62),
      maxSide: 2048,
      budget: 6144,
    };
  }
  if (isGPT && major === 4 && minor === 1 && name.includes('nano')) {
    return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(2.46), budget: 1536 };
  }
  if (name.includes('4o-mini')) return { baseTokens: 2833, tileTokens: 5667, lowDetail: level === 'low', multiplier: 0 };
  if (name.includes('o4-mini')) {
    return { baseTokens: 0, tileTokens: 0, lowDetail: false, multiplier: f32(1.72), budget: 1536 };
  }
  if (!isGPT && (name.includes('o1') || name.includes('o3'))) {
    return { baseTokens: 75, tileTokens: 150, lowDetail: level === 'low', multiplier: 0 };
  }
  // gpt-4o, gpt-4.1, gpt-4.5, and older vision models.
  return { baseTokens: 85, tileTokens: 170, lowDetail: level === 'low', multiplier: 0 };
}

/**
 * The size Claude scales an image to: the largest aspect-preserving size whose
 * padded sides fit `maxEdge` and whose 28px patches fit `maxTokens`. Reference
 * implementation:
 * https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
 */
function claudeResizedSize(
  width: number,
  height: number,
  maxEdge: number,
  maxTokens: number,
): [number, number] {
  if (claudeImageFits(width, height, maxEdge, maxTokens)) return [width, height];
  if (height > width) {
    const [resizedH, resizedW] = claudeResizedSize(height, width, maxEdge, maxTokens);
    return [resizedW, resizedH];
  }
  const aspectRatio = width / height;
  let lo = 1;
  let hi = width; // lo always fits; hi never fits
  while (lo + 1 < hi) {
    const mid = Math.trunc((lo + hi) / 2);
    if (claudeImageFits(mid, Math.max(roundToEven(mid / aspectRatio), 1), maxEdge, maxTokens)) lo = mid;
    else hi = mid;
  }
  return [lo, Math.max(roundToEven(lo / aspectRatio), 1)];
}

function claudeImageFits(w: number, h: number, maxEdge: number, maxTokens: number): boolean {
  return (
    ceilDiv(w, 28) * 28 <= maxEdge &&
    ceilDiv(h, 28) * 28 <= maxEdge &&
    ceilDiv(w, 28) * ceilDiv(h, 28) <= maxTokens
  );
}

/**
 * Whether a lower-cased Gemini model bills images by media resolution
 * regardless of size (Gemini 3 and later, and names without a version).
 */
function geminiUsesMediaResolution(model: string): boolean {
  const version = modelVersion(model.toLowerCase(), 'gemini-');
  if (version === null) return true;
  return version.major >= 3;
}

/**
 * The documented per-image cost for a Gemini media resolution. Measured costs
 * run 2-9% lower depending on aspect.
 */
function geminiMediaResolutionTokens(detail: string): number {
  const lowered = detail.toLowerCase();
  if (!lowered.startsWith('media_resolution_')) return 1120;
  switch (lowered.slice('media_resolution_'.length)) {
    case 'low':
      return 280;
    case 'medium':
      return 560;
    case 'ultra_high':
      return 2240;
    default:
      return 1120;
  }
}

/**
 * The Gemini 2.x rule measured on gemini-2.5-flash: images up to 384px on both
 * sides cost one 258-token tile; larger images are cut into square tiles of a
 * third less than the shortest side (256 to 768px), at most 12, plus one
 * thumbnail tile. 4K images bill below this cap.
 */
function geminiTileImageTokens(w: number, h: number): number {
  if (w <= 384 && h <= 384) return 258;
  const tile = Math.min(Math.max(Math.trunc((Math.min(w, h) * 2) / 3), 256), 768);
  const tiles = Math.min(ceilDiv(w, tile) * ceilDiv(h, tile), 12);
  return (tiles + 1) * 258;
}

/**
 * Scale an image down so neither side exceeds `limit`, rounding the shorter
 * side down. Smaller images are not enlarged.
 */
function fitWithin(w: number, h: number, limit: number): [number, number] {
  if (w <= limit && h <= limit) return [w, h];
  if (w >= h) return [limit, Math.max(Math.trunc((h * limit) / w), 1)];
  return [Math.max(Math.trunc((w * limit) / h), 1), limit];
}

/**
 * Scale an image down so its shortest side is at most `limit`, rounding the
 * other side down.
 */
function shrinkShortSide(w: number, h: number, limit: number): [number, number] {
  if (Math.min(w, h) <= limit) return [w, h];
  if (w <= h) return [limit, Math.max(Math.trunc((h * limit) / w), 1)];
  return [Math.max(Math.trunc((w * limit) / h), 1), limit];
}

/** The original implementation's `(a + b - 1) / b` on ints; operands stay well inside 2^53. */
function ceilDiv(a: number, b: number): number {
  return Math.trunc((a + b - 1) / b);
}

/** The original implementation's `math.RoundToEven`. */
function roundToEven(value: number): number {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference > 0.5) return floor + 1;
  if (difference < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}
