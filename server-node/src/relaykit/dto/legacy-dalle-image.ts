/**
 * `relaykit/dto/legacy_dalle_image.go` — the retired DALL·E 2 / 3 request rules.
 *
 * OpenAI removed both models from its API on 2026-05-12, so these are kept for
 * existing configurations and compatible upstreams only: they are the validation
 * a client sees today, and the price ratio that still decides what an old channel
 * is charged. `legacyDallePriceRatio` feeds `ImageRequest.getTokenCountMeta`,
 * which is why its size and quality multipliers are pinned here rather than in a
 * pricing table.
 */

import type { ImageRequest } from './openai-image';

/** `NormalizeLegacyDalleImageRequest`; other models, including aliases, are unchanged. */
export function normalizeLegacyDalleImageRequest(request: ImageRequest): void {
  switch (request.model) {
    case 'dall-e-2':
    case 'dall-e':
      if (request.size !== '' && !['256x256', '512x512', '1024x1024'].includes(request.size)) {
        throw new Error('size must be one of 256x256, 512x512, or 1024x1024 for dall-e-2 or dall-e');
      }
      if (request.size === '') request.size = '1024x1024';
      break;
    case 'dall-e-3':
      if (request.size !== '' && !['1024x1024', '1024x1792', '1792x1024'].includes(request.size)) {
        throw new Error('size must be one of 1024x1024, 1024x1792 or 1792x1024 for dall-e-3');
      }
      if (request.quality === '') request.quality = 'standard';
      if (request.size === '') request.size = '1024x1024';
      break;
  }
}

/** `legacyDallePriceRatio`: the multiplier a dall-e request is priced at. */
export function legacyDallePriceRatio(request: ImageRequest): number {
  if (!request.model.startsWith('dall-e')) return 1;
  let sizeRatio = 1.0;
  switch (request.size) {
    case '256x256':
      sizeRatio = 0.4;
      break;
    case '512x512':
      sizeRatio = 0.45;
      break;
    case '1024x1792':
    case '1792x1024':
      sizeRatio = 2;
      break;
  }
  let qualityRatio = 1.0;
  if (request.model === 'dall-e-3' && request.quality === 'hd') {
    qualityRatio = request.size === '1024x1792' || request.size === '1792x1024' ? 1.5 : 2;
  }
  return sizeRatio * qualityRatio;
}
