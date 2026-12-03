/**
 * The Claude DTO behaviour transcribed line-by-line from.
 *
 * `getTokenCountMeta` is the contract under test: the combined text it builds is
 * what tokenkit counts, so its exact order and the `\n` join are billing-critical
 * (lines 288-419). The other cases cover the string-or-block-list unions that
 * the readers exist for, the usage predicates, and the stream-event shapes an
 * adaptor reads.
 */

import { Base64FileSource, UrlFileSource } from '../types/file-source';
import { FileType, TokenType } from '../types/request-meta';
import {
  ClaudeErrorBody,
  ClaudeMediaMessage,
  ClaudeMessage,
  ClaudeRequest,
  ClaudeResponse,
  ClaudeUsage,
  Thinking,
  decodeClaudeMediaMessage,
  decodeClaudeRequest,
  decodeClaudeResponse,
  decodeThinking,
  processTools,
} from './claude';

/** A string-content turn, the branch the original implementation takes at lines 330-336. */
function build(role: string, content: string): ClaudeMessage {
  const message = new ClaudeMessage();
  message.role = role;
  message.content = content;
  return message;
}

describe('content text extraction', () => {
  // The original implementation lines 64-99 (ClaudeMediaMessage) and 144-176 (ClaudeMessage) are the same
  // switch: a string is itself, a list concatenates only items whose type is
  // "text" and whose "text" member is a string, anything else yields "".
  it.each([
    { name: 'string content', content: 'hello world', expected: 'hello world' },
    { name: 'empty string content', content: '', expected: '' },
    {
      name: 'block list concatenates text blocks in order',
      content: [
        { type: 'text', text: 'foo' },
        { type: 'text', text: 'bar' },
      ],
      expected: 'foobar',
    },
    {
      name: 'non-text blocks contribute nothing',
      content: [
        { type: 'image', source: { type: 'base64', data: 'AAA' } },
        { type: 'text', text: 'kept' },
        { type: 'tool_use', name: 'read' },
      ],
      expected: 'kept',
    },
    {
      name: 'a text block without a string text member is skipped',
      content: [{ type: 'text' }, { type: 'text', text: 7 }, { type: 'text', text: 'ok' }],
      expected: 'ok',
    },
    {
      name: 'a non-object item in the list is skipped',
      content: ['plain', { type: 'text', text: 'x' }],
      expected: 'x',
    },
    { name: 'nil content', content: undefined, expected: '' },
    { name: 'null content', content: null, expected: '' },
    { name: 'an object in the content slot', content: { type: 'text', text: 'y' }, expected: '' },
    { name: 'a number in the content slot', content: 3, expected: '' },
  ])('$name', ({ content, expected }) => {
    const media = new ClaudeMediaMessage();
    media.content = content;
    expect(media.getStringContent()).toBe(expected);
    expect(media.isStringContent()).toBe(typeof content === 'string');

    const message = new ClaudeMessage();
    message.content = content;
    expect(message.getStringContent()).toBe(expected);
    expect(message.isStringContent()).toBe(typeof content === 'string');
  });

  it('reports nil content as not a string', () => {
    // The original implementation lines 65-67 / 146-148: a nil interface fails the string assertion.
    expect(new ClaudeMessage().isStringContent()).toBe(false);
    expect(new ClaudeMediaMessage().isStringContent()).toBe(false);
  });

  it('setText and getText round-trip through the optional pointer', () => {
    // The original implementation lines 53-62: Text is *string, so an unset block has no text at all.
    const block = new ClaudeMediaMessage();
    expect(block.getText()).toBe('');
    block.setText('');
    expect(block.text).toBe('');
    expect(block.getText()).toBe('');
  });

  it('parseContent and parseMediaContent yield no blocks for a non-list', () => {
    // The original implementation lines 110-113 / 186-188 wrap Any2Type, which discards its error here.
    const message = new ClaudeMessage();
    message.content = 'not a list';
    expect(message.parseContent()).toEqual([]);
    expect(message.parseContent()).toHaveLength(0);

    const block = new ClaudeMediaMessage();
    block.content = [{ type: 'text', text: 'a' }];
    expect(block.parseMediaContent().map((item) => item.getText())).toEqual(['a']);
  });
});

describe('ToFileSource', () => {
  // The original implementation lines 115-127: no source means no file; url wins over data; an empty both
  // means no file. NewFileSourceFromData then decides URL versus base64 by the
  // http(s) prefix.
  it('returns nothing without a source', () => {
    expect(new ClaudeMediaMessage().toFileSource()).toBeUndefined();
  });

  it('returns nothing when url and data are both empty', () => {
    const block = decodeClaudeMediaMessage({ type: 'image', source: { type: 'base64' } });
    expect(block.toFileSource()).toBeUndefined();
  });

  it('prefers the url and treats it as a URL source', () => {
    const block = decodeClaudeMediaMessage({
      type: 'image',
      source: { type: 'url', url: 'https://cdn/x.png', data: 'IGNORED' },
    });
    const source = block.toFileSource();
    expect(source).toBeInstanceOf(UrlFileSource);
    expect(source?.getRawData()).toBe('https://cdn/x.png');
  });

  it('falls back to inline data as a base64 source with the media type', () => {
    const block = decodeClaudeMediaMessage({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAB' },
    });
    const source = block.toFileSource();
    expect(source).toBeInstanceOf(Base64FileSource);
    expect(source?.getRawData()).toBe('AAAB');
    expect(source?.getIdentifier()).toBe('base64:AAAB');
  });

  it('coerces a non-string data member with Interface2String', () => {
    // The original implementation line 121 passes Source.Data (any) through Interface2String, so a JSON
    // number becomes its text rather than being dropped.
    const block = decodeClaudeMediaMessage({ type: 'document', source: { type: 'base64', data: 42 } });
    expect(block.toFileSource()?.getRawData()).toBe('42');
  });
});

describe('ClaudeRequest system union', () => {
  it('reads a string system and ignores a block-list system', () => {
    // The original implementation lines 588-598: GetStringSystem only answers for the string branch.
    const request = new ClaudeRequest();
    expect(request.isStringSystem()).toBe(false);
    expect(request.getStringSystem()).toBe('');

    request.setStringSystem('be brief');
    expect(request.isStringSystem()).toBe(true);
    expect(request.getStringSystem()).toBe('be brief');

    request.system = [{ type: 'text', text: 'blocks' }];
    expect(request.isStringSystem()).toBe(false);
    expect(request.getStringSystem()).toBe('');
    expect(request.parseSystem().map((item) => item.getText())).toEqual(['blocks']);
  });

  it('parseSystem yields nothing for a scalar system', () => {
    const request = new ClaudeRequest();
    request.system = 7;
    expect(request.parseSystem()).toEqual([]);
  });
});

describe('getTokenCountMeta', () => {
  it('starts from the tokenizer type and the max_tokens multiplier', () => {
    // The original implementation lines 289-296: absent MaxTokens (*uint) contributes zero.
    const request = new ClaudeRequest();
    expect(request.getTokenCountMeta()).toEqual({
      tokenType: TokenType.Tokenizer,
      maxTokens: 0,
      messagesCount: 0,
      toolsCount: 0,
      combineText: '',
      files: [],
    });

    request.maxTokens = 512;
    expect(request.getTokenCountMeta()?.maxTokens).toBe(512);
  });

  it('puts a string system first and skips an empty one', () => {
    // The original implementation lines 302-307: the empty string is not appended, so no leading newline.
    const withSystem = new ClaudeRequest();
    withSystem.system = 'voice';
    withSystem.messages = [];
    expect(withSystem.getTokenCountMeta()?.combineText).toBe('voice');

    const emptySystem = decodeClaudeRequest({ system: '', messages: [] });
    expect(emptySystem.getTokenCountMeta()?.combineText).toBe('');
  });

  it('flattens a block-list system: text in order, images as file metadata', () => {
    // The original implementation lines 309-322: every text block is appended, even an empty one.
    const request = decodeClaudeRequest({
      system: [
        { type: 'text', text: 'part one' },
        { type: 'text', text: '' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'IMG' } },
        { type: 'document', source: { type: 'base64', data: 'DOC' } },
      ],
    });
    const meta = request.getTokenCountMeta();
    expect(meta?.combineText).toBe('part one\n');
    expect(meta?.files).toEqual([
      { fileType: FileType.Image, source: expect.any(Base64FileSource), detail: '' },
    ]);
    expect((meta?.files?.[0]?.source as Base64FileSource).getRawData()).toBe('IMG');
  });

  it('always appends the message role, then the content only when non-empty', () => {
    // The original implementation lines 327-336: role first; an empty string content is skipped; the loop
    // continues so a string-content message never reaches the block branch.
    const request = new ClaudeRequest();
    request.messages = [
      build('user', 'hi'),
      build('assistant', ''),
      build('user', 'again'),
    ];
    const meta = request.getTokenCountMeta();
    expect(meta?.messagesCount).toBe(3);
    expect(meta?.combineText).toBe('user\nhi\nassistant\nuser\nagain');
  });

  it('counts blocks per type, including tool_use name and JSON-encoded input', () => {
    // The original implementation lines 338-380.
    const request = decodeClaudeRequest({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'tool_use', id: 'tu_1', name: 'search', input: { query: 'go' } },
            { type: 'tool_use', id: 'tu_2', name: '', input: null },
          ],
        },
      ],
    });
    const meta = request.getTokenCountMeta();
    expect(meta?.combineText).toBe('user\nlook\nsearch\n{"query":"go"}');
  });

  it('takes a string tool_result content as text instead of encoding it', () => {
    // The original implementation lines 359-364: JSON-encoding would escape newlines and quotes.
    const request = decodeClaudeRequest({
      messages: [
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'line1\nline2 "quoted"' }],
        },
      ],
    });
    expect(request.getTokenCountMeta()?.combineText).toBe('user\nline1\nline2 "quoted"');
  });

  it('walks a block tool_result: images and documents become files, text stays text', () => {
    // The original implementation lines 365-378: a part with a source is a file, image parts are typed
    // Image and everything else File; a part with neither becomes JSON text.
    const request = decodeClaudeRequest({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              content: [
                { type: 'text', text: 'summary' },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'J' } },
                { type: 'document', source: { type: 'url', url: 'http://e.com/f.pdf' } },
                { type: 'other', id: 'x' },
              ],
            },
          ],
        },
      ],
    });
    const meta = request.getTokenCountMeta();
    expect(meta?.combineText).toBe('user\nsummary\n{"type":"other","id":"x"}');
    expect(meta?.files?.map((file) => file.fileType)).toEqual([
      FileType.Image,
      FileType.File,
    ]);
  });

  it('appends an empty text block verbatim, keeping the join visible', () => {
    // The original implementation line 342 has no emptiness guard on the block branch, unlike the string
    // branch at line 332.
    const request = decodeClaudeRequest({
      messages: [{ role: 'user', content: [{ type: 'text' }] }],
    });
    expect(request.getTokenCountMeta()?.combineText).toBe('user\n');
  });

  it('counts normal tools: name, description and schema text', () => {
    // The original implementation lines 384-401.
    const request = decodeClaudeRequest({
      tools: [
        { name: 'get_weather', description: 'Fetch weather', input_schema: { type: 'object' } },
        { name: '', description: '', input_schema: null },
      ],
    });
    const meta = request.getTokenCountMeta();
    expect(meta?.toolsCount).toBe(2);
    expect(meta?.combineText).toBe('get_weather\nFetch weather\n{"type":"object"}');
  });

  it('counts web_search tools by name and user location only', () => {
    // The original implementation lines 402-413: the prefix check is on the raw type value.
    const request = decodeClaudeRequest({
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          user_location: { type: 'approximate', city: 'Shanghai' },
        },
      ],
    });
    const meta = request.getTokenCountMeta();
    expect(meta?.toolsCount).toBe(1);
    expect(meta?.combineText).toBe('web_search\n{"type":"approximate","city":"Shanghai"}');
  });

  it('keeps a web_search tool without a location out of the text', () => {
    const request = decodeClaudeRequest({ tools: [{ type: 'web_search', name: 'ws' }] });
    expect(request.getTokenCountMeta()?.combineText).toBe('ws');
  });

  it('treats an absent tools field as no tools at all', () => {
    // The original implementation line 384 guards on Tools!= nil before calling GetTools.
    const request = decodeClaudeRequest({ messages: [{ role: 'user', content: 'x' }] });
    expect(request.tools).toBeUndefined();
    expect(request.getTokenCountMeta()?.toolsCount).toBe(0);
  });

  it('builds the whole request order: system, messages, tools', () => {
    const request = decodeClaudeRequest({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'msg' }] }],
      tools: [{ name: 'tool_a', input_schema: { type: 'object' } }],
    });
    expect(request.getTokenCountMeta()).toEqual({
      tokenType: TokenType.Tokenizer,
      maxTokens: 64,
      messagesCount: 1,
      toolsCount: 1,
      combineText: ['sys', 'user', 'msg', 'tool_a', '{"type":"object"}'].join('\n'),
      files: [],
    });
  });
});

describe('stream and model plumbing', () => {
  it('isStream answers from the flag alone', () => {
    // The original implementation lines 421-426: a nil *bool is false, an explicit false is false.
    expect(new ClaudeRequest().isStream()).toBe(false);
    expect(decodeClaudeRequest({ stream: true }).isStream()).toBe(true);
    expect(decodeClaudeRequest({ stream: false }).isStream()).toBe(false);
  });

  it('setModelName ignores an empty name', () => {
    // The original implementation lines 428-432.
    const request = new ClaudeRequest();
    request.model = 'claude-opus-4-1';
    request.setModelName('');
    expect(request.model).toBe('claude-opus-4-1');
    request.setModelName('claude-haiku-4-5');
    expect(request.model).toBe('claude-haiku-4-5');
  });

  it('addTool initialises, appends, and re-initialises a non-list', () => {
    // The original implementation lines 435-459.
    const empty = new ClaudeRequest();
    empty.addTool({ name: 'a' });
    expect(empty.tools).toEqual([{ name: 'a' }]);

    const existing = new ClaudeRequest();
    existing.tools = [{ name: 'a' }];
    existing.addTool({ name: 'b' });
    expect(existing.tools).toEqual([{ name: 'a' }, { name: 'b' }]);

    const scalar = new ClaudeRequest();
    scalar.tools = 'unexpected';
    scalar.addTool({ name: 'c' });
    expect(scalar.tools).toEqual([{ name: 'c' }]);
  });

  it('getTools returns nothing for an absent or non-list value', () => {
    // The original implementation lines 462-480.
    expect(new ClaudeRequest().getTools()).toBeUndefined();
    const object = new ClaudeRequest();
    object.tools = { name: 'a' };
    expect(object.getTools()).toBeUndefined();
    const list = new ClaudeRequest();
    list.tools = [{ name: 'a' }];
    expect(list.getTools()).toEqual([{ name: 'a' }]);
  });

  it('getEfforts reads only a string effort member', () => {
    // The original implementation lines 482-489: an unparsable output_config yields "".
    expect(new ClaudeRequest().getEfforts()).toBe('');
    expect(decodeClaudeRequest({ output_config: { effort: 'high' } }).getEfforts()).toBe('high');
    expect(decodeClaudeRequest({ output_config: { effort: 3 } }).getEfforts()).toBe('');
    expect(decodeClaudeRequest({ output_config: 'raw' }).getEfforts()).toBe('');
  });

  it('processTools splits maps and drops items that are not objects', () => {
    // The original implementation lines 492-525: unknown kinds are skipped.
    const [normal, web] = processTools([
      { name: 'bash', input_schema: { type: 'object' } },
      { type: 'web_search_20250305', name: 'web_search' },
      'a string',
      null,
      7,
    ]);
    expect(normal.map((tool) => tool.name)).toEqual(['bash']);
    expect(web.map((tool) => tool.name)).toEqual(['web_search']);
  });

  it('processTools treats a non-string type as no prefix match', () => {
    // The original implementation line 508 ignores the failed assertion, leaving toolType empty.
    const [normal, web] = processTools([{ type: 5, name: 'numeric_type' }]);
    expect(normal.map((tool) => tool.name)).toEqual(['numeric_type']);
    expect(web).toEqual([]);
  });

  it('processTools handles an undefined list', () => {
    expect(processTools(undefined)).toEqual([[], []]);
  });
});

describe('Thinking', () => {
  it('getBudgetTokens defaults to zero', () => {
    // The original implementation lines 581-586.
    expect(new Thinking().getBudgetTokens()).toBe(0);
    expect(decodeThinking({ budget_tokens: 4000, type: 'enabled' }).getBudgetTokens()).toBe(4000);
    expect(decodeThinking({ budget_tokens: 0 }).getBudgetTokens()).toBe(0);
  });

  it('keeps unmodelled members in extra, as MarshalJSON writes them back', () => {
    // The original implementation lines 547-565: the four known keys are removed, the rest stay.
    const thinking = decodeThinking({
      type: 'adaptive',
      budget_tokens: 100,
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
      reasoning_effort: 'low',
      effort: 'medium',
    });
    expect(thinking.type).toBe('adaptive');
    expect(thinking.display).toBe('summarized');
    expect(thinking.extra).toEqual({ reasoning_effort: 'low', effort: 'medium' });
  });

  it('leaves extra absent when nothing is left over', () => {
    // The original implementation line 561 only assigns when the remainder is non-empty.
    expect(decodeThinking({ type: 'enabled' }).extra).toBeUndefined();
    expect(decodeThinking({}).extra).toBeUndefined();
  });
});

describe('ClaudeUsage predicates', () => {
  // The original implementation lines 698-720. Every accessor is nil-guarded, so an absent sub-object
  // reads as zero rather than throwing.
  it('reads the cache-creation sub-object, falling back to zero', () => {
    expect(new ClaudeUsage().getCacheCreation5mTokens()).toBe(0);
    expect(new ClaudeUsage().getCacheCreation1hTokens()).toBe(0);
    expect(new ClaudeUsage().getCacheCreationTotalTokens()).toBe(0);

    const usage = new ClaudeUsage();
    usage.cacheCreation = { ephemeral5mInputTokens: 300, ephemeral1hInputTokens: 700 };
    expect(usage.getCacheCreation5mTokens()).toBe(300);
    expect(usage.getCacheCreation1hTokens()).toBe(700);
    expect(usage.getCacheCreationTotalTokens()).toBe(1000);
  });

  it('prefers the flat cache_creation_input_tokens over the sub-object sum', () => {
    // The original implementation lines 716-719: the flat field wins when strictly greater than zero.
    const usage = new ClaudeUsage();
    usage.cacheCreationInputTokens = 5000;
    usage.cacheCreation = { ephemeral5mInputTokens: 300, ephemeral1hInputTokens: 700 };
    expect(usage.getCacheCreationTotalTokens()).toBe(5000);
  });

  it('does not let a zero flat field suppress the sub-object', () => {
    const usage = new ClaudeUsage();
    usage.cacheCreationInputTokens = 0;
    usage.claudeCacheCreation1hTokens = 900;
    expect(usage.getCacheCreationTotalTokens()).toBe(0);
    usage.cacheCreation = { ephemeral1hInputTokens: 900 };
    expect(usage.getCacheCreationTotalTokens()).toBe(900);
  });

  it('decodes the wire names into camelCase fields', () => {
    const usage = decodeClaudeResponse({
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 6 },
        claude_cache_creation_5_m_tokens: 7,
        claude_cache_creation_1_h_tokens: 8,
        server_tool_use: {
          web_search_requests: 1,
          web_fetch_requests: 2,
          code_execution_requests: 3,
          tool_search_requests: 4,
        },
      },
    }).usage;
    expect(usage?.inputTokens).toBe(10);
    expect(usage?.cacheCreationInputTokens).toBe(20);
    expect(usage?.cacheReadInputTokens).toBe(30);
    expect(usage?.outputTokens).toBe(40);
    expect(usage?.claudeCacheCreation5mTokens).toBe(7);
    expect(usage?.claudeCacheCreation1hTokens).toBe(8);
    expect(usage?.getCacheCreationTotalTokens()).toBe(20);
    expect(usage?.serverToolUse).toEqual({
      webSearchRequests: 1,
      webFetchRequests: 2,
      codeExecutionRequests: 3,
      toolSearchRequests: 4,
    });
  });
});

describe('ClaudeResponse accessors', () => {
  it('getIndex is zero until setIndex runs', () => {
    // The original implementation lines 632-642.
    expect(new ClaudeResponse().getIndex()).toBe(0);
    const response = new ClaudeResponse();
    response.setIndex(0);
    expect(response.index).toBe(0);
    expect(response.getIndex()).toBe(0);
    response.setIndex(2);
    expect(response.getIndex()).toBe(2);
  });

  it('getClaudeError answers nothing for an absent error', () => {
    // The original implementation lines 646-648.
    expect(new ClaudeResponse().getClaudeError()).toBeUndefined();
    expect(decodeClaudeResponse({ error: null }).getClaudeError()).toBeUndefined();
  });

  it.each([
    {
      name: 'a parsed error map keeps both members',
      error: { type: 'overloaded_error', message: 'Overloaded' },
      expected: { type: 'overloaded_error', message: 'Overloaded' },
    },
    {
      name: 'a map missing a member leaves it undefined',
      error: { message: 'only a message' },
      expected: { message: 'only a message' },
    },
    {
      name: 'a map with a non-string member ignores that member',
      // The original implementation lines 658-663 use a string assertion that a number fails.
      error: { type: 5, message: 'text' },
      expected: { message: 'text' },
    },
    {
      name: 'a bare string becomes an upstream_error',
      error: 'boom',
      expected: { type: 'upstream_error', message: 'boom' },
    },
    {
      name: 'a number becomes unknown_upstream_error with its text',
      error: 42,
      expected: { type: 'unknown_upstream_error', message: 'unknown_error: 42' },
    },
    {
      name: 'a list becomes unknown_upstream_error',
      error: [1, 2],
      expected: { type: 'unknown_upstream_error', message: 'unknown_error: 1,2' },
    },
  ])('$name', ({ error, expected }) => {
    const response = new ClaudeResponse();
    response.error = error;
    expect(response.getClaudeError()).toEqual(expected);
  });

  it('unwraps a ClaudeErrorBody instance', () => {
    // The original implementation lines 651-654 accept both the value and the pointer form.
    const response = new ClaudeResponse();
    response.error = new ClaudeErrorBody('invalid_request_error', 'bad prompt');
    expect(response.getClaudeError()).toEqual({
      type: 'invalid_request_error',
      message: 'bad prompt',
    });
  });
});

describe('decode entry points', () => {
  it('reads a stream event into the block and delta shapes an adaptor uses', () => {
    const start = decodeClaudeResponse({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' },
    });
    expect(start.type).toBe('content_block_start');
    expect(start.getIndex()).toBe(1);
    expect(start.contentBlock?.type).toBe('tool_use');
    expect(start.contentBlock?.id).toBe('toolu_1');
    expect(start.contentBlock?.name).toBe('read_file');

    const delta = decodeClaudeResponse({
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: 'hmm' },
    });
    expect(delta.delta?.thinking).toBe('hmm');
    expect(delta.contentBlock).toBeUndefined();

    const stop = decodeClaudeResponse({
      type: 'message_delta',
      delta: { stop_reason: 'max_tokens' },
      usage: { output_tokens: 17 },
    });
    expect(stop.delta?.stopReason).toBe('max_tokens');
    expect(stop.usage?.outputTokens).toBe(17);
  });

  it('reads a message_start event into the message block', () => {
    const start = decodeClaudeResponse({
      type: 'message_start',
      message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: '' }] },
    });
    expect(start.message?.id).toBe('msg_1');
    expect(start.message?.content).toEqual([{ type: 'text', text: '' }]);
  });

  it('keeps a full response body in field order for the non-stream path', () => {
    const response = decodeClaudeResponse({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'reasoning', signature: 'sig' },
        { type: 'text', text: 'answer', citations: [{ type: 'page_location' }] },
      ],
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    expect(response.stopReason).toBe('end_turn');
    expect(response.content?.map((block) => block.type)).toEqual(['thinking', 'text']);
    expect(response.content?.[0].signature).toBe('sig');
    expect(response.content?.[1].citations).toEqual([{ type: 'page_location' }]);
  });

  it('preserves cache_control on a block so a converter can re-emit it', () => {
    // The original implementation line 31: CacheControl is json.RawMessage, kept verbatim.
    const block = decodeClaudeMediaMessage({
      type: 'text',
      text: 'cached',
      cache_control: { type: 'ephemeral', ttl: '1h' },
    });
    expect(block.cacheControl).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('keeps an explicit null in an optional pointer slot absent, as encoding/json does', () => {
    // A *string given JSON null leaves the pointer nil, which is not the same as
    // a pointer to the empty string.
    const block = decodeClaudeMediaMessage({ type: 'text', text: null, stop_reason: null });
    expect(block.text).toBeUndefined();
    expect(block.stopReason).toBeUndefined();
    expect(block.getText()).toBe('');
  });

  it('keeps an explicit zero where the original implementation preserves it', () => {
    // Absent and zero differ: *uint given 0 stays non-nil (line 237).
    const request = decodeClaudeRequest({ max_tokens: 0, temperature: 0, stream: false });
    expect(request.maxTokens).toBe(0);
    expect(request.temperature).toBe(0);
    expect(request.stream).toBe(false);
    expect(request.getTokenCountMeta()?.maxTokens).toBe(0);
  });

  it('leaves a negative max_tokens absent, which the original implementation rejects for *uint', () => {
    expect(decodeClaudeRequest({ max_tokens: -1 }).maxTokens).toBeUndefined();
  });

  it('keeps the tools field exactly as received', () => {
    // The original implementation lines 264-281: raw client JSON must not be decoded, so property order
    // survives into the strict-mode upstream request.
    const request = decodeClaudeRequest({
      tools: [{ name: 'z', input_schema: { zop: 1, aap: 2 } }],
    });
    expect(Object.keys(request.tools[0].input_schema)).toEqual(['zop', 'aap']);
    expect(decodeClaudeRequest({ tools: null }).tools).toBeUndefined();
  });

  it('reads a block-list system and message content into the union branches', () => {
    const request = decodeClaudeRequest({
      system: [{ type: 'text', text: 'sys block' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'msg block' }] }],
    });
    expect(request.isStringSystem()).toBe(false);
    expect(request.parseSystem()[0].getText()).toBe('sys block');
    expect(request.messages[0].isStringContent()).toBe(false);
    expect(request.messages[0].parseContent()[0].getText()).toBe('msg block');
  });

  it('reads a string content into the string branch', () => {
    const request = decodeClaudeRequest({ messages: [{ role: 'user', content: 'plain' }] });
    expect(request.messages[0].isStringContent()).toBe(true);
    expect(request.messages[0].content).toBe('plain');
  });

  it('gives a non-object message the zero-value fields instead of throwing', () => {
    // The original implementation's Any2Type would report an error here; callers ignore it and get the
    // zero value, so decoding stays total.
    expect(decodeClaudeRequest({ messages: ['oops'] }).messages[0].role).toBe('');
    expect(decodeClaudeRequest({}).model).toBe('');
  });

  it('carries the tool-result and server-tool members an adaptor needs', () => {
    const block = decodeClaudeMediaMessage({
      type: 'tool_result',
      tool_use_id: 'tu_9',
      is_error: true,
      error_code: 'rate_limited',
      content: [{ type: 'text', text: 'failed' }],
      caller: { type: 'direct' },
      server_name: 'github',
    });
    expect(block.toolUseId).toBe('tu_9');
    expect(block.isError).toBe(true);
    expect(block.errorCode).toBe('rate_limited');
    expect(block.serverName).toBe('github');
    expect(block.getStringContent()).toBe('failed');
  });
});
