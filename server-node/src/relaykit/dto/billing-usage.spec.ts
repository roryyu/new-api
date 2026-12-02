/**
 * Tests for `billing-usage.ts`, transcribed from `billing_usage_test.go`.
 *
 * The cases pin the two rules that decide what billing settles against: a
 * provider snapshot is only worth carrying when it holds a token count
 * (`New*` returns nil otherwise, so an all-zero payload cannot shadow a non-zero
 * top-level usage), and `CanonicalUsage` must decode it into the shared
 * accounting shape without letting a caller's later mutation reach the snapshot
 * that is still being merged or written to the log.
 */

import {
  BillingUsageSemanticAnthropic,
  BillingUsageSemanticGemini,
  BillingUsageSemanticOpenAI,
  BillingUsageSourceClaudeMessages,
  BillingUsageSourceGeminiChat,
  BillingUsageSourceOAIChat,
  BillingUsageSourceOAIResponses,
  canonicalUsage,
  cloneBillingUsage,
  emptyUsage,
  marshalBillingUsage,
  newClaudeMessagesBillingUsage,
  newEstimatedGeminiChatBillingUsage,
  newGeminiChatBillingUsage,
  newOpenAIChatBillingUsage,
  newOpenAIResponsesBillingUsage,
  type BillingUsage,
} from './billing-usage';
import { ClaudeUsage } from './claude';
import { cacheCreationTokensTotal, cacheWrite12hTokens, type InputTokenDetails, type Usage } from './openai-response';
import type { GeminiUsageMetadata } from './gemini';
import { mergeUsageNonZero, marshalUsage, usageFromJson } from './usage-merge';

/** `kitutil.Unmarshal` into the Go type: declared keys only, nested structs decoded. */
function unmarshalUsage(text: string): Usage {
  return usageFromJson(JSON.parse(text));
}

function geminiMetadata(partial: Partial<GeminiUsageMetadata>): GeminiUsageMetadata {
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
    ...partial,
  };
}

/** An `InputTokenDetails` value, as Go leaves the fields the fixture omits at zero. */
function inputDetails(partial: Partial<InputTokenDetails>): InputTokenDetails {
  return {
    cachedTokens: 0,
    cachedCreationTokens: 0,
    cacheWriteTokens: 0,
    textTokens: 0,
    audioTokens: 0,
    imageTokens: 0,
    cacheCreationInputTokens: 0,
    ...partial,
  };
}

function usageWith(partial: Partial<Usage>): Usage {
  return { ...emptyUsage(), ...partial };
}

function claudeWith(partial: Partial<ClaudeUsage>): ClaudeUsage {
  return Object.assign(new ClaudeUsage(), partial);
}

describe('NewGeminiChatBillingUsage', () => {
  // billing_usage_test.go:11-21
  it('refuses metadata that reports no token content', () => {
    expect(newGeminiChatBillingUsage(null)).toBeNull();
    expect(newGeminiChatBillingUsage(geminiMetadata({}))).toBeNull();
  });

  it('carries the metadata under the Gemini dialect when a count is present', () => {
    const billing = newGeminiChatBillingUsage(geminiMetadata({ promptTokenCount: 1 }))!;
    expect(billing.geminiUsageMetadata).toBeDefined();
    expect(billing.source).toBe(BillingUsageSourceGeminiChat);
    expect(billing.semantic).toBe(BillingUsageSemanticGemini);
    expect(billing.estimated).toBe(false);
  });
});

describe('NewClaudeMessagesBillingUsage', () => {
  // billing_usage_test.go:23-38
  it('refuses a usage with no counts, including a cache-creation object of zeros', () => {
    expect(newClaudeMessagesBillingUsage(null)).toBeNull();
    expect(newClaudeMessagesBillingUsage(new ClaudeUsage())).toBeNull();
    const cacheOnly = new ClaudeUsage();
    cacheOnly.cacheCreation = {};
    expect(newClaudeMessagesBillingUsage(cacheOnly)).toBeNull();
  });

  it('carries the usage under the Anthropic dialect when input tokens are present', () => {
    const usage = new ClaudeUsage();
    usage.inputTokens = 1;
    const billing = newClaudeMessagesBillingUsage(usage)!;
    expect(billing.claudeUsage).toBeDefined();
    expect(billing.source).toBe(BillingUsageSourceClaudeMessages);
    expect(billing.semantic).toBe(BillingUsageSemanticAnthropic);
  });

  it('accepts a count that only the cache-creation sub-object reports', () => {
    const usage = new ClaudeUsage();
    usage.cacheCreation = { ephemeral5mInputTokens: 4 };
    expect(newClaudeMessagesBillingUsage(usage)).not.toBeNull();
  });
});

describe('NewOpenAIChatBillingUsage', () => {
  // billing_usage_test.go:40-50
  it('refuses an all-zero usage', () => {
    expect(newOpenAIChatBillingUsage(null)).toBeNull();
    expect(newOpenAIChatBillingUsage(usageWith({}))).toBeNull();
  });

  it('carries the usage under the OpenAI chat dialect', () => {
    const billing = newOpenAIChatBillingUsage(usageWith({ promptTokens: 1 }))!;
    expect(billing.openaiUsage).toBeDefined();
    expect(billing.source).toBe(BillingUsageSourceOAIChat);
    expect(billing.semantic).toBe(BillingUsageSemanticOpenAI);
    expect(billing.openaiUsage!.promptTokens).toBe(1);
  });
});

describe('cached token details across usage snapshots', () => {
  // billing_usage_test.go:52-77 — an image-heavy Responses call must keep the
  // per-modality cache split through cloning, canonicalising and merging.
  const original = () =>
    unmarshalUsage(
      '{"input_tokens":1000,"input_tokens_details":{"cached_tokens":300,"image_tokens":600,' +
        '"cached_tokens_details":{"image_tokens":200,"text_tokens":100}}}',
    );

  it('detaches the snapshot from the usage it was built from', () => {
    const source = original();
    const billing = newOpenAIResponsesBillingUsage(source)!;
    expect(billing.source).toBe(BillingUsageSourceOAIResponses);
    source.inputTokensDetails!.cachedTokensDetails!.imageTokens = 99;

    const [canonical, ok] = canonicalUsage(billing);
    expect(ok).toBe(true);
    expect(canonical.promptTokensDetails.cachedTokensDetails).toBeDefined();
    expect(canonical.promptTokensDetails.cachedTokensDetails!.imageTokens).toBe(200);

    canonical.promptTokensDetails.cachedTokensDetails!.imageTokens = 42;
    expect(billing.openaiUsage!.inputTokensDetails!.cachedTokensDetails!.imageTokens).toBe(200);
  });

  it('takes a reported zero modality as a correction and keeps the other counts', () => {
    const [canonical] = canonicalUsage(newOpenAIResponsesBillingUsage(original())!);
    const incoming = unmarshalUsage('{"input_tokens_details":{"cached_tokens_details":{"image_tokens":0}}}');
    const merged = mergeUsageNonZero(canonical, incoming);

    // A pointer count reports zero, so the later frame wins over the earlier 200.
    expect(merged.inputTokensDetails!.cachedTokensDetails!.imageTokens).toBe(0);
    expect(merged.inputTokensDetails!.cachedTokensDetails!.textTokens).toBe(100);

    incoming.inputTokensDetails!.cachedTokensDetails!.imageTokens = 9;
    expect(merged.inputTokensDetails!.cachedTokensDetails!.imageTokens).toBe(0);
  });

  it('writes the reported modalities and never a null one', () => {
    const [canonical] = canonicalUsage(newOpenAIResponsesBillingUsage(original())!);
    const merged = mergeUsageNonZero(
      canonical,
      unmarshalUsage('{"input_tokens_details":{"cached_tokens_details":{"image_tokens":0}}}'),
    );
    const encoded = JSON.stringify(marshalUsage(merged));
    expect(encoded).toContain('"cached_tokens_details":{"text_tokens":100,"image_tokens":0}');
    expect(encoded).not.toContain('"audio_tokens":null');
  });
});

describe('cache write TTL details across usage snapshots', () => {
  // billing_usage_test.go:79-108
  const original = () =>
    unmarshalUsage(
      '{"input_tokens":12000,"input_tokens_details":{"cached_tokens":4000,"cache_write_tokens":7000,' +
        '"cache_write_tokens_details":{"ttl_30m_tokens":3000,"ttl_12h_tokens":4000}}}',
    );

  it('keeps the TTL split out of the snapshot it came from', () => {
    const source = original();
    const billing = newOpenAIResponsesBillingUsage(source)!;
    source.inputTokensDetails!.cacheWriteTokensDetails!.ttl12hTokens = 99;

    const [canonical, ok] = canonicalUsage(billing);
    expect(ok).toBe(true);
    expect(cacheCreationTokensTotal(canonical.promptTokensDetails)).toBe(7000);
    expect(cacheWrite12hTokens(canonical.promptTokensDetails)).toBe(4000);

    canonical.promptTokensDetails.cacheWriteTokensDetails!.ttl12hTokens = 42;
    expect(billing.openaiUsage!.inputTokensDetails!.cacheWriteTokensDetails!.ttl12hTokens).toBe(4000);
  });

  it('keeps the earlier lifetime count when a later frame reports zero for it', () => {
    const current = usageWith({
      inputTokensDetails: inputDetails({ cacheWriteTokensDetails: { ttl30mTokens: 3000, ttl12hTokens: 0 } }),
    });
    const incoming = unmarshalUsage(
      '{"input_tokens_details":{"cache_write_tokens":7000,"cache_write_tokens_details":{"ttl_30m_tokens":0,"ttl_12h_tokens":4000}}}',
    );
    const merged = mergeUsageNonZero(current, incoming);
    expect(merged.inputTokensDetails!.cacheWriteTokensDetails).toEqual({ ttl30mTokens: 3000, ttl12hTokens: 4000 });

    incoming.inputTokensDetails!.cacheWriteTokensDetails!.ttl12hTokens = 9;
    expect(merged.inputTokensDetails!.cacheWriteTokensDetails!.ttl12hTokens).toBe(4000);
    expect(JSON.stringify(marshalUsage(merged))).toContain(
      '"cache_write_tokens_details":{"ttl_30m_tokens":3000,"ttl_12h_tokens":4000}',
    );
  });

  it('never bills more 12h writes than the reported write total', () => {
    expect(
      cacheWrite12hTokens(inputDetails({ cacheWriteTokens: 7000, cacheWriteTokensDetails: { ttl30mTokens: 0, ttl12hTokens: 9000 } })),
    ).toBe(7000);
    expect(
      cacheWrite12hTokens(inputDetails({ cacheWriteTokens: 7000, cacheWriteTokensDetails: { ttl30mTokens: 0, ttl12hTokens: -1 } })),
    ).toBe(0);
  });
});

describe('NewEstimatedGeminiChatBillingUsage', () => {
  // billing_usage_test.go:110-122
  it('rewrites an OpenAI-shaped usage as Gemini metadata and marks it estimated', () => {
    const billing = newEstimatedGeminiChatBillingUsage(
      usageWith({ promptTokens: 11, completionTokens: 7 }),
    )!;
    expect(billing.geminiUsageMetadata).toBeDefined();
    expect(billing.estimated).toBe(true);
    expect(billing.geminiUsageMetadata!.promptTokenCount).toBe(11);
    expect(billing.geminiUsageMetadata!.candidatesTokenCount).toBe(7);
    expect(billing.geminiUsageMetadata!.totalTokenCount).toBe(18);
  });
});

describe('CanonicalUsage clamping', () => {
  // billing_usage_test.go:124-131
  it('clamps a negative completion count derived from total minus prompt', () => {
    const [usage, ok] = canonicalUsage(newGeminiChatBillingUsage(geminiMetadata({ promptTokenCount: 50, totalTokenCount: 30 }))!);
    expect(ok).toBe(true);
    expect(usage.completionTokens).toBe(0);
  });

  // billing_usage_test.go:133-154
  it('fills the prompt details fieldwise from the Responses sidecar', () => {
    const [usage, ok] = canonicalUsage(
      newOpenAIResponsesBillingUsage(
        usageWith({
          promptTokens: 10,
          promptTokensDetails: inputDetails({ cachedTokens: 8, textTokens: 12, imageTokens: 4, audioTokens: 3 }),
          inputTokensDetails: inputDetails({ cachedTokens: 5, cachedCreationTokens: 7, textTokens: 2 }),
        }),
      )!,
    );
    expect(ok).toBe(true);
    const details = usage.promptTokensDetails;
    // PromptTokensDetails stays canonical on every overlapping count.
    expect(details.cachedTokens).toBe(8);
    expect(details.textTokens).toBe(12);
    expect(details.imageTokens).toBe(4);
    expect(details.audioTokens).toBe(3);
    // A field only the sidecar reported still arrives.
    expect(details.cachedCreationTokens).toBe(7);
  });
});

describe('marshalBillingUsage', () => {
  // billing_usage_test.go:156-179
  const nested = (): BillingUsage => ({
    openaiUsage: usageWith({
      promptTokens: 1,
      billingUsage: newClaudeMessagesBillingUsage(claudeWith({ inputTokens: 9 })),
    }),
    claudeUsage: claudeWith({
      inputTokens: 2,
      billingUsage: newOpenAIChatBillingUsage(usageWith({ promptTokens: 8 })) ?? undefined,
    }),
    geminiUsageMetadata: geminiMetadata({
      promptTokenCount: 3,
      billingUsage: newOpenAIChatBillingUsage(usageWith({ promptTokens: 7 })) ?? undefined,
    }),
  });

  it('names each payload after its protocol rather than its Go field', () => {
    const encoded = JSON.stringify(marshalBillingUsage(nested()));
    expect(encoded).toContain('"openai_usage"');
    expect(encoded).toContain('"claude_usage"');
    expect(encoded).toContain('"gemini_usage_metadata"');
    expect(encoded).not.toContain('"usage":');
    expect(encoded).not.toContain('"usage_metadata"');
  });

  it('drops the sidecar at one level so a clone cannot recurse', () => {
    const clone = cloneBillingUsage(nested())!;
    expect(clone.openaiUsage).toBeDefined();
    expect(clone.claudeUsage).toBeDefined();
    expect(clone.geminiUsageMetadata).toBeDefined();
    expect(clone.openaiUsage!.billingUsage).toBeUndefined();
    expect(clone.claudeUsage!.billingUsage).toBeUndefined();
    expect(clone.geminiUsageMetadata!.billingUsage).toBeUndefined();
  });

  it('serializes nested details of plain OpenAI and Gemini payloads with protocol keys', () => {
    const encoded = JSON.stringify(marshalBillingUsage({
      openaiUsage: usageWith({
        promptTokens: 12,
        promptTokensDetails: inputDetails({
          cacheWriteTokens: 7,
          cacheWriteTokensDetails: { ttl30mTokens: 3, ttl12hTokens: 4 },
        }),
      }),
      geminiUsageMetadata: geminiMetadata({
        promptTokenCount: 5,
        promptTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }],
      }),
    }));
    expect(encoded).toContain('"cache_write_tokens_details":{"ttl_30m_tokens":3,"ttl_12h_tokens":4}');
    expect(encoded).toContain('"promptTokensDetails":[{"modality":"TEXT","tokenCount":5}]');
    expect(encoded).not.toContain('cacheWriteTokensDetails');
    expect(encoded).not.toContain('cachedTokensDetails');
  });
});
