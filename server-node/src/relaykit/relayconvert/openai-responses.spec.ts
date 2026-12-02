import {
  ChatToResponsesStreamConverter,
  ResponsesToChatStreamConverter,
  chatRequestToResponses,
  chatResponseToResponses,
  responsesRequestToChat,
  responsesResponseToChat,
} from './openai-responses';

function event(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function events(output: string): Array<Record<string, any>> {
  return output.split('\n\n')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('data: ') && part !== 'data: [DONE]')
    .map((part) => JSON.parse(part.slice(6)));
}

describe('OpenAI Chat and Responses conversion', () => {
  it('converts Chat history, tools, structured output, and explicit zero sampling fields', () => {
    const converted = chatRequestToResponses({
      model: 'qwen-plus',
      stream: false,
      temperature: 0,
      top_p: 0,
      max_completion_tokens: 0,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'developer', content: [{ type: 'text', text: 'Use tools.' }] },
        { role: 'user', content: [
          { type: 'text', text: 'Weather?' },
          { type: 'image_url', image_url: { url: 'https://example.com/weather.png', detail: 'high' } },
        ] },
        { role: 'assistant', content: '', tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
      ],
      tools: [{ type: 'function', function: { name: 'weather', description: 'Lookup', parameters: { type: 'object' }, strict: false } }],
      tool_choice: { type: 'function', function: { name: 'weather' } },
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', strict: true, schema: { type: 'object', properties: { text: { type: 'string' } } } },
      },
    });

    expect(converted).toMatchObject({
      model: 'qwen-plus',
      stream: false,
      instructions: 'Be brief.\n\nUse tools.',
      temperature: 0,
      top_p: 0,
      max_output_tokens: 0,
      tools: [{ type: 'function', name: 'weather', description: 'Lookup', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'weather' },
      text: { format: { type: 'json_schema', name: 'answer', strict: true, schema: { type: 'object', properties: { text: { type: 'string' } } } } },
    });
    expect(converted.input).toEqual([
      { role: 'user', content: [
        { type: 'input_text', text: 'Weather?' },
        { type: 'input_image', image_url: 'https://example.com/weather.png', detail: 'high' },
      ] },
      { role: 'assistant', content: '' },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'Sunny' },
    ]);
  });

  it('converts Responses history and groups function calls into one assistant message', () => {
    const converted = responsesRequestToChat({
      model: 'gpt-5',
      instructions: 'Use tools.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Weather?' }] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'clock', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'Sunny' },
      ],
      tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' }, strict: false }],
      tool_choice: { type: 'function', name: 'weather' },
      text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true } },
      max_output_tokens: 0,
      reasoning: { effort: 'high' },
    });

    expect(converted).toMatchObject({
      model: 'gpt-5',
      max_completion_tokens: 0,
      reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'weather' } },
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' }, strict: true } },
    });
    expect(converted.messages).toEqual([
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
        { id: 'call_2', type: 'function', function: { name: 'clock', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
    ]);
  });

  it('rejects unsupported cardinality and stateful Responses requests', () => {
    expect(() => chatRequestToResponses({ model: 'gpt-5', n: 2, messages: [] })).toThrow('n>1');
    expect(() => responsesRequestToChat({ model: 'gpt-5', previous_response_id: 'resp_1', input: 'hello' }))
      .toThrow('previous_response_id');
    expect(() => responsesRequestToChat({ model: 'gpt-5', conversation: 'conv_1', input: 'hello' }))
      .toThrow('conversation');
  });

  it('converts non-stream responses with reasoning, citations, tools, status, and usage', () => {
    const responses = chatResponseToResponses({
      id: 'chatcmpl_1', created: 123, model: 'qwen-plus',
      choices: [{ index: 0, finish_reason: 'length', message: {
        role: 'assistant', content: 'Partial', reasoning_content: 'Checking',
        annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com', title: 'Source', start_index: 0, end_index: 7 } }],
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } },
    });

    expect(responses).toMatchObject({
      id: 'chatcmpl_1', object: 'response', created_at: 123, model: 'qwen-plus', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } },
    });
    expect(responses.output).toEqual([
      { type: 'reasoning', id: 'chatcmpl_1_reasoning_0', status: 'incomplete', summary: [{ type: 'summary_text', text: 'Checking' }] },
      { type: 'message', id: 'chatcmpl_1_msg_0', status: 'incomplete', role: 'assistant', content: [{
        type: 'output_text', text: 'Partial', annotations: [{ type: 'url_citation', url: 'https://example.com', title: 'Source', start_index: 0, end_index: 7 }],
      }] },
      { type: 'function_call', id: 'call_1', call_id: 'call_1', status: 'incomplete', name: 'weather', arguments: '{"city":"Paris"}' },
    ]);

    const chat = responsesResponseToChat({
      id: 'resp_1', created_at: 123, model: 'qwen-plus', status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial', annotations: [{ type: 'url_citation', url: 'https://example.com', title: 'Source' }] }] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
      ],
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, input_tokens_details: { cached_tokens: 3 } },
    });
    expect(chat).toMatchObject({
      id: 'resp_1', object: 'chat.completion', created: 123, model: 'qwen-plus',
      choices: [{ index: 0, finish_reason: 'content_filter', message: {
        role: 'assistant', content: 'Partial', reasoning_content: 'Checking',
        annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com', title: 'Source' } }],
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 3 } },
    });
  });

  it('streams Chat reasoning, text, annotations, and tools before the final usage chunk', () => {
    const converter = new ChatToResponsesStreamConverter();
    const output = [
      converter.convert(event({ id: 'chatcmpl_1', created: 123, model: 'qwen-plus', choices: [{ index: 0, delta: {
        reasoning_content: 'Checking', content: 'Partial', annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com' } }],
        tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":' } }],
      }, finish_reason: null }] })),
      converter.convert(event({ id: 'chatcmpl_1', choices: [{ index: 0, delta: {
        tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
      }, finish_reason: 'length' }] })),
      converter.convert(event({ id: 'chatcmpl_1', choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })),
    ].join('');
    expect(events(output).some((item) => item.type === 'response.completed' || item.type === 'response.incomplete')).toBe(false);
    const finalOutput = output + converter.convert('data: [DONE]\n\n');

    const converted = events(finalOutput);
    expect(converter.finish()).toBe('');
    expect(converted[0]).toMatchObject({ type: 'response.created', response: { id: 'chatcmpl_1', created_at: 123, model: 'qwen-plus' } });
    expect(converted.filter((item) => item.type === 'response.output_item.added').map((item) => item.output_index)).toEqual([0, 1, 2]);
    expect(converted.find((item) => item.type === 'response.output_text.annotation.added')).toMatchObject({
      output_index: 1, annotation: { type: 'url_citation', url: 'https://example.com' },
    });
    const terminal = converted.at(-1)!;
    expect(terminal).toMatchObject({
      type: 'response.incomplete',
      response: {
        id: 'chatcmpl_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
      },
    });
    expect(terminal.response.output).toEqual([
      { type: 'reasoning', id: 'chatcmpl_1_reasoning_0', status: 'incomplete', summary: [{ type: 'summary_text', text: 'Checking' }] },
      { type: 'message', id: 'chatcmpl_1_msg_1', status: 'incomplete', role: 'assistant', content: [{
        type: 'output_text', text: 'Partial', annotations: [{ type: 'url_citation', url: 'https://example.com' }],
      }] },
      { type: 'function_call', id: 'call_1', call_id: 'call_1', status: 'incomplete', name: 'weather', arguments: '{"city":"Paris"}' },
    ]);
  });

  it('streams Responses content and tools to Chat with terminal status and a separate usage chunk', () => {
    const converter = new ResponsesToChatStreamConverter();
    const output = [
      converter.convert(event({ type: 'response.created', response: { id: 'resp_1', created_at: 123, model: 'qwen-plus' } })),
      converter.convert(event({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Checking' })),
      converter.convert(event({ type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Partial' })),
      converter.convert(event({ type: 'response.output_text.annotation.added', annotation: { type: 'url_citation', url: 'https://example.com' } })),
      converter.convert(event({ type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '' } })),
      converter.convert(event({ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{"city":"Paris"}' })),
      converter.convert(event({ type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' } })),
      converter.convert(event({ type: 'response.incomplete', response: {
        id: 'resp_1', model: 'qwen-plus', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
        usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
      } })),
    ].join('');

    const converted = events(output);
    expect(converted[0]).toMatchObject({ id: 'resp_1', created: 123, model: 'qwen-plus', choices: [{ delta: { role: 'assistant', content: '' } }] });
    expect(converted.find((item) => item.choices?.[0]?.delta?.content === 'Partial')).toBeDefined();
    expect(converted.find((item) => item.choices?.[0]?.delta?.reasoning_content === 'Checking')).toBeDefined();
    expect(converted.find((item) => item.choices?.[0]?.delta?.annotations)).toMatchObject({
      choices: [{ delta: { annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com' } }] } }],
    });
    expect(converted.find((item) => item.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments === '{"city":"Paris"}'))
      .toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function' }] } }] });
    expect(converted.find((item) => item.choices?.[0]?.finish_reason === 'length')).toBeDefined();
    expect(converted.at(-1)).toEqual({
      id: 'resp_1', object: 'chat.completion.chunk', created: 123, model: 'qwen-plus', choices: [],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
    expect(output.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('buffers tool arguments that arrive before the output item and finalizes at EOF', () => {
    const converter = new ResponsesToChatStreamConverter();
    const pending = converter.convert(event({ type: 'response.function_call_arguments.delta', output_index: 4, delta: '{"ok":true}' }));
    expect(pending).toBe('');
    const output = pending + converter.convert(event({ type: 'response.output_item.done', output_index: 4, item: {
      type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"ok":true}',
    } })) + converter.finish();

    const converted = events(output);
    expect(converted.find((item) => item.choices?.[0]?.delta?.tool_calls)).toMatchObject({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"ok":true}' } }] } }],
    });
    expect(converted.find((item) => item.choices?.[0]?.finish_reason === 'tool_calls')).toBeDefined();
  });

  it('matches pending arguments to terminal tool snapshots by item ID', () => {
    const converter = new ResponsesToChatStreamConverter();
    const output = converter.convert(event({
      type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"city":"Paris"}',
    })) + converter.convert(event({
      type: 'response.completed',
      response: {
        id: 'resp_1', model: 'gpt-5', status: 'completed',
        output: [{
          type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}',
        }],
      },
    }));
    const calls = events(output).flatMap((item) => item.choices?.[0]?.delta?.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      index: 0, id: 'call_1', function: { name: 'weather', arguments: '{"city":"Paris"}' },
    });
  });
});
