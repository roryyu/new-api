/**
 * `relaykit/dto/billing_usage.go` — the provider-native usage snapshot billing
 * settles from.
 *
 * A `BillingUsage` is written into the stored consume log and read back for
 * settlement, so two of its invariants are accounting invariants rather than
 * style:
 *
 * - Presence decides settlement. `HasClaudeUsageTokens`, `HasOpenAIUsageTokens`
 *   and `HasGeminiUsageMetadataTokens` reject an all-zero payload so a structurally
 *   recognized but empty snapshot cannot take precedence over a non-zero top-level
 *   usage (Go lines 36-38).
 * - Cloning detaches everything mutable and drops the nested `billing_usage`
 *   sidecar, because a snapshot that carried itself would recurse through
 *   `CanonicalUsage` on every relay hop.
 *
 * The zero-vs-nil split Go keeps with pointers survives here as `undefined`
 * versus `0`, and the reported-zero case inside `CachedTokenDetails` stays a
 * pointer (`number | null | undefined`) since billing must bill an explicit zero
 * as zero while leaving an unreported modality alone.
 */

import { ClaudeUsage, type ClaudeCacheCreationUsage, type ClaudeServerToolUse } from './claude';
import type { GeminiPromptTokensDetails, GeminiUsageMetadata } from './gemini';
import {
  cacheCreationTokensTotal,
  cacheWrite12hTokens,
  cloneInputTokenDetails,
  hasCachedTokens,
  hasCacheWriteTokens,
  type CacheWriteTokenDetails,
  type CachedTokenDetails,
  type InputTokenDetails,
  type OutputTokenDetails,
  type Usage,
} from './openai-response';
import { marshalDto, registerDtoFields, withZeroValue, type DtoField } from './marshal';
import { marshalUsage, mergeInputTokenDetails, normalizeGeminiModality } from './usage-merge';

/** `BillingUsageSource*`. */
export const BillingUsageSourceClaudeMessages = 'claude_messages';
export const BillingUsageSourceGeminiChat = 'gemini_chat';
export const BillingUsageSourceOAIChat = 'oai_chat';
export const BillingUsageSourceOAIResponses = 'oai_responses';

/** `BillingUsageSemantic*`. */
export const BillingUsageSemanticAnthropic = 'anthropic';
export const BillingUsageSemanticGemini = 'gemini';
export const BillingUsageSemanticOpenAI = 'openai';

/** `dto.BillingUsage`. */
export interface BillingUsage {
  source?: string;
  semantic?: string;
  estimated?: boolean;
  openaiUsage?: Usage | null;
  claudeUsage?: ClaudeUsage | null;
  geminiUsageMetadata?: GeminiUsageMetadata | null;
}

const BILLING_USAGE_FIELDS: readonly DtoField[] = [
  { key: 'source', field: 'source', omit: 'zero' },
  { key: 'semantic', field: 'semantic', omit: 'zero' },
  { key: 'estimated', field: 'estimated', omit: 'zero' },
  { key: 'openai_usage', field: 'openaiUsage', omit: 'ptr' },
  { key: 'claude_usage', field: 'claudeUsage', omit: 'ptr' },
  { key: 'gemini_usage_metadata', field: 'geminiUsageMetadata', omit: 'ptr' },
];

/** `dto.Usage` — the shared accounting shape billing settles against. */
const USAGE_FIELDS: readonly DtoField[] = [
  { key: 'prompt_tokens', field: 'promptTokens', omit: 'value' },
  { key: 'completion_tokens', field: 'completionTokens', omit: 'value' },
  { key: 'total_tokens', field: 'totalTokens', omit: 'value' },
  { key: 'prompt_cache_hit_tokens', field: 'promptCacheHitTokens', omit: 'zero' },
  { key: 'usage_semantic', field: 'usageSemantic', omit: 'zero' },
  { key: 'usage_source', field: 'usageSource', omit: 'zero' },
  { key: 'billing_usage', field: 'billingUsage', omit: 'ptr' },
  { key: 'prompt_tokens_details', field: 'promptTokensDetails', omit: 'value' },
  { key: 'completion_tokens_details', field: 'completionTokenDetails', omit: 'value' },
  { key: 'input_tokens', field: 'inputTokens', omit: 'value' },
  { key: 'output_tokens', field: 'outputTokens', omit: 'value' },
  { key: 'input_tokens_details', field: 'inputTokensDetails', omit: 'required' },
  { key: 'output_tokens_details', field: 'outputTokensDetails', omit: 'ptr' },
  { key: 'claude_cache_creation_5_m_tokens', field: 'claudeCacheCreation5mTokens', omit: 'value' },
  { key: 'claude_cache_creation_1_h_tokens', field: 'claudeCacheCreation1hTokens', omit: 'value' },
  { key: 'cost', field: 'cost', omit: 'ptr' },
];

const INPUT_TOKEN_DETAILS_FIELDS: readonly DtoField[] = [
  { key: 'cached_tokens', field: 'cachedTokens', omit: 'value' },
  { key: 'cached_tokens_details', field: 'cachedTokensDetails', omit: 'ptr' },
  { key: 'cached_creation_tokens', field: 'cachedCreationTokens', omit: 'zero' },
  { key: 'cache_write_tokens', field: 'cacheWriteTokens', omit: 'zero' },
  { key: 'cache_write_tokens_details', field: 'cacheWriteTokensDetails', omit: 'ptr' },
  { key: 'text_tokens', field: 'textTokens', omit: 'value' },
  { key: 'audio_tokens', field: 'audioTokens', omit: 'value' },
  { key: 'image_tokens', field: 'imageTokens', omit: 'value' },
  { key: 'cache_creation_input_tokens', field: 'cacheCreationInputTokens', omit: 'zero' },
];

const CACHED_TOKEN_DETAILS_FIELDS: readonly DtoField[] = [
  { key: 'text_tokens', field: 'textTokens', omit: 'ptr' },
  { key: 'image_tokens', field: 'imageTokens', omit: 'ptr' },
  { key: 'audio_tokens', field: 'audioTokens', omit: 'ptr' },
];

const CACHE_WRITE_TOKEN_DETAILS_FIELDS: readonly DtoField[] = [
  { key: 'ttl_30m_tokens', field: 'ttl30mTokens', omit: 'value' },
  { key: 'ttl_12h_tokens', field: 'ttl12hTokens', omit: 'value' },
];

const OUTPUT_TOKEN_DETAILS_FIELDS: readonly DtoField[] = [
  { key: 'text_tokens', field: 'textTokens', omit: 'value' },
  { key: 'audio_tokens', field: 'audioTokens', omit: 'value' },
  { key: 'image_tokens', field: 'imageTokens', omit: 'value' },
  { key: 'reasoning_tokens', field: 'reasoningTokens', omit: 'value' },
];

/** `dto.GeminiUsageMetadata` — the counts and detail lists all carry no `omitempty`. */
const GEMINI_PROMPT_TOKENS_DETAILS_FIELDS: readonly DtoField[] = [
  { key: 'modality', field: 'modality', omit: 'value' },
  { key: 'tokenCount', field: 'tokenCount', omit: 'value' },
];

const GEMINI_USAGE_METADATA_FIELDS: readonly DtoField[] = [
  { key: 'promptTokenCount', field: 'promptTokenCount', omit: 'value' },
  { key: 'toolUsePromptTokenCount', field: 'toolUsePromptTokenCount', omit: 'value' },
  { key: 'candidatesTokenCount', field: 'candidatesTokenCount', omit: 'value' },
  { key: 'totalTokenCount', field: 'totalTokenCount', omit: 'value' },
  { key: 'thoughtsTokenCount', field: 'thoughtsTokenCount', omit: 'value' },
  { key: 'cachedContentTokenCount', field: 'cachedContentTokenCount', omit: 'value' },
  { key: 'promptTokensDetails', field: 'promptTokensDetails', omit: 'list', dto: GEMINI_PROMPT_TOKENS_DETAILS_FIELDS },
  { key: 'toolUsePromptTokensDetails', field: 'toolUsePromptTokensDetails', omit: 'list', dto: GEMINI_PROMPT_TOKENS_DETAILS_FIELDS },
  { key: 'candidatesTokensDetails', field: 'candidatesTokensDetails', omit: 'list', dto: GEMINI_PROMPT_TOKENS_DETAILS_FIELDS },
  { key: 'billing_usage', field: 'billingUsage', omit: 'ptr' },
];

/**
 * The wire shape of every struct reachable from a `BillingUsage`, except
 * `ClaudeUsage` and its sub-objects, whose tables live with that DTO. These
 * snapshots are marshalled into the stored consume log and re-read for
 * settlement, so a missing key there is a lost token count here.
 */
const DTO_FIELDS_BY_NAME: ReadonlyMap<string, readonly DtoField[]> = new Map([
  ['BillingUsage', BILLING_USAGE_FIELDS],
  ['Usage', USAGE_FIELDS],
  ['InputTokenDetails', INPUT_TOKEN_DETAILS_FIELDS],
  ['OutputTokenDetails', OUTPUT_TOKEN_DETAILS_FIELDS],
  ['CachedTokenDetails', CACHED_TOKEN_DETAILS_FIELDS],
  ['CacheWriteTokenDetails', CACHE_WRITE_TOKEN_DETAILS_FIELDS],
  ['GeminiUsageMetadata', GEMINI_USAGE_METADATA_FIELDS],
  ['GeminiPromptTokensDetails', GEMINI_PROMPT_TOKENS_DETAILS_FIELDS],
]);

/**
 * Go's encoder walks each nested struct through its own tags, while
 * `marshalDto` only knows the table of the value it was handed. Registering the
 * whole tree once makes a snapshot serialise to the same keys however deep the
 * field is, which is what the stored consume log is read back against.
 */
for (const [name, table] of DTO_FIELDS_BY_NAME) registerDtoFields({ name }, table);

/**
 * `MarshalJSON` for a snapshot. A `*BillingUsage` that is nil marshals to `null`,
 * which is how Go stores "no billing usage" in a log row.
 */
export function marshalBillingUsage(usage: BillingUsage | null | undefined): Record<string, unknown> | null {
  if (usage === null || usage === undefined) return null;
  const result = marshalDto(BILLING_USAGE_FIELDS, usage as Record<string, unknown>);
  if (!isNil(usage.openaiUsage)) result.openai_usage = marshalUsage(usage.openaiUsage);
  if (!isNil(usage.claudeUsage)) result.claude_usage = usage.claudeUsage.toWireObject();
  if (!isNil(usage.geminiUsageMetadata)) {
    const metadata = marshalDto(
      GEMINI_USAGE_METADATA_FIELDS,
      withZeroValue(usage.geminiUsageMetadata as unknown as Record<string, unknown>),
    );
    if (!isNil(usage.geminiUsageMetadata.billingUsage)) {
      metadata.billing_usage = marshalBillingUsage(usage.geminiUsageMetadata.billingUsage);
    }
    result.gemini_usage_metadata = metadata;
  }
  return result;
}

/** `NewClaudeMessagesBillingUsage`. */
export function newClaudeMessagesBillingUsage(usage: ClaudeUsage | null | undefined): BillingUsage | null {
  if (!hasClaudeUsageTokens(usage)) return null;
  return {
    source: BillingUsageSourceClaudeMessages,
    semantic: BillingUsageSemanticAnthropic,
    claudeUsage: cloneClaudeUsage(usage),
  };
}

/**
 * `HasClaudeUsageTokens` (billing_usage.go:39-56) — mirrors the OpenAI and Gemini
 * predicates: an all-zero ClaudeUsage must not become a BillingUsage, or it would
 * take precedence during settlement and zero out a non-zero top-level usage.
 */
export function hasClaudeUsageTokens(usage: ClaudeUsage | null | undefined): boolean {
  if (isNil(usage)) return false;
  if (
    usage.inputTokens !== 0 ||
    usage.outputTokens !== 0 ||
    usage.cacheCreationInputTokens !== 0 ||
    usage.cacheReadInputTokens !== 0 ||
    usage.claudeCacheCreation5mTokens !== 0 ||
    usage.claudeCacheCreation1hTokens !== 0
  ) {
    return true;
  }
  if (!isNil(usage.cacheCreation)) {
    // Go reads the sub-object's own counts, not the flat legacy fields.
    if ((usage.cacheCreation.ephemeral5mInputTokens ?? 0) !== 0) return true;
    if ((usage.cacheCreation.ephemeral1hInputTokens ?? 0) !== 0) return true;
  }
  return false;
}

/** `NewOpenAIChatBillingUsage`. */
export function newOpenAIChatBillingUsage(usage: Usage | null | undefined): BillingUsage | null {
  return newOpenAIBillingUsage(BillingUsageSourceOAIChat, usage);
}

/** `NewOpenAIResponsesBillingUsage`. */
export function newOpenAIResponsesBillingUsage(usage: Usage | null | undefined): BillingUsage | null {
  return newOpenAIBillingUsage(BillingUsageSourceOAIResponses, usage);
}

function newOpenAIBillingUsage(source: string, usage: Usage | null | undefined): BillingUsage | null {
  if (!hasOpenAIUsageTokens(usage)) return null;
  return {
    source,
    semantic: BillingUsageSemanticOpenAI,
    openaiUsage: cloneOpenAIUsage(usage),
  };
}

/** `HasOpenAIUsageTokens` (billing_usage.go:77-118). */
export function hasOpenAIUsageTokens(usage: Usage | null | undefined): boolean {
  if (isNil(usage)) return false;
  if (
    usage.promptTokens !== 0 ||
    usage.completionTokens !== 0 ||
    usage.totalTokens !== 0 ||
    usage.inputTokens !== 0 ||
    usage.outputTokens !== 0 ||
    usage.promptCacheHitTokens !== 0 ||
    usage.claudeCacheCreation5mTokens !== 0 ||
    usage.claudeCacheCreation1hTokens !== 0
  ) {
    return true;
  }
  const prompt = usage.promptTokensDetails;
  if (
    hasCachedTokens(prompt.cachedTokensDetails) ||
    hasCacheWriteTokens(prompt.cacheWriteTokensDetails) ||
    prompt.cachedTokens !== 0 ||
    prompt.cachedCreationTokens !== 0 ||
    prompt.cacheWriteTokens !== 0 ||
    prompt.textTokens !== 0 ||
    prompt.imageTokens !== 0 ||
    prompt.audioTokens !== 0
  ) {
    return true;
  }
  const completion = usage.completionTokenDetails;
  if (
    completion.reasoningTokens !== 0 ||
    completion.textTokens !== 0 ||
    completion.imageTokens !== 0 ||
    completion.audioTokens !== 0
  ) {
    return true;
  }
  if (isNil(usage.inputTokensDetails)) return false;
  const input = usage.inputTokensDetails;
  return (
    hasCachedTokens(input.cachedTokensDetails) ||
    hasCacheWriteTokens(input.cacheWriteTokensDetails) ||
    input.cachedTokens !== 0 ||
    input.cachedCreationTokens !== 0 ||
    input.cacheWriteTokens !== 0 ||
    input.textTokens !== 0 ||
    input.imageTokens !== 0 ||
    input.audioTokens !== 0
  );
}

/** `NewGeminiChatBillingUsage`. */
export function newGeminiChatBillingUsage(metadata: GeminiUsageMetadata | null | undefined): BillingUsage | null {
  return newGeminiChatBillingUsageWithEstimated(metadata, false);
}

/** `NewEstimatedGeminiChatBillingUsage` (billing_usage.go:124-160). */
export function newEstimatedGeminiChatBillingUsage(usage: Usage | null | undefined): BillingUsage | null {
  if (isNil(usage)) return null;
  const reasoningTokens = usage.completionTokenDetails?.reasoningTokens ?? 0;
  const candidateTokens = Math.max((usage.completionTokens ?? 0) - reasoningTokens, 0);
  let totalTokens = usage.totalTokens ?? 0;
  if (totalTokens === 0) totalTokens = (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
  const metadata: GeminiUsageMetadata = {
    promptTokenCount: usage.promptTokens ?? 0,
    toolUsePromptTokenCount: 0,
    candidatesTokenCount: candidateTokens,
    totalTokenCount: totalTokens,
    thoughtsTokenCount: reasoningTokens,
    cachedContentTokenCount: usage.promptTokensDetails?.cachedTokens ?? 0,
    promptTokensDetails: [],
    toolUsePromptTokensDetails: [],
    candidatesTokensDetails: [],
  };
  const prompt = usage.promptTokensDetails;
  appendNonZeroDetail(metadata.promptTokensDetails, 'TEXT', prompt?.textTokens ?? 0);
  appendNonZeroDetail(metadata.promptTokensDetails, 'IMAGE', prompt?.imageTokens ?? 0);
  appendNonZeroDetail(metadata.promptTokensDetails, 'AUDIO', prompt?.audioTokens ?? 0);
  const completion = usage.completionTokenDetails;
  appendNonZeroDetail(metadata.candidatesTokensDetails, 'TEXT', completion?.textTokens ?? 0);
  appendNonZeroDetail(metadata.candidatesTokensDetails, 'IMAGE', completion?.imageTokens ?? 0);
  appendNonZeroDetail(metadata.candidatesTokensDetails, 'AUDIO', completion?.audioTokens ?? 0);
  return newGeminiChatBillingUsageWithEstimated(metadata, true);
}

/** Go appends a modality line only when its count is non-zero. */
function appendNonZeroDetail(target: GeminiPromptTokensDetails[], modality: string, tokenCount: number): void {
  if (tokenCount !== 0) target.push({ modality, tokenCount });
}

/**
 * `CloneBillingUsageWithEstimatedCompletion` (billing_usage.go:165-208) — keep the
 * upstream billing dialect and fill only a missing completion count, rather than
 * rebuilding the payload from a converted, potentially lossy Usage value.
 */
export function cloneBillingUsageWithEstimatedCompletion(
  usage: BillingUsage | null | undefined,
  completionTokens: number,
): BillingUsage | null {
  const clone = cloneBillingUsage(usage);
  if (clone === null || completionTokens <= 0) return clone;

  let updated = false;
  const openAIUsage = clone.openaiUsage;
  const claudeUsage = clone.claudeUsage;
  const metadata = clone.geminiUsageMetadata;
  if (!isNil(openAIUsage)) {
    if (openAIUsage.completionTokens === 0 && openAIUsage.outputTokens === 0) {
      openAIUsage.completionTokens = completionTokens;
      openAIUsage.outputTokens = completionTokens;
      let inputTokens = openAIUsage.promptTokens;
      if (inputTokens === 0) inputTokens = openAIUsage.inputTokens;
      const totalTokens = inputTokens + completionTokens;
      if (openAIUsage.totalTokens < totalTokens) openAIUsage.totalTokens = totalTokens;
      updated = true;
    }
  } else if (!isNil(claudeUsage)) {
    if (claudeUsage.outputTokens === 0) {
      claudeUsage.outputTokens = completionTokens;
      updated = true;
    }
  } else if (!isNil(metadata)) {
    if (metadata.candidatesTokenCount === 0) {
      metadata.candidatesTokenCount = Math.max(completionTokens - metadata.thoughtsTokenCount, 0);
      const totalTokens =
        metadata.promptTokenCount +
        metadata.toolUsePromptTokenCount +
        metadata.candidatesTokenCount +
        metadata.thoughtsTokenCount;
      if (metadata.totalTokenCount < totalTokens) metadata.totalTokenCount = totalTokens;
      updated = true;
    }
  }
  if (updated) clone.estimated = true;
  return clone;
}

function newGeminiChatBillingUsageWithEstimated(
  metadata: GeminiUsageMetadata | null | undefined,
  estimated: boolean,
): BillingUsage | null {
  if (!hasGeminiUsageMetadataTokens(metadata)) return null;
  return {
    source: BillingUsageSourceGeminiChat,
    semantic: BillingUsageSemanticGemini,
    estimated,
    geminiUsageMetadata: cloneGeminiUsageMetadata(metadata),
  };
}

/** `HasGeminiUsageMetadataTokens` (billing_usage.go:425-453). */
export function hasGeminiUsageMetadataTokens(metadata: GeminiUsageMetadata | null | undefined): boolean {
  if (isNil(metadata)) return false;
  if (
    metadata.promptTokenCount !== 0 ||
    metadata.toolUsePromptTokenCount !== 0 ||
    metadata.candidatesTokenCount !== 0 ||
    metadata.totalTokenCount !== 0 ||
    metadata.thoughtsTokenCount !== 0 ||
    metadata.cachedContentTokenCount !== 0
  ) {
    return true;
  }
  for (const details of [
    metadata.promptTokensDetails,
    metadata.toolUsePromptTokensDetails,
    metadata.candidatesTokensDetails,
  ]) {
    for (const detail of details ?? []) {
      if (detail.tokenCount !== 0) return true;
    }
  }
  return false;
}

/** `CloneBillingUsage` — a deep copy of the snapshot without any nested sidecar. */
export function cloneBillingUsage(usage: BillingUsage | null | undefined): BillingUsage | null {
  if (isNil(usage)) return null;
  const clone: BillingUsage = { ...usage };
  // Go assigns nil to these three pointer fields; an explicit JSON null stays
  // null so that a re-marshal still omits it rather than dropping the key.
  clone.openaiUsage = cloneOpenAIUsage(usage.openaiUsage);
  clone.claudeUsage = cloneClaudeUsage(usage.claudeUsage);
  clone.geminiUsageMetadata = cloneGeminiUsageMetadata(usage.geminiUsageMetadata);
  return clone;
}

/**
 * `BillingUsage.CanonicalUsage` (billing_usage.go:240-267) — decode the original
 * provider usage carried across relay hops into the shared accounting shape. The
 * snapshot stays the source of truth and is cloned onto the returned value for
 * further relays. A structurally recognized but all-zero payload is rejected so
 * settlement can still fall back to a non-zero top-level usage.
 */
export function canonicalUsage(usage: BillingUsage | null | undefined): [Usage, boolean] {
  if (isNil(usage)) return [emptyUsage(), false];
  const source = (usage.source ?? '').trim();
  const semantic = (usage.semantic ?? '').trim();

  if (
    hasOpenAIUsageTokens(usage.openaiUsage) &&
    (equalsFold(source, BillingUsageSourceOAIChat) ||
      equalsFold(source, BillingUsageSourceOAIResponses) ||
      equalsFold(semantic, BillingUsageSemanticOpenAI))
  ) {
    return [canonicalOpenAIUsage(usage), true];
  }
  if (
    hasClaudeUsageTokens(usage.claudeUsage) &&
    (equalsFold(source, BillingUsageSourceClaudeMessages) || equalsFold(semantic, BillingUsageSemanticAnthropic))
  ) {
    return [canonicalClaudeUsage(usage), true];
  }
  if (
    hasGeminiUsageMetadataTokens(usage.geminiUsageMetadata) &&
    (equalsFold(source, BillingUsageSourceGeminiChat) || equalsFold(semantic, BillingUsageSemanticGemini))
  ) {
    return [canonicalGeminiUsage(usage), true];
  }
  return [emptyUsage(), false];
}

function equalsFold(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** `BillingUsage.canonicalOpenAIUsage` (billing_usage.go:269-300). */
function canonicalOpenAIUsage(usage: BillingUsage): Usage {
  const canonical = cloneOpenAIUsage(usage.openaiUsage)!;
  if (!isNil(canonical.inputTokensDetails)) {
    // InputTokensDetails fills fields that PromptTokensDetails omitted;
    // existing PromptTokensDetails values stay canonical on overlap.
    canonical.promptTokensDetails = mergeInputTokenDetails(
      { ...canonical.inputTokensDetails },
      canonical.promptTokensDetails,
    );
  }
  if (canonical.promptTokensDetails.cachedTokens === 0 && canonical.promptCacheHitTokens > 0) {
    canonical.promptTokensDetails.cachedTokens = canonical.promptCacheHitTokens;
  }
  if (canonical.promptTokens === 0 && canonical.inputTokens > 0) canonical.promptTokens = canonical.inputTokens;
  if (canonical.completionTokens === 0 && canonical.outputTokens > 0) {
    canonical.completionTokens = canonical.outputTokens;
  }
  if (canonical.inputTokens === 0 && canonical.promptTokens > 0) canonical.inputTokens = canonical.promptTokens;
  if (canonical.outputTokens === 0 && canonical.completionTokens > 0) {
    canonical.outputTokens = canonical.completionTokens;
  }
  if (canonical.totalTokens === 0) canonical.totalTokens = canonical.promptTokens + canonical.completionTokens;
  canonical.usageSemantic = BillingUsageSemanticOpenAI;
  canonical.usageSource = usage.source ?? '';
  canonical.billingUsage = cloneBillingUsage(usage);
  return canonical;
}

/** `BillingUsage.canonicalClaudeUsage` (billing_usage.go:302-331). */
function canonicalClaudeUsage(usage: BillingUsage): Usage {
  const claudeUsage = usage.claudeUsage!;
  // Flat legacy fields are a fallback only when this snapshot never carried a
  // CacheCreation sub-object. Presence (non-nil), not zero vs non-zero, is the
  // discriminator — a later sub-object that zeros 1h must win.
  let cacheCreation5m: number;
  let cacheCreation1h: number;
  if (!isNil(claudeUsage.cacheCreation)) {
    cacheCreation5m = claudeUsage.getCacheCreation5mTokens();
    cacheCreation1h = claudeUsage.getCacheCreation1hTokens();
  } else {
    cacheCreation5m = claudeUsage.claudeCacheCreation5mTokens;
    cacheCreation1h = claudeUsage.claudeCacheCreation1hTokens;
  }

  const canonical = emptyUsage();
  canonical.promptTokens = claudeUsage.inputTokens;
  canonical.completionTokens = claudeUsage.outputTokens;
  canonical.totalTokens = claudeUsage.inputTokens + claudeUsage.outputTokens;
  canonical.inputTokens =
    claudeUsage.inputTokens + claudeUsage.cacheReadInputTokens + claudeUsage.cacheCreationInputTokens;
  canonical.outputTokens = claudeUsage.outputTokens;
  canonical.usageSemantic = BillingUsageSemanticAnthropic;
  canonical.usageSource = BillingUsageSourceClaudeMessages;
  canonical.billingUsage = cloneBillingUsage(usage);
  canonical.claudeCacheCreation5mTokens = cacheCreation5m;
  canonical.claudeCacheCreation1hTokens = cacheCreation1h;
  canonical.promptTokensDetails.cachedTokens = claudeUsage.cacheReadInputTokens;
  canonical.promptTokensDetails.cachedCreationTokens = claudeUsage.cacheCreationInputTokens;
  return canonical;
}

/** `BillingUsage.canonicalGeminiUsage` (billing_usage.go:333-373). */
function canonicalGeminiUsage(usage: BillingUsage): Usage {
  const metadata = usage.geminiUsageMetadata!;
  const promptTokens = metadata.promptTokenCount + metadata.toolUsePromptTokenCount;
  const canonical = emptyUsage();
  canonical.promptTokens = promptTokens;
  canonical.completionTokens = metadata.candidatesTokenCount + metadata.thoughtsTokenCount;
  canonical.totalTokens = metadata.totalTokenCount;
  canonical.usageSemantic = BillingUsageSemanticGemini;
  canonical.usageSource = BillingUsageSourceGeminiChat;
  canonical.billingUsage = cloneBillingUsage(usage);
  canonical.completionTokenDetails.reasoningTokens = metadata.thoughtsTokenCount;
  canonical.promptTokensDetails.cachedTokens = metadata.cachedContentTokenCount;

  for (const detail of metadata.promptTokensDetails ?? []) {
    addGeminiInputTokenDetail(canonical.promptTokensDetails, detail);
  }
  for (const detail of metadata.toolUsePromptTokensDetails ?? []) {
    addGeminiInputTokenDetail(canonical.promptTokensDetails, detail);
  }
  for (const detail of metadata.candidatesTokensDetails ?? []) {
    switch (normalizeGeminiModality(detail.modality)) {
      case 'IMAGE':
        canonical.completionTokenDetails.imageTokens += detail.tokenCount;
        break;
      case 'AUDIO':
        canonical.completionTokenDetails.audioTokens += detail.tokenCount;
        break;
      case 'TEXT':
        canonical.completionTokenDetails.textTokens += detail.tokenCount;
        break;
    }
  }

  if (canonical.totalTokens === 0) {
    canonical.totalTokens = canonical.promptTokens + canonical.completionTokens;
  } else if (canonical.completionTokens <= 0) {
    canonical.completionTokens = Math.max(canonical.totalTokens - canonical.promptTokens, 0);
  }
  if (
    canonical.promptTokens > 0 &&
    canonical.promptTokensDetails.textTokens === 0 &&
    canonical.promptTokensDetails.audioTokens === 0
  ) {
    canonical.promptTokensDetails.textTokens = canonical.promptTokens;
  }
  return canonical;
}

function addGeminiInputTokenDetail(details: InputTokenDetails, detail: GeminiPromptTokensDetails): void {
  switch (normalizeGeminiModality(detail.modality)) {
    case 'AUDIO':
      details.audioTokens += detail.tokenCount;
      break;
    case 'IMAGE':
      details.imageTokens += detail.tokenCount;
      break;
    case 'TEXT':
      details.textTokens += detail.tokenCount;
      break;
  }
}

/** `cloneOpenAIUsage` — the sidecar is dropped so a snapshot cannot recurse. */
export function cloneOpenAIUsage(usage: Usage | null | undefined): Usage | null {
  if (isNil(usage)) return null;
  const clone: Usage = { ...usage };
  delete clone.billingUsage;
  // Go's struct assignment copies the value-type details structs whole, and the
  // encoder writes each nested struct it holds with every non-omitempty field,
  // so a re-read of this snapshot sees those keys even when nothing set them.
  clone.promptTokensDetails = withZeroValue(
    cloneInputTokenDetails(usage.promptTokensDetails ?? emptyInputTokenDetails()),
  );
  if (!isNil(usage.inputTokensDetails)) {
    clone.inputTokensDetails = withZeroValue(cloneInputTokenDetails(usage.inputTokensDetails));
  }
  return clone;
}

/** `cloneClaudeUsage` (billing_usage.go:400-415). */
export function cloneClaudeUsage(usage: ClaudeUsage | null | undefined): ClaudeUsage | null {
  if (isNil(usage)) return null;
  const clone = new ClaudeUsage();
  Object.assign(clone, usage);
  clone.billingUsage = undefined;
  if (!isNil(usage.cacheCreation)) clone.cacheCreation = { ...usage.cacheCreation };
  if (!isNil(usage.serverToolUse)) clone.serverToolUse = { ...usage.serverToolUse };
  return clone;
}

/**
 * `cloneGeminiUsageMetadata` (billing_usage.go:417-423) — Go shares nothing with
 * the original, so a nil detail slice becomes the empty slice exactly as the
 * `append([]T{}, ...)` idiom does, and the sidecar is dropped.
 */
export function cloneGeminiUsageMetadata(metadata: GeminiUsageMetadata | null | undefined): GeminiUsageMetadata | null {
  if (isNil(metadata)) return null;
  return {
    ...metadata,
    promptTokensDetails: [...(metadata.promptTokensDetails ?? [])],
    toolUsePromptTokensDetails: [...(metadata.toolUsePromptTokensDetails ?? [])],
    candidatesTokensDetails: [...(metadata.candidatesTokensDetails ?? [])],
    billingUsage: undefined,
  };
}

/** `dto.Usage` as Go leaves it after decoding a body into `&Usage{}` or building
 * one for settlement: the two embedded detail structs are values, so they always
 * exist, while the pointer fields stay absent until something sets them. */
export function emptyUsage(): Usage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    promptCacheHitTokens: 0,
    usageSemantic: '',
    usageSource: '',
    promptTokensDetails: emptyInputTokenDetails(),
    completionTokenDetails: emptyOutputTokenDetails(),
    inputTokens: 0,
    outputTokens: 0,
    claudeCacheCreation5mTokens: 0,
    claudeCacheCreation1hTokens: 0,
  };
}

/** `dto.InputTokenDetails{}`, tagged so an untouched field still serialises. */
export function emptyInputTokenDetails(): InputTokenDetails {
  return withZeroValue({
    cachedTokens: 0,
    cachedCreationTokens: 0,
    cacheWriteTokens: 0,
    textTokens: 0,
    audioTokens: 0,
    imageTokens: 0,
    cacheCreationInputTokens: 0,
  });
}

/** `dto.OutputTokenDetails{}`, tagged for the same reason. */
export function emptyOutputTokenDetails(): OutputTokenDetails {
  return withZeroValue({ textTokens: 0, audioTokens: 0, imageTokens: 0, reasoningTokens: 0 });
}

/** `dto.CachedTokenDetails{}` — every modality unreported. */
export function emptyCachedTokenDetails(): CachedTokenDetails {
  return withZeroValue({});
}

/** `dto.CacheWriteTokenDetails{}`. */
export function emptyCacheWriteTokenDetails(): CacheWriteTokenDetails {
  return withZeroValue({ ttl30mTokens: 0, ttl12hTokens: 0 });
}

/** `normalizeGeminiModality` (usage_merge.go:265-267), owned by `usage-merge.ts`. */
export { normalizeGeminiModality };

export { cacheCreationTokensTotal, cacheWrite12hTokens };

/** Go's nil pointer: a field the provider or an earlier hop never carried. */
function isNil<T>(value: T | null | undefined): value is null | undefined {
  return value === null || value === undefined;
}
