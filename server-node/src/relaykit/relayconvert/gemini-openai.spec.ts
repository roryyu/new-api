import {
  ChatToGeminiStreamConverter,
  GEMINI_TO_OPENAI_CHAT,
  GEMINI_TO_OPENAI_RESPONSES,
  GeminiToChatStreamConverter,
  GeminiToResponsesStreamConverter,
  OPENAI_CHAT_TO_GEMINI,
  OPENAI_RESPONSES_TO_GEMINI,
  ResponsesToGeminiStreamConverter,
  geminiRequestToOpenAIChat,
  geminiRequestToOpenAIResponses,
  geminiResponseToOpenAIChat,
  geminiResponseToOpenAIResponses,
  geminiUsageMetadataFromUsage,
  openAIChatRequestToGemini,
  openAIChatResponseToGemini,
  responsesRequestToGemini,
  responsesResponseToGemini,
  usageFromGeminiMetadata,
} from './gemini-openai';

type Json = Record<string, any>;

const anthropicBilling = {
  source: 'claude_messages',
  semantic: 'anthropic',
  claude_usage: {
    input_tokens: 11,
    output_tokens: 7,
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 3,
  },
};

function event(payload: Json): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function events(output: string): Json[] {
  return output.split('\n\n')
    .filter((frame) => frame !== '')
    .map((frame) => JSON.parse(frame.slice(frame.indexOf(':') + 1).trimStart()));
}

function candidate(parts: Json[], extra: Json = {}): Json {
  return {
    index: 0,
    content: { role: 'model', parts },
    safetyRatings: [],
    ...extra,
  };
}

function geminiUsage(extra: Json = {}): Json {
  return {
    promptTokenCount: 10,
    toolUsePromptTokenCount: 2,
    candidatesTokenCount: 5,
    thoughtsTokenCount: 3,
    totalTokenCount: 20,
    cachedContentTokenCount: 4,
    promptTokensDetails: [
      { modality: 'TEXT', tokenCount: 8 },
      { modality: 'IMAGE', tokenCount: 2 },
    ],
    toolUsePromptTokensDetails: [{ modality: 'AUDIO', tokenCount: 2 }],
    candidatesTokensDetails: [
      { modality: 'TEXT', tokenCount: 4 },
      { modality: 'IMAGE', tokenCount: 1 },
    ],
    ...extra,
  };
}

describe('Gemini and OpenAI conversion', () => {
  it('exports the four Advanced Custom converter identifiers', () => {
    expect([
      OPENAI_RESPONSES_TO_GEMINI,
      GEMINI_TO_OPENAI_CHAT,
      OPENAI_CHAT_TO_GEMINI,
      GEMINI_TO_OPENAI_RESPONSES,
    ]).toEqual([
      'openai_responses_to_gemini_generate_content',
      'gemini_generate_content_to_openai_chat_completions',
      'openai_chat_completions_to_gemini_generate_content',
      'gemini_generate_content_to_openai_responses',
    ]);
  });

  it('converts Responses requests with tools, custom calls, media, schemas, and explicit zero values', () => {
    const converted: Json = responsesRequestToGemini({
      model: 'gemini-3-pro-preview',
      temperature: 0,
      top_p: 0,
      max_output_tokens: 0,
      instructions: 'Be brief.',
      text: { format: { type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'string' } } } } },
      reasoning: { effort: 'xhigh' },
      tools: [{ type: 'function', name: 'weather', description: 'Lookup', parameters: { type: 'object', properties: {} } }],
      tool_choice: { type: 'function', name: 'weather' },
      input: [
        { role: 'user', content: [
          { type: 'input_text', text: 'Weather?' },
          { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
        ] },
        { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'function_call_output', call_id: 'call_1', output: [
          { type: 'output_text', text: 'Sunny' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,BB==' },
        ] },
        { type: 'custom_tool_call', call_id: 'custom_1', name: 'shell', input: '' },
        { type: 'custom_tool_call_output', call_id: 'custom_1', output: 'done' },
      ],
    }, { functionCallThoughtSignatureEnabled: true });

    expect(converted.generationConfig).toMatchObject({
      temperature: 0,
      topP: 0,
      maxOutputTokens: 0,
      responseMimeType: 'application/json',
      responseSchema: { type: 'object', properties: { answer: { type: 'string' } } },
      thinkingConfig: { thinkingLevel: 'high' },
    });
    expect(converted.systemInstruction).toEqual({ parts: [{ text: 'Be brief.' }] });
    expect(converted.tools).toEqual([{ functionDeclarations: [{ name: 'weather', description: 'Lookup' }] }]);
    expect(converted.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather'] } });
    expect(converted.contents[0]).toEqual({ role: 'user', parts: [
      { text: 'Weather?' },
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ] });
    expect(converted.contents[1].parts[0]).toMatchObject({
      thoughtSignature: 'context_engineering_is_the_way_to_go',
      functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } },
    });
    expect(converted.contents[2].parts[0].functionResponse).toMatchObject({
      id: 'call_1', name: 'weather', response: { content: 'Sunny' },
      parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'BB==' } }],
    });
    expect(converted.contents[3].parts[0].functionCall.args).toEqual({ input: '' });
    expect(converted.contents[4].parts[0].functionResponse).toMatchObject({ id: 'custom_1', name: 'shell', response: { content: 'done' } });
  });

  it('converts Chat requests and preserves false, zero, native reasoning, media, and tool history', () => {
    const converted: Json = openAIChatRequestToGemini({
      model: 'gemini-2.5-pro',
      temperature: 0,
      top_p: 0,
      max_completion_tokens: 0,
      seed: 0,
      stop: ['END'],
      reasoning_effort: 'high',
      extra_body: { google: { thinking_config: { thinking_budget: 1234, include_thoughts: false } } },
      messages: [
        { role: 'system', content: 'System' },
        { role: 'developer', content: 'Developer' },
        { role: 'user', content: [
          { type: 'text', text: 'Look' },
          { type: 'image_url', image_url: { url: 'data:image/webp;base64,AA==' } },
          { type: 'input_audio', input_audio: { data: 'BB==', format: 'wav' } },
        ] },
        { role: 'assistant', content: '', tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"enabled":false,"count":0}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      ],
      tools: [{ type: 'function', function: { name: 'weather', strict: false, parameters: { type: 'object', properties: {} } } }],
      response_format: { type: 'json_object' },
    }, { functionCallThoughtSignatureEnabled: true });

    expect(converted.generationConfig).toMatchObject({
      temperature: 0, topP: 0, maxOutputTokens: 0, seed: 0,
      stopSequences: ['END'], responseMimeType: 'application/json',
      thinkingConfig: { thinkingBudget: 1234, includeThoughts: false },
    });
    expect(converted.systemInstruction).toEqual({ parts: [{ text: 'System\nDeveloper' }] });
    expect(converted.contents[0].parts).toEqual([
      { text: 'Look' },
      { inlineData: { mimeType: 'image/webp', data: 'AA==' } },
      { inlineData: { mimeType: 'audio/wav', data: 'BB==' } },
    ]);
    expect(converted.contents[1].parts[0]).toMatchObject({
      thoughtSignature: 'context_engineering_is_the_way_to_go',
      functionCall: { id: 'call_1', name: 'weather', args: { enabled: false, count: 0 } },
    });
    expect(converted.contents[2].parts[0].functionResponse).toEqual({
      id: 'call_1', name: 'weather', response: { ok: true },
    });
    expect(converted.tools[0].functionDeclarations[0].strict).toBe(false);
    expect(() => openAIChatRequestToGemini({
      model: 'gemini-2.5-pro', messages: [{ role: 'assistant', tool_calls: [
        { id: 'call_1', function: { name: 'weather', arguments: '[]' } },
      ] }],
    })).toThrow('invalid arguments');
  });

  it('converts Gemini requests to Chat with correlated history, thoughts, media, and tools', () => {
    const converted: Json = geminiRequestToOpenAIChat({
      systemInstruction: { parts: [{ text: 'System' }] },
      generationConfig: {
        temperature: 0, topP: 0, topK: 0, maxOutputTokens: 0, candidateCount: 1,
        stopSequences: ['END'], thinkingConfig: { thinkingLevel: 'xhigh', includeThoughts: false },
      },
      tools: [{ functionDeclarations: { name: 'weather', description: 'Lookup', parameters: { type: 'object' } } }],
      contents: [
        { role: 'model', parts: [
          { text: 'Checking', thought: true },
          { functionCall: { name: 'weather', args: { city: 'Paris' } } },
          { functionCall: { id: 'call_2', name: 'clock', args: {} } },
          { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        ] },
        { role: 'user', parts: [
          { functionResponse: { name: 'clock', response: { time: '12:00' } } },
          { functionResponse: { name: 'weather', response: { ok: false, count: 0 } } },
          { inlineData: { mimeType: 'application/pdf', data: 'BB==' } },
          { inlineData: { mimeType: 'text/plain', data: Buffer.from('hello').toString('base64') } },
          { fileData: { fileUri: 'https://example.com/image.png' } },
        ] },
      ],
    }, { model: 'gemini-3-pro-preview', stream: true });

    expect(converted).toMatchObject({
      model: 'gemini-3-pro-preview', stream: true, reasoning_effort: 'xhigh',
      temperature: 0, top_p: 0, top_k: 0, max_tokens: 0, n: 1, stop: ['END'],
    });
    expect(converted.messages[0]).toEqual({ role: 'system', content: 'System' });
    expect(converted.messages[1]).toMatchObject({
      role: 'assistant', reasoning_content: 'Checking',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==', detail: 'auto' } }],
      tool_calls: [
        { id: 'call_1', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
        { id: 'call_2', function: { name: 'clock', arguments: '{}' } },
      ],
    });
    expect(converted.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_2', content: '{"time":"12:00"}' });
    expect(converted.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"ok":false,"count":0}' });
    expect(converted.messages[4].content).toEqual([
      { type: 'file', file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,BB==' } },
      { type: 'text', text: 'hello' },
      { type: 'image_url', image_url: { url: 'https://example.com/image.png', detail: 'auto' } },
    ]);
    expect(converted.tools).toEqual([{ type: 'function', function: { name: 'weather', description: 'Lookup', parameters: { type: 'object' } } }]);
  });

  it('bridges Gemini requests to Responses and rejects unsupported cardinality and stateful fields', () => {
    const source = {
      systemInstruction: { parts: [{ text: 'System' }] },
      generationConfig: { temperature: 0, maxOutputTokens: 0, candidateCount: 1 },
      contents: [
        { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } } }] },
        { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'weather', response: { ok: true } } }] },
      ],
    };
    const converted: Json = geminiRequestToOpenAIResponses(source, { model: 'gpt-5' });
    expect(converted).toMatchObject({ model: 'gpt-5', temperature: 0, max_output_tokens: 0, instructions: 'System' });
    expect(converted.input).toEqual([
      { role: 'assistant', content: '' },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
    ]);
    expect(() => geminiRequestToOpenAIResponses({
      ...source, generationConfig: { candidateCount: 2 },
    }, { model: 'gpt-5' })).toThrow('n>1');
    expect(() => responsesRequestToGemini({ model: 'gemini-3-pro', input: 'x', previous_response_id: 'resp_1' }))
      .toThrow('previous_response_id');
    expect(() => responsesRequestToGemini({ model: 'gemini-3-pro', input: 'x', conversation: {} }))
      .toThrow('conversation');
    expect(() => responsesRequestToGemini({ model: 'gemini-3-pro', input: 'x', prompt: {} }))
      .toThrow('prompt');
    expect(() => responsesRequestToGemini({ model: 'gemini-3-pro', input: 'x', context_management: [] }))
      .toThrow('context_management');
    expect(() => responsesRequestToGemini({ model: 'gemini-3-pro', input: 'x', previous_response_id: '  ' }))
      .not.toThrow();
  });

  it('converts Gemini responses to Chat with reasoning, tools, UTF-8 grounding offsets, and native usage', () => {
    const converted: Json = geminiResponseToOpenAIChat({
      candidates: [candidate([
        { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        { text: '你好，世界' },
        { text: 'Checking', thought: true },
        { functionCall: { id: 'call_1', name: 'weather', args: { enabled: false, count: 0 } } },
      ], {
        finishReason: 'MAX_TOKENS',
        groundingMetadata: {
          groundingChunks: [{ web: { uri: 'https://example.com', title: 'Source' } }],
          groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: 6, text: '你好' }, groundingChunkIndices: [0] }],
        },
      })],
      usageMetadata: geminiUsage(),
    }, 'chatcmpl_1', 123, { model: 'gemini-3-pro' });

    expect(converted).toMatchObject({ id: 'chatcmpl_1', object: 'chat.completion', created: 123, model: 'gemini-3-pro' });
    const choice = converted.choices[0];
    expect(choice.finish_reason).toBe('tool_calls');
    expect(choice.message.reasoning_content).toBe('Checking');
    expect(choice.message.tool_calls[0].function.arguments).toBe('{"enabled":false,"count":0}');
    const prefix = choice.message.content.slice(0, choice.message.content.indexOf('你好'));
    expect(choice.message.annotations).toEqual([{
      type: 'url_citation',
      url_citation: { start_index: Array.from(prefix).length, end_index: Array.from(prefix).length + 2, url: 'https://example.com', title: 'Source' },
    }]);
    expect(converted.usage).toMatchObject({
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 4, text_tokens: 8, image_tokens: 2, audio_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3, text_tokens: 4, image_tokens: 1 },
      billing_usage: { source: 'gemini_chat', semantic: 'gemini', gemini_usage_metadata: { totalTokenCount: 20 } },
    });
  });

  it('converts Chat responses to Gemini and preserves provider-native billing sidecars', () => {
    const converted: Json = openAIChatResponseToGemini({
      choices: [{ index: 0, finish_reason: 'tool_calls', message: {
        role: 'assistant', content: 'Done',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"ok":false}' } }],
      } }],
      usage: {
        prompt_tokens: 11, completion_tokens: 7, total_tokens: 18,
        prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 },
        billing_usage: anthropicBilling,
      },
    });
    expect(converted.candidates[0]).toMatchObject({
      finishReason: 'STOP',
      content: { role: 'model', parts: [
        { text: 'Done' },
        { functionCall: { id: 'call_1', name: 'weather', args: { ok: false } } },
      ] },
    });
    expect(converted.usageMetadata).toMatchObject({
      promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18,
      billing_usage: anthropicBilling,
    });
    expect(converted.usageMetadata.billingUsage).toBeUndefined();
  });

  it('converts Responses responses to Gemini through Chat without losing Anthropic usage', () => {
    const converted: Json = responsesResponseToGemini({
      id: 'resp_1', created_at: 123, model: 'gpt-5', status: 'completed',
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] },
        { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
      ],
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, billing_usage: anthropicBilling },
    });
    expect(converted.candidates[0].content.parts).toEqual([
      { text: 'Done' },
      { functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } } },
    ]);
    expect(converted.usageMetadata).toMatchObject({
      promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18,
      billing_usage: anthropicBilling,
    });
  });

  it('converts Gemini responses to Responses through Chat and retains native usage and citations', () => {
    const converted: Json = geminiResponseToOpenAIResponses({
      candidates: [candidate([
        { text: 'Checking', thought: true },
        { text: '你好' },
        { functionCall: { id: 'call_1', name: 'weather', args: { ok: false } } },
      ], {
        finishReason: 'STOP',
        groundingMetadata: {
          groundingChunks: [{ web: { uri: 'https://example.com', title: 'Source' } }],
          groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: 6, text: '你好' }, groundingChunkIndices: [0] }],
        },
      })],
      usageMetadata: geminiUsage(),
    }, 'chatcmpl_1', 123, { model: 'gemini-3-pro' });

    expect(converted).toMatchObject({ id: 'chatcmpl_1', object: 'response', created_at: 123, status: 'completed' });
    expect(converted.output[0]).toMatchObject({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking' }] });
    expect(converted.output[1].content[0]).toMatchObject({
      text: '你好', annotations: [{ type: 'url_citation', start_index: 0, end_index: 2, url: 'https://example.com', title: 'Source' }],
    });
    expect(converted.output[2]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'weather' });
    expect(converted.usage).toMatchObject({
      input_tokens: 12, output_tokens: 8, total_tokens: 20,
      input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 },
      billing_usage: { source: 'gemini_chat', semantic: 'gemini', gemini_usage_metadata: { totalTokenCount: 20 } },
    });
  });

  it('exposes usage helpers with cache, modality, fallback, and native snapshot restoration', () => {
    const usage = usageFromGeminiMetadata(geminiUsage())!;
    expect(usage).toMatchObject({
      promptTokens: 12, completionTokens: 8, totalTokens: 20,
      promptTokensDetails: { cachedTokens: 4, textTokens: 8, imageTokens: 2, audioTokens: 2 },
      completionTokenDetails: { reasoningTokens: 3, textTokens: 4, imageTokens: 1 },
    });
    expect(usageFromGeminiMetadata(undefined, 9)).toMatchObject({ promptTokens: 9, promptTokensDetails: { textTokens: 9 } });
    const restored = geminiUsageMetadataFromUsage({
      prompt_tokens: 1, completion_tokens: 1, total_tokens: 2,
      billing_usage: {
        source: 'gemini_chat', semantic: 'gemini', estimated: true,
        gemini_usage_metadata: geminiUsage(),
      },
    });
    expect(restored).toMatchObject({ promptTokenCount: 10, totalTokenCount: 20, cachedContentTokenCount: 4 });
    expect(restored.billingUsage?.estimated).toBe(true);
  });
});

describe('Gemini and OpenAI stream conversion', () => {
  it('buffers Chat tool arguments, preserves zero/false, emits usage, and finalizes idempotently', () => {
    const converter = new ChatToGeminiStreamConverter({ model: 'gemini-3-pro' });
    expect(converter.convert(event({ id: 'chatcmpl_1', created: 123, model: 'gemini-3-pro', choices: [
      { index: 0, delta: { role: 'assistant' }, finish_reason: null },
    ] }))).toBe('');
    expect(converter.convert(event({ choices: [
      { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"ok":' } }] }, finish_reason: null },
    ] }))).toBe('');
    const finished = converter.convert(event({ choices: [
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'false,"count":0}' } }] }, finish_reason: 'tool_calls' },
    ] }));
    expect(events(finished)[0].candidates[0]).toEqual({
      index: 0,
      content: { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'weather', args: { ok: false, count: 0 } } }] },
      safetyRatings: [], finishReason: 'STOP',
    });
    const usage = converter.convert(event({ choices: [], usage: {
      prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, billing_usage: anthropicBilling,
    } }));
    expect(events(usage)[0]).toMatchObject({
      candidates: [], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18, billing_usage: anthropicBilling },
    });
    expect(converter.finish()).toBe('');
    expect(converter.finish()).toBe('');
    expect(() => converter.convert(event({ choices: [] }))).toThrow('after finalization');
  });

  it('finalizes pending Chat calls at EOF and supports source index reuse with a new identity', () => {
    const converter = new ChatToGeminiStreamConverter();
    converter.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_1', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
    ] }, finish_reason: null }] }));
    converter.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_2', function: { name: 'clock', arguments: '{}' } },
    ] }, finish_reason: null }] }));
    const output = events(converter.finish());
    expect(output[0].candidates[0].content.parts.map((part: Json) => part.functionCall)).toEqual([
      { id: 'call_1', name: 'weather', args: { city: 'Paris' } },
      { id: 'call_2', name: 'clock', args: {} },
    ]);
    expect(output[0].candidates[0].finishReason).toBe('STOP');
  });

  it('reports Chat stream tool identity, missing-name, negative-index, and upstream errors', () => {
    const nameMutation = new ChatToGeminiStreamConverter();
    nameMutation.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_1', function: { name: 'weather', arguments: '' } },
    ] }, finish_reason: null }] }));
    expect(() => nameMutation.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, function: { name: 'clock' } },
    ] }, finish_reason: null }] }))).toThrow('changed name');

    const missingName = new ChatToGeminiStreamConverter();
    missingName.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_1', function: { arguments: '{}' } },
    ] }, finish_reason: null }] }));
    expect(() => missingName.finish()).toThrow('without a name');

    const negative = new ChatToGeminiStreamConverter();
    expect(() => negative.convert(event({ choices: [{ index: 0, delta: { tool_calls: [
      { index: -1, function: { name: 'weather' } },
    ] }, finish_reason: null }] }))).toThrow('negative tool index');
    expect(() => negative.convert(event({ error: { message: 'upstream failed' } }))).toThrow('upstream failed');
  });

  it('converts Gemini text and cross-chunk UTF-8 grounding citations', () => {
    const converter = new GeminiToChatStreamConverter('chatcmpl_1', 123, { model: 'gemini-3-pro' });
    const first = converter.convert(event({ candidates: [candidate([{ text: '你' }])] }));
    expect(events(first)[0].choices[0].delta).toEqual({ content: '你' });
    const second = converter.convert(event({ candidates: [candidate([{ text: '好' }], {
      groundingMetadata: {
        groundingChunks: [{ web: { uri: 'https://example.com', title: 'Source' } }],
        groundingSupports: [{ segment: { partIndex: 0, startIndex: 0, endIndex: 6, text: '你好' }, groundingChunkIndices: [0] }],
      },
    })] }));
    expect(events(second)[0].choices[0].delta.annotations).toEqual([{
      type: 'url_citation', url_citation: { start_index: 0, end_index: 2, url: 'https://example.com', title: 'Source' },
    }]);
    expect(events(converter.finish())[0].choices[0].finish_reason).toBe('stop');
  });

  it('keeps Gemini tool indexes stable and emits terminal tool_calls once', () => {
    const converter = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    const first = events(converter.convert(event({ candidates: [candidate([
      { functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } } },
    ])] })));
    expect(first[0].choices[0].delta.tool_calls[0].index).toBe(0);
    expect(first[0].choices[0].finish_reason).toBeUndefined();
    const second = events(converter.convert(event({ candidates: [candidate([
      { functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } } },
      { functionCall: { id: 'call_2', name: 'clock', args: {} } },
    ], { finishReason: 'TOOL_CALLS' })] })));
    expect(second[0].choices[0].delta.tool_calls.map((tool: Json) => tool.index)).toEqual([0, 1]);
    expect(second.at(-1)?.choices[0].finish_reason).toBeUndefined();
    expect(events(converter.finish()).at(-1)?.choices[0].finish_reason).toBe('tool_calls');
    expect(converter.finish()).toBe('');
  });

  it('reconstructs Gemini partial JSONPath calls with explicit false, zero, null, arrays, and appended strings', () => {
    const converter = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    const pending = events(converter.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_1', name: 'weather', willContinue: true,
      partialArgs: [{ jsonPath: '$.city', stringValue: 'Par' }],
    } }])] })));
    expect(pending[0].choices[0].delta).toEqual({});
    const output = events(converter.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_1', name: 'weather', willContinue: false,
      partialArgs: [
        { jsonPath: '$.city', stringValue: 'is' },
        { jsonPath: '$.count', numberValue: 0 },
        { jsonPath: '$.enabled', boolValue: false },
        { jsonPath: '$.items[0]', nullValue: null },
      ],
    } }], { finishReason: 'STOP' })] })));
    const tool = output[0].choices[0].delta.tool_calls[0];
    expect(JSON.parse(tool.function.arguments)).toEqual({ city: 'Paris', count: 0, enabled: false, items: [null] });
    expect(output.at(-1)?.choices[0].finish_reason).toBe('tool_calls');
  });

  it('treats empty partialArgs as a complete call and reports incomplete or mutating partial calls at EOF', () => {
    const complete = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    const output = events(complete.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_1', name: 'weather', args: { ok: false }, partialArgs: [],
    } }])] })));
    expect(output[0].choices[0].delta.tool_calls).toHaveLength(1);
    expect(complete.finish()).not.toBe('');

    const incomplete = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    incomplete.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_1', name: 'weather', willContinue: true,
      partialArgs: [{ jsonPath: '$.city', stringValue: 'Paris' }],
    } }])] }));
    expect(() => incomplete.finish()).toThrow('incomplete function call for candidate 0');

    const mutation = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    mutation.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_1', name: 'weather', willContinue: true,
    } }])] }));
    expect(() => mutation.convert(event({ candidates: [candidate([{ functionCall: {
      id: 'call_2', name: 'weather', willContinue: false,
    } }])] }))).toThrow('changed id');
  });

  it('rejects invalid partial paths, oversized indexes, and Gemini upstream errors', () => {
    for (const [jsonPath, message] of [
      ['$', 'targets the arguments root'],
      ['$.items[4096]', 'materialization limit'],
      ['$.items[-1]', 'unsupported selector'],
    ] as const) {
      const converter = new GeminiToChatStreamConverter('chatcmpl_1', 123);
      expect(() => converter.convert(event({ candidates: [candidate([{ functionCall: {
        name: 'weather', partialArgs: [{ jsonPath, stringValue: 'x' }],
      } }])] }))).toThrow(message);
    }
    const converter = new GeminiToChatStreamConverter('chatcmpl_1', 123);
    expect(() => converter.convert(event({ error: { message: 'Gemini failed' } }))).toThrow('Gemini failed');
  });

  it('preserves usage in Responses-to-Gemini streams around the lossy Chat bridge', () => {
    const converter = new ResponsesToGeminiStreamConverter({ model: 'gemini-3-pro' });
    const output = [
      converter.convert(event({ type: 'response.created', response: { id: 'resp_1', created_at: 123, model: 'gpt-5' } })),
      converter.convert(event({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Done' })),
      converter.convert(event({ type: 'response.completed', response: {
        id: 'resp_1', created_at: 123, model: 'gpt-5', status: 'completed', output: [],
        usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, billing_usage: anthropicBilling },
      } })),
      converter.finish(),
    ].join('');
    const frames = events(output);
    expect(frames.some((frame) => frame.candidates?.[0]?.content?.parts?.[0]?.text === 'Done')).toBe(true);
    expect(frames.at(-1)).toMatchObject({
      candidates: [], usageMetadata: {
        promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18,
        billing_usage: anthropicBilling,
      },
    });
  });

  it('synthesizes stable hosted web-search events before the Responses terminal event and restores usage', () => {
    const converter = new GeminiToResponsesStreamConverter({ model: 'gemini-3-pro' });
    const output = [
      converter.convert(event({ candidates: [candidate([{ text: 'Answer' }], {
        groundingMetadata: { webSearchQueries: ['new api', 'new api'] },
      })] })),
      converter.convert(event({ candidates: [candidate([], { finishReason: 'STOP' })], usageMetadata: geminiUsage() })),
      converter.finish(),
    ].join('');
    const frames = events(output);
    const added = frames.filter((frame) => frame.type === 'response.output_item.added' && frame.item.type === 'web_search_call');
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ output_index: 1, item: { id: expect.stringMatching(/^ws_/), status: 'in_progress' } });
    const done = frames.find((frame) => frame.type === 'response.output_item.done' && frame.item.type === 'web_search_call');
    expect(done).toMatchObject({ output_index: 1, item: { id: added[0].item.id, status: 'completed', action: { type: 'search', queries: ['new api'] } } });
    const terminal = frames.at(-1)!;
    expect(terminal.type).toBe('response.completed');
    expect(terminal.response.output[1]).toMatchObject({ id: added[0].item.id, type: 'web_search_call' });
    expect(terminal.response.usage).toMatchObject({
      input_tokens: 12, output_tokens: 8, total_tokens: 20,
      billing_usage: { source: 'gemini_chat', semantic: 'gemini', gemini_usage_metadata: { totalTokenCount: 20 } },
    });
    expect(frames.map((frame) => frame.sequence_number)).toEqual(frames.map((_: Json, index: number) => index));
    expect(converter.finish()).toBe('');
  });
});
