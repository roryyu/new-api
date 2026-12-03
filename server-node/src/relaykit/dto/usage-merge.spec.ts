/**
 * Stream-snapshot merging against the original implementation.
 *
 * The JSON decode cases come from the same the original implementation file and are transcribed through
 * `usageFromJson`/`marshalUsage`, the port's stand-in for `kitutil.Unmarshal`
 * into a `dto.Usage` and its `MarshalJSON`: only the declared keys are read, so
 * an undeclared member such as OpenAI's undocumented
 * `prompt_tokens_details.cache_creation` cannot reach the typed counts, and the
 * re-encode keeps it out of the body too.
 */

import {
  BillingUsageSemanticGemini,
  BillingUsageSourceGeminiChat,
  canonicalUsage,
  emptyInputTokenDetails,
  emptyOutputTokenDetails,
  emptyUsage,
  newClaudeMessagesBillingUsage,
  newEstimatedGeminiChatBillingUsage,
  newGeminiChatBillingUsage,
  newOpenAIChatBillingUsage,
} from './billing-usage';
import { ClaudeUsage } from './claude';
import type { GeminiPromptTokensDetails, GeminiUsageMetadata } from './gemini';
import { cacheCreationTokensTotal, type InputTokenDetails, type Usage } from './openai-response';
import {
  mergeBillingUsageNonZero,
  mergeClaudeUsageNonZero,
  mergeGeminiTokenDetails,
  mergeGeminiUsageMetadataNonZero,
  mergeUsageNonZero,
  marshalUsage,
  usageFromJson,
} from './usage-merge';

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

/**
 * The port's stand-in for `kitutil.Unmarshal` into the original type: parse the text,
 * then decode it into the struct.
 */
function unmarshalUsage(text: string): Usage {
  return usageFromJson(JSON.parse(text));
}

function unmarshalInputTokenDetails(text: string): InputTokenDetails {
  return usageFromJson({ prompt_tokens_details: JSON.parse(text) }).promptTokensDetails;
}

function claudeUsageWith(partial: Partial<ClaudeUsage>): ClaudeUsage {
  const usage = new ClaudeUsage();
  Object.assign(usage, partial);
  return usage;
}

describe('MergeClaudeUsageNonZero', () => {
  it('replaces the cache_creation sub-object as a whole, including an explicit zero', () => {
    const merged = mergeClaudeUsageNonZero(
      claudeUsageWith({ cacheCreation: { ephemeral1hInputTokens: 1000 } }),
      claudeUsageWith({ cacheCreation: { ephemeral5mInputTokens: 1000, ephemeral1hInputTokens: 0 } }),
    );

    expect(merged.cacheCreation).toBeDefined();
    expect(merged.cacheCreation!.ephemeral5mInputTokens).toBe(1000);
    expect(merged.cacheCreation!.ephemeral1hInputTokens).toBe(0);
  });

  it('does not revive the flat legacy fields when the sub-object zeros them', () => {
    const merged = mergeClaudeUsageNonZero(
      claudeUsageWith({ claudeCacheCreation1hTokens: 1000 }),
      claudeUsageWith({
        inputTokens: 10,
        cacheCreation: { ephemeral5mInputTokens: 1000, ephemeral1hInputTokens: 0 },
      }),
    );

    expect(merged.cacheCreation!.ephemeral5mInputTokens).toBe(1000);
    expect(merged.cacheCreation!.ephemeral1hInputTokens).toBe(0);
    expect(merged.claudeCacheCreation5mTokens).toBe(1000);
    expect(merged.claudeCacheCreation1hTokens).toBe(0);

    const [usage, ok] = canonicalUsage(newClaudeMessagesBillingUsage(merged));
    expect(ok).toBe(true);
    expect(usage.claudeCacheCreation5mTokens).toBe(1000);
    expect(usage.claudeCacheCreation1hTokens).toBe(0);
  });

  it('still settles the flat fields when the snapshot never had a sub-object', () => {
    const [usage, ok] = canonicalUsage(
      newClaudeMessagesBillingUsage(
        claudeUsageWith({ inputTokens: 10, claudeCacheCreation1hTokens: 1000 }),
      ),
    );
    expect(ok).toBe(true);
    expect(usage.claudeCacheCreation5mTokens).toBe(0);
    expect(usage.claudeCacheCreation1hTokens).toBe(1000);
  });

  it('keeps the server-tool counts at high-watermarks without inventing the object', () => {
    // A snapshot that never carried server_tool_use must not gain one, and a
    // later zero must not erase an earlier positive request count.
    const noToolUse = mergeClaudeUsageNonZero(
      claudeUsageWith({ inputTokens: 10 }),
      claudeUsageWith({ inputTokens: 12, serverToolUse: undefined }),
    );
    expect(noToolUse.serverToolUse).toBeUndefined();

    const merged = mergeClaudeUsageNonZero(
      claudeUsageWith({ serverToolUse: { webSearchRequests: 5, webFetchRequests: 3 } }),
      claudeUsageWith({ serverToolUse: { webSearchRequests: 8, webFetchRequests: 0 } }),
    );
    expect(merged.serverToolUse).toEqual({ webSearchRequests: 8, webFetchRequests: 3 });
  });

  it('preserves the billing_usage sidecar, incoming first and then current', () => {
    const currentSidecar = newGeminiChatBillingUsage(
      geminiMetadata({ promptTokenCount: 3868, totalTokenCount: 3868, cachedContentTokenCount: 20 }),
    );
    const incomingSidecar = newGeminiChatBillingUsage(
      geminiMetadata({ promptTokenCount: 3868, candidatesTokenCount: 12, totalTokenCount: 3880 }),
    );
    expect(currentSidecar).not.toBeNull();
    expect(incomingSidecar).not.toBeNull();

    const withIncoming = mergeClaudeUsageNonZero(
      claudeUsageWith({ inputTokens: 3868, cacheReadInputTokens: 20, billingUsage: currentSidecar! }),
      claudeUsageWith({ inputTokens: 3868, outputTokens: 12, billingUsage: incomingSidecar! }),
    );
    expect(withIncoming.billingUsage).not.toBeNull();
    expect(withIncoming.billingUsage!.source).toBe(BillingUsageSourceGeminiChat);
    expect(withIncoming.billingUsage!.semantic).toBe(BillingUsageSemanticGemini);
    expect(withIncoming.billingUsage!.geminiUsageMetadata).not.toBeNull();
    expect(withIncoming.billingUsage!.geminiUsageMetadata!.candidatesTokenCount).toBe(12);
    expect(withIncoming.cacheReadInputTokens).toBe(20);
    // The clone must be a detached snapshot, not the incoming object itself.
    expect(withIncoming.billingUsage).not.toBe(incomingSidecar);

    const keepCurrent = mergeClaudeUsageNonZero(
      claudeUsageWith({ inputTokens: 3868, cacheReadInputTokens: 20, billingUsage: currentSidecar! }),
      claudeUsageWith({ inputTokens: 3868, outputTokens: 12 }),
    );
    expect(keepCurrent.billingUsage!.geminiUsageMetadata).not.toBeNull();
    expect(keepCurrent.billingUsage!.geminiUsageMetadata!.cachedContentTokenCount).toBe(20);
    expect(keepCurrent.billingUsage!.geminiUsageMetadata!.candidatesTokenCount).toBe(0);
    expect(keepCurrent.cacheReadInputTokens).toBe(20);
  });
});

describe('MergeGeminiUsageMetadataNonZero', () => {
  it('replaces candidates and thoughts as a pair', () => {
    const merged = mergeGeminiUsageMetadataNonZero(
      geminiMetadata({ promptTokenCount: 10, thoughtsTokenCount: 100 }),
      geminiMetadata({ promptTokenCount: 10, candidatesTokenCount: 150, thoughtsTokenCount: 0, totalTokenCount: 160 }),
    );
    expect(merged).not.toBeNull();
    expect(merged!.candidatesTokenCount).toBe(150);
    expect(merged!.thoughtsTokenCount).toBe(0);

    const [usage, ok] = canonicalUsage(newGeminiChatBillingUsage(merged));
    expect(ok).toBe(true);
    expect(usage.completionTokens).toBe(150);
  });

  it('keys per-modality entries by the normalized modality and sums duplicates', () => {
    for (const modality of ['audio', ' AUDIO ', 'AUDIO']) {
      const [usage, ok] = canonicalUsage(
        newGeminiChatBillingUsage(
          geminiMetadata({
            promptTokenCount: 100,
            promptTokensDetails: [
              { modality, tokenCount: 40 },
              { modality: 'TEXT', tokenCount: 60 },
            ],
          }),
        ),
      );
      expect(ok).toBe(true);
      expect(usage.promptTokensDetails.audioTokens).toBe(40);
      expect(usage.promptTokensDetails.textTokens).toBe(60);
    }

    // A case variant in a later cumulative frame is the same modality and
    // replaces the earlier value.
    const mergedDetails = mergeGeminiTokenDetails(
      [{ modality: 'AUDIO', tokenCount: 10 }],
      [{ modality: 'audio', tokenCount: 15 }],
    );
    expect(mergedDetails).toEqual([{ modality: 'audio', tokenCount: 15 }]);

    // Duplicate entries inside one snapshot settle as their sum, and merging
    // that snapshot again (every frame repeats it) does not add it twice.
    const snapshot = geminiMetadata({
      promptTokenCount: 25,
      promptTokensDetails: [
        { modality: 'AUDIO', tokenCount: 10 },
        { modality: 'audio', tokenCount: 15 },
      ],
    });
    const streamMerged = mergeGeminiUsageMetadataNonZero(
      mergeGeminiUsageMetadataNonZero(null, snapshot),
      snapshot,
    );
    expect(streamMerged).not.toBeNull();
    const [streamUsage, streamOk] = canonicalUsage(newGeminiChatBillingUsage(streamMerged));
    expect(streamOk).toBe(true);

    const [decodedUsage, decodedOk] = canonicalUsage(newGeminiChatBillingUsage(snapshot));
    expect(decodedOk).toBe(true);
    expect(decodedUsage.promptTokensDetails.audioTokens).toBe(25);
    expect(streamUsage.promptTokensDetails.audioTokens).toBe(25);
  });

  it('treats stream detail lists as cumulative snapshots', () => {
    const prompt: GeminiPromptTokensDetails[] = [
      { modality: 'IMAGE', tokenCount: 1089 },
      { modality: 'TEXT', tokenCount: 42 },
    ];
    const frames: GeminiUsageMetadata[] = [
      geminiMetadata({ promptTokenCount: 1131, totalTokenCount: 1131, promptTokensDetails: prompt }),
      geminiMetadata({
        promptTokenCount: 1131,
        toolUsePromptTokenCount: 7,
        candidatesTokenCount: 5,
        totalTokenCount: 1143,
        promptTokensDetails: prompt,
        toolUsePromptTokensDetails: [{ modality: 'TEXT', tokenCount: 7 }],
        candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }],
      }),
      geminiMetadata({
        promptTokenCount: 1131,
        toolUsePromptTokenCount: 7,
        candidatesTokenCount: 1310,
        thoughtsTokenCount: 76,
        totalTokenCount: 2524,
        promptTokensDetails: prompt,
        toolUsePromptTokensDetails: [{ modality: 'TEXT', tokenCount: 7 }],
        candidatesTokensDetails: [
          { modality: 'TEXT', tokenCount: 20 },
          { modality: 'IMAGE', tokenCount: 1290 },
        ],
      }),
      // A trailing frame without details keeps the last reported ones.
      geminiMetadata({
        promptTokenCount: 1131,
        candidatesTokenCount: 1310,
        thoughtsTokenCount: 76,
        totalTokenCount: 2524,
      }),
    ];
    let merged: GeminiUsageMetadata | null = null;
    for (const frame of frames) merged = mergeGeminiUsageMetadataNonZero(merged, frame);
    expect(merged).not.toBeNull();
    expect(merged!.promptTokensDetails).toEqual(prompt);
    expect(merged!.toolUsePromptTokensDetails).toEqual([{ modality: 'TEXT', tokenCount: 7 }]);
    expect(merged!.candidatesTokensDetails).toEqual([
      { modality: 'TEXT', tokenCount: 20 },
      { modality: 'IMAGE', tokenCount: 1290 },
    ]);

    const [streamUsage, streamOk] = canonicalUsage(newGeminiChatBillingUsage(merged));
    expect(streamOk).toBe(true);
    const [nonStreamUsage, nonStreamOk] = canonicalUsage(newGeminiChatBillingUsage(frames[2]));
    expect(nonStreamOk).toBe(true);
    expect(streamUsage).toEqual(nonStreamUsage);
    expect(streamUsage.promptTokensDetails.imageTokens).toBe(1089);
    expect(streamUsage.completionTokenDetails.imageTokens).toBe(1290);

    // Converted streams remember the same cumulative sidecar at several pipeline
    // steps; repeated merges must not change the result.
    const sidecar = newGeminiChatBillingUsage(merged);
    const again = mergeBillingUsageNonZero(mergeBillingUsageNonZero(sidecar, sidecar), sidecar);
    const [repeatedUsage, repeatedOk] = canonicalUsage(again);
    expect(repeatedOk).toBe(true);
    expect(repeatedUsage).toEqual(nonStreamUsage);
  });
});

describe('MergeBillingUsageNonZero', () => {
  it('ORs estimated within the same dialect and across dialects', () => {
    const estimated = newEstimatedGeminiChatBillingUsage(
      unmarshalUsage(`{"prompt_tokens":10,"completion_tokens":2}`),
    );
    expect(estimated).not.toBeNull();
    expect(estimated!.estimated).toBe(true);

    const sameDialect = mergeBillingUsageNonZero(
      estimated,
      newGeminiChatBillingUsage(geminiMetadata({ promptTokenCount: 11, candidatesTokenCount: 3, totalTokenCount: 14 })),
    );
    expect(sameDialect).not.toBeNull();
    expect(sameDialect!.estimated).toBe(true);

    const crossDialect = mergeBillingUsageNonZero(
      estimated,
      newOpenAIChatBillingUsage(unmarshalUsage(`{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}`)),
    );
    expect(crossDialect).not.toBeNull();
    expect(crossDialect!.estimated).toBe(true);
    expect(crossDialect!.openaiUsage).not.toBeNull();
    expect(crossDialect!.openaiUsage!.promptTokens).toBe(12);
  });
});

describe('MergeUsageNonZero', () => {
  it('keeps positive values and takes the max total', () => {
    const merged = mergeUsageNonZero(
      unmarshalUsage(`{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}`),
      unmarshalUsage(`{"prompt_tokens":0,"completion_tokens":0,"total_tokens":20}`),
    );

    expect(merged).not.toBeNull();
    expect(merged.promptTokens).toBe(10);
    expect(merged.completionTokens).toBe(5);
    expect(merged.totalTokens).toBe(20);
  });

  it('replaces cache_creation_input_tokens without adding it to the other write counts', () => {
    const first = unmarshalUsage(
      `{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":10,"cache_creation_input_tokens":100}}`,
    );
    const second = unmarshalUsage(
      `{"prompt_tokens":200,"prompt_tokens_details":{"cached_tokens":20,"cache_creation_input_tokens":300}}`,
    );
    const merged = mergeUsageNonZero(first, second);
    expect(merged).not.toBeNull();
    expect(cacheCreationTokensTotal(merged.promptTokensDetails)).toBe(300);
    expect(merged.promptTokensDetails.cachedTokens).toBe(20);
    expect(merged.claudeCacheCreation5mTokens).toBe(0);
    expect(merged.claudeCacheCreation1hTokens).toBe(0);

    const kept = mergeUsageNonZero(merged, unmarshalUsage('{}'));
    expect(cacheCreationTokensTotal(kept.promptTokensDetails)).toBe(300);

    const write = unmarshalUsage(`{"prompt_tokens_details":{"cache_write_tokens":250}}`);
    const scalar = unmarshalUsage(`{"prompt_tokens_details":{"cache_creation_input_tokens":100}}`);
    const both = mergeUsageNonZero(write, scalar);
    expect(both.promptTokensDetails.cacheWriteTokens).toBe(250);
    expect(cacheCreationTokensTotal(both.promptTokensDetails)).toBe(250);

    const responses = unmarshalUsage(`{"input_tokens_details":{"cache_creation_input_tokens":300}}`);
    const overlaid = mergeUsageNonZero(unmarshalUsage('{}'), responses);
    expect(overlaid.inputTokensDetails).not.toBeNull();
    expect(cacheCreationTokensTotal(overlaid.inputTokensDetails!)).toBe(300);
    expect(cacheCreationTokensTotal(overlaid.promptTokensDetails)).toBe(0);
  });
});

describe('usage decode of cache_creation_input_tokens', () => {
  it.each([
    { name: 'scalar only', raw: `{"cached_tokens":1200,"cache_creation_input_tokens":300}`, total: 300 },
    { name: 'scalar larger than cache write', raw: `{"cache_write_tokens":250,"cache_creation_input_tokens":400}`, total: 400 },
    { name: 'cache write larger than scalar', raw: `{"cache_write_tokens":250,"cache_creation_input_tokens":100}`, total: 250 },
    { name: 'scalar larger than cached creation', raw: `{"cached_creation_tokens":300,"cache_creation_input_tokens":400}`, total: 400 },
    { name: 'negative scalar ignored beside cache write', raw: `{"cache_write_tokens":80,"cache_creation_input_tokens":-1}`, total: 80 },
    { name: 'only negative scalar', raw: `{"cache_creation_input_tokens":-5}`, total: 0 },
    {
      name: 'undocumented creation object ignored',
      raw: `{"cached_tokens":1200,"cache_creation":{"ephemeral_5m_input_tokens":300}}`,
      total: 0,
    },
  ])('$name', ({ raw, total }) => {
    expect(cacheCreationTokensTotal(unmarshalInputTokenDetails(raw))).toBe(total);
  });

  it('reads the scalar beside an undeclared cache_creation object and re-marshals without it', () => {
    const withCreation = unmarshalUsage(
      `{"prompt_tokens":1510,"completion_tokens":20,"total_tokens":1530,"prompt_tokens_details":{"cached_tokens":1200,"cache_creation_input_tokens":300,"cache_creation":{"ephemeral_5m_input_tokens":300}}}`,
    );
    expect(withCreation.promptTokens).toBe(1510);
    expect(withCreation.promptTokensDetails.cachedTokens).toBe(1200);
    expect(withCreation.promptTokensDetails.cacheCreationInputTokens).toBe(300);
    expect(cacheCreationTokensTotal(withCreation.promptTokensDetails)).toBe(300);
    expect(withCreation.promptTokensDetails.cachedCreationTokens).toBe(0);
    expect(withCreation.promptTokensDetails.cacheWriteTokens).toBe(0);
    expect(withCreation.claudeCacheCreation5mTokens).toBe(0);
    expect(withCreation.claudeCacheCreation1hTokens).toBe(0);

    const body = JSON.stringify(marshalUsage(withCreation));
    expect(body).toContain(`"cache_creation_input_tokens":300`);
    expect(body).not.toContain(`"cache_creation":`);
    expect(body).not.toContain('ephemeral_5m_input_tokens');
    expect(body).not.toContain('cache_write_tokens');
    expect(body).not.toContain('cached_creation_tokens');
    expect(body).toContain(`"cached_tokens":1200`);
    expect(body).toContain(`"prompt_tokens":1510`);

    const withoutCreation = unmarshalUsage(
      `{"prompt_tokens":1510,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":1200}}`,
    );
    const absent = JSON.stringify(marshalUsage(withoutCreation));
    expect(absent).not.toContain('cache_creation_input_tokens');
    expect(absent).not.toContain(`"cache_creation":`);
    expect(absent).not.toContain('ephemeral_5m_input_tokens');
    expect(absent).not.toContain('cache_write_tokens');
    expect(absent).not.toContain('cached_creation_tokens');
  });

  it('round-trips cache_creation_input_tokens through the wire keys', () => {
    const usage = unmarshalUsage(
      `{"prompt_tokens":1510,"prompt_tokens_details":{"cached_tokens":1200,"cache_creation_input_tokens":300}}`,
    );
    const again = usageFromJson(marshalUsage(usage));
    expect(again.promptTokensDetails.cacheCreationInputTokens).toBe(300);
    expect(cacheCreationTokensTotal(again.promptTokensDetails)).toBe(300);
    expect(again.claudeCacheCreation5mTokens).toBe(0);
    expect(again.claudeCacheCreation1hTokens).toBe(0);
  });
});

describe('merge fixture sanity', () => {
  it('starts every merge from the original implementation zero values', () => {
    // Guards the fixtures above: an omitted detail list must not become [] on a
    // decode that the original implementation would leave at its nil slice, nor lose the value-type structs.
    const blank = unmarshalUsage('{}');
    expect(blank).toEqual(emptyUsage());
    expect(blank.promptTokensDetails).toEqual(emptyInputTokenDetails());
    expect(blank.completionTokenDetails).toEqual(emptyOutputTokenDetails());
    expect(blank.inputTokensDetails).toBeUndefined();
    expect(new ClaudeUsage().billingUsage).toBeUndefined();
  });
});
