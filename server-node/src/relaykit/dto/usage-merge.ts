/**
 * Overlaying usage snapshots from a stream.
 *
 * Every frame of a cumulative stream repeats what it already reported, so the
 * merge rules are accounting rules rather than tidiness:
 *
 * - A later non-zero count overwrites; a later zero never erases an earlier
 * positive count (`MergeUsageNonZero`, the original implementation lines 8-96). The exceptions are the
 *   pairs that describe one fact: Claude's `cache_creation` sub-object and its
 *   flat TTL fields overwrite whole, including explicit zeros, so a correction
 *   cannot leave a stale high-watermark, and Gemini replaces
 *   `thoughtsTokenCount` only together with a reported `candidatesTokenCount`.
 * - Per-modality lists are keyed by the uppercased, trimmed modality: a modality
 *   the incoming frame reports replaces all its earlier entries, one it omits
 *   keeps them, and duplicates inside one snapshot stay duplicated because
 *   settlement sums them.
 * - `CachedTokenDetails` is the one place a zero is information: those optional
 *   counters explicitly report zero, so only modalities present in the incoming
 *   frame are merged, which is why their port type is `number | null | undefined`
 *   while every other count here is a plain `number`.
 * - Merging is total: it clones both sides, so no snapshot shares mutable state
 *   with the merged result, and a nested `billing_usage` sidecar never recurses
 *   into itself.
 */

import { ClaudeUsage, type ClaudeCacheCreationUsage } from './claude';
import type { GeminiPromptTokensDetails, GeminiUsageMetadata } from './gemini';
import {
  cloneInputTokenDetails,
  type CachedTokenDetails,
  type CacheWriteTokenDetails,
  type InputTokenDetails,
  type OutputTokenDetails,
  type Usage,
} from './openai-response';
import {
  cloneBillingUsage,
  cloneClaudeUsage,
  cloneGeminiUsageMetadata,
  emptyInputTokenDetails,
  emptyOutputTokenDetails,
  emptyUsage,
  marshalBillingUsage,
  type BillingUsage,
} from './billing-usage';

/**
 * `normalizeGeminiModality` — owned here because the
 * merge key and the settlement bucket must be computed the same way;
 * `billing-usage.ts` re-exports it for the canonical-usage builders.
 */
export function normalizeGeminiModality(modality: string): string {
  return modality.trim().toUpperCase();
}


/**
 * `mergeInputTokenDetails`. The original implementation mutates `current` in
 * place; this returns the merged value and lets each caller assign it, which
 * keeps the three call sites' different aliasing (in-place overlay, detached
 * copy, `{...}` fill) out of the merge itself.
 */
export function mergeInputTokenDetails(
  current: InputTokenDetails,
  incoming: InputTokenDetails,
): InputTokenDetails {
  const merged: InputTokenDetails = { ...current };
  if (incoming.cachedTokensDetails != null) {
    // Unlike legacy scalar counters, these optional fields explicitly report
    // zero. Merge only present modalities and detach the resulting snapshot.
    const details = incoming.cachedTokensDetails;
    const cachedDetails: CachedTokenDetails =
      current.cachedTokensDetails != null ? { ...current.cachedTokensDetails } : {};
    if (details.textTokens !== undefined && details.textTokens !== null) {
      cachedDetails.textTokens = details.textTokens;
    }
    if (details.imageTokens !== undefined && details.imageTokens !== null) {
      cachedDetails.imageTokens = details.imageTokens;
    }
    if (details.audioTokens !== undefined && details.audioTokens !== null) {
      cachedDetails.audioTokens = details.audioTokens;
    }
    merged.cachedTokensDetails = cachedDetails;
  }
  if (incoming.cachedTokens > 0) merged.cachedTokens = incoming.cachedTokens;
  if (incoming.cachedCreationTokens > 0) merged.cachedCreationTokens = incoming.cachedCreationTokens;
  if (incoming.cacheWriteTokens > 0) merged.cacheWriteTokens = incoming.cacheWriteTokens;
  if (incoming.cacheCreationInputTokens > 0) merged.cacheCreationInputTokens = incoming.cacheCreationInputTokens;
  if (incoming.cacheWriteTokensDetails != null) {
    // A detached copy; like the scalar counts, a later zero keeps the earlier value.
    const parts: CacheWriteTokenDetails = {
      ttl30mTokens: current.cacheWriteTokensDetails?.ttl30mTokens ?? 0,
      ttl12hTokens: current.cacheWriteTokensDetails?.ttl12hTokens ?? 0,
    };
    if (incoming.cacheWriteTokensDetails.ttl30mTokens > 0) parts.ttl30mTokens = incoming.cacheWriteTokensDetails.ttl30mTokens;
    if (incoming.cacheWriteTokensDetails.ttl12hTokens > 0) parts.ttl12hTokens = incoming.cacheWriteTokensDetails.ttl12hTokens;
    merged.cacheWriteTokensDetails = parts;
  }
  if (incoming.textTokens > 0) merged.textTokens = incoming.textTokens;
  if (incoming.audioTokens > 0) merged.audioTokens = incoming.audioTokens;
  if (incoming.imageTokens > 0) merged.imageTokens = incoming.imageTokens;
  return merged;
}

/**
 * `MergeUsageNonZero`. The original implementation writes into `current`; the
 * returned object is that same reference when both sides exist, so callers keep
 * the aliasing they rely on.
 */
export function mergeUsageNonZero(current: Usage | null | undefined, incoming: Usage | null | undefined): Usage {
  if (current == null) current = emptyUsage();
  if (incoming == null) return current;

  if (incoming.promptTokens > 0) current.promptTokens = incoming.promptTokens;
  if (incoming.completionTokens > 0) current.completionTokens = incoming.completionTokens;
  if (incoming.totalTokens > 0) current.totalTokens = incoming.totalTokens;
  if (incoming.promptCacheHitTokens > 0) current.promptCacheHitTokens = incoming.promptCacheHitTokens;
  if (incoming.inputTokens > 0) current.inputTokens = incoming.inputTokens;
  if (incoming.outputTokens > 0) current.outputTokens = incoming.outputTokens;
  if (incoming.claudeCacheCreation5mTokens > 0) current.claudeCacheCreation5mTokens = incoming.claudeCacheCreation5mTokens;
  if (incoming.claudeCacheCreation1hTokens > 0) current.claudeCacheCreation1hTokens = incoming.claudeCacheCreation1hTokens;

  current.promptTokensDetails = mergeInputTokenDetails(current.promptTokensDetails, incoming.promptTokensDetails);
  if (incoming.inputTokensDetails != null) {
    const details = incoming.inputTokensDetails;
    if (
      details.cachedTokens > 0 ||
      details.cachedCreationTokens > 0 ||
      details.cacheWriteTokens > 0 ||
      details.cacheCreationInputTokens > 0 ||
      details.textTokens > 0 ||
      details.audioTokens > 0 ||
      details.imageTokens > 0 ||
      details.cachedTokensDetails != null ||
      details.cacheWriteTokensDetails != null
    ) {
      if (current.inputTokensDetails == null) current.inputTokensDetails = emptyInputTokenDetails();
      current.inputTokensDetails = mergeInputTokenDetails(current.inputTokensDetails, details);
    }
  }

  if (incoming.completionTokenDetails.textTokens > 0) {
    current.completionTokenDetails.textTokens = incoming.completionTokenDetails.textTokens;
  }
  if (incoming.completionTokenDetails.audioTokens > 0) {
    current.completionTokenDetails.audioTokens = incoming.completionTokenDetails.audioTokens;
  }
  if (incoming.completionTokenDetails.imageTokens > 0) {
    current.completionTokenDetails.imageTokens = incoming.completionTokenDetails.imageTokens;
  }
  if (incoming.completionTokenDetails.reasoningTokens > 0) {
    current.completionTokenDetails.reasoningTokens = incoming.completionTokenDetails.reasoningTokens;
  }

  if (incoming.usageSemantic !== '') current.usageSemantic = incoming.usageSemantic;
  if (incoming.usageSource !== '') current.usageSource = incoming.usageSource;
  if (incoming.billingUsage != null) {
    current.billingUsage = mergeBillingUsageNonZero(current.billingUsage, incoming.billingUsage);
  }
  if (isPresentNonZero(incoming.cost)) current.cost = incoming.cost;
  const chatTotal = current.promptTokens + current.completionTokens;
  if (chatTotal > current.totalTokens) current.totalTokens = chatTotal;
  const responsesTotal = current.inputTokens + current.outputTokens;
  if (responsesTotal > current.totalTokens) current.totalTokens = responsesTotal;

  return current;
}

/**
 * `MergeBillingUsageNonZero`. A snapshot from another
 * billing dialect stays authoritative and replaces the payload; `estimated`
 * carries the history of local synthesis on either side.
 */
export function mergeBillingUsageNonZero(
  current: BillingUsage | null | undefined,
  incoming: BillingUsage | null | undefined,
): BillingUsage | null {
  if (incoming == null) return cloneBillingUsage(current);
  if (current == null || !sameBillingUsageDialect(current, incoming)) {
    const replaced = cloneBillingUsage(incoming);
    if (current != null && replaced != null) {
      replaced.estimated = Boolean(current.estimated) || Boolean(incoming.estimated);
    }
    return replaced;
  }

  const merged = cloneBillingUsage(current)!;
  if (incoming.source !== undefined && incoming.source !== '') merged.source = incoming.source;
  if (incoming.semantic !== undefined && incoming.semantic !== '') merged.semantic = incoming.semantic;
  merged.estimated = Boolean(current.estimated) || Boolean(incoming.estimated);

  if (current.openaiUsage != null && incoming.openaiUsage != null) {
    // Both sides are cloned so neither the merge nor its input aliases a detail
    // struct of the original snapshots.
    merged.openaiUsage = mergeUsageNonZero(
      cloneOpenAIUsageForMerge(current.openaiUsage),
      cloneOpenAIUsageForMerge(incoming.openaiUsage),
    );
  } else if (current.claudeUsage != null && incoming.claudeUsage != null) {
    merged.claudeUsage = mergeClaudeUsageNonZero(current.claudeUsage, incoming.claudeUsage);
  } else if (current.geminiUsageMetadata != null && incoming.geminiUsageMetadata != null) {
    merged.geminiUsageMetadata = mergeGeminiUsageMetadataNonZero(current.geminiUsageMetadata, incoming.geminiUsageMetadata);
  }

  return merged;
}

/**
 * `cloneOpenAIUsage` without dropping the sidecar: the original implementation copies the struct by value
 * there, and the sidecar has to survive to be merged below.
 */
function cloneOpenAIUsageForMerge(usage: Usage): Usage {
  const clone: Usage = { ...usage };
  clone.promptTokensDetails = cloneInputTokenDetails(usage.promptTokensDetails);
  if (usage.inputTokensDetails != null) {
    clone.inputTokensDetails = cloneInputTokenDetails(usage.inputTokensDetails);
  }
  if (usage.completionTokenDetails != null) {
    clone.completionTokenDetails = { ...usage.completionTokenDetails };
  }
  return clone;
}

/** `sameBillingUsageDialect`. */
function sameBillingUsageDialect(current: BillingUsage, incoming: BillingUsage): boolean {
  // The original implementation's zero value for these `omitempty` strings; an absent one is a wildcard.
  const currentSource = current.source ?? '';
  const incomingSource = incoming.source ?? '';
  const currentSemantic = current.semantic ?? '';
  const incomingSemantic = incoming.semantic ?? '';
  if (currentSource !== '' && incomingSource !== '' && !equalsFold(currentSource, incomingSource)) return false;
  if (currentSemantic !== '' && incomingSemantic !== '' && !equalsFold(currentSemantic, incomingSemantic)) return false;
  return Boolean(
    (current.openaiUsage != null && incoming.openaiUsage != null) ||
      (current.claudeUsage != null && incoming.claudeUsage != null) ||
      (current.geminiUsageMetadata != null && incoming.geminiUsageMetadata != null),
  );
}

function equalsFold(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** `MergeClaudeUsageNonZero`. */
export function mergeClaudeUsageNonZero(
  current: ClaudeUsage | null | undefined,
  incoming: ClaudeUsage | null | undefined,
): ClaudeUsage {
  const merged = cloneClaudeUsage(current) ?? new ClaudeUsage();
  if (incoming == null) {
    if (current != null) merged.billingUsage = cloneBillingUsage(current.billingUsage) ?? undefined;
    return merged;
  }
  if (incoming.inputTokens > 0) merged.inputTokens = incoming.inputTokens;
  if (incoming.cacheCreationInputTokens > 0) merged.cacheCreationInputTokens = incoming.cacheCreationInputTokens;
  if (incoming.cacheReadInputTokens > 0) merged.cacheReadInputTokens = incoming.cacheReadInputTokens;
  if (incoming.outputTokens > 0) merged.outputTokens = incoming.outputTokens;
  if (incoming.claudeCacheCreation5mTokens > 0) merged.claudeCacheCreation5mTokens = incoming.claudeCacheCreation5mTokens;
  if (incoming.claudeCacheCreation1hTokens > 0) merged.claudeCacheCreation1hTokens = incoming.claudeCacheCreation1hTokens;
  if (incoming.cacheCreation != null) {
    const cacheCreation: ClaudeCacheCreationUsage = { ...incoming.cacheCreation };
    merged.cacheCreation = cacheCreation;
    // Flat legacy fields are the same information as the sub-object. Sync them
    // as a whole overwrite, including explicit zeros, so a later correction
    // cannot leave a stale high-watermark behind.
    merged.claudeCacheCreation5mTokens = cacheCreation.ephemeral5mInputTokens ?? 0;
    merged.claudeCacheCreation1hTokens = cacheCreation.ephemeral1hInputTokens ?? 0;
  }
  if (incoming.serverToolUse != null) {
    if (merged.serverToolUse == null) merged.serverToolUse = {};
    const target = merged.serverToolUse;
    const source = incoming.serverToolUse;
    if ((source.webSearchRequests ?? 0) > 0) target.webSearchRequests = source.webSearchRequests;
    if ((source.webFetchRequests ?? 0) > 0) target.webFetchRequests = source.webFetchRequests;
    if ((source.codeExecutionRequests ?? 0) > 0) target.codeExecutionRequests = source.codeExecutionRequests;
    if ((source.toolSearchRequests ?? 0) > 0) target.toolSearchRequests = source.toolSearchRequests;
  }
  // cloneClaudeUsage strips BillingUsage so a nested Claude snapshot cannot
  // recurse. Restore the client-visible sidecar here: incoming wins when
  // present (authoritative/upstream), otherwise keep current's.
  if (incoming.billingUsage != null) {
    merged.billingUsage = cloneBillingUsage(incoming.billingUsage) ?? undefined;
  } else if (current != null) {
    merged.billingUsage = cloneBillingUsage(current.billingUsage) ?? undefined;
  }
  return merged;
}

/**
 * `MergeGeminiUsageMetadataNonZero` — overlay Gemini's
 * cumulative usage snapshots without dropping fields a later chunk omitted.
 */
export function mergeGeminiUsageMetadataNonZero(
  current: GeminiUsageMetadata | null | undefined,
  incoming: GeminiUsageMetadata | null | undefined,
): GeminiUsageMetadata | null {
  if (current == null && incoming == null) return null;
  if (current == null) {
    const metadata = cloneGeminiUsageMetadata(incoming)!;
    metadata.billingUsage = cloneBillingUsage(incoming!.billingUsage) ?? undefined;
    return metadata;
  }

  const merged = cloneGeminiUsageMetadata(current)!;
  merged.billingUsage = cloneBillingUsage(current.billingUsage) ?? undefined;
  if (incoming == null) return merged;
  if (incoming.promptTokenCount > 0) merged.promptTokenCount = incoming.promptTokenCount;
  if (incoming.toolUsePromptTokenCount > 0) merged.toolUsePromptTokenCount = incoming.toolUsePromptTokenCount;
  if (incoming.candidatesTokenCount > 0) {
    merged.candidatesTokenCount = incoming.candidatesTokenCount;
    merged.thoughtsTokenCount = incoming.thoughtsTokenCount;
  } else if (incoming.thoughtsTokenCount > 0) {
    merged.thoughtsTokenCount = incoming.thoughtsTokenCount;
  }
  if (incoming.totalTokenCount > 0) merged.totalTokenCount = incoming.totalTokenCount;
  if (incoming.cachedContentTokenCount > 0) merged.cachedContentTokenCount = incoming.cachedContentTokenCount;
  merged.promptTokensDetails = mergeGeminiTokenDetails(merged.promptTokensDetails, incoming.promptTokensDetails);
  merged.toolUsePromptTokensDetails = mergeGeminiTokenDetails(
    merged.toolUsePromptTokensDetails,
    incoming.toolUsePromptTokensDetails,
  );
  merged.candidatesTokensDetails = mergeGeminiTokenDetails(merged.candidatesTokensDetails, incoming.candidatesTokensDetails);
  if (incoming.billingUsage != null) {
    merged.billingUsage = mergeBillingUsageNonZero(merged.billingUsage, incoming.billingUsage) ?? undefined;
  }
  const total =
    merged.promptTokenCount + merged.toolUsePromptTokenCount + merged.candidatesTokenCount + merged.thoughtsTokenCount;
  if (total > merged.totalTokenCount) merged.totalTokenCount = total;
  return merged;
}

/**
 * `mergeGeminiTokenDetails` — every frame is a
 * cumulative snapshot, so a modality the incoming frame reports replaces all
 * earlier entries for it and a modality it omits keeps its earlier value.
 * Duplicate entries inside one snapshot are kept as-is; settlement sums them.
 */
export function mergeGeminiTokenDetails(
  current: GeminiPromptTokensDetails[],
  incoming: GeminiPromptTokensDetails[],
): GeminiPromptTokensDetails[] {
  const reported = new Set<string>();
  for (const detail of incoming) {
    if (detail.tokenCount > 0) reported.add(normalizeGeminiModality(detail.modality));
  }
  const merged: GeminiPromptTokensDetails[] = [];
  for (const detail of current) {
    if (!reported.has(normalizeGeminiModality(detail.modality))) merged.push(detail);
  }
  for (const detail of incoming) {
    if (detail.tokenCount > 0) merged.push(detail);
  }
  return merged;
}

/**
 * The original implementation's `reflect.ValueOf(incoming.Cost).IsZero` for the `any` field: nil and
 * the zero value of whatever the provider sent (0, 0.0, false, "", empty map or
 * slice) both mean "no cost to carry".
 */
function isPresentNonZero(cost: unknown): boolean {
  if (cost === undefined || cost === null) return false;
  if (typeof cost === 'object') {
    return Array.isArray(cost) ? cost.length > 0 : Object.keys(cost).length > 0;
  }
  return cost !== 0 && cost !== '';
}

/** `dto.GeminiUsageMetadata` as the original implementation leaves it after decoding `{}`. */
function emptyGeminiUsageMetadata(): GeminiUsageMetadata {
  return {
    promptTokenCount: 0,
    toolUsePromptTokenCount: 0,
    candidatesTokenCount: 0,
    totalTokenCount: 0,
    thoughtsTokenCount: 0,
    cachedContentTokenCount: 0,
    promptTokensDetails: [],
    toolUsePromptTokensDetails: [],
    candidatesTokensDetails: [],
  };
}

/**
 * A merge input decoded from a body that never mentioned the field. The original implementation's decoder
 * leaves the embedded detail structs as value types (always present) and the
 * pointer fields nil, so an absent list is the nil slice rather than `[]`. Only
 * the keys each struct declares are read: an undeclared member such as OpenAI's
 * undocumented `prompt_tokens_details.cache_creation` reaches neither the typed
 * fields nor the re-encode.
 */
export function usageFromJson(value: unknown): Usage {
  const usage = emptyUsage();
  if (!isRecord(value)) return usage;
  usage.promptTokens = readInt(value.prompt_tokens);
  usage.completionTokens = readInt(value.completion_tokens);
  usage.totalTokens = readInt(value.total_tokens);
  usage.promptCacheHitTokens = readInt(value.prompt_cache_hit_tokens);
  usage.inputTokens = readInt(value.input_tokens);
  usage.outputTokens = readInt(value.output_tokens);
  usage.claudeCacheCreation5mTokens = readInt(value.claude_cache_creation_5_m_tokens);
  usage.claudeCacheCreation1hTokens = readInt(value.claude_cache_creation_1_h_tokens);
  if (typeof value.usage_semantic === 'string') usage.usageSemantic = value.usage_semantic;
  if (typeof value.usage_source === 'string') usage.usageSource = value.usage_source;
  usage.promptTokensDetails = inputTokenDetailsFrom(value.prompt_tokens_details);
  usage.completionTokenDetails = outputTokenDetailsFrom(value.completion_tokens_details);
  // `*InputTokenDetails`: absent stays absent, so a merge cannot invent a sidecar
  // the provider never sent.
  if (isRecord(value.input_tokens_details)) {
    usage.inputTokensDetails = inputTokenDetailsFrom(value.input_tokens_details);
  }
  if (isRecord(value.output_tokens_details)) {
    usage.outputTokensDetails = outputTokenDetailsFrom(value.output_tokens_details);
  }
  if (value.billing_usage !== undefined && isRecord(value.billing_usage)) {
    usage.billingUsage = billingUsageFrom(value.billing_usage);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'cost')) usage.cost = value.cost;
  return usage;
}

/** `MarshalJSON` of the `Usage` above — the same keys the original implementation's tags produce. */
export function marshalUsage(usage: Usage): Record<string, unknown> {
  const result: Record<string, unknown> = {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    claude_cache_creation_5_m_tokens: usage.claudeCacheCreation5mTokens,
    claude_cache_creation_1_h_tokens: usage.claudeCacheCreation1hTokens,
    prompt_tokens_details: inputTokenDetailsToWire(usage.promptTokensDetails),
    completion_tokens_details: outputTokenDetailsToWire(usage.completionTokenDetails),
  };
  if (usage.promptCacheHitTokens) result.prompt_cache_hit_tokens = usage.promptCacheHitTokens;
  if (usage.usageSemantic !== '') result.usage_semantic = usage.usageSemantic;
  if (usage.usageSource !== '') result.usage_source = usage.usageSource;
  if (usage.billingUsage != null) result.billing_usage = marshalBillingUsage(usage.billingUsage);
  // `input_tokens_details` has no omitempty: the original implementation writes null when the pointer is nil.
  result.input_tokens_details =
    usage.inputTokensDetails == null ? null : inputTokenDetailsToWire(usage.inputTokensDetails);
  if (usage.outputTokensDetails != null) {
    result.output_tokens_details = outputTokenDetailsToWire(usage.outputTokensDetails);
  }
  if (usage.cost !== undefined && usage.cost !== null) result.cost = usage.cost;
  return result;
}

/**
 * `dto.BillingUsage` decoded from a stored snapshot. The original implementation's decoder reads the three
 * scalars and the payload pointer even when the JSON is not an object: `{}` (or
 * `null`) leaves an addressable struct whose payload pointers are still nil, so
 * merging a snapshot that was never carried keeps that distinction rather than
 * producing nothing.
 */
export function billingUsageFrom(value: unknown): BillingUsage {
  const billing: BillingUsage = {};
  if (!isRecord(value)) return billing;
  if (typeof value.source === 'string') billing.source = value.source;
  if (typeof value.semantic === 'string') billing.semantic = value.semantic;
  if (typeof value.estimated === 'boolean') billing.estimated = value.estimated;
  if (isRecord(value.openai_usage)) billing.openaiUsage = usageFromJson(value.openai_usage);
  if (isRecord(value.claude_usage)) billing.claudeUsage = claudeUsageFrom(value.claude_usage);
  if (isRecord(value.gemini_usage_metadata)) {
    billing.geminiUsageMetadata = geminiUsageMetadataFrom(value.gemini_usage_metadata);
  }
  return billing;
}

/** `dto.ClaudeUsage` decoded from a stored snapshot or an upstream frame. */
export function claudeUsageFrom(value: unknown): ClaudeUsage | null {
  if (!isRecord(value)) return null;
  const usage = new ClaudeUsage();
  usage.inputTokens = readInt(value.input_tokens);
  usage.cacheCreationInputTokens = readInt(value.cache_creation_input_tokens);
  usage.cacheReadInputTokens = readInt(value.cache_read_input_tokens);
  usage.outputTokens = readInt(value.output_tokens);
  if (isRecord(value.cache_creation)) {
    usage.cacheCreation = {
      ephemeral5mInputTokens: readIntOrUndefined(value.cache_creation.ephemeral_5m_input_tokens),
      ephemeral1hInputTokens: readIntOrUndefined(value.cache_creation.ephemeral_1h_input_tokens),
    };
  }
  usage.claudeCacheCreation5mTokens = readInt(value.claude_cache_creation_5_m_tokens);
  usage.claudeCacheCreation1hTokens = readInt(value.claude_cache_creation_1_h_tokens);
  if (isRecord(value.server_tool_use)) {
    usage.serverToolUse = {
      webSearchRequests: readIntOrUndefined(value.server_tool_use.web_search_requests),
      webFetchRequests: readIntOrUndefined(value.server_tool_use.web_fetch_requests),
      codeExecutionRequests: readIntOrUndefined(value.server_tool_use.code_execution_requests),
      toolSearchRequests: readIntOrUndefined(value.server_tool_use.tool_search_requests),
    };
  }
  if (isRecord(value.billing_usage)) usage.billingUsage = billingUsageFrom(value.billing_usage);
  return usage;
}

/** `dto.GeminiUsageMetadata` decoded from an upstream frame. */
export function geminiUsageMetadataFrom(value: unknown): GeminiUsageMetadata {
  const metadata = emptyGeminiUsageMetadata();
  if (!isRecord(value)) return metadata;
  metadata.promptTokenCount = readInt(value.promptTokenCount);
  metadata.toolUsePromptTokenCount = readInt(value.toolUsePromptTokenCount);
  metadata.candidatesTokenCount = readInt(value.candidatesTokenCount);
  metadata.totalTokenCount = readInt(value.totalTokenCount);
  metadata.thoughtsTokenCount = readInt(value.thoughtsTokenCount);
  metadata.cachedContentTokenCount = readInt(value.cachedContentTokenCount);
  metadata.promptTokensDetails = geminiTokenDetailsFrom(value.promptTokensDetails);
  metadata.toolUsePromptTokensDetails = geminiTokenDetailsFrom(value.toolUsePromptTokensDetails);
  metadata.candidatesTokensDetails = geminiTokenDetailsFrom(value.candidatesTokensDetails);
  if (isRecord(value.billing_usage)) metadata.billingUsage = billingUsageFrom(value.billing_usage);
  return metadata;
}

function geminiTokenDetailsFrom(value: unknown): GeminiPromptTokensDetails[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    modality: isRecord(item) && typeof item.modality === 'string' ? item.modality : '',
    tokenCount: isRecord(item) ? readInt(item.tokenCount) : 0,
  }));
}

function inputTokenDetailsFrom(value: unknown): InputTokenDetails {
  const details = emptyInputTokenDetails();
  if (!isRecord(value)) return details;
  details.cachedTokens = readInt(value.cached_tokens);
  details.cachedCreationTokens = readInt(value.cached_creation_tokens);
  details.cacheWriteTokens = readInt(value.cache_write_tokens);
  details.cacheCreationInputTokens = readInt(value.cache_creation_input_tokens);
  details.textTokens = readInt(value.text_tokens);
  details.audioTokens = readInt(value.audio_tokens);
  details.imageTokens = readInt(value.image_tokens);
  // `*CachedTokenDetails`: each modality keeps the reported-zero distinction, so
  // only members actually present become a count (and JSON null leaves it unset).
  if (isRecord(value.cached_tokens_details)) {
    const cached = value.cached_tokens_details;
    const detailsOut: CachedTokenDetails = {};
    for (const key of ['text_tokens', 'image_tokens', 'audio_tokens'] as const) {
      const member = cached[key];
      if (member === undefined || member === null) continue;
      const field = key === 'text_tokens' ? 'textTokens' : key === 'image_tokens' ? 'imageTokens' : 'audioTokens';
      detailsOut[field] = readInt(member);
    }
    details.cachedTokensDetails = detailsOut;
  }
  if (isRecord(value.cache_write_tokens_details)) {
    details.cacheWriteTokensDetails = {
      ttl30mTokens: readInt(value.cache_write_tokens_details.ttl_30m_tokens),
      ttl12hTokens: readInt(value.cache_write_tokens_details.ttl_12h_tokens),
    };
  }
  return details;
}

function outputTokenDetailsFrom(value: unknown): OutputTokenDetails {
  const details = emptyOutputTokenDetails();
  if (!isRecord(value)) return details;
  details.textTokens = readInt(value.text_tokens);
  details.audioTokens = readInt(value.audio_tokens);
  details.imageTokens = readInt(value.image_tokens);
  details.reasoningTokens = readInt(value.reasoning_tokens);
  return details;
}

/** The original implementation zero-value struct plus its `omitempty` tags, per `INPUT_TOKEN_DETAILS_FIELDS`. */
function inputTokenDetailsToWire(details: InputTokenDetails): Record<string, unknown> {
  const result: Record<string, unknown> = {
    cached_tokens: details.cachedTokens,
    text_tokens: details.textTokens,
    audio_tokens: details.audioTokens,
    image_tokens: details.imageTokens,
  };
  if (details.cachedCreationTokens) result.cached_creation_tokens = details.cachedCreationTokens;
  if (details.cacheWriteTokens) result.cache_write_tokens = details.cacheWriteTokens;
  if (details.cacheCreationInputTokens) result.cache_creation_input_tokens = details.cacheCreationInputTokens;
  if (details.cachedTokensDetails != null) {
    const cached: Record<string, unknown> = {};
    for (const [key, value] of [
      ['text_tokens', details.cachedTokensDetails.textTokens],
      ['image_tokens', details.cachedTokensDetails.imageTokens],
      ['audio_tokens', details.cachedTokensDetails.audioTokens],
    ] as [string, number | null | undefined][]) {
      if (value !== undefined && value !== null) cached[key] = value;
    }
    result.cached_tokens_details = cached;
  }
  if (details.cacheWriteTokensDetails != null) {
    result.cache_write_tokens_details = {
      ttl_30m_tokens: details.cacheWriteTokensDetails.ttl30mTokens,
      ttl_12h_tokens: details.cacheWriteTokensDetails.ttl12hTokens,
    };
  }
  return result;
}

function outputTokenDetailsToWire(details: OutputTokenDetails): Record<string, unknown> {
  return {
    text_tokens: details.textTokens,
    audio_tokens: details.audioTokens,
    image_tokens: details.imageTokens,
    reasoning_tokens: details.reasoningTokens,
  };
}

/**
 * The original implementation's decode into `int`: a non-number leaves the field at its zero value. A
 * fractional number is truncated toward zero rather than rejected, matching what
 * the port already accepts for numeric members elsewhere in `dto` (the divergence
 * class documented in `dto/values.ts`).
 */
function readInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** The original implementation's decode into `*int`: absent or null leaves the pointer nil, so presence survives. */
function readIntOrUndefined(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return readInt(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
