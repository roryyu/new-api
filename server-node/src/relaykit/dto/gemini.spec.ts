/**
 * `relaykit/dto/gemini.go` — the Gemini DTO behaviour against Go.
 *
 * The three Go suites in `relaykit/dto/` are transcribed here:
 * `gemini_response_test.go`, `gemini_isstream_test.go` and
 * `gemini_generation_config_test.go`. The generation-config cases asserted
 * object membership because they came from a marshal round-trip; this port keeps
 * wire keys in the orchestrator's field tables, so the same inputs are checked as
 * parsed values instead. Everything after those covers behaviour Go leaves
 * empty, with the Go line cited where the expectation is not obvious.
 */

import {
  geminiBatchEmbeddingRequestFrom,
  geminiBatchEmbeddingRequestGetTokenCountMeta,
  geminiBatchEmbeddingRequestIsStream,
  geminiBatchEmbeddingRequestSetModelName,
  geminiChatRequestFrom,
  geminiChatRequestGetTokenCountMeta,
  geminiChatRequestGetTools,
  geminiChatRequestIsStream,
  geminiChatRequestSetModelName,
  geminiChatRequestSetTools,
  geminiChatResponseFrom,
  geminiChatResponseGetUsageMetadata,
  geminiEmbeddingRequestFrom,
  geminiEmbeddingRequestGetTokenCountMeta,
  geminiEmbeddingRequestIsStream,
  geminiEmbeddingRequestSetModelName,
  geminiEmbeddingUsageToGeminiUsageMetadata,
  geminiGenerationConfigFrom,
  geminiInlineDataToFileSource,
  geminiPartFrom,
  geminiThinkingConfigFrom,
  geminiThinkingConfigSetThinkingBudget,
  hasGeminiUsageMetadataTokens,
  type GeminiChatRequest,
  type GeminiThinkingConfig,
  type GeminiUsageMetadata,
} from './gemini';
import { canonicalUsage } from './billing-usage';
import {
  marshalGeminiBatchEmbeddingRequest,
  marshalGeminiChatRequest,
  marshalGeminiEmbeddingRequest,
} from './gemini-wire';

/** Go's `require.NoError`: a body that must parse. */
function parseBody(text: string): unknown {
  return JSON.parse(text);
}

const emptyUsageMetadata: GeminiUsageMetadata = {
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

// gemini_response_test.go:11-28.
describe('TestGeminiChatResponseUsageMetadataPresence', () => {
  it('missing', () => {
    const missing = geminiChatResponseFrom(parseBody(`{"candidates":[]}`));
    expect(missing.hasUsageMetadata).toBe(false);
    expect(geminiChatResponseGetUsageMetadata(missing)).toBeNull();
  });

  it('empty', () => {
    const empty = geminiChatResponseFrom(parseBody(`{"candidates":[],"usageMetadata":{}}`));
    expect(empty.hasUsageMetadata).toBe(true);
    expect(empty.usageMetadata).toEqual(emptyUsageMetadata);
    const metadata = geminiChatResponseGetUsageMetadata(empty);
    expect(metadata).not.toBeNull();
    expect(hasGeminiUsageMetadataTokens(metadata)).toBe(false);
  });

  it('populated', () => {
    const populated = geminiChatResponseFrom(
      parseBody(`{"candidates":[],"usageMetadata":{"promptTokenCount":3}}`),
    );
    expect(populated.hasUsageMetadata).toBe(true);
    const metadata = geminiChatResponseGetUsageMetadata(populated);
    expect(metadata).not.toBeNull();
    expect(hasGeminiUsageMetadataTokens(metadata)).toBe(true);
  });
});

// gemini_response_test.go:30 marshals an empty response and looks for the
// "usageMetadata" key. Serialisation belongs to the orchestrator's field
// tables, so the invariant that table protects is asserted directly: the field
// is always populated, even when the provider sent nothing.
describe('TestGeminiChatResponseMarshalKeepsUsageMetadataField', () => {
  it('always populates usageMetadata', () => {
    expect(geminiChatResponseFrom(parseBody('{}')).usageMetadata).toEqual(emptyUsageMetadata);
    expect(geminiChatResponseFrom(parseBody('{"usageMetadata":null}')).hasUsageMetadata).toBe(false);
  });
});

// gemini_isstream_test.go:10-68. The URL is built as the Go test builds it:
// path plus "?" plus query, only when the query is non-empty.
describe('TestGeminiChatRequest_IsStream', () => {
  it.each([
    {
      name: 'streamGenerateContent without alt=sse',
      url: '/v1beta/models/gemini-2.0-flash:streamGenerateContent?key=sk-xxx',
      expected: true,
    },
    {
      name: 'streamGenerateContent with alt=sse',
      url: '/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse&key=sk-xxx',
      expected: true,
    },
    {
      name: 'generateContent without alt=sse',
      url: '/v1beta/models/gemini-2.0-flash:generateContent?key=sk-xxx',
      expected: false,
    },
    {
      name: 'generateContent with alt=sse',
      url: '/v1beta/models/gemini-2.0-flash:generateContent?alt=sse',
      expected: true,
    },
    {
      name: 'GenerateContent capitalized',
      url: '/v1beta/models/gemini-2.0-flash:GenerateContent?key=sk-xxx',
      expected: false,
    },
    {
      name: 'embedding path',
      url: '/v1beta/models/gemini-2.0-flash:embedContent',
      expected: false,
    },
  ])('$name', ({ url, expected }) => {
    // Go ignores the receiver entirely (gemini.go:164).
    expect(geminiChatRequestIsStream(undefined, url)).toBe(expected);
  });

  it('no url at all', () => {
    expect(geminiChatRequestIsStream(undefined, undefined)).toBe(false);
  });
});

// gemini_generation_config_test.go:11-49.
describe('TestGeminiChatGenerationConfigPreservesExplicitZeroValuesCamelCase', () => {
  const request = geminiChatRequestFrom(
    parseBody(
      '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{' +
        '"topP":0,"topK":0,"maxOutputTokens":0,"candidateCount":0,"seed":0,"responseLogprobs":false}}',
    ),
  );

  it.each([
    { field: 'topP', expected: 0 },
    { field: 'topK', expected: 0 },
    { field: 'maxOutputTokens', expected: 0 },
    { field: 'candidateCount', expected: 0 },
    { field: 'seed', expected: 0 },
  ])('keeps $field at its explicit zero', ({ field, expected }) => {
    expect(request.generationConfig[field as keyof typeof request.generationConfig]).toBe(expected);
  });

  it('keeps an explicit false responseLogprobs', () => {
    expect(request.generationConfig.responseLogprobs).toBe(false);
  });

  it('leaves a field no client sent absent rather than zeroed', () => {
    expect(request.generationConfig.temperature).toBeUndefined();
    expect(request.generationConfig.stopSequences).toBeUndefined();
  });
});

// gemini_generation_config_test.go:51-89.
describe('TestGeminiChatGenerationConfigPreservesExplicitZeroValuesSnakeCase', () => {
  const request = geminiChatRequestFrom(
    parseBody(
      '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{' +
        '"top_p":0,"top_k":0,"max_output_tokens":0,"candidate_count":0,"seed":0,"response_logprobs":false}}',
    ),
  );

  it.each([
    { field: 'topP', expected: 0 },
    { field: 'topK', expected: 0 },
    { field: 'maxOutputTokens', expected: 0 },
    { field: 'candidateCount', expected: 0 },
    { field: 'seed', expected: 0 },
  ])('keeps $field at its explicit zero', ({ field, expected }) => {
    expect(request.generationConfig[field as keyof typeof request.generationConfig]).toBe(expected);
  });

  it('keeps an explicit false responseLogprobs', () => {
    expect(request.generationConfig.responseLogprobs).toBe(false);
  });
});

describe('snake_case aliases outside generationConfig', () => {
  it('accepts system_instruction and continuation_token (gemini.go:41-46)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[],"system_instruction":{"role":"system","parts":[{"text":"be brief"}]},' +
          '"continuation_token":{"t":"abc"},"continuationToken":{"t":"ignored"}}',
      ),
    );
    expect(request.systemInstructions).toEqual({ role: 'system', parts: [{ text: 'be brief' }] });
    // The snake value wins because Go assigns it after the alias copy.
    expect(request.continuationToken).toEqual({ t: 'abc' });
  });

  it('falls back to camelCase when the snake alias is absent or null (gemini.go:41, 44)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[],"systemInstruction":{"parts":[{"text":"hi"}]},' +
          '"system_instruction":null,"continuationToken":"tok","continuation_token":null}',
      ),
    );
    // A JSON null decodes into a nil pointer, which Go's != nil test rejects.
    expect(request.systemInstructions).toEqual({ parts: [{ text: 'hi' }] });
    expect(request.continuationToken).toBe('tok');
  });

  it('reads inline_data and mime_type on a part (gemini.go:372-379, 287-291)', () => {
    expect(geminiPartFrom(parseBody('{"inline_data":{"mime_type":"image/png","data":"AAAA"}}'))).toEqual({
      inlineData: { mimeType: 'image/png', data: 'AAAA' },
    });
  });

  it('keeps raw-message fields exactly as the provider sent them (gemini.go:343-351)', () => {
    const part = geminiPartFrom(
      parseBody(
        '{"text":"answer","thought":true,"thoughtSignature":"sig","videoMetadata":{"offsetSeconds":3},' +
          '"executableCode":{"language":"python","code":"print(1)"},' +
          '"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1"}}',
      ),
    );
    expect(part).toEqual({
      text: 'answer',
      thought: true,
      thoughtSignature: 'sig',
      videoMetadata: { offsetSeconds: 3 },
      executableCode: { language: 'python', code: 'print(1)' },
      codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' },
    });
  });

  it('reads partial function-call arguments kept for streaming resumption (gemini.go:301-312)', () => {
    const part = geminiPartFrom(
      parseBody(
        '{"functionCall":{"id":"call-1","name":"write","partialArgs":[' +
          '{"jsonPath":"$.body","stringValue":"hi"},{"jsonPath":"$.n","numberValue":2},{"jsonPath":"$.x"}]}}',
      ),
    );
    expect(part.functionCall).toEqual({
      id: 'call-1',
      functionName: 'write',
      arguments: undefined,
      partialArgs: [
        { jsonPath: '$.body', stringValue: 'hi' },
        { jsonPath: '$.n', numberValue: 2 },
        { jsonPath: '$.x' },
      ],
    });
  });

  it('prefers media_processing over its camelCase sibling (gemini.go:377)', () => {
    const both = geminiPartFrom(parseBody('{"mediaProcessing":{"a":1},"media_processing":{"b":2}}'));
    expect(both.mediaProcessing).toEqual({ b: 2 });
    const camelOnly = geminiPartFrom(parseBody('{"mediaProcessing":{"a":1}}'));
    expect(camelOnly.mediaProcessing).toEqual({ a: 1 });
  });

  it('reads toolConfig and safetySettings (gemini.go:17-20, 51-72)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[],"safetySettings":[{"category":"HARM_CATEGORY_HARASSMENT","threshold":"BLOCK_LOW_AND_ABOVE"}],' +
          '"toolConfig":{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["get_weather"],' +
          '"streamFunctionCallArguments":true},"retrievalConfig":{"latLng":{"latitude":59.9,"longitude":10.7},' +
          '"languageCode":"nb-NO"},"includeServerSideToolInvocations":false}}',
      ),
    );
    expect(request.safetySettings).toEqual([
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_LOW_AND_ABOVE' },
    ]);
    expect(request.toolConfig).toEqual({
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: ['get_weather'],
        streamFunctionCallArguments: true,
      },
      retrievalConfig: { latLng: { latitude: 59.9, longitude: 10.7 }, languageCode: 'nb-NO' },
      includeServerSideToolInvocations: false,
    });
  });

  it('keeps cachedContent as the cache name the client sent (gemini.go:22)', () => {
    expect(geminiChatRequestFrom(parseBody('{"contents":[],"cachedContent":"cachedContents/abc"}')).cachedContent).toBe(
      'cachedContents/abc',
    );
  });

  it('applies thinking_config snake aliases (gemini.go:241-251)', () => {
    const config = geminiThinkingConfigFrom(
      parseBody('{"include_thoughts":true,"thinking_budget":7,"thinking_level":"high"}'),
    );
    expect(config).toEqual({ includeThoughts: true, thinkingBudget: 7, thinkingLevel: 'high' });
    // An empty snake thinking_level does not overwrite, matching the != "" test.
    expect(geminiThinkingConfigFrom(parseBody('{"thinking_level":"","thinkingLevel":"low"}'))).toEqual({
      thinkingLevel: 'low',
    });
  });

  it('lets snake override camel per field in generationConfig (gemini.go:464-517)', () => {
    const config = geminiGenerationConfigFrom(
      parseBody(
        '{"topP":0.9,"top_p":0.1,"stopSequences":["a"],"stop_sequences":["b"],' +
          '"responseMimeType":"text/json","response_mime_type":"application/json",' +
          '"mediaResolution":"MEDIA_RESOLUTION_HIGH","media_resolution":"MEDIA_RESOLUTION_LOW",' +
          '"responseModalities":["TEXT"],"response_modalities":["IMAGE","TEXT"],' +
          '"speechConfig":{"x":1},"speech_config":{"y":2},"image_config":{"z":3},' +
          '"responseSchema":{"type":"object"},"response_schema":{"type":"array"},' +
          '"responseJsonSchema":{"a":1},"response_json_schema":{"b":2},' +
          '"presencePenalty":0.5,"presence_penalty":-0.5,"frequencyPenalty":0.25,"frequency_penalty":0.75,' +
          '"enableEnhancedCivicAnswers":true,"enable_enhanced_civic_answers":false,' +
          '"thinkingConfig":{"thinkingLevel":"low"},"thinking_config":{"thinkingBudget":3}}',
      ),
    );
    expect(config).toEqual({
      topP: 0.1,
      stopSequences: ['b'],
      responseMimeType: 'application/json',
      responseSchema: { type: 'array' },
      responseJsonSchema: { b: 2 },
      presencePenalty: -0.5,
      frequencyPenalty: 0.75,
      enableEnhancedCivicAnswers: false,
      mediaResolution: 'MEDIA_RESOLUTION_LOW',
      responseModalities: ['IMAGE', 'TEXT'],
      thinkingConfig: { thinkingBudget: 3 },
      speechConfig: { y: 2 },
      imageConfig: { z: 3 },
    });
  });

  it('ignores an empty or null snake slice, which Go tests with len() > 0 (gemini.go:476, 506)', () => {
    const stops = geminiGenerationConfigFrom(parseBody('{"stopSequences":["a"],"stop_sequences":[]}'));
    expect(stops.stopSequences).toEqual(['a']);
    const modalities = geminiGenerationConfigFrom(parseBody('{"responseModalities":["TEXT"],"response_modalities":null}'));
    expect(modalities.responseModalities).toEqual(['TEXT']);
  });
});

describe('GeminiChatRequest.GetTokenCountMeta', () => {
  // The combined text is what gets billed, so ordering is the assertion here.
  it('joins system instruction then contents with newlines (gemini.go:84-95, 156)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"systemInstruction":{"parts":[{"text":"sys"},{"text":""},{"text":"sys2"}]},' +
          '"contents":[{"parts":[{"text":"one"},{},{"text":"two"}]},{"parts":[{"text":"three"}]}]}',
      ),
    );
    expect(geminiChatRequestGetTokenCountMeta(request)).toEqual({
      combineText: 'sys\nsys2\none\ntwo\nthree',
      files: [],
      maxTokens: 0,
    });
  });

  it('appends the function call name and its argument text (gemini.go:97-100)', () => {
    const request = geminiChatRequestFrom(
      parseBody('{"contents":[{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"Oslo"}}}]}]}'),
    );
    expect(geminiChatRequestGetTokenCountMeta(request).combineText).toBe('get_weather\n{"city":"Oslo"}');
  });

  it('sorts function response keys and keeps non-strings as JSON text (gemini.go:105-112)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[{"parts":[{"functionResponse":{"name":"lookup",' +
          '"response":{"zebra":"striped","count":3,"alpha":"first"}}}]}]}',
      ),
    );
    // slices.Sorted(maps.Keys(...)) gives alpha, count, zebra; a string value is
    // counted raw while any other kind is marshalled.
    expect(geminiChatRequestGetTokenCountMeta(request).combineText).toBe('lookup\nfirst\n3\nstriped');
  });

  it('counts nested multimodal function-response parts (gemini.go:114-117)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[{"parts":[{"functionResponse":{"name":"see","response":{},' +
          '"parts":[{"inlineData":{"mimeType":"image/png","data":"AAA"}}]}}]}]}',
      ),
    );
    const meta = geminiChatRequestGetTokenCountMeta(request);
    expect(meta.combineText).toBe('see');
    expect(meta.files?.[0]?.fileType).toBe('image');
  });

  it('appends the raw tools text last (gemini.go:152-154)', () => {
    const request = geminiChatRequestFrom(
      parseBody('{"contents":[{"parts":[{"text":"hi"}]}],"tools":[{"functionDeclarations":[{"name":"f"}]}]}'),
    );
    expect(geminiChatRequestGetTokenCountMeta(request).combineText).toBe('hi\n[{"functionDeclarations":[{"name":"f"}]}]');
  });

  it('maps each mime prefix to its file type (gemini.go:126-134)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"contents":[{"parts":[' +
          '{"inlineData":{"mimeType":"image/png","data":"i"}},' +
          '{"inlineData":{"mimeType":"audio/wav","data":"a"}},' +
          '{"inlineData":{"mimeType":"video/mp4","data":"v"}},' +
          '{"inlineData":{"mimeType":"application/pdf","data":"f"}},' +
          '{"inlineData":{"mimeType":"image/png","data":""}}]}]}',
      ),
    );
    // The empty-data part yields no source and is skipped (gemini.go:120-122).
    expect(geminiChatRequestGetTokenCountMeta(request).files?.map((file) => file.fileType)).toEqual([
      'image',
      'audio',
      'video',
      'file',
    ]);
  });

  it('lets a part mediaResolution level override the request-wide one (gemini.go:137-143)', () => {
    const request = geminiChatRequestFrom(
      parseBody(
        '{"generationConfig":{"mediaResolution":"MEDIA_RESOLUTION_MEDIUM"},"contents":[{"parts":[' +
          '{"inlineData":{"mimeType":"image/png","data":"a"},"mediaResolution":{"level":"MEDIA_RESOLUTION_HIGH"}},' +
          '{"inlineData":{"mimeType":"image/png","data":"b"},"mediaResolution":{"level":""}},' +
          '{"inlineData":{"mimeType":"image/png","data":"c"},"mediaResolution":[]}]}]}',
      ),
    );
    // A part whose level is empty keeps the request value, and a part whose
    // mediaResolution is not an object fails the struct decode and keeps it too.
    expect(geminiChatRequestGetTokenCountMeta(request).files?.map((file) => file.detail)).toEqual([
      'MEDIA_RESOLUTION_HIGH',
      'MEDIA_RESOLUTION_MEDIUM',
      'MEDIA_RESOLUTION_MEDIUM',
    ]);
  });

  it('takes maxOutputTokens as maxTokens only when positive (gemini.go:79-81)', () => {
    const metaFor = (generationConfig: string): number | undefined => {
      const request = geminiChatRequestFrom(parseBody(`{"generationConfig":${generationConfig}}`));
      return geminiChatRequestGetTokenCountMeta(request).maxTokens;
    };
    expect(metaFor('{"maxOutputTokens":0}')).toBe(0);
    expect(metaFor('{"maxOutputTokens":-5}')).toBe(0);
    expect(metaFor('{"max_output_tokens":2048}')).toBe(2048);
    expect(metaFor('{}')).toBe(0);
  });

  it('supports a batch request through the requests array (gemini.go:15)', () => {
    const request = geminiChatRequestFrom(
      parseBody('{"requests":[{"contents":[{"parts":[{"text":"first"}]}]},{"contents":[{"parts":[{"text":"second"}]}]}]}'),
    );
    expect(request.requests).toHaveLength(2);
    expect(request.requests?.[1].contents?.[0].parts?.[0].text).toBe('second');
  });
});

describe('GeminiChatRequest GetTools / SetTools', () => {
  it('reads an array of tools', () => {
    const request = geminiChatRequestFrom(
      parseBody('{"tools":[{"functionDeclarations":[{"name":"a"}]},{"codeExecution":{}}]}'),
    );
    expect(geminiChatRequestGetTools(request)).toEqual([{ functionDeclarations: [{ name: 'a' }] }, { codeExecution: {} }]);
  });

  it('wraps a single object tool in a list (gemini.go:191-198)', () => {
    const request = geminiChatRequestFrom(parseBody('{"tools":{"googleSearch":{},"urlContext":{}}}'));
    expect(geminiChatRequestGetTools(request)).toEqual([{ googleSearch: {}, urlContext: {} }]);
  });

  it('yields nothing for absent or scalar tools (gemini.go:185-199)', () => {
    expect(geminiChatRequestGetTools(geminiChatRequestFrom(parseBody('{}')))).toEqual([]);
    expect(geminiChatRequestGetTools(geminiChatRequestFrom(parseBody('{"tools":"text"}')))).toEqual([]);
  });

  it('writes an empty list as [] so the field survives marshalling (gemini.go:204-206)', () => {
    const request: GeminiChatRequest = { contents: [], generationConfig: {} };
    geminiChatRequestSetTools(request, []);
    expect(request.tools).toEqual([]);
    geminiChatRequestSetTools(request, [{ retrieval: { x: 1 } }]);
    expect(request.tools).toEqual([{ retrieval: { x: 1 } }]);
  });
});

describe('GeminiChatRequest.SetModelName', () => {
  it('does nothing, because Gemini has no model field (gemini.go:179-181)', () => {
    const request = geminiChatRequestFrom(parseBody('{"contents":[]}'));
    geminiChatRequestSetModelName(request, 'gemini-2.0-flash');
    expect(request).toEqual({ contents: [], generationConfig: {} });
  });
});

describe('GeminiInlineData.ToFileSource', () => {
  it('returns null for a nil receiver or empty data (gemini.go:266-268)', () => {
    expect(geminiInlineDataToFileSource(null)).toBeNull();
    expect(geminiInlineDataToFileSource(undefined)).toBeNull();
    expect(geminiInlineDataToFileSource({ mimeType: 'image/png', data: '' })).toBeNull();
  });

  it('treats an http(s) payload as a URL and anything else as base64', () => {
    expect(geminiInlineDataToFileSource({ mimeType: 'image/png', data: 'https://x/y.png' })?.isUrl()).toBe(true);
    const inline = geminiInlineDataToFileSource({ mimeType: 'image/png', data: 'AAAA' });
    expect(inline?.isUrl()).toBe(false);
    expect(inline?.getRawData()).toBe('AAAA');
  });
});

describe('HasGeminiUsageMetadataTokens', () => {
  it.each([
    { name: 'nil', metadata: null as GeminiUsageMetadata | null, expected: false },
    { name: 'all zero', metadata: emptyUsageMetadata, expected: false },
    { name: 'cached content only', metadata: { ...emptyUsageMetadata, cachedContentTokenCount: 1 }, expected: true },
    { name: 'thoughts only', metadata: { ...emptyUsageMetadata, thoughtsTokenCount: 1 }, expected: true },
    {
      name: 'candidates detail only',
      metadata: {
        ...emptyUsageMetadata,
        candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 0 }, { modality: 'AUDIO', tokenCount: 5 }],
      },
      expected: true,
    },
    {
      name: 'details all zero',
      metadata: { ...emptyUsageMetadata, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 0 }] },
      expected: false,
    },
  ])('$name', ({ metadata, expected }) => {
    expect(hasGeminiUsageMetadataTokens(metadata)).toBe(expected);
  });
});

// Candidate and prompt-feedback reading, which the Go response test leaves out.
describe('GeminiChatResponse candidates and feedback', () => {
  it('reads a candidate with its finish reason, index and safety ratings (gemini.go:524-531)', () => {
    const response = geminiChatResponseFrom(
      parseBody(
        '{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},' +
          '"finishReason":"STOP","index":1,"safetyRatings":[{"category":"HARM","probability":"NEGLIGIBLE"}]}]}',
      ),
    );
    expect(response.candidates).toEqual([
      {
        content: { role: 'model', parts: [{ text: 'hi' }] },
        finishReason: 'STOP',
        index: 1,
        safetyRatings: [{ category: 'HARM', probability: 'NEGLIGIBLE' }],
      },
    ]);
  });

  it('keeps an explicit null finishReason absent rather than empty (gemini.go:526)', () => {
    const response = geminiChatResponseFrom(parseBody('{"candidates":[{"content":{},"finishReason":null}]}'));
    expect(response.candidates[0].finishReason).toBeUndefined();
  });

  it('reads grounding metadata and prompt feedback (gemini.go:533-543, 550-553)', () => {
    const response = geminiChatResponseFrom(
      parseBody(
        '{"promptFeedback":{"safetyRatings":[],"blockReason":"PROHIBITED_CONTENT"},' +
          '"candidates":[{"content":{},"groundingMetadata":{"webSearchQueries":["q"],' +
          '"groundingChunks":[{"web":{"uri":"u"}}],"googleMapsWidgetContextToken":"tok"}}]}',
      ),
    );
    expect(response.promptFeedback).toEqual({
      safetyRatings: [],
      blockReason: 'PROHIBITED_CONTENT',
    });
    expect(response.candidates[0].groundingMetadata).toEqual({
      webSearchQueries: ['q'],
      groundingChunks: [{ web: { uri: 'u' } }],
      googleMapsWidgetContextToken: 'tok',
    });
  });
});

describe('GeminiChatResponse.GetUsageMetadata', () => {
  it('returns nil for a nil response (gemini.go:589-591)', () => {
    expect(geminiChatResponseGetUsageMetadata(null)).toBeNull();
  });

  it('returns the metadata when tokens exist even without the presence flag (gemini.go:592)', () => {
    const response = geminiChatResponseFrom(parseBody('{}'));
    response.hasUsageMetadata = false;
    response.usageMetadata = { ...emptyUsageMetadata, totalTokenCount: 9 };
    expect(geminiChatResponseGetUsageMetadata(response)).toEqual(response.usageMetadata);
  });
});

describe('embedding requests', () => {
  it('never reports streaming (gemini.go:653-656, 681-684)', () => {
    expect(geminiEmbeddingRequestIsStream()).toBe(false);
    expect(geminiBatchEmbeddingRequestIsStream()).toBe(false);
  });

  it('combines only the content part texts (gemini.go:659-668)', () => {
    const request = geminiEmbeddingRequestFrom(
      parseBody('{"content":{"role":"user","parts":[{"text":"a"},{"inlineData":{"mimeType":"image/png","data":"x"}}]}}'),
    );
    expect(geminiEmbeddingRequestGetTokenCountMeta(request)).toEqual({ combineText: 'a' });
  });

  it('skips an empty sub-request text when batching (gemini.go:690)', () => {
    const batch = geminiBatchEmbeddingRequestFrom(
      parseBody(
        '{"requests":[{"content":{"parts":[{"text":"one"}]}},{"content":{"parts":[]}},' +
          '{"content":{"parts":[{"text":"two"}]}}]}',
      ),
    );
    expect(geminiBatchEmbeddingRequestGetTokenCountMeta(batch)).toEqual({ combineText: 'one\ntwo' });
  });

  it('sets the model on every sub-request but leaves it for an empty name (gemini.go:700-706)', () => {
    const batch = geminiBatchEmbeddingRequestFrom(parseBody('{"requests":[{"content":{"parts":[]}}]}'));
    geminiBatchEmbeddingRequestSetModelName(batch, '');
    expect(batch.requests?.[0].model).toBe('');
    geminiBatchEmbeddingRequestSetModelName(batch, 'gemini-embedding-001');
    expect(batch.requests?.[0].model).toBe('gemini-embedding-001');
  });

  it('keeps a single embedding request model for an empty name (gemini.go:671-675)', () => {
    const request = geminiEmbeddingRequestFrom(parseBody('{"model":"keep","content":{"parts":[]}}'));
    geminiEmbeddingRequestSetModelName(request, '');
    expect(request.model).toBe('keep');
    geminiEmbeddingRequestSetModelName(request, 'other');
    expect(request.model).toBe('other');
  });
});

describe('GeminiEmbeddingUsageMetadata.GeminiUsageMetadata', () => {
  it.each([
    { name: 'nil', metadata: null, expected: null },
    { name: 'zero count', metadata: { promptTokenCount: 0 }, expected: null },
    { name: 'negative count', metadata: { promptTokenCount: -1 }, expected: null },
    {
      name: 'positive count',
      metadata: { promptTokenCount: 12, promptTokenDetails: [{ modality: 'TEXT', tokenCount: 12 }] },
      expected: {
        ...emptyUsageMetadata,
        promptTokenCount: 12,
        totalTokenCount: 12,
        promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }],
      },
    },
    {
      name: 'no details',
      metadata: { promptTokenCount: 4 },
      expected: { ...emptyUsageMetadata, promptTokenCount: 4, totalTokenCount: 4 },
    },
  ])('$name', ({ metadata, expected }) => {
    expect(geminiEmbeddingUsageToGeminiUsageMetadata(metadata)).toEqual(expected);
  });
});

describe('GeminiThinkingConfig.SetThinkingBudget', () => {
  it('stores the budget as-is, including a negative value (gemini.go:256-258)', () => {
    const config: GeminiThinkingConfig = {};
    geminiThinkingConfigSetThinkingBudget(config, -1);
    expect(config.thinkingBudget).toBe(-1);
  });
});

describe('Gemini wire parity', () => {
  it('preserves nil versus empty required slices', () => {
    expect(marshalGeminiChatRequest(geminiChatRequestFrom({}))).toEqual({
      contents: null,
      generationConfig: {},
    });
    expect(marshalGeminiChatRequest(geminiChatRequestFrom({ contents: [] }))).toEqual({
      contents: [],
      generationConfig: {},
    });
    expect(marshalGeminiChatRequest(geminiChatRequestFrom({ contents: [{}] }))).toEqual({
      contents: [{ parts: null }],
      generationConfig: {},
    });
    expect(marshalGeminiEmbeddingRequest(geminiEmbeddingRequestFrom({}))).toEqual({
      content: { parts: null },
    });
    expect(marshalGeminiBatchEmbeddingRequest(geminiBatchEmbeddingRequestFrom({}))).toEqual({
      requests: null,
    });
  });

  it('decodes nested provider-native billing usage before settlement', () => {
    const response = geminiChatResponseFrom({
      candidates: [],
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 1,
        totalTokenCount: 2,
        billing_usage: {
          source: 'gemini_chat',
          semantic: 'gemini',
          gemini_usage_metadata: {
            promptTokenCount: 10,
            toolUsePromptTokenCount: 2,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 4,
            totalTokenCount: 19,
            cachedContentTokenCount: 5,
          },
        },
      },
    });
    const [usage, recognized] = canonicalUsage(response.usageMetadata.billingUsage);
    expect(recognized).toBe(true);
    expect(usage).toMatchObject({
      promptTokens: 12,
      completionTokens: 7,
      totalTokens: 19,
      promptTokensDetails: { cachedTokens: 5 },
      completionTokenDetails: { reasoningTokens: 4 },
    });
  });
});
