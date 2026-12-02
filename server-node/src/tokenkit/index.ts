/**
 * Port of the `tokenkit/` Go module: token counting and estimation for text and
 * images, without calling an upstream API.
 *
 * Text is counted exactly with tiktoken for OpenAI GPT and o-series models and
 * estimated with per-tokenizer weights for Claude, Gemini, and other models.
 * Image costs follow each provider's published sizing rules. The weights were
 * calibrated against upstream usage on real agent traffic.
 */

export { Family, claudeUsesOpus47Tokenizer, modelFamily, modelVersion } from './family';
export { estimate, estimateFamily } from './estimate';
export { imageNeedsSize, imageTokens } from './image';
export type { Image } from './image';
export { count } from './tokenizer';
