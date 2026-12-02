export const OPENAI_CHAT_TO_RESPONSES = 'openai_chat_completions_to_openai_responses';
export const OPENAI_RESPONSES_TO_CHAT = 'openai_responses_to_openai_chat_completions';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function trimmed(value: unknown): string {
  return text(value).trim();
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function argumentsString(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const decoded: unknown = JSON.parse(value);
      return typeof decoded === 'string' ? decoded : value;
    } catch {
      return value;
    }
  }
  return value === undefined || value === null ? '' : stringValue(value);
}

function copyFields(target: JsonObject, source: JsonObject, fields: readonly string[]): void {
  for (const field of fields) {
    if (source[field] !== undefined && source[field] !== null) target[field] = source[field];
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => isObject(part) && (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text')
    ? text(part.text)
    : '').join('');
}

function imageUrl(value: unknown): unknown {
  if (isObject(value) && typeof value.url === 'string') return value.url;
  return value;
}

function chatContentToResponses(content: unknown, role: string): unknown {
  if (typeof content === 'string' || content === null || content === undefined) return content ?? '';
  if (!Array.isArray(content)) return content;
  return content.map((rawPart) => {
    if (!isObject(rawPart)) return rawPart;
    const part = { ...rawPart };
    switch (part.type) {
      case 'text':
        return { type: role === 'assistant' ? 'output_text' : 'input_text', text: text(part.text) };
      case 'image_url': {
        const detail = typeof part.detail === 'string' ? part.detail
          : isObject(part.image_url) && typeof part.image_url.detail === 'string' ? part.image_url.detail : '';
        return {
          type: 'input_image',
          image_url: imageUrl(part.image_url),
          ...(detail !== '' ? { detail } : {}),
        };
      }
      case 'input_audio':
        return { type: 'input_audio', input_audio: part.input_audio };
      case 'file': {
        const file = isObject(part.file) ? part.file : {};
        return {
          type: 'input_file',
          ...(typeof file.filename === 'string' ? { filename: file.filename } : {}),
          ...(typeof file.file_data === 'string' ? { file_data: file.file_data } : {}),
          ...(typeof file.file_id === 'string' ? { file_id: file.file_id } : {}),
        };
      }
      case 'video_url':
        return { type: 'input_video', video_url: part.video_url };
      default:
        return part;
    }
  });
}

function chatToolsToResponses(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function)) return tool;
    return {
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    };
  });
}

function chatToolChoiceToResponses(choice: unknown): unknown {
  if (!isObject(choice) || choice.type !== 'function') return choice;
  const fn = isObject(choice.function) ? choice.function : null;
  const name = trimmed(choice.name) || trimmed(fn?.name);
  return name === '' ? choice : { type: 'function', name };
}

function chatResponseFormatToResponses(format: unknown): unknown {
  if (!isObject(format) || trimmed(format.type) === '') return undefined;
  const converted: JsonObject = { type: format.type };
  if (format.type === 'json_schema' && isObject(format.json_schema)) {
    const schema = format.json_schema;
    for (const [key, value] of Object.entries(schema)) {
      if (key !== 'type') converted[key] = value;
    }
    delete converted.json_schema;
  } else {
    copyFields(converted, format, ['json_schema']);
  }
  return { format: converted };
}

export function chatRequestToResponses(request: JsonObject): JsonObject {
  if (trimmed(request.model) === '') throw new Error('model is required');
  if (numberValue(request.n, 1) > 1) throw new Error('n>1 is not supported in responses compatibility mode');

  const input: JsonObject[] = [];
  const instructions: string[] = [];
  const messages = Array.isArray(request.messages) ? request.messages : [];
  for (const rawMessage of messages) {
    if (!isObject(rawMessage)) continue;
    const role = trimmed(rawMessage.role);
    if (role === '') continue;
    if (role === 'tool' || role === 'function') {
      const callId = trimmed(rawMessage.tool_call_id);
      const output = typeof rawMessage.content === 'string' ? rawMessage.content : stringValue(rawMessage.content ?? '');
      input.push(callId === ''
        ? { role: 'user', content: `[tool_output_missing_call_id] ${output}` }
        : { type: 'function_call_output', call_id: callId, output });
      continue;
    }
    if (role === 'system' || role === 'developer') {
      const value = contentText(rawMessage.content).trim();
      if (value !== '') instructions.push(value);
      continue;
    }
    input.push({ role, content: chatContentToResponses(rawMessage.content, role) });
    if (role !== 'assistant' || !Array.isArray(rawMessage.tool_calls)) continue;
    for (const rawCall of rawMessage.tool_calls) {
      if (!isObject(rawCall) || !isObject(rawCall.function)) continue;
      if (rawCall.type !== undefined && rawCall.type !== '' && rawCall.type !== 'function') continue;
      const callId = trimmed(rawCall.id);
      const name = trimmed(rawCall.function.name);
      if (callId === '' || name === '') continue;
      input.push({
        type: 'function_call',
        call_id: callId,
        name,
        arguments: typeof rawCall.function.arguments === 'string' ? rawCall.function.arguments : '',
      });
    }
  }

  const out: JsonObject = {
    model: request.model,
    input,
    stream: request.stream === true,
  };
  if (instructions.length > 0) out.instructions = instructions.join('\n\n');
  if (request.tools !== undefined) out.tools = chatToolsToResponses(request.tools);
  if (request.tool_choice !== undefined) out.tool_choice = chatToolChoiceToResponses(request.tool_choice);
  if (request.parallel_tool_calls !== undefined) out.parallel_tool_calls = request.parallel_tool_calls;
  const responseFormat = chatResponseFormatToResponses(request.response_format);
  if (responseFormat !== undefined) out.text = responseFormat;
  const maxOutputTokens = request.max_completion_tokens ?? request.max_tokens;
  if (maxOutputTokens !== undefined) out.max_output_tokens = maxOutputTokens;
  copyFields(out, request, [
    'temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'user', 'store', 'metadata',
    'prompt_cache_key', 'service_tier', 'safety_identifier',
  ]);
  if (trimmed(request.reasoning_effort) !== '') out.reasoning = { effort: request.reasoning_effort };
  else if (isObject(request.reasoning)) out.reasoning = request.reasoning;
  if (request.enable_thinking !== undefined) out.enable_thinking = request.enable_thinking;
  if (request.thinking_budget !== undefined) out.thinking_budget = request.thinking_budget;
  return out;
}

function responsesContentToChat(content: unknown): unknown {
  if (typeof content === 'string' || content === null || content === undefined) return content ?? '';
  if (!Array.isArray(content)) return content;
  const parts = content.map((rawPart) => {
    if (!isObject(rawPart)) return rawPart;
    switch (rawPart.type) {
      case 'input_text':
      case 'output_text':
      case 'text':
        return { type: 'text', text: text(rawPart.text) };
      case 'input_image':
        return { type: 'image_url', image_url: { url: rawPart.image_url } };
      case 'input_audio':
        return { type: 'input_audio', input_audio: rawPart.input_audio };
      case 'input_file':
        return {
          type: 'file',
          file: {
            ...(rawPart.filename !== undefined ? { filename: rawPart.filename } : {}),
            ...(rawPart.file_data !== undefined ? { file_data: rawPart.file_data } : {}),
            ...(rawPart.file_id !== undefined ? { file_id: rawPart.file_id } : {}),
          },
        };
      default:
        return rawPart;
    }
  });
  return parts.every((part) => isObject(part) && part.type === 'text') ? contentText(parts) : parts;
}

function appendChatToolCall(messages: JsonObject[], call: JsonObject): void {
  const last = messages.at(-1);
  if (last !== undefined && last.role === 'assistant' && Array.isArray(last.tool_calls)) {
    last.tool_calls.push(call);
    return;
  }
  messages.push({ role: 'assistant', content: '', tool_calls: [call] });
}

function responsesToolsToChat(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!isObject(tool) || tool.type !== 'function') return tool;
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    };
  });
}

function responsesToolChoiceToChat(choice: unknown): unknown {
  if (!isObject(choice) || choice.type !== 'function') return choice;
  return { type: 'function', function: { name: choice.name } };
}

function responsesTextToChatResponseFormat(value: unknown): unknown {
  if (!isObject(value) || !isObject(value.format)) return undefined;
  const format = value.format;
  if (format.type !== 'json_schema') return format;
  const schema = isObject(format.schema) ? format.schema : {};
  return {
    type: 'json_schema',
    json_schema: {
      name: typeof format.name === 'string' && format.name !== '' ? format.name : 'response',
      schema,
      ...(format.strict !== undefined ? { strict: format.strict } : {}),
      ...(format.description !== undefined ? { description: format.description } : {}),
    },
  };
}

export function responsesRequestToChat(request: JsonObject): JsonObject {
  if (trimmed(request.model) === '') throw new Error('model is required');
  const unsupported = ['conversation', 'previous_response_id', 'prompt', 'context_management']
    .filter((field) => Object.hasOwn(request, field) && request[field] !== undefined && request[field] !== null &&
      (typeof request[field] !== 'string' || request[field] !== ''));
  if (unsupported.length > 0) {
    throw new Error(`responses to chat conversion does not support stateful fields: ${unsupported.join(', ')}`);
  }

  const messages: JsonObject[] = [];
  const instructions = contentText(request.instructions).trim();
  if (instructions !== '') messages.push({ role: 'system', content: instructions });
  if (typeof request.input === 'string') {
    messages.push({ role: 'user', content: request.input });
  } else if (Array.isArray(request.input)) {
    for (const rawItem of request.input) {
      if (!isObject(rawItem)) continue;
      if (rawItem.type === 'function_call' || rawItem.type === 'custom_tool_call') {
        const name = trimmed(rawItem.name);
        if (name === '') continue;
        const callId = trimmed(rawItem.call_id) || trimmed(rawItem.id);
        appendChatToolCall(messages, {
          id: callId,
          type: 'function',
          function: {
            name,
            arguments: rawItem.type === 'custom_tool_call' ? stringValue(rawItem.input ?? '') : argumentsString(rawItem.arguments),
          },
        });
        continue;
      }
      if (rawItem.type === 'function_call_output' || rawItem.type === 'custom_tool_call_output') {
        const output = rawItem.output;
        messages.push({
          role: 'tool',
          tool_call_id: trimmed(rawItem.call_id),
          content: Array.isArray(output) ? responsesContentToChat(output) : stringValue(output ?? ''),
        });
        continue;
      }
      messages.push({
        role: trimmed(rawItem.role) || 'user',
        content: responsesContentToChat(rawItem.content),
      });
    }
  } else if (request.input !== undefined && request.input !== null) {
    throw new Error('unsupported responses input type');
  }

  const out: JsonObject = {
    model: request.model,
    messages,
    stream: request.stream === true,
  };
  if (request.stream_options !== undefined) out.stream_options = request.stream_options;
  if (request.max_output_tokens !== undefined) out.max_completion_tokens = request.max_output_tokens;
  if (request.tools !== undefined) out.tools = responsesToolsToChat(request.tools);
  if (request.tool_choice !== undefined) out.tool_choice = responsesToolChoiceToChat(request.tool_choice);
  const responseFormat = responsesTextToChatResponseFormat(request.text);
  if (responseFormat !== undefined) out.response_format = responseFormat;
  copyFields(out, request, [
    'temperature', 'top_p', 'top_logprobs', 'frequency_penalty', 'presence_penalty', 'user', 'store', 'metadata',
    'safety_identifier', 'prompt_cache_key', 'prompt_cache_retention', 'parallel_tool_calls', 'service_tier',
    'enable_thinking', 'thinking_budget',
  ]);
  if (isObject(request.reasoning) && trimmed(request.reasoning.effort) !== '') out.reasoning_effort = request.reasoning.effort;
  return out;
}

function mergeUsage(target: JsonObject, source: JsonObject): JsonObject {
  const merged = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number' && value === 0) continue;
    if (isObject(value) && isObject(merged[key])) merged[key] = mergeUsage(merged[key], value);
    else if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export function chatUsageToResponses(value: unknown): JsonObject {
  const usage = isObject(value) ? value : {};
  const inputTokens = numberValue(usage.prompt_tokens ?? usage.input_tokens);
  const outputTokens = numberValue(usage.completion_tokens ?? usage.output_tokens);
  const out: JsonObject = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: numberValue(usage.total_tokens, inputTokens + outputTokens),
  };
  const inputDetails = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const outputDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
  if (inputDetails !== undefined && inputDetails !== null) out.input_tokens_details = inputDetails;
  if (outputDetails !== undefined && outputDetails !== null) out.output_tokens_details = outputDetails;
  return out;
}

export function responsesUsageToChat(value: unknown): JsonObject {
  const usage = isObject(value) ? value : {};
  const promptTokens = numberValue(usage.prompt_tokens ?? usage.input_tokens);
  const completionTokens = numberValue(usage.completion_tokens ?? usage.output_tokens);
  const out: JsonObject = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: numberValue(usage.total_tokens, promptTokens + completionTokens),
  };
  const inputDetails = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const outputDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
  if (inputDetails !== undefined && inputDetails !== null) out.prompt_tokens_details = inputDetails;
  if (outputDetails !== undefined && outputDetails !== null) out.completion_tokens_details = outputDetails;
  return out;
}

function chatAnnotationsToResponses(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.map((annotation) => {
    if (!isObject(annotation) || annotation.type !== 'url_citation' || !isObject(annotation.url_citation)) return annotation;
    return { type: 'url_citation', ...annotation.url_citation };
  });
}

function responsesAnnotationsToChat(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.map((annotation) => {
    if (!isObject(annotation) || annotation.type !== 'url_citation') return annotation;
    const { type, ...citation } = annotation;
    return { type, url_citation: citation };
  });
}

function responseStatus(finishReason: unknown): { status: string; incomplete_details?: JsonObject } {
  if (finishReason === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  if (finishReason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  return { status: 'completed' };
}

export function chatResponseToResponses(value: unknown, id = ''): JsonObject {
  if (!isObject(value)) throw new Error('response is nil');
  const responseId = id || text(value.id) || 'resp-converted';
  const choice = Array.isArray(value.choices) && isObject(value.choices[0]) ? value.choices[0] : {};
  const message = isObject(choice.message) ? choice.message : {};
  const status = responseStatus(choice.finish_reason);
  const output: JsonObject[] = [];
  const reasoning = text(message.reasoning_content);
  if (reasoning !== '') {
    output.push({ type: 'reasoning', id: `${responseId}_reasoning_0`, status: status.status, summary: [{ type: 'summary_text', text: reasoning }] });
  }
  const content = contentText(message.content);
  if (content !== '') {
    output.push({
      type: 'message',
      id: `${responseId}_msg_0`,
      status: status.status,
      role: 'assistant',
      content: [{ type: 'output_text', text: content, annotations: chatAnnotationsToResponses(message.annotations) }],
    });
  }
  if (Array.isArray(message.tool_calls)) {
    for (const [index, rawCall] of message.tool_calls.entries()) {
      if (!isObject(rawCall)) continue;
      const fn = isObject(rawCall.function) ? rawCall.function : {};
      const callId = trimmed(rawCall.id) || `${responseId}_call_${index}`;
      if (rawCall.type === 'custom_tool_call') {
        output.push({ type: 'custom_tool_call', id: callId, call_id: callId, status: status.status, name: fn.name, input: fn.arguments });
      } else if (trimmed(fn.name) !== '') {
        output.push({
          type: 'function_call',
          id: callId,
          call_id: callId,
          status: status.status,
          name: fn.name,
          arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
        });
      }
    }
  }
  return {
    id: responseId,
    object: 'response',
    created_at: numberValue(value.created, Math.floor(Date.now() / 1000)),
    status: status.status,
    ...(status.incomplete_details === undefined ? {} : { incomplete_details: status.incomplete_details }),
    model: value.model,
    output,
    usage: chatUsageToResponses(value.usage),
  };
}

function appendSeparated(parts: string[], value: string): void {
  if (value === '') return;
  if (parts.length > 0) {
    const previous = parts.at(-1) ?? '';
    const trailing = previous.match(/\n+$/)?.[0].length ?? 0;
    const leading = value.match(/^\n+/)?.[0].length ?? 0;
    const missing = Math.max(0, 2 - Math.min(trailing, 2) - Math.min(leading, 2));
    if (missing > 0) parts.push('\n'.repeat(missing));
  }
  parts.push(value);
}

export function responsesOutputText(value: JsonObject): string {
  const output = Array.isArray(value.output) ? value.output : [];
  const parts: string[] = [];
  for (const rawItem of output) {
    if (!isObject(rawItem) || rawItem.type !== 'message' || (rawItem.role !== undefined && rawItem.role !== 'assistant')) continue;
    if (!Array.isArray(rawItem.content)) continue;
    for (const rawContent of rawItem.content) {
      if (isObject(rawContent) && rawContent.type === 'output_text') appendSeparated(parts, text(rawContent.text));
    }
  }
  if (parts.length > 0) return parts.join('');
  for (const rawItem of output) {
    if (!isObject(rawItem) || !Array.isArray(rawItem.content)) continue;
    for (const rawContent of rawItem.content) {
      if (isObject(rawContent)) appendSeparated(parts, text(rawContent.text));
    }
  }
  return parts.join('');
}

export function responsesReasoningText(value: JsonObject): string {
  const parts: string[] = [];
  for (const rawItem of Array.isArray(value.output) ? value.output : []) {
    if (!isObject(rawItem) || rawItem.type !== 'reasoning') continue;
    const content = Array.isArray(rawItem.content) ? rawItem.content : [];
    const summary = Array.isArray(rawItem.summary) ? rawItem.summary : [];
    for (const part of content.length > 0 ? content : summary) {
      if (isObject(part)) appendSeparated(parts, text(part.text));
    }
  }
  return parts.join('');
}

export function responsesResponseToChat(value: unknown, id = ''): JsonObject {
  if (!isObject(value)) throw new Error('response is nil');
  const responseId = id || text(value.id) || 'chatcmpl-converted';
  const output = Array.isArray(value.output) ? value.output : [];
  const toolCalls: JsonObject[] = [];
  const annotations: unknown[] = [];
  for (const rawItem of output) {
    if (!isObject(rawItem)) continue;
    if (rawItem.type === 'function_call' || rawItem.type === 'custom_tool_call') {
      const name = trimmed(rawItem.name);
      if (name === '') continue;
      toolCalls.push({
        id: trimmed(rawItem.call_id) || trimmed(rawItem.id),
        type: 'function',
        function: {
          name,
          arguments: rawItem.type === 'custom_tool_call' ? stringValue(rawItem.input ?? '') : argumentsString(rawItem.arguments),
        },
      });
    }
    if (rawItem.type !== 'message' || !Array.isArray(rawItem.content)) continue;
    for (const rawContent of rawItem.content) {
      if (isObject(rawContent)) annotations.push(...responsesAnnotationsToChat(rawContent.annotations));
    }
  }
  const incomplete = value.status === 'incomplete';
  const finishReason = incomplete
    ? isObject(value.incomplete_details) && value.incomplete_details.reason === 'content_filter' ? 'content_filter' : 'length'
    : toolCalls.length > 0 ? 'tool_calls' : 'stop';
  const message: JsonObject = { role: 'assistant', content: responsesOutputText(value) };
  const reasoning = responsesReasoningText(value);
  if (reasoning !== '') message.reasoning_content = reasoning;
  if (annotations.length > 0) message.annotations = annotations;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return {
    id: responseId,
    object: 'chat.completion',
    created: numberValue(value.created_at, Math.floor(Date.now() / 1000)),
    model: value.model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: responsesUsageToChat(value.usage),
  };
}

function eventPayload(event: string): JsonObject | null {
  const data = event.split(/\r\n|\r|\n/)
    .filter((line) => line === 'data:' || line.startsWith('data: '))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (data === '' || data === '[DONE]') return null;
  try {
    const value: unknown = JSON.parse(data);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function eventData(event: string): string {
  return event.split(/\r\n|\r|\n/)
    .filter((line) => line === 'data:' || line.startsWith('data: '))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export class ChatToResponsesStreamConverter {
  private id = '';
  private created = 0;
  private sequence = 0;
  private createdSent = false;
  private finished = false;
  private model = '';
  private finishReason = 'stop';
  private usage: JsonObject = {};
  private readonly output: JsonObject[] = [];
  private textIndex: number | undefined;
  private textClosed = false;
  private reasoningIndex: number | undefined;
  private reasoningClosed = false;
  private readonly tools = new Map<number, {
    id: string;
    name: string;
    arguments: string;
    outputIndex?: number;
    done: boolean;
  }>();

  convert(event: string): string {
    const data = eventData(event);
    if (data === '[DONE]') return this.finish();
    if (this.finished) return '';
    const payload = eventPayload(event);
    if (payload === null) return event;
    if (payload.error !== undefined) return event;
    if (this.id === '' && typeof payload.id === 'string') this.id = payload.id;
    if (this.model === '' && typeof payload.model === 'string') this.model = payload.model;
    if (this.created === 0 && typeof payload.created === 'number') this.created = payload.created;
    if (isObject(payload.usage)) this.usage = payload.usage;
    const events: string[] = this.ensureCreated();
    for (const rawChoice of Array.isArray(payload.choices) ? payload.choices : []) {
      if (!isObject(rawChoice)) continue;
      const delta = isObject(rawChoice.delta) ? rawChoice.delta : {};
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        events.push(...this.appendReasoning(delta.reasoning_content));
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        events.push(...this.appendText(delta.content));
      }
      if (delta.annotations !== undefined) events.push(...this.appendAnnotations(delta.annotations));
      if (Array.isArray(delta.tool_calls)) {
        for (const rawTool of delta.tool_calls) events.push(...this.appendTool(rawTool));
      }
      if (typeof rawChoice.finish_reason === 'string' && rawChoice.finish_reason !== '') {
        this.finishReason = rawChoice.finish_reason;
        events.push(...this.closeItems());
      }
    }
    return events.join('');
  }

  finish(): string {
    if (this.finished) return '';
    const events = this.ensureCreated();
    events.push(...this.closeItems());
    this.finished = true;
    const status = responseStatus(this.finishReason);
    for (const item of this.output) item.status = status.status;
    events.push(sse({
      type: status.status === 'completed' ? 'response.completed' : 'response.incomplete',
      sequence_number: this.sequence++,
      response: {
        id: this.id,
        object: 'response',
        created_at: this.created,
        model: this.model,
        status: status.status,
        ...(status.incomplete_details === undefined ? {} : { incomplete_details: status.incomplete_details }),
        output: this.output,
        usage: chatUsageToResponses(this.usage),
      },
    }));
    return events.join('');
  }

  private ensureCreated(): string[] {
    if (this.createdSent) return [];
    this.createdSent = true;
    if (this.id === '') this.id = 'resp-converted';
    if (this.created === 0) this.created = Math.floor(Date.now() / 1000);
    return [sse({
      type: 'response.created',
      sequence_number: this.sequence++,
      response: { id: this.id, object: 'response', created_at: this.created, status: 'in_progress', model: this.model, output: [] },
    })];
  }

  private appendText(delta: string): string[] {
    const { item, content, started } = this.startText();
    content.text = text(content.text) + delta;
    return [
      ...(started ? [this.itemAdded(this.textIndex!, item)] : []),
      sse({
        type: 'response.output_text.delta',
        sequence_number: this.sequence++,
        item_id: item.id,
        output_index: this.textIndex,
        content_index: 0,
        delta,
      }),
    ];
  }

  private startText(): { item: JsonObject; content: JsonObject; started: boolean } {
    const started = this.textClosed || this.textIndex === undefined;
    if (started) {
      this.textClosed = false;
      this.textIndex = this.output.length;
      this.output.push({
        type: 'message',
        id: `${this.id}_msg_${this.output.length}`,
        status: 'in_progress',
        role: 'assistant',
        content: [{ type: 'output_text', text: '', annotations: [] }],
      });
    }
    const item = this.output[this.textIndex!];
    return { item, content: (item.content as JsonObject[])[0], started };
  }

  private appendAnnotations(raw: unknown): string[] {
    const { item, content, started } = this.startText();
    const annotations = chatAnnotationsToResponses(typeof raw === 'string' ? parseJson(raw) : raw);
    const current = Array.isArray(content.annotations) ? content.annotations : [];
    const events: string[] = started ? [this.itemAdded(this.textIndex!, item)] : [];
    for (const annotation of annotations) {
      events.push(sse({
        type: 'response.output_text.annotation.added',
        sequence_number: this.sequence++,
        item_id: item.id,
        output_index: this.textIndex,
        content_index: 0,
        annotation_index: current.length,
        annotation,
      }));
      current.push(annotation);
    }
    content.annotations = current;
    return events;
  }

  private appendReasoning(delta: string): string[] {
    const started = this.reasoningClosed || this.reasoningIndex === undefined;
    if (started) {
      this.reasoningClosed = false;
      this.reasoningIndex = this.output.length;
      this.output.push({
        type: 'reasoning',
        id: `${this.id}_reasoning_${this.output.length}`,
        status: 'in_progress',
        summary: [{ type: 'summary_text', text: '' }],
      });
    }
    const item = this.output[this.reasoningIndex!];
    const summary = item.summary as JsonObject[];
    summary[0].text = text(summary[0].text) + delta;
    const events: string[] = [];
    if (started) {
      events.push(this.itemAdded(this.reasoningIndex!, item));
      events.push(sse({
        type: 'response.reasoning_summary_part.added',
        sequence_number: this.sequence++,
        item_id: item.id,
        output_index: this.reasoningIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
      }));
    }
    events.push(sse({
      type: 'response.reasoning_summary_text.delta',
      sequence_number: this.sequence++,
      item_id: item.id,
      output_index: this.reasoningIndex,
      summary_index: 0,
      delta,
    }));
    return events;
  }

  private appendTool(raw: unknown): string[] {
    if (!isObject(raw) || !isObject(raw.function)) return [];
    const index = numberValue(raw.index);
    let tool = this.tools.get(index);
    if (tool === undefined) {
      tool = { id: trimmed(raw.id), name: trimmed(raw.function.name), arguments: '', done: false };
      this.tools.set(index, tool);
    } else {
      if (trimmed(raw.id) !== '') tool.id = trimmed(raw.id);
      if (trimmed(raw.function.name) !== '') tool.name = trimmed(raw.function.name);
    }
    if (tool.done) return [];
    const delta = typeof raw.function.arguments === 'string' ? raw.function.arguments : '';
    tool.arguments += delta;
    const events: string[] = [];
    if (tool.outputIndex === undefined && tool.name !== '') events.push(...this.announceTool(tool, index));
    if (tool.outputIndex !== undefined && delta !== '') {
      events.push(sse({
        type: 'response.function_call_arguments.delta', sequence_number: this.sequence++,
        item_id: tool.id, output_index: tool.outputIndex, delta,
      }));
    }
    return events;
  }

  private announceTool(tool: { id: string; name: string; outputIndex?: number }, index: number): string[] {
    if (tool.id === '') tool.id = `${this.id}_call_${index}`;
    tool.outputIndex = this.output.length;
    const item: JsonObject = {
      type: 'function_call', id: tool.id, call_id: tool.id, name: tool.name,
      arguments: '', status: 'in_progress',
    };
    this.output.push(item);
    return [this.itemAdded(tool.outputIndex, item)];
  }

  private closeItems(): string[] {
    const events: string[] = [];
    const status = responseStatus(this.finishReason).status;
    if (this.textIndex !== undefined && !this.textClosed) {
      const item = this.output[this.textIndex];
      const content = (item.content as JsonObject[])[0];
      item.status = status;
      events.push(sse({
        type: 'response.output_text.done', sequence_number: this.sequence++, item_id: item.id,
        output_index: this.textIndex, content_index: 0, text: content.text,
      }));
      events.push(this.itemDone(this.textIndex, item));
      this.textClosed = true;
    }
    if (this.reasoningIndex !== undefined && !this.reasoningClosed) {
      const item = this.output[this.reasoningIndex!];
      const summary = item.summary as JsonObject[];
      item.status = status;
      events.push(sse({
        type: 'response.reasoning_summary_text.done', sequence_number: this.sequence++, item_id: item.id,
        output_index: this.reasoningIndex, summary_index: 0, text: summary[0].text,
      }));
      events.push(sse({
        type: 'response.reasoning_summary_part.done', sequence_number: this.sequence++, item_id: item.id,
        output_index: this.reasoningIndex, summary_index: 0, part: { type: 'summary_text', text: summary[0].text },
      }));
      events.push(this.itemDone(this.reasoningIndex, item));
      this.reasoningClosed = true;
    }
    for (const [index, tool] of [...this.tools].sort(([left], [right]) => left - right)) {
      if (tool.done || tool.name === '') continue;
      if (tool.outputIndex === undefined) {
        events.push(...this.announceTool(tool, index));
        if (tool.arguments !== '') {
          events.push(sse({
            type: 'response.function_call_arguments.delta', sequence_number: this.sequence++,
            item_id: tool.id, output_index: tool.outputIndex, delta: tool.arguments,
          }));
        }
      }
      events.push(...this.appendToolArguments(tool));
      tool.done = true;
      const item = this.output[tool.outputIndex!];
      item.status = status;
      item.arguments = tool.arguments;
      events.push(this.itemDone(tool.outputIndex!, item));
    }
    return events;
  }

  private appendToolArguments(tool: { id: string; arguments: string; outputIndex?: number }): string[] {
    if (tool.outputIndex === undefined || tool.arguments === '') return [];
    return [sse({
      type: 'response.function_call_arguments.done', sequence_number: this.sequence++,
      item_id: tool.id, output_index: tool.outputIndex, arguments: tool.arguments,
    })];
  }

  private itemAdded(index: number, item: JsonObject): string {
    return sse({ type: 'response.output_item.added', sequence_number: this.sequence++, output_index: index, item_id: item.id, item });
  }

  private itemDone(index: number, item: JsonObject): string {
    return sse({ type: 'response.output_item.done', sequence_number: this.sequence++, output_index: index, item_id: item.id, item });
  }
}

export class ResponsesToChatStreamConverter {
  private id = '';
  private created = 0;
  private model = '';
  private content = '';
  private reasoning = '';
  private usage: JsonObject = {};
  private finished = false;
  private started = false;
  private sawText = false;
  private sawReasoning = false;
  private sawTool = false;
  private needsReasoningBreak = false;
  private sentAnnotations = 0;
  private nextToolIndex = 0;
  private readonly tools = new Map<string, {
    index: number;
    id: string;
    name: string;
    arguments: string;
    argsSent: number;
    nameSent: boolean;
    sent: boolean;
  }>();
  private readonly pendingArguments = new Map<string, string>();

  convert(event: string): string {
    const data = eventData(event);
    if (data === '[DONE]') return this.finish();
    if (this.finished) return '';
    const payload = eventPayload(event);
    if (payload === null) return event;
    const type = text(payload.type);
    if (type === 'response.created') {
      this.applyMetadata(payload.response);
      return this.start();
    }
    if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof payload.delta === 'string') {
      return this.reasoningDelta(payload.delta);
    }
    if (type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_text.done') {
      this.needsReasoningBreak = this.sawReasoning;
      return '';
    }
    if (type === 'response.output_text.delta' && typeof payload.delta === 'string') {
      return this.textDelta(payload.delta);
    }
    if (type === 'response.output_text.annotation.added') {
      return this.annotationDelta(payload.annotation);
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (isObject(payload.item) && (payload.item.type === 'function_call' || payload.item.type === 'custom_tool_call')) {
        return this.toolItem(payload);
      }
      if (type === 'response.output_item.done' && isObject(payload.item) && payload.item.type === 'message' && !this.sawText) {
        const value = contentText(payload.item.content);
        if (value !== '') return this.textDelta(value);
      }
      return '';
    }
    if ((type === 'response.function_call_arguments.delta' || type === 'response.custom_tool_call_input.delta') && typeof payload.delta === 'string') {
      return this.toolArgumentsDelta(payload, payload.delta);
    }
    if (type === 'response.function_call_arguments.done' || type === 'response.custom_tool_call_input.done') {
      return this.toolArgumentsDelta(payload, '');
    }
    if (RESPONSES_TERMINAL_EVENTS.has(type) && isObject(payload.response)) {
      this.applyMetadata(payload.response);
      return this.terminal(payload.response);
    }
    if (type === 'error' || type === 'response.failed' || type === 'response.error' || type === 'response.cancelled' || type === 'response.canceled') {
      this.finished = true;
      return sse({ error: payload.error ?? { message: 'Upstream response failed' } }) + 'data: [DONE]\n\n';
    }
    return '';
  }

  finish(response?: JsonObject): string {
    if (this.finished) return '';
    if (response !== undefined) this.applyMetadata(response);
    const events = [...this.pendingArguments].map(([key, args]) => this.flushPendingTool(key, args));
    events.push(this.start());
    this.finished = true;
    const incomplete = response?.status === 'incomplete';
    const finishReason = incomplete
      ? isObject(response?.incomplete_details) && response.incomplete_details.reason === 'content_filter' ? 'content_filter' : 'length'
      : this.sawTool ? 'tool_calls' : 'stop';
    events.push(this.chunk({}, finishReason));
    if (Object.keys(this.usage).length > 0) {
      events.push(sse({
        id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model,
        choices: [], usage: responsesUsageToChat(this.usage),
      }));
    }
    events.push('data: [DONE]\n\n');
    return events.join('');
  }

  private applyMetadata(response: unknown): void {
    if (!isObject(response)) return;
    if (this.id === '' && typeof response.id === 'string') this.id = response.id;
    if (typeof response.model === 'string' && response.model !== '') this.model = response.model;
    if (typeof response.created_at === 'number' && response.created_at !== 0) this.created = response.created_at;
    if (isObject(response.usage)) this.usage = mergeUsage(this.usage, response.usage);
  }

  private start(): string {
    if (this.started) return '';
    this.started = true;
    if (this.id === '') this.id = 'chatcmpl-converted';
    if (this.created === 0) this.created = Math.floor(Date.now() / 1000);
    return this.chunk({ role: 'assistant', content: '' });
  }

  private textDelta(delta: string): string {
    if (delta === '') return '';
    this.sawText = true;
    this.content += delta;
    return this.start() + this.chunk({ content: delta });
  }

  private reasoningDelta(delta: string): string {
    if (delta === '') return '';
    if (this.needsReasoningBreak) {
      if (delta.startsWith('\n\n')) this.needsReasoningBreak = false;
      else if (delta.startsWith('\n')) {
        delta = `\n${delta}`;
        this.needsReasoningBreak = false;
      } else {
        delta = `\n\n${delta}`;
        this.needsReasoningBreak = false;
      }
    }
    this.sawReasoning = true;
    this.reasoning += delta;
    return this.start() + this.chunk({ reasoning_content: delta });
  }

  private annotationDelta(raw: unknown): string {
    if (!isObject(raw)) return '';
    const converted = responsesAnnotationsToChat([raw]);
    this.sentAnnotations++;
    return this.start() + this.chunk({ annotations: converted });
  }

  private terminal(response: JsonObject): string {
    const events: string[] = [];
    if (!this.sawText) {
      const value = responsesOutputText(response);
      if (value !== '') events.push(this.textDelta(value));
    }
    if (!this.sawReasoning) {
      const value = responsesReasoningText(response);
      if (value !== '') events.push(this.reasoningDelta(value));
    }
    let annotationOffset = 0;
    for (const rawItem of Array.isArray(response.output) ? response.output : []) {
      if (!isObject(rawItem)) continue;
      if (rawItem.type === 'message' && Array.isArray(rawItem.content)) {
        const annotations = rawItem.content.flatMap((part) => isObject(part) && Array.isArray(part.annotations) ? part.annotations : []);
        for (const annotation of annotations.slice(Math.max(0, this.sentAnnotations - annotationOffset))) {
          events.push(this.annotationDelta(annotation));
        }
        annotationOffset += annotations.length;
      }
      if (rawItem.type === 'function_call' || rawItem.type === 'custom_tool_call') {
        events.push(this.toolItem({ item: rawItem }));
      }
    }
    events.push(this.finish(response));
    return events.join('');
  }

  private toolKey(payload: JsonObject): string {
    const item = isObject(payload.item) ? payload.item : null;
    const itemID = trimmed(item?.id) || trimmed(payload.item_id);
    if (itemID !== '') return `item:${itemID}`;
    if (typeof payload.output_index === 'number') return `output:${payload.output_index}`;
    const callID = trimmed(item?.call_id);
    return callID === '' ? '' : `call:${callID}`;
  }

  private toolItem(payload: JsonObject): string {
    const item = payload.item as JsonObject;
    const key = this.toolKey(payload);
    if (key === '') return '';
    let tool = this.tools.get(key);
    if (tool === undefined) {
      tool = {
        index: this.nextToolIndex++, id: trimmed(item.call_id) || trimmed(item.id) || key,
        name: trimmed(item.name), arguments: '', argsSent: 0, nameSent: false, sent: false,
      };
      this.tools.set(key, tool);
      const pending = this.pendingArguments.get(key);
      if (pending !== undefined) {
        tool.arguments += pending;
        this.pendingArguments.delete(key);
      }
    }
    const args = item.type === 'custom_tool_call' ? stringValue(item.input ?? '') : argumentsString(item.arguments);
    if (args !== '') tool.arguments = args;
    return this.toolDelta(tool, '');
  }

  private toolArgumentsDelta(payload: JsonObject, delta: string): string {
    const key = this.toolKey(payload);
    if (key === '') return '';
    const tool = this.tools.get(key);
    if (tool === undefined) {
      this.pendingArguments.set(key, (this.pendingArguments.get(key) ?? '') + delta);
      return '';
    }
    tool.arguments += delta;
    return this.toolDelta(tool, delta);
  }

  private flushPendingTool(key: string, args: string): string {
    let tool = this.tools.get(key);
    if (tool === undefined) {
      const callID = key.startsWith('item:') ? key.slice(5)
        : key.startsWith('output:') ? `call_output_${key.slice(7)}` : key.slice(5);
      tool = { index: this.nextToolIndex++, id: callID, name: '', arguments: '', argsSent: 0, nameSent: false, sent: false };
      this.tools.set(key, tool);
    }
    tool.arguments += args;
    this.pendingArguments.delete(key);
    return this.toolDelta(tool, '');
  }

  private toolDelta(tool: { index: number; id: string; name: string; arguments: string; argsSent: number; nameSent: boolean; sent: boolean }, explicitDelta: string): string {
    let argsDelta = explicitDelta;
    if (argsDelta === '' && tool.arguments.length > tool.argsSent) argsDelta = tool.arguments.slice(tool.argsSent);
    if (tool.sent && argsDelta === '' && (tool.name === '' || tool.nameSent)) return '';
    const call: JsonObject = { index: tool.index, id: tool.id, type: 'function', function: { arguments: argsDelta } };
    if (!tool.nameSent && tool.name !== '') {
      (call.function as JsonObject).name = tool.name;
      tool.nameSent = true;
    }
    tool.sent = true;
    this.sawTool = true;
    tool.argsSent += argsDelta.length;
    return this.start() + this.chunk({ tool_calls: [call] });
  }

  private chunk(delta: JsonObject, finishReason: string | null = null): string {
    return sse({
      id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
  }
}

const RESPONSES_TERMINAL_EVENTS = new Set(['response.completed', 'response.done', 'response.incomplete']);
