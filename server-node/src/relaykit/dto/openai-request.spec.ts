/**
 * Tests for `openai-request.ts`.
 *
 * The cases come from the original tests: the zero-value and SGLang round
 * trips, Kimi K3 message-level tools, the model predicates, and the
 * agent-loop prompt facts. They are transcribed because the wire shape is the
 * contract: what an upstream provider receives is exactly what these assertions
 * pin, including which keys must be absent.
 */

import {
  GeneralOpenAIRequest,
  OpenAIResponsesRequest,
  getSystemRoleName,
  isOpenAiGpt5Model,
  isQwenThinkingBudgetModel,
  marshalGeneralOpenAIRequest,
  marshalOpenAIResponsesRequest,
  parseGeneralOpenAIRequest,
  parseOpenAIResponsesRequest,
} from './openai-request';

/** The bytes an upstream would see, so an unset key reads as absent. */
function chatWire(json: string): Record<string, unknown> {
  return marshalGeneralOpenAIRequest(parseGeneralOpenAIRequest(json)) as Record<string, unknown>;
}

function responsesWire(json: string): Record<string, unknown> {
  return marshalOpenAIResponsesRequest(parseOpenAIResponsesRequest(json)) as Record<string, unknown>;
}

const IMAGE_DATA =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const TOOL_OUTPUT = 'package main\n\nfunc main() {\n\tprintln("hi")\n}';

describe('parseGeneralOpenAIRequest round trip', () => {
  it('keeps every explicit zero and false that the original implementation marshals back to upstream', () => {
    const raw = `{
      "model":"gpt-4.1",
      "stream":false,
      "max_tokens":0,
      "max_completion_tokens":0,
      "top_p":0,
      "top_k":0,
      "n":0,
      "frequency_penalty":0,
      "presence_penalty":0,
      "seed":0,
      "logprobs":false,
      "top_logprobs":0,
      "dimensions":0,
      "return_images":false,
      "return_related_questions":false
    }`;
    expect(chatWire(raw)).toEqual(JSON.parse(raw));
  });

  it('forwards the SGLang and vLLM chat extensions untouched', () => {
    const raw = `{"model":"served-model","min_tokens":0,"top_k":-1,"min_p":0,"repetition_penalty":1,"separate_reasoning":false,"stream_reasoning":false,"regex":"[0-9]+","ebnf":"root ::= \\"yes\\"","stop_token_ids":[0],"stop_regex":["END$"],"no_stop_trim":false,"ignore_eos":false,"skip_special_tokens":false,"continue_final_message":false,"cache_salt":"tenant","chat_template_kwargs":{"enable_thinking":false}}`;
    expect(chatWire(raw)).toEqual(JSON.parse(raw));
  });

  it('keeps a thinking budget of zero for a Qwen model', () => {
    expect(chatWire(`{"model":"qwen-plus","thinking_budget":0}`)).toEqual({
      model: 'qwen-plus',
      thinking_budget: 0,
    });
  });

  it('keeps a thinking budget set in memory for a QwQ model', () => {
    const request = new GeneralOpenAIRequest();
    request.model = 'QwQ-32B';
    request.thinking_budget = 128;
    expect(marshalGeneralOpenAIRequest(request)).toEqual({ model: 'QwQ-32B', thinking_budget: 128 });
  });

  it('drops the thinking budget for a model that has no such parameter', () => {
    const request = new GeneralOpenAIRequest();
    request.model = 'gpt-4.1';
    request.thinking_budget = 128;
    expect(marshalGeneralOpenAIRequest(request)).not.toHaveProperty('thinking_budget');
  });

  it.each([
    ['qwen-plus', true],
    ['Qwen/Qwen3-235B-A22B-Thinking-2507', true],
    ['qwq-32b', true],
    ['provider/qwen-plus', true],
    ['provider/qwq-32b', true],
    ['gpt-4.1', false],
    ['deepseek-r1', false],
  ] as [string, boolean][])('reads %s as a Qwen thinking-budget model: %s', (model, want) => {
    expect(isQwenThinkingBudgetModel(model)).toBe(want);
  });

  it('forwards an unset optional field as absent, not as null', () => {
    // The original implementation decodes a JSON null into a nil pointer or interface, and `omitempty`
    // then writes nothing; only raw-message fields keep the `null`.
    const wire = chatWire(
      `{"model":"m","stream":null,"max_tokens":null,"top_p":null,"stop":null,"tool_choice":null,"temperature":null,"response_format":null,"web_search_options":null,"min_tokens":null,"n":null,"verbosity":null}`,
    );
    expect(wire).toEqual({ model: 'm', verbosity: null });
  });

  it('filters members the declared nested structs do not have', () => {
    expect(chatWire(`{"model":"m","stream_options":{"include_usage":true,"vendor_only":1}}`)).toEqual({
      model: 'm',
      stream_options: { include_usage: true },
    });
  });

  it('omits a nested bool that is false, as the original implementation marshals an empty value type', () => {
    expect(chatWire(`{"model":"m","stream_options":{"include_usage":false}}`)).toEqual({
      model: 'm',
      stream_options: {},
    });
  });

  it('keeps a raw-message member that is explicitly null', () => {
    expect(chatWire(`{"model":"m","response_format":{"type":"","json_schema":null}}`)).toEqual({
      model: 'm',
      response_format: { json_schema: null },
    });
  });
});

describe('parseGeneralOpenAIRequest tools', () => {
  const weatherTool = `{"type":"function","function":{"name":"get_weather","description":"Get the weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}`;

  it('forwards a declared tool byte-for-byte', () => {
    const wire = chatWire(`{"model":"m","tools":[${weatherTool}]}`);
    expect(wire['tools']).toEqual(JSON.parse(`[${weatherTool}]`));
  });

  it('drops tool members the original implementation does not declare and a null parameters schema', () => {
    const wire = chatWire(
      `{"model":"m","tools":[{"type":"function","vendor2":2,"function":{"name":"f","parameters":null,"vendor":1,"arguments":""}}]}`,
    );
    expect(wire['tools']).toEqual([{ type: 'function', function: { name: 'f' } }]);
  });

  it('sends a native tool whole instead of the declared fields', () => {
    const request = new GeneralOpenAIRequest();
    request.model = 'm';
    request.tools = [{ type: 'function', native: { type: 'shell', vendor: { sandbox: true } } }];
    expect(marshalGeneralOpenAIRequest(request)['tools']).toEqual([
      { type: 'shell', vendor: { sandbox: true } },
    ]);
  });

  it('writes an empty tool as the zero struct the original implementation reaches for', () => {
    const request = new GeneralOpenAIRequest();
    request.model = 'm';
    request.tools = [{}];
    expect(marshalGeneralOpenAIRequest(request)['tools']).toEqual([
      { type: '', function: { name: '' } },
    ]);
  });
});

describe('message-level tools (Kimi K3 dynamic tool loading)', () => {
  const topLevelTools = [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
  ];
  const systemTimeTool = [
    {
      type: 'function',
      function: {
        name: 'get_current_time',
        description: 'Get the current time of a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    },
  ];

  const raw = JSON.stringify({
    model: 'kimi-k3',
    tool_choice: 'required',
    tools: topLevelTools,
    messages: [
      { role: 'system', content: 'You are Kimi.' },
      { role: 'user', content: 'What time is it in Beijing?' },
      { role: 'system', tools: systemTimeTool },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_current_time', arguments: '{"city":"Beijing"}' },
          },
        ],
      },
      {
        role: 'system',
        content: '',
        tools: [{ type: 'function', function: { name: 'lookup_order', parameters: { type: 'object' } } }],
      },
    ],
  });

  it('writes each message exactly as the original implementation does', () => {
    const wire = chatWire(raw);
    const messages = wire['messages'] as Record<string, unknown>[];
    expect(messages).toHaveLength(5);
    expect(wire['tool_choice']).toBe('required');
    expect(wire['tools']).toEqual(topLevelTools);

    // A regular message keeps its content and has no tools key at all.
    expect(messages[0]).toEqual({ role: 'system', content: 'You are Kimi.' });
    expect(messages[1]).toEqual({ role: 'user', content: 'What time is it in Beijing?' });

    // The tool-loading message carries no content key, so the upstream accepts it.
    expect(messages[2]).toEqual({ role: 'system', tools: systemTimeTool });

    // An assistant replay still emits an explicit null content.
    expect(messages[3]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'get_current_time', arguments: '{"city":"Beijing"}' },
        },
      ],
    });

    // An explicit empty string next to tools is forwarded for the upstream to judge.
    expect(messages[4]).toEqual({
      role: 'system',
      content: '',
      tools: [{ type: 'function', function: { name: 'lookup_order', parameters: { type: 'object' } } }],
    });
  });

  it('keeps undeclared members inside message-level tools, which are raw bytes', () => {
    const wire = chatWire(`{"model":"m","messages":[{"role":"system","tools":[{"vendor":1}]}]}`);
    const messages = wire['messages'] as Record<string, unknown>[];
    expect(messages[0]).toEqual({ role: 'system', tools: [{ vendor: 1 }] });
  });

  it('counts message tools alongside the top-level ones in the prompt estimate', () => {
    const meta = parseGeneralOpenAIRequest(raw).getTokenCountMeta();
    expect(meta.toolsCount).toBe(3);
    expect(meta.messagesCount).toBe(5);
    for (const want of ['get_weather', 'get_current_time', 'Get the current time of a city', 'lookup_order']) {
      expect(meta.combineText).toContain(want);
    }
  });
});

describe('GeneralOpenAIRequest prompt facts', () => {
  it('sees replayed tools, tool calls and tool output as the model reads them', () => {
    const raw = `{"model":"m","messages":[
      {"role":"user","content":[{"type":"text","text":"show main.ts"},{"type":"image_url","image_url":{"url":"data:image/png;base64,${IMAGE_DATA}"}}]},
      {"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"main.ts\\"}"}}]},
      {"role":"tool","tool_call_id":"c1","content":${JSON.stringify(TOOL_OUTPUT)}}],
      "tools":[{"type":"function","function":{"name":"read_file","description":"Read a file","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}]}`;
    const meta = parseGeneralOpenAIRequest(raw).getTokenCountMeta();
    for (const want of ['read_file', '{"path":"main.ts"}', TOOL_OUTPUT, 'Read a file', '"properties":{"path":{"type":"string"}}']) {
      expect(meta.combineText).toContain(want);
    }
    // Tool output is counted as raw text, and the image stays out of the text.
    expect(meta.combineText).not.toContain('\\n');
    expect(meta.combineText).not.toContain('map[');
    expect(meta.combineText).not.toContain(IMAGE_DATA);
    // An omitted detail stays empty so the estimate uses the upstream default.
    expect(meta.files).toHaveLength(1);
    expect(meta.files?.[0]?.fileType).toBe('image');
    expect(meta.files?.[0]?.detail).toBe('');
    expect(meta.toolsCount).toBe(1);
    expect(meta.nameCount).toBe(0);
  });

  it('does not report a text part as a file', () => {
    const meta = parseGeneralOpenAIRequest(
      `{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}]}`,
    ).getTokenCountMeta();
    expect(meta.files).toEqual([]);
    expect(meta.combineText).toBe('user\nhello');
  });

  it('counts a message name and takes the larger max-tokens bound', () => {
    const request = parseGeneralOpenAIRequest(
      `{"model":"m","max_tokens":10,"max_completion_tokens":42,"messages":[{"role":"assistant","name":"weather","content":"ok"}]}`,
    );
    const meta = request.getTokenCountMeta();
    expect(meta.maxTokens).toBe(42);
    expect(meta.nameCount).toBe(1);
    expect(meta.combineText).toContain('weather');
    expect(request.getMaxTokens()).toBe(42);
  });

  it('reads a prompt string, a prompt array, and an input array as text', () => {
    expect(parseGeneralOpenAIRequest(`{"model":"m","prompt":"hi"}`).getTokenCountMeta().combineText).toBe('hi');
    expect(
      parseGeneralOpenAIRequest(`{"model":"m","prompt":["a",1,"b"]}`).getTokenCountMeta().combineText,
    ).toBe('a\nb');
    expect(parseGeneralOpenAIRequest(`{"model":"m","input":["x","y"]}`).parseInput()).toEqual(['x', 'y']);
    expect(parseGeneralOpenAIRequest(`{"model":"m","input":"x"}`).parseInput()).toEqual(['x']);
    expect(parseGeneralOpenAIRequest(`{"model":"m","input":{"a":1}}`).parseInput()).toEqual([]);
  });

  it('reports streaming only when the client asked for it', () => {
    expect(parseGeneralOpenAIRequest(`{"model":"m","stream":true}`).isStream()).toBe(true);
    expect(parseGeneralOpenAIRequest(`{"model":"m","stream":false}`).isStream()).toBe(false);
    expect(parseGeneralOpenAIRequest(`{"model":"m"}`).isStream()).toBe(false);
  });

  it('ignores an empty model name when the host sets one', () => {
    const request = parseGeneralOpenAIRequest(`{"model":"gpt-4.1"}`);
    request.setModelName('');
    expect(request.model).toBe('gpt-4.1');
    request.setModelName('gpt-5');
    expect(request.model).toBe('gpt-5');
  });
});

describe('OpenAIResponsesRequest', () => {
  it('keeps every explicit zero and false', () => {
    const raw = `{
      "model":"gpt-4.1",
      "max_output_tokens":0,
      "max_tool_calls":0,
      "stream":false,
      "top_p":0,
      "frequency_penalty":0,
      "presence_penalty":0
    }`;
    expect(responsesWire(raw)).toEqual(JSON.parse(raw));
  });

  it('forwards the SGLang and vLLM extensions untouched', () => {
    const raw = `{"model":"served-model","input":"hi","top_k":-1,"min_p":0,"repetition_penalty":1,"frequency_penalty":0,"presence_penalty":0,"stop":["END"],"cache_salt":"tenant","chat_template_kwargs":{"enable_thinking":false}}`;
    expect(responsesWire(raw)).toEqual(JSON.parse(raw));
  });

  it.each([
    ['qwen-plus', 0],
    ['provider/QwQ-32B', 128],
  ] as [string, number][])('keeps the thinking budget sent for %s', (model, budget) => {
    const request = new OpenAIResponsesRequest();
    request.model = model;
    request.thinking_budget = budget;
    expect(marshalOpenAIResponsesRequest(request)['thinking_budget']).toBe(budget);
  });

  it('drops the thinking budget for a non-Qwen model', () => {
    const request = new OpenAIResponsesRequest();
    request.model = 'gpt-4.1';
    request.thinking_budget = 128;
    expect(marshalOpenAIResponsesRequest(request)).not.toHaveProperty('thinking_budget');
  });

  it('filters the declared reasoning struct and keeps raw tools whole', () => {
    const wire = responsesWire(
      `{"model":"m","reasoning":{"effort":"","vendor":"x"},"tools":[{"type":"web_search","vendor":{"deep":true}}]}`,
    );
    expect(wire).toEqual({
      model: 'm',
      reasoning: {},
      tools: [{ type: 'web_search', vendor: { deep: true } }],
    });
  });

  it('reads the tools array as declared tools, or nothing at all', () => {
    expect(
      parseOpenAIResponsesRequest(`{"model":"m","tools":[{"type":"a"},{"type":"b"}]}`).getToolsMap(),
    ).toEqual([{ type: 'a' }, { type: 'b' }]);
    expect(parseOpenAIResponsesRequest(`{"model":"m","tools":[5]}`).getToolsMap()).toEqual([]);
    expect(parseOpenAIResponsesRequest(`{"model":"m"}`).getToolsMap()).toEqual([]);
  });

  it('counts instructions, tools and media parts in the prompt estimate', () => {
    const raw = `{"model":"m","instructions":"Be brief.\\nUse tools.","input":[
      {"type":"message","role":"user","content":[{"type":"input_text","text":"show main.ts"}]},
      {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Reading it now."}]},
      {"type":"function_call","call_id":"c1","name":"read_file","arguments":"{\\"path\\":\\"main.ts\\"}"},
      {"type":"function_call_output","call_id":"c1","output":${JSON.stringify(TOOL_OUTPUT)}},
      {"type":"custom_tool_call","call_id":"c2","name":"apply_patch","input":"*** Begin Patch"},
      {"type":"custom_tool_call_output","call_id":"c2","output":[{"type":"input_text","text":"Done!"}]},
      {"type":"message","role":"user","content":[{"type":"input_image","image_url":{"url":"data:image/png;base64,${IMAGE_DATA}","detail":"low"}}]}]}`;
    const meta = parseOpenAIResponsesRequest(raw).getTokenCountMeta();
    for (const want of ['Be brief.\nUse tools.', 'Reading it now.', 'read_file', '{"path":"main.ts"}', TOOL_OUTPUT, 'apply_patch', '*** Begin Patch', 'Done!']) {
      expect(meta.combineText).toContain(want);
    }
    expect(meta.combineText).not.toContain(IMAGE_DATA);
    expect(meta.files).toHaveLength(1);
    // The Responses parser reads only the url of an image part, so its detail is lost.
    expect(meta.files?.[0]?.detail).toBe('');
  });

  it('drops a media part whose type the parser does not know', () => {
    const meta = parseOpenAIResponsesRequest(
      `{"model":"m","input":[{"type":"message","content":[{"type":"input_audio","input_audio":{"data":"AAA"}}]}]}`,
    ).getTokenCountMeta();
    expect(meta.files).toEqual([]);
    expect(meta.combineText).toBe('');
  });
});

describe('model predicates', () => {
  it.each([
    ['o1', 'developer'],
    ['o3-mini-high', 'developer'],
    ['o4-mini', 'developer'],
    ['o1-mini', 'system'],
    ['o1-preview', 'system'],
    ['gpt-5', 'developer'],
    ['gpt-5.6-luna', 'developer'],
    ['gpt-6-astra', 'developer'],
    ['gpt-6-astra-2026-09-03', 'developer'],
    ['gpt-6-astra-pro', 'system'],
    ['gpt-6-astra-2026-99-03', 'system'],
    ['gpt-7', 'system'],
    ['gpt-4.1-nano', 'system'],
    ['omni-moderation-latest', 'system'],
  ] as [string, string][])('uses %s for %s', (model, want) => {
    expect(getSystemRoleName(model)).toBe(want);
  });

  it.each([
    ['gpt-5', true],
    ['gpt-5-mini', true],
    ['gpt-5-chat-latest', true],
    ['gpt-5.6-luna', true],
    ['gpt-5.4-nano', true],
    ['gpt-5.2-2025-12-11', true],
    ['gpt-6-astra', false],
    ['gpt-50', false],
    ['gpt-5custom', false],
    [' GPT-5 ', false],
    ['gpt-4.1', false],
    ['gpt-4.1-nano', false],
    ['gpt-4o', false],
    ['gpt-4.5-preview', false],
    ['gpt-oss-120b', false],
    ['gpt-image-2', false],
    ['gpt-realtime-2.1', false],
    ['chatgpt-4o-latest', false],
    ['o3-mini', false],
    ['gpt-', false],
    ['', false],
  ] as [string, boolean][])('reads %s as a GPT-5 model: %s', (model, want) => {
    expect(isOpenAiGpt5Model(model)).toBe(want);
  });
});
