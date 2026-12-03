/**
 * The Chat Completions and Responses request
 * DTOs, plus and.
 *
 * The wire shape is the specification here: what an upstream provider receives
 * is produced by `marshalDto` over the field tables at the bottom of this file,
 * so a key a client sent as `0` or `false` must still be there after a
 * parse→marshal round trip. Messages keep
 * The original implementation's lazy content parsing with its cache, because both the token-count text
 * and the per-part file sources come from it.
 */

import { jsonText, jsonType } from '../kit/json';
import { interface2String } from '../kit/value';
import { newFileSourceFromData, type FileSource } from '../types/file-source';
import { FileType, newFileMeta, newImageFileMeta, type FileMeta, type TokenCountMeta, TokenType } from '../types/request-meta';
import { formatGoValue } from '../kit/go-format';
import {
  decodeDto,
  dtoFieldsFor,
  marshalDto,
  registerDtoFields,
  withZeroValue,
  type DtoField,
} from './marshal';

/** `dto.CustomType`. */
export const CUSTOM_TYPE = 'custom';

/** The `ContentType*` constants. */
export const ContentType = {
  Text: 'text',
  ImageUrl: 'image_url',
  InputAudio: 'input_audio',
  File: 'file',
  VideoUrl: 'video_url',
} as const;

export type ContentType = (typeof ContentType)[keyof typeof ContentType];

/** `dto.ResponseFormat`. */
export interface ResponseFormat {
  type?: string;
  /** `json.RawMessage`: the parsed value. */
  json_schema?: unknown;
}

/** `dto.FormatJsonSchema`. */
export interface FormatJsonSchema {
  description?: string;
  name: string;
  /** `any`. */
  schema?: unknown;
  /** `json.RawMessage`. */
  strict?: unknown;
}

/** `dto.StreamOptions`. */
export interface StreamOptions {
  include_usage?: boolean;
  include_obfuscation?: boolean;
}

/** `dto.WebSearchOptions`. */
export interface WebSearchOptions {
  search_context_size?: string;
  /** `json.RawMessage`. */
  user_location?: unknown;
}

/** `dto.FunctionRequest`. */
export interface FunctionRequest {
  description?: string;
  name?: string;
  /** `json.RawMessage`, kept as the parsed value so property order survives. */
  parameters?: unknown;
  arguments?: string;
  strict?: boolean;
}

/** `dto.ToolCallRequest`. */
export interface ToolCallRequest {
  id?: string;
  type?: string;
  function?: FunctionRequest;
  /** `json.RawMessage`. */
  custom?: unknown;
  /** `Native`, tagged `json:"-"`: a complete vendor tool object sent instead of the fields above. */
  native?: unknown;
}

/** `dto.MessageImageUrl`. */
export class MessageImageUrl {
  url: string;
  detail: string;
  /** In-memory metadata only; `MimeType` is tagged `json:"-"`, so it never serializes. */
  mimeType: string;

  constructor(fields: { url?: string; detail?: string; mimeType?: string } = {}) {
    this.url = fields.url ?? '';
    this.detail = fields.detail ?? '';
    this.mimeType = fields.mimeType ?? '';
  }

  /** `IsRemoteImage`. */
  isRemoteImage(): boolean {
    return this.url.startsWith('http');
  }
}

/** `dto.MessageInputAudio`. */
export class MessageInputAudio {
  data: string;
  format: string;

  constructor(fields: { data?: string; format?: string } = {}) {
    this.data = fields.data ?? '';
    this.format = fields.format ?? '';
  }
}

/** `dto.MessageFile`. The wire keys are `filename`, `file_data` and `file_id`; the original implementation's field names differ. */
export class MessageFile {
  filename: string;
  file_data: string;
  file_id: string;

  constructor(fields: { filename?: string; file_data?: string; file_id?: string } = {}) {
    this.filename = fields.filename ?? '';
    this.file_data = fields.file_data ?? '';
    this.file_id = fields.file_id ?? '';
  }
}

/** `dto.MessageVideoUrl`. */
export class MessageVideoUrl {
  url: string;

  constructor(fields: { url?: string } = {}) {
    this.url = fields.url ?? '';
  }
}

/** `dto.MediaContent`. */
export class MediaContent {
  type: string;
  text: string;
  /** `any` (`json:"image_url,omitempty"`): a `MessageImageUrl` or a raw object. */
  image_url?: unknown;
  /** `any` (`json:"input_audio,omitempty"`). */
  input_audio?: unknown;
  /** `any` (`json:"file,omitempty"`). */
  file?: unknown;
  /** `any` (`json:"video_url,omitempty"`). */
  video_url?: unknown;
  /** `json.RawMessage` for OpenRouter. */
  cache_control?: unknown;

  constructor(fields: Partial<Omit<MediaContent, 'toString'>> = {}) {
    this.type = fields.type ?? '';
    this.text = fields.text ?? '';
    if (fields.image_url !== undefined) this.image_url = fields.image_url;
    if (fields.input_audio !== undefined) this.input_audio = fields.input_audio;
    if (fields.file !== undefined) this.file = fields.file;
    if (fields.video_url !== undefined) this.video_url = fields.video_url;
    if (fields.cache_control !== undefined) this.cache_control = fields.cache_control;
  }

  /** `GetImageMedia`, which normalises both shapes the original implementation accepts. */
  getImageMedia(): MessageImageUrl | null {
    if (this.image_url === null || this.image_url === undefined) return null;
    if (this.image_url instanceof MessageImageUrl) return this.image_url;
    if (isRecord(this.image_url)) {
      return new MessageImageUrl({
        url: interface2String(this.image_url['url']),
        detail: interface2String(this.image_url['detail']),
        mimeType: interface2String(this.image_url['mime_type']),
      });
    }
    return null;
  }

  /** `GetInputAudio`. */
  getInputAudio(): MessageInputAudio | null {
    if (this.input_audio === null || this.input_audio === undefined) return null;
    if (this.input_audio instanceof MessageInputAudio) return this.input_audio;
    if (isRecord(this.input_audio)) {
      return new MessageInputAudio({
        data: interface2String(this.input_audio['data']),
        format: interface2String(this.input_audio['format']),
      });
    }
    return null;
  }

  /** `GetFile`. */
  getFile(): MessageFile | null {
    if (this.file === null || this.file === undefined) return null;
    if (this.file instanceof MessageFile) return this.file;
    if (isRecord(this.file)) {
      return new MessageFile({
        filename: interface2String(this.file['file_name']),
        file_data: interface2String(this.file['file_data']),
        file_id: interface2String(this.file['file_id']),
      });
    }
    return null;
  }

  /** `GetVideoUrl`. */
  getVideoUrl(): MessageVideoUrl | null {
    if (this.video_url === null || this.video_url === undefined) return null;
    if (this.video_url instanceof MessageVideoUrl) return this.video_url;
    if (isRecord(this.video_url)) return new MessageVideoUrl({ url: interface2String(this.video_url['url']) });
    return null;
  }

  /** `ToFileSource`: the inline data or URL behind this part, or nothing when it carries none. */
  toFileSource(): FileSource | null {
    switch (this.type) {
      case ContentType.ImageUrl: {
        const image = this.getImageMedia();
        if (image === null || image.url === '') return null;
        return newFileSourceFromData(image.url, image.mimeType);
      }
      case ContentType.InputAudio: {
        const audio = this.getInputAudio();
        if (audio === null || audio.data === '') return null;
        return newFileSourceFromData(audio.data, audio.format === '' ? '' : `audio/${audio.format}`);
      }
      case ContentType.File: {
        const file = this.getFile();
        if (file === null || file.file_data === '') return null;
        return newFileSourceFromData(file.file_data, '');
      }
      case ContentType.VideoUrl: {
        const video = this.getVideoUrl();
        if (video === null || video.url === '') return null;
        return newFileSourceFromData(video.url, '');
      }
    }
    return null;
  }
}

/** `dto.Message`. `parsedContent` is the original implementation's unexported cache field. */
export class Message {
  role: string = '';
  /** `any` (`json:"content"`): a string, a `MediaContent[]`, or the parsed array. */
  content?: unknown;
  name?: string;
  prefix?: boolean;
  reasoning_content?: string;
  reasoning?: string;
  /** `json.RawMessage`. */
  tool_calls?: unknown;
  tool_call_id?: string;
  /** Kimi K3 dynamic tool loading, the same shape as the top-level tools array. `json.RawMessage`. */
  tools?: unknown;
  /** `json.RawMessage`. */
  annotations?: unknown;

  private parsedContent?: MediaContent[];

  /** `StringContent`: the concatenated text parts, ignoring anything that is not a text object. */
  stringContent(): string {
    if (typeof this.content === 'string') return this.content;
    // The original implementation's switch has two cases, `string` and `[]any`. A list assigned by
    // `SetMediaContent` is a `[]MediaContent`, which matches neither, so it
    // contributes no text; inside a `[]any`, only a `map[string]any` element does.
    if (!Array.isArray(this.content) || isMediaContentList(this.content)) return '';
    let result = '';
    for (const item of this.content) {
      if (!isRecord(item) || item instanceof MediaContent) continue;
      if (item['type'] !== ContentType.Text) continue;
      const text = item['text'];
      if (typeof text === 'string') result += text;
    }
    return result;
  }

  /** `ParseContent`, including the cache: it is stored only when the parse found something. */
  parseContent(): MediaContent[] {
    if (this.content === null || this.content === undefined) return [];
    if (this.parsedContent !== undefined && this.parsedContent.length > 0) return this.parsedContent;

    if (typeof this.content === 'string') {
      const single = [new MediaContent({ type: ContentType.Text, text: this.content })];
      this.parsedContent = single;
      return single;
    }
    if (Array.isArray(this.content) && isMediaContentList(this.content)) {
      const parts = this.content as MediaContent[];
      this.parsedContent = parts;
      return parts;
    }
    if (!Array.isArray(this.content)) return [];

    const contentList: MediaContent[] = [];
    for (const item of this.content) {
      if (item instanceof MediaContent) {
        contentList.push(item);
        continue;
      }
      if (!isRecord(item)) continue;
      const contentType = item['type'];
      if (typeof contentType !== 'string') continue;
      appendParsedMediaContent(contentList, contentType, item);
    }
    if (contentList.length > 0) this.parsedContent = contentList;
    return contentList;
  }

  setNullContent(): void {
    this.content = undefined;
    this.parsedContent = undefined;
  }

  setStringContent(content: string): void {
    this.content = content;
    this.parsedContent = undefined;
  }

  setMediaContent(content: MediaContent[]): void {
    this.content = content;
    this.parsedContent = content;
  }

  isStringContent(): boolean {
    return typeof this.content === 'string';
  }

  /** `GetReasoningContent`. */
  getReasoningContent(): string {
    if (this.reasoning_content === undefined && this.reasoning === undefined) return '';
    if (this.reasoning_content !== undefined) return this.reasoning_content;
    return this.reasoning as string;
  }

  /** `GetPrefix`. */
  getPrefix(): boolean {
    return this.prefix === undefined ? false : this.prefix;
  }

  setPrefix(prefix: boolean): void {
    this.prefix = prefix;
  }

  /** `ParseToolCalls`: nothing at all when the replay is not an array of tool calls. */
  parseToolCalls(): ToolCallRequest[] {
    if (this.tool_calls === null || this.tool_calls === undefined) return [];
    if (!Array.isArray(this.tool_calls)) return [];
    return this.tool_calls.map(decodeToolCallRequest);
  }

  /** `SetToolCalls`: the original implementation marshals the value into raw bytes, which here means a deep copy. */
  setToolCalls(toolCalls: unknown): void {
    this.tool_calls = structuredClone(toolCalls);
  }
}

function appendParsedMediaContent(contentList: MediaContent[], contentType: string, item: Record<string, unknown>): void {
  switch (contentType) {
    case ContentType.Text: {
      const text = item['text'];
      if (typeof text === 'string') contentList.push(new MediaContent({ type: ContentType.Text, text }));
      return;
    }
    case ContentType.ImageUrl: {
      // An omitted detail stays empty: upstream defaults it to auto, which costs
      // more than high on gpt-5.5 and later.
      let url = '';
      let detail = '';
      const imageUrl = item['image_url'];
      if (typeof imageUrl === 'string') url = imageUrl;
      else if (isRecord(imageUrl)) {
        if (typeof imageUrl['url'] === 'string') url = imageUrl['url'] as string;
        if (typeof imageUrl['detail'] === 'string') detail = imageUrl['detail'] as string;
      }
      contentList.push(new MediaContent({ type: ContentType.ImageUrl, image_url: new MessageImageUrl({ url, detail }) }));
      return;
    }
    case ContentType.InputAudio: {
      if (!isRecord(item['input_audio'])) return;
      const data = item['input_audio']['data'];
      const format = item['input_audio']['format'];
      if (typeof data !== 'string' || typeof format !== 'string') return;
      contentList.push(new MediaContent({ type: ContentType.InputAudio, input_audio: new MessageInputAudio({ data, format }) }));
      return;
    }
    case ContentType.File: {
      if (!isRecord(item['file'])) return;
      const file = item['file'];
      if (typeof file['file_id'] === 'string') {
        contentList.push(new MediaContent({ type: ContentType.File, file: new MessageFile({ file_id: file['file_id'] as string }) }));
        return;
      }
      const filename = file['filename'];
      const fileData = file['file_data'];
      if (typeof filename !== 'string' || typeof fileData !== 'string') return;
      contentList.push(new MediaContent({ type: ContentType.File, file: new MessageFile({ filename, file_data: fileData }) }));
      return;
    }
    case ContentType.VideoUrl: {
      const videoUrl = item['video_url'];
      if (typeof videoUrl !== 'string') return;
      contentList.push(new MediaContent({ type: ContentType.VideoUrl, video_url: new MessageVideoUrl({ url: videoUrl }) }));
    }
  }
}

/** `dto.ReasoningConversionState` — internal conversion state, never serialized. */
export interface ReasoningConversionState {
  mode: string;
  effort: string;
  budgetTokens?: number;
  includeThoughts?: boolean;
}

/** `dto.GeneralOpenAIRequest`. */
export class GeneralOpenAIRequest {
  model = '';
  messages: Message[] = [];
  /** `any`. */
  prompt?: unknown;
  /** `any`. */
  prefix?: unknown;
  /** `any`. */
  suffix?: unknown;
  stream?: boolean;
  stream_options?: StreamOptions;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: string;
  /** `json.RawMessage` — gpt-5. */
  verbosity?: unknown;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  /** `any`. */
  stop?: unknown;
  n?: number;
  /** `any`. */
  input?: unknown;
  instruction?: string;
  size?: string;
  /** `json.RawMessage`. */
  functions?: unknown;
  frequency_penalty?: number;
  presence_penalty?: number;
  response_format?: ResponseFormat;
  /** `json.RawMessage`. */
  encoding_format?: unknown;
  seed?: number;
  parallel_tool_calls?: boolean;
  tools: ToolCallRequest[] = [];
  /** `any`. */
  tool_choice?: unknown;
  /** `json.RawMessage`. */
  function_call?: unknown;
  /** `json.RawMessage`. */
  user?: unknown;
  /** Filtered by default; enabled via the channel setting `allow_service_tier`. */
  service_tier?: unknown;
  logprobs?: boolean;
  top_logprobs?: number;
  dimensions?: number;
  /** `json.RawMessage`. */
  modalities?: unknown;
  /** `json.RawMessage`. */
  audio?: unknown;
  /** Sent to OpenAI for policy abuse detection; filtered by default. */
  safety_identifier?: unknown;
  /** Allowed by default; disabled via the channel setting `disable_store`. */
  store?: unknown;
  prompt_cache_key = '';
  /** `json.RawMessage`. */
  prompt_cache_options?: unknown;
  /** `json.RawMessage`. */
  prompt_cache_retention?: unknown;
  /** `json.RawMessage`. */
  logit_bias?: unknown;
  /** `json.RawMessage`. */
  metadata?: unknown;
  /** `json.RawMessage`. */
  prediction?: unknown;
  /** `json.RawMessage` — Gemini. */
  extra_body?: unknown;
  /** `json.RawMessage`. */
  imageConfig?: unknown;
  /** `json.RawMessage` — xAI. */
  search_parameters?: unknown;
  web_search_options?: WebSearchOptions;
  /** `json.RawMessage` — OpenRouter. */
  usage?: unknown;
  /** `json.RawMessage`. */
  reasoning?: unknown;
  /** `json.RawMessage` — Ali Qwen. */
  vl_high_resolution_images?: unknown;
  /** `json.RawMessage`. */
  enable_thinking?: unknown;
  /** `json.RawMessage`. */
  thinking_budget?: unknown;
  /** `json.RawMessage`. */
  chat_template_kwargs?: unknown;
  /** `json.RawMessage`. */
  enable_search?: unknown;
  /** `json.RawMessage`. */
  search_options?: unknown;
  /** `json.RawMessage` — ollama. */
  think?: unknown;
  /** `json.RawMessage` — Baidu v2. */
  web_search?: unknown;
  /** `json.RawMessage` — Doubao and Zhipu v4. */
  thinking?: unknown;
  /** `json.RawMessage` — Perplexity. */
  search_domain_filter?: unknown;
  /** `json.RawMessage`. */
  search_recency_filter?: unknown;
  return_images?: boolean;
  return_related_questions?: boolean;
  /** `json.RawMessage`. */
  search_mode?: unknown;
  /** `json.RawMessage` — Minimax. */
  reasoning_split?: unknown;
  /** `json.RawMessage` — vLLM. */
  thinking_token_budget?: unknown;
  /** `json.RawMessage`. */
  include_reasoning?: unknown;
  /** `json.RawMessage`. */
  min_p?: unknown;
  /** `json.RawMessage`. */
  repetition_penalty?: unknown;
  /** `json.RawMessage`. */
  structured_outputs?: unknown;
  /** `json.RawMessage`. */
  return_token_ids?: unknown;
  min_tokens?: number;
  /** `json.RawMessage` — SGLang. */
  separate_reasoning?: unknown;
  /** `json.RawMessage`. */
  stream_reasoning?: unknown;
  /** `json.RawMessage`. */
  regex?: unknown;
  /** `json.RawMessage`. */
  ebnf?: unknown;
  /** `json.RawMessage`. */
  stop_token_ids?: unknown;
  /** `json.RawMessage`. */
  stop_regex?: unknown;
  /** `json.RawMessage`. */
  no_stop_trim?: unknown;
  /** `json.RawMessage`. */
  ignore_eos?: unknown;
  /** `json.RawMessage`. */
  skip_special_tokens?: unknown;
  /** `json.RawMessage`. */
  continue_final_message?: unknown;
  /** `json.RawMessage`. */
  cache_salt?: unknown;
  /** Tagged `json:"-"`. */
  reasoningConversion?: ReasoningConversionState;

  getTokenCountMeta(): TokenCountMeta {
    const texts: string[] = [];
    const files: FileMeta[] = [];

    if (this.prompt !== null && this.prompt !== undefined) {
      if (typeof this.prompt === 'string') texts.push(this.prompt);
      else if (Array.isArray(this.prompt)) {
        for (const item of this.prompt) if (typeof item === 'string') texts.push(item);
      } else texts.push(formatGoValue(this.prompt));
    }

    if (this.input !== null && this.input !== undefined) texts.push(...this.parseInput());

    const maxTokens = this.max_tokens ?? 0;
    const maxCompletionTokens = this.max_completion_tokens ?? 0;

    let toolsCount = 0;
    let nameCount = 0;
    let messagesCount = 0;
    const dynamicTools: ToolCallRequest[] = [];

    for (const message of this.messages) {
      messagesCount++;
      texts.push(message.role);
      if (hasRawBytes(message.tools)) {
        const messageTools = decodeToolCallRequests(message.tools);
        if (messageTools !== null) dynamicTools.push(...messageTools);
      }
      if (message.content !== null && message.content !== undefined) {
        if (message.name !== null && message.name !== undefined) {
          nameCount++;
          texts.push(message.name);
        }
        for (const part of message.parseContent()) {
          const source = part.toFileSource();
          if (source !== null) files.push(fileMetaForPart(part, source));
          else if (part.type === ContentType.Text) texts.push(part.text);
        }
      }
      // Assistant tool calls replayed in agent loops are part of the prompt.
      for (const toolCall of message.parseToolCalls()) {
        if (hasRawBytes(toolCall.custom)) {
          texts.push(jsonText(toolCall.custom));
          continue;
        }
        texts.push(toolCall.function?.name ?? '', toolCall.function?.arguments ?? '');
      }
    }

    let tools = this.tools;
    if (dynamicTools.length > 0) tools = [...dynamicTools, ...tools];
    for (const tool of tools) {
      toolsCount++;
      if (hasRawBytes(tool.custom)) {
        texts.push(jsonText(tool.custom));
        continue;
      }
      texts.push(tool.function?.name ?? '');
      const description = tool.function?.description ?? '';
      if (description !== '') texts.push(description);
      const parameters = tool.function?.parameters;
      if (parameters !== null && parameters !== undefined) texts.push(jsonText(parameters));
    }

    return {
      combineText: texts.join('\n'),
      toolsCount,
      nameCount,
      messagesCount,
      files,
      maxTokens: maxCompletionTokens > maxTokens ? maxCompletionTokens : maxTokens,
    };
  }

  isStream(): boolean {
    return this.stream ?? false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }

  /** `GetMaxTokens`. */
  getMaxTokens(): number {
    const maxCompletionTokens = this.max_completion_tokens ?? 0;
    if (maxCompletionTokens !== 0) return maxCompletionTokens;
    return this.max_tokens ?? 0;
  }

  /** `ParseInput`: the strings in `input`, or nothing for any other shape. */
  parseInput(): string[] {
    if (this.input === null || this.input === undefined) return [];
    if (typeof this.input === 'string') return [this.input];
    if (!Array.isArray(this.input)) return [];
    const inputs: string[] = [];
    for (const item of this.input) if (typeof item === 'string') inputs.push(item);
    return inputs;
  }

  toMap(): Record<string, unknown> {
    return marshalGeneralOpenAIRequest(this);
  }

  /** `GetSystemRoleName`. */
  getSystemRoleName(): string {
    return getOpenAiChatCapabilities(this.model, this.reasoning_effort ?? '').useDeveloperRole ? 'developer' : 'system';
  }
}

/**
 * The file the part carries and what kind it is. Only reached for a part that
 * has a source, which is exactly the four media types `ToFileSource` covers.
 */
function fileMetaForPart(part: MediaContent, source: FileSource): FileMeta {
  if (part.type !== ContentType.ImageUrl) {
    const fileType = part.type === ContentType.InputAudio ? FileType.Audio : part.type === ContentType.VideoUrl ? FileType.Video : FileType.File;
    return newFileMeta(fileType, source);
  }
  return newImageFileMeta(source, part.getImageMedia()?.detail ?? '');
}

/** `dto.Input` — one item of the Responses API `input` array. */
export interface Input {
  type?: string;
  role?: string;
  /** `json.RawMessage`. */
  content?: unknown;
  /** Tool-call items replayed in agent loops. */
  name?: string;
  /** `json.RawMessage`. */
  arguments?: unknown;
  /** `json.RawMessage`, the wire key `input`. */
  input?: unknown;
  /** `json.RawMessage`. */
  output?: unknown;
}

/** `dto.MediaInput`. */
export interface MediaInput {
  type: string;
  text: string;
  file_url: string;
  image_url: string;
  /** Only meaningful for `input_image`. */
  detail: string;
}

/**
 * One item of a content array, as the original implementation reads it: a value that is not a JSON object
 * contributes nothing, and a `url` member may be text or an object with `url`.
 * Only the four types the switch in `ParseInput` names are ever appended.
 */
function readMediaInputPart(value: unknown): MediaInput | null {
  if (!isRecord(value)) return null;
  const type = value['type'];
  if (typeof type !== 'string') return null;
  return {
    type,
    text: typeof value['text'] === 'string' ? (value['text'] as string) : '',
    file_url: readMemberUrl(value['file_url']),
    image_url: readMemberUrl(value['image_url']),
    detail: typeof value['detail'] === 'string' ? (value['detail'] as string) : '',
  };
}

/** `dto.Reasoning`. */
export interface Reasoning {
  effort?: string;
  summary?: string;
  /** `json.RawMessage`. */
  mode?: unknown;
  /** `json.RawMessage`. */
  context?: unknown;
}

/** `dto.OpenAIResponsesRequest`. */
export class OpenAIResponsesRequest {
  model = '';
  /** `json.RawMessage`. */
  input?: unknown;
  /** `json.RawMessage`. */
  include?: unknown;
  /** `json.RawMessage`. */
  conversation?: unknown;
  /** `json.RawMessage`. */
  context_management?: unknown;
  /** `json.RawMessage`. */
  instructions?: unknown;
  max_output_tokens?: number;
  top_logprobs?: number;
  /** `json.RawMessage`. */
  metadata?: unknown;
  /** `json.RawMessage`. */
  moderation?: unknown;
  /** `json.RawMessage`. */
  parallel_tool_calls?: unknown;
  /** Forwarded verbatim for OpenAI-compatible upstreams such as vLLM. `json.RawMessage`. */
  frequency_penalty?: unknown;
  /** `json.RawMessage`. */
  presence_penalty?: unknown;
  previous_response_id = '';
  reasoning?: Reasoning;
  /** Filtered by default; enabled via the channel setting `allow_service_tier`. */
  service_tier = '';
  /** Allowed by default; disabled via the channel setting `disable_store`. `json.RawMessage`. */
  store?: unknown;
  /** `json.RawMessage`. */
  prompt_cache_key?: unknown;
  /** `json.RawMessage`. */
  prompt_cache_options?: unknown;
  /** `json.RawMessage`. */
  prompt_cache_retention?: unknown;
  /** Filtered by default; enabled via the channel setting `allow_safety_identifier`. `json.RawMessage`. */
  safety_identifier?: unknown;
  stream?: boolean;
  stream_options?: StreamOptions;
  temperature?: number;
  /** `json.RawMessage`. */
  text?: unknown;
  /** `json.RawMessage`. */
  tool_choice?: unknown;
  /** `json.RawMessage`. */
  tools?: unknown;
  top_p?: number;
  /** `json.RawMessage`. */
  truncation?: unknown;
  /** `json.RawMessage`. */
  user?: unknown;
  max_tool_calls?: number;
  /** `json.RawMessage`. */
  prompt?: unknown;
  /** `json.RawMessage` — Codex Responses metadata. */
  client_metadata?: unknown;
  /** `json.RawMessage` — qwen. */
  enable_thinking?: unknown;
  /** `json.RawMessage`. */
  thinking_budget?: unknown;
  /** `json.RawMessage` — vLLM. */
  chat_template_kwargs?: unknown;
  /** `json.RawMessage` — SGLang responses extensions. */
  top_k?: unknown;
  /** `json.RawMessage`. */
  min_p?: unknown;
  /** `json.RawMessage`. */
  repetition_penalty?: unknown;
  /** `json.RawMessage`. */
  stop?: unknown;
  /** `json.RawMessage`. */
  cache_salt?: unknown;
  /** `json.RawMessage` — perplexity. */
  preset?: unknown;
  /** Tagged `json:"-"`. */
  reasoningConversion?: ReasoningConversionState;

  getTokenCountMeta(): TokenCountMeta {
    const texts: string[] = [];
    const files: FileMeta[] = [];

    if (this.input !== null && this.input !== undefined) {
      for (const input of this.parseInput()) {
        if (input.type === 'input_image') {
          if (input.image_url !== '') {
            files.push({ fileType: FileType.Image, source: newFileSourceFromData(input.image_url, ''), detail: input.detail });
          }
        } else if (input.type === 'input_file') {
          if (input.file_url !== '') files.push({ fileType: FileType.File, source: newFileSourceFromData(input.file_url, '') });
        } else texts.push(input.text);
      }
    }

    // Instructions count as their sentence when the client sent a JSON string.
    if (hasRawBytes(this.instructions)) {
      texts.push(jsonTypeOf(this.instructions) === 'string' ? (this.instructions as string) : jsonText(this.instructions));
    }
    for (const raw of [this.metadata, this.text, this.tool_choice, this.prompt, this.tools]) {
      if (hasRawBytes(raw)) texts.push(jsonText(raw));
    }

    return {
      combineText: texts.join('\n'),
      files,
      maxTokens: this.max_output_tokens ?? 0,
    };
  }

  isStream(): boolean {
    return this.stream ?? false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }

  /** `GetToolsMap`: nothing at all when the array holds something that is not an object. */
  getToolsMap(): Record<string, unknown>[] {
    if (!hasRawBytes(this.tools)) return [];
    if (!Array.isArray(this.tools)) return [];
    const toolsMap: Record<string, unknown>[] = [];
    for (const tool of this.tools) {
      if (!isRecord(tool)) return [];
      toolsMap.push(tool);
    }
    return toolsMap;
  }

  /** `ParseInput`: the Responses `input` normalized into media parts. */
  parseInput(): MediaInput[] {
    if (this.input === null || this.input === undefined) return [];
    const kind = jsonTypeOf(this.input);
    if (kind === 'string') return [newMediaInput('input_text', { text: this.input as string })];
    if (kind !== 'array') return [];

    const mediaInputs: MediaInput[] = [];
    for (const item of this.input as unknown[]) {
      if (!isRecord(item)) continue;
      const input = item as Input;
      let content: unknown = input.content;
      switch (input.type) {
        case 'function_call':
          content = input.arguments;
          break;
        case 'custom_tool_call':
          content = input.input;
          break;
        case 'function_call_output':
        case 'custom_tool_call_output':
        case 'local_shell_call_output':
          content = input.output;
          break;
      }
      if (input.name !== '' && input.name !== undefined && input.name !== null) {
        mediaInputs.push(newMediaInput('input_text', { text: input.name }));
      }

      if (jsonTypeOf(content) === 'string') mediaInputs.push(newMediaInput('input_text', { text: content as string }));
      if (jsonTypeOf(content) !== 'array') continue;

      for (const part of content as unknown[]) {
        const parsed = readMediaInputPart(part);
        if (parsed === null) continue;
        switch (parsed.type) {
          case 'input_text':
          case 'output_text':
            mediaInputs.push(newMediaInput('input_text', { text: parsed.text }));
            break;
          case 'input_image':
            mediaInputs.push(newMediaInput('input_image', { image_url: parsed.image_url }));
            break;
          case 'input_file':
            mediaInputs.push(newMediaInput('input_file', { file_url: parsed.file_url }));
            break;
        }
      }
    }
    return mediaInputs;
  }
}

/** The original implementation's zero `dto.MediaInput`, so only the fields a branch fills are non-empty. */
function newMediaInput(type: string, fields: Partial<Pick<MediaInput, 'text' | 'file_url' | 'image_url' | 'detail'>> = {}): MediaInput {
  return { type, text: '', file_url: '', image_url: '', detail: '', ...fields };
}

/** A URL member that OpenAI sends either as a string or as an object with `url`. */
function readMemberUrl(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value['url'] === 'string') return value['url'] as string;
  return '';
}

/** `dto.Request`. The original implementation's `IsStream` ignores its `*http.Request`, so the parameter is optional here. */
export interface RelayRequest {
  getTokenCountMeta(): TokenCountMeta;
  isStream(c?: unknown): boolean;
  setModelName(modelName: string): void;
}

/** `dto.BaseRequest`. */
export class BaseRequest implements RelayRequest {
  getTokenCountMeta(): TokenCountMeta {
    return { tokenType: TokenType.Tokenizer };
  }

  isStream(): boolean {
    return false;
  }

  setModelName(): void {
    // The base request carries no model.
  }
}

/** `IsOpenAIReasoningOModel`. */
export function isOpenAiReasoningOModel(modelName: string): boolean {
  return modelName.startsWith('o1') || modelName.startsWith('o3') || modelName.startsWith('o4');
}

/** `IsOpenAIGPT5Model`: the GPT-5 family, independent of request capabilities. */
export function isOpenAiGpt5Model(modelName: string): boolean {
  return modelName === 'gpt-5' || modelName.startsWith('gpt-5-') || modelName.startsWith('gpt-5.');
}

/** `dto.OpenAIChatCapabilities`. */
export interface OpenAIChatCapabilities {
  useMaxCompletionTokens: boolean;
  useDeveloperRole: boolean;
  supportsTemperature: boolean;
  supportsTopP: boolean;
  supportsLogProbs: boolean;
}

/**
 * `GetOpenAIChatCapabilities`. Unrecognized models keep their parameters, so a
 * future GPT generation does not inherit today's restrictions.
 */
export function getOpenAiChatCapabilities(modelName: string, reasoningEffort: string): OpenAIChatCapabilities {
  const capabilities: OpenAIChatCapabilities = {
    useMaxCompletionTokens: false,
    useDeveloperRole: false,
    supportsTemperature: true,
    supportsTopP: true,
    supportsLogProbs: true,
  };

  if (isOpenAiReasoningOModel(modelName)) {
    capabilities.useMaxCompletionTokens = true;
    capabilities.useDeveloperRole = !modelName.startsWith('o1-mini') && !modelName.startsWith('o1-preview');
    capabilities.supportsTemperature = false;
    return capabilities;
  }

  const isGpt5Model = isOpenAiGpt5Model(modelName);
  const isGpt6SolLuna = isOpenAiModelSnapshot(modelName, 'gpt-6-sol') || isOpenAiModelSnapshot(modelName, 'gpt-6-luna');
  const isGpt61Terra = isOpenAiModelSnapshot(modelName, 'gpt-6.1-terra');
  const isGpt62 = isOpenAiModelSnapshot(modelName, 'gpt-6.2-astra') || isOpenAiModelSnapshot(modelName, 'gpt-6.2-sol');
  const matched =
    isGpt5Model ||
    isGpt6SolLuna ||
    isGpt61Terra ||
    isGpt62 ||
    isOpenAiModelSnapshot(modelName, 'gpt-6-astra') ||
    isOpenAiModelSnapshot(modelName, 'gpt-6.1-sol');
  if (!matched) return capabilities;

  capabilities.useMaxCompletionTokens = true;
  capabilities.useDeveloperRole = true;

  // Only the standard models of each generation default to no reasoning and so
  // accept sampling parameters; named variants such as pro or chat-latest do
  // not inherit that exception.
  let supportsSampling = false;
  if (reasoningEffort === '' || reasoningEffort === 'none') {
    supportsSampling = isGpt6SolLuna || (isGpt61Terra && reasoningEffort === 'none');
    for (const model of ['gpt-5.1', 'gpt-5.2', 'gpt-5.4']) {
      if (isOpenAiModelSnapshot(modelName, model)) {
        supportsSampling = true;
        break;
      }
    }
  }
  capabilities.supportsTemperature = supportsSampling;
  capabilities.supportsTopP = supportsSampling;
  capabilities.supportsLogProbs = supportsSampling;
  return capabilities;
}

/**
 * `IsOpenAIModelSnapshot`. The original implementation parses the suffix with `time.DateOnly`, which is
 * strict about the digit counts and rejects an impossible day, so
 * `gpt-5.1-2025-1-2` and `gpt-5.1-2025-13-45` are not snapshots.
 */
export function isOpenAiModelSnapshot(modelName: string, baseModel: string): boolean {
  if (modelName === baseModel) return true;
  const snapshot = trimPrefix(modelName, `${baseModel}-`);
  if (snapshot === null) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(snapshot);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** `IsQwenThinkingBudgetModel`. */
export function isQwenThinkingBudgetModel(modelName: string): boolean {
  const normalized = modelName.trim().toLowerCase();
  return (
    normalized.startsWith('qwen') ||
    normalized.includes('/qwen') ||
    normalized.startsWith('qwq') ||
    normalized.includes('/qwq')
  );
}

/** `GetSystemRoleName` for a model and resolved reasoning effort. */
export function getSystemRoleName(modelName: string, reasoningEffort: string = ''): string {
  return getOpenAiChatCapabilities(modelName, reasoningEffort).useDeveloperRole ? 'developer' : 'system';
}

/**
 * `GeneralOpenAIRequest.MarshalJSON`. `thinking_budget` only survives for a Qwen
 * model, and a Kimi K3 tool-loading system message is encoded without a content
 * key at all while every other message keeps `"content": null`.
 */
export function marshalGeneralOpenAIRequest(request: GeneralOpenAIRequest): Record<string, unknown> {
  const value = dtoFieldsOf(request);
  if (!isQwenThinkingBudgetModel(request.model)) delete value['thinking_budget'];

  // The original implementation marshals `Tools []ToolCallRequest`, so each element goes through its own
  // MarshalJSON rather than the plain-object path.
  if (request.tools.length > 0) value['tools'] = request.tools.map(marshalToolCallRequest);

  const messages = request.messages;
  if (!messages.some(isToolLoadingMessage)) return marshalDto(GENERAL_OPENAI_FIELDS, value);

  // Kimi K3 dynamic tool loading: a system message that carries tools must not
  // carry a content key at all, otherwise the upstream rejects it. Only those
  // messages drop the key; every other message keeps emitting "content": null.
  value['messages'] = messages.map((message) => {
    if (!isToolLoadingMessage(message)) return message;
    const withoutContent = marshalDto(MESSAGE_FIELDS, dtoFieldsOf(message));
    delete withoutContent['content'];
    return withoutContent;
  });
  return marshalDto(GENERAL_OPENAI_FIELDS, value);
}

function isToolLoadingMessage(message: Message): boolean {
  // The original implementation's `len(Tools) > 0 && Content == nil`: an absent member and a JSON null
  // both leave the `any` field nil.
  return hasRawBytes(message.tools) && (message.content === null || message.content === undefined);
}

/**
 * `ToolCallRequest.MarshalJSON`: a native tool replaces the declared fields
 * whole, otherwise the table decides — `id` follows `omitempty`, `type` and
 * `function` are always present, and `custom` appears only with bytes behind it.
 */
function marshalToolCallRequest(toolCall: ToolCallRequest): Record<string, unknown> {
  if (hasRawBytes(toolCall.native)) return toolCall.native as Record<string, unknown>;
  // An element of `[]ToolCallRequest` is a struct value, so a field the caller
  // left out is its zero value rather than a missing key.
  return marshalDto(TOOL_CALL_FIELDS, withZeroValue({ ...toolCall }));
}

/** `OpenAIResponsesRequest.MarshalJSON`. */
export function marshalOpenAIResponsesRequest(request: OpenAIResponsesRequest): Record<string, unknown> {
  const value = dtoFieldsOf(request);
  if (!isQwenThinkingBudgetModel(request.model)) delete value['thinking_budget'];
  return marshalDto(OPENAI_RESPONSES_FIELDS, value);
}

/**
 * `GeneralOpenAIRequest.UnmarshalJSON` for a body read as text: the decoded
 * struct, with messages as `Message` instances so the lazy content cache and its
 * methods work, and `tools` filtered to the declared tool fields.
 */
export function parseGeneralOpenAIRequest(text: string): GeneralOpenAIRequest {
  const body = decodeDto(GENERAL_OPENAI_FIELDS, JSON.parse(text));
  if (Array.isArray(body['messages'])) {
    // Each element is a typed `Message`, so undeclared members are dropped while
    // its own `tool_calls` and `tools` keep the bytes the client sent.
    body['messages'] = (body['messages'] as unknown[]).map((message) =>
      Object.assign(new Message(), decodeDto(MESSAGE_FIELDS, message)),
    );
  }
  if (Array.isArray(body['tools'])) {
    body['tools'] = (body['tools'] as unknown[]).map(decodeToolCallRequest);
  }
  return Object.assign(new GeneralOpenAIRequest(), body);
}

/** `OpenAIResponsesRequest` from a body read as text. */
export function parseOpenAIResponsesRequest(text: string): OpenAIResponsesRequest {
  // `tools` is `json.RawMessage` here, so an array the client sent keeps its
  // bytes exactly as it does.
  return Object.assign(new OpenAIResponsesRequest(), decodeDto(OPENAI_RESPONSES_FIELDS, JSON.parse(text)));
}

/**
 * `FunctionRequest.UnmarshalJSON` over the parsed tool: the declared fields only,
 * with a `null` parameters value left out as the decoded value had it.
 */
function decodeToolCallRequest(value: unknown): ToolCallRequest {
  const toolCall = decodeDto(TOOL_CALL_FIELDS, value);
  const fn = toolCall['function'];
  if (isRecord(fn) && fn['parameters'] === null) delete fn['parameters'];
  return toolCall as ToolCallRequest;
}

function decodeToolCallRequests(raw: unknown): ToolCallRequest[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map(decodeToolCallRequest);
}

/** Shallow copy of an instance's own properties, excluding the original implementation's unexported cache field. */
function dtoFieldsOf(value: object): Record<string, unknown> {
  return { ...value };
}

/** `json.RawMessage` length as the original implementation measures it: absent or `undefined` is empty. */
function hasRawBytes(value: unknown): boolean {
  return value !== null && value !== undefined && jsonText(value) !== '';
}

/** The original implementation's `strings.CutPrefix`. */
function trimPrefix(text: string, prefix: string): string | null {
  if (!text.startsWith(prefix)) return null;
  return text.slice(prefix.length);
}

/** `GetJsonType` over a parsed value: `unknown` is what the original implementation has no bytes for. */
function jsonTypeOf(value: unknown): string {
  if (value === null || value === undefined) return 'unknown';
  return jsonType(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMediaContentList(value: unknown[]): boolean {
  return value.every((item) => item instanceof MediaContent);
}

/** `dto.MessageImageUrl`. `mime_type` is in-memory metadata, tagged `json:"-"`. */
const IMAGE_URL_FIELDS: readonly DtoField[] = [
  { key: 'url', field: 'url', omit: 'value' },
  { key: 'detail', field: 'detail', omit: 'zero' },
];

/** `dto.MessageInputAudio`, whose two fields carry no `omitempty`. */
const INPUT_AUDIO_FIELDS: readonly DtoField[] = [
  { key: 'data', field: 'data', omit: 'value' },
  { key: 'format', field: 'format', omit: 'value' },
];

/** `dto.MessageFile`, in tag order. */
const MESSAGE_FILE_FIELDS: readonly DtoField[] = [
  { key: 'filename', field: 'filename', omit: 'zero' },
  { key: 'file_data', field: 'file_data', omit: 'zero' },
  { key: 'file_id', field: 'file_id', omit: 'zero' },
];

/** `dto.MessageVideoUrl`. */
const VIDEO_URL_FIELDS: readonly DtoField[] = [{ key: 'url', field: 'url', omit: 'value' }];

/** `dto.MediaContent`, in tag order. */
const MEDIA_CONTENT_FIELDS: readonly DtoField[] = [
  { key: 'type', field: 'type', omit: 'value' },
  { key: 'text', field: 'text', omit: 'zero' },
  { key: 'image_url', field: 'image_url', omit: 'ptr' },
  { key: 'input_audio', field: 'input_audio', omit: 'ptr' },
  { key: 'file', field: 'file', omit: 'ptr' },
  { key: 'video_url', field: 'video_url', omit: 'ptr' },
  { key: 'cache_control', field: 'cache_control', omit: 'nil' },
];

/** `dto.Message`, in tag order. `parsedContent` is unexported and never appears. */
const MESSAGE_FIELDS: readonly DtoField[] = [
  { key: 'role', field: 'role', omit: 'value' },
  { key: 'content', field: 'content', omit: 'required' },
  { key: 'name', field: 'name', omit: 'ptr' },
  { key: 'prefix', field: 'prefix', omit: 'ptr' },
  { key: 'reasoning_content', field: 'reasoning_content', omit: 'ptr' },
  { key: 'reasoning', field: 'reasoning', omit: 'ptr' },
  { key: 'tool_calls', field: 'tool_calls', omit: 'nil' },
  { key: 'tool_call_id', field: 'tool_call_id', omit: 'zero' },
  { key: 'tools', field: 'tools', omit: 'nil' },
  { key: 'annotations', field: 'annotations', omit: 'nil' },
];

registerDtoFields(MessageImageUrl, IMAGE_URL_FIELDS);
registerDtoFields(MessageInputAudio, INPUT_AUDIO_FIELDS);
registerDtoFields(MessageFile, MESSAGE_FILE_FIELDS);
registerDtoFields(MessageVideoUrl, VIDEO_URL_FIELDS);
registerDtoFields(MediaContent, MEDIA_CONTENT_FIELDS);
registerDtoFields(Message, MESSAGE_FIELDS);

/** `dto.StreamOptions`, whose two booleans are value types with `omitempty`. */
const STREAM_OPTIONS_FIELDS: readonly DtoField[] = [
  { key: 'include_usage', field: 'include_usage', omit: 'zero' },
  { key: 'include_obfuscation', field: 'include_obfuscation', omit: 'zero' },
];

/** `dto.ResponseFormat`. */
const RESPONSE_FORMAT_FIELDS: readonly DtoField[] = [
  { key: 'type', field: 'type', omit: 'zero' },
  { key: 'json_schema', field: 'json_schema', omit: 'nil' },
];

/** `dto.WebSearchOptions`. */
const WEB_SEARCH_OPTIONS_FIELDS: readonly DtoField[] = [
  { key: 'search_context_size', field: 'search_context_size', omit: 'zero' },
  { key: 'user_location', field: 'user_location', omit: 'nil' },
];

/** `dto.Reasoning`, the Responses API nested form. */
const REASONING_FIELDS: readonly DtoField[] = [
  { key: 'effort', field: 'effort', omit: 'zero' },
  { key: 'summary', field: 'summary', omit: 'zero' },
  { key: 'mode', field: 'mode', omit: 'nil' },
  { key: 'context', field: 'context', omit: 'nil' },
];

/**
 * `dto.FunctionRequest`. `parameters` keeps the client's schema bytes so upstream
 * argument order follows the schema, and its `UnmarshalJSON` drops a `null`.
 */
const FUNCTION_FIELDS: readonly DtoField[] = [
  { key: 'description', field: 'description', omit: 'zero' },
  { key: 'name', field: 'name', omit: 'value' },
  { key: 'parameters', field: 'parameters', omit: 'nil' },
  { key: 'arguments', field: 'arguments', omit: 'zero' },
  { key: 'strict', field: 'strict', omit: 'ptr' },
];

/** `dto.ToolCallRequest`; `native` is in-memory and never read from client JSON. */
const TOOL_CALL_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'zero' },
  { key: 'type', field: 'type', omit: 'value' },
  { key: 'function', field: 'function', omit: 'value', dto: FUNCTION_FIELDS },
  { key: 'custom', field: 'custom', omit: 'nil' },
  { key: '-', field: 'native', omit: 'never' },
];

const GENERAL_OPENAI_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'zero' },
  { key: 'messages', field: 'messages', omit: 'empty' },
  { key: 'prompt', field: 'prompt', omit: 'ptr' },
  { key: 'prefix', field: 'prefix', omit: 'ptr' },
  { key: 'suffix', field: 'suffix', omit: 'ptr' },
  { key: 'stream', field: 'stream', omit: 'ptr' },
  { key: 'stream_options', field: 'stream_options', omit: 'ptr', dto: STREAM_OPTIONS_FIELDS },
  { key: 'max_tokens', field: 'max_tokens', omit: 'ptr' },
  { key: 'max_completion_tokens', field: 'max_completion_tokens', omit: 'ptr' },
  { key: 'reasoning_effort', field: 'reasoning_effort', omit: 'zero' },
  { key: 'verbosity', field: 'verbosity', omit: 'nil' },
  { key: 'temperature', field: 'temperature', omit: 'ptr' },
  { key: 'top_p', field: 'top_p', omit: 'ptr' },
  { key: 'top_k', field: 'top_k', omit: 'ptr' },
  { key: 'stop', field: 'stop', omit: 'ptr' },
  { key: 'n', field: 'n', omit: 'ptr' },
  { key: 'input', field: 'input', omit: 'ptr' },
  { key: 'instruction', field: 'instruction', omit: 'zero' },
  { key: 'size', field: 'size', omit: 'zero' },
  { key: 'functions', field: 'functions', omit: 'nil' },
  { key: 'frequency_penalty', field: 'frequency_penalty', omit: 'ptr' },
  { key: 'presence_penalty', field: 'presence_penalty', omit: 'ptr' },
  { key: 'response_format', field: 'response_format', omit: 'ptr', dto: RESPONSE_FORMAT_FIELDS },
  { key: 'encoding_format', field: 'encoding_format', omit: 'nil' },
  { key: 'seed', field: 'seed', omit: 'ptr' },
  { key: 'parallel_tool_calls', field: 'parallel_tool_calls', omit: 'ptr' },
  { key: 'tools', field: 'tools', omit: 'empty' },
  { key: 'tool_choice', field: 'tool_choice', omit: 'ptr' },
  { key: 'function_call', field: 'function_call', omit: 'nil' },
  { key: 'user', field: 'user', omit: 'nil' },
  { key: 'service_tier', field: 'service_tier', omit: 'nil' },
  { key: 'logprobs', field: 'logprobs', omit: 'ptr' },
  { key: 'top_logprobs', field: 'top_logprobs', omit: 'ptr' },
  { key: 'dimensions', field: 'dimensions', omit: 'ptr' },
  { key: 'modalities', field: 'modalities', omit: 'nil' },
  { key: 'audio', field: 'audio', omit: 'nil' },
  { key: 'safety_identifier', field: 'safety_identifier', omit: 'nil' },
  { key: 'store', field: 'store', omit: 'nil' },
  { key: 'prompt_cache_key', field: 'prompt_cache_key', omit: 'zero' },
  { key: 'prompt_cache_options', field: 'prompt_cache_options', omit: 'nil' },
  { key: 'prompt_cache_retention', field: 'prompt_cache_retention', omit: 'nil' },
  { key: 'logit_bias', field: 'logit_bias', omit: 'nil' },
  { key: 'metadata', field: 'metadata', omit: 'nil' },
  { key: 'prediction', field: 'prediction', omit: 'nil' },
  { key: 'extra_body', field: 'extra_body', omit: 'nil' },
  { key: 'imageConfig', field: 'imageConfig', omit: 'nil' },
  { key: 'search_parameters', field: 'search_parameters', omit: 'nil' },
  { key: 'web_search_options', field: 'web_search_options', omit: 'ptr', dto: WEB_SEARCH_OPTIONS_FIELDS },
  { key: 'usage', field: 'usage', omit: 'nil' },
  { key: 'reasoning', field: 'reasoning', omit: 'nil' },
  { key: 'vl_high_resolution_images', field: 'vl_high_resolution_images', omit: 'nil' },
  { key: 'enable_thinking', field: 'enable_thinking', omit: 'nil' },
  { key: 'thinking_budget', field: 'thinking_budget', omit: 'nil' },
  { key: 'chat_template_kwargs', field: 'chat_template_kwargs', omit: 'nil' },
  { key: 'enable_search', field: 'enable_search', omit: 'nil' },
  { key: 'search_options', field: 'search_options', omit: 'nil' },
  { key: 'think', field: 'think', omit: 'nil' },
  { key: 'web_search', field: 'web_search', omit: 'nil' },
  { key: 'thinking', field: 'thinking', omit: 'nil' },
  { key: 'search_domain_filter', field: 'search_domain_filter', omit: 'nil' },
  { key: 'search_recency_filter', field: 'search_recency_filter', omit: 'nil' },
  { key: 'return_images', field: 'return_images', omit: 'ptr' },
  { key: 'return_related_questions', field: 'return_related_questions', omit: 'ptr' },
  { key: 'search_mode', field: 'search_mode', omit: 'nil' },
  { key: 'reasoning_split', field: 'reasoning_split', omit: 'nil' },
  { key: 'thinking_token_budget', field: 'thinking_token_budget', omit: 'nil' },
  { key: 'include_reasoning', field: 'include_reasoning', omit: 'nil' },
  { key: 'min_p', field: 'min_p', omit: 'nil' },
  { key: 'repetition_penalty', field: 'repetition_penalty', omit: 'nil' },
  { key: 'structured_outputs', field: 'structured_outputs', omit: 'nil' },
  { key: 'return_token_ids', field: 'return_token_ids', omit: 'nil' },
  { key: 'min_tokens', field: 'min_tokens', omit: 'ptr' },
  { key: 'separate_reasoning', field: 'separate_reasoning', omit: 'nil' },
  { key: 'stream_reasoning', field: 'stream_reasoning', omit: 'nil' },
  { key: 'regex', field: 'regex', omit: 'nil' },
  { key: 'ebnf', field: 'ebnf', omit: 'nil' },
  { key: 'stop_token_ids', field: 'stop_token_ids', omit: 'nil' },
  { key: 'stop_regex', field: 'stop_regex', omit: 'nil' },
  { key: 'no_stop_trim', field: 'no_stop_trim', omit: 'nil' },
  { key: 'ignore_eos', field: 'ignore_eos', omit: 'nil' },
  { key: 'skip_special_tokens', field: 'skip_special_tokens', omit: 'nil' },
  { key: 'continue_final_message', field: 'continue_final_message', omit: 'nil' },
  { key: 'cache_salt', field: 'cache_salt', omit: 'nil' },
  { key: 'reasoning_conversion', field: 'reasoningConversion', omit: 'never' },
];

const OPENAI_RESPONSES_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'value' },
  { key: 'input', field: 'input', omit: 'nil' },
  { key: 'include', field: 'include', omit: 'nil' },
  { key: 'conversation', field: 'conversation', omit: 'nil' },
  { key: 'context_management', field: 'context_management', omit: 'nil' },
  { key: 'instructions', field: 'instructions', omit: 'nil' },
  { key: 'max_output_tokens', field: 'max_output_tokens', omit: 'ptr' },
  { key: 'top_logprobs', field: 'top_logprobs', omit: 'ptr' },
  { key: 'metadata', field: 'metadata', omit: 'nil' },
  { key: 'moderation', field: 'moderation', omit: 'nil' },
  { key: 'parallel_tool_calls', field: 'parallel_tool_calls', omit: 'nil' },
  { key: 'frequency_penalty', field: 'frequency_penalty', omit: 'nil' },
  { key: 'presence_penalty', field: 'presence_penalty', omit: 'nil' },
  { key: 'previous_response_id', field: 'previous_response_id', omit: 'zero' },
  { key: 'reasoning', field: 'reasoning', omit: 'ptr', dto: REASONING_FIELDS },
  { key: 'service_tier', field: 'service_tier', omit: 'zero' },
  { key: 'store', field: 'store', omit: 'nil' },
  { key: 'prompt_cache_key', field: 'prompt_cache_key', omit: 'nil' },
  { key: 'prompt_cache_options', field: 'prompt_cache_options', omit: 'nil' },
  { key: 'prompt_cache_retention', field: 'prompt_cache_retention', omit: 'nil' },
  { key: 'safety_identifier', field: 'safety_identifier', omit: 'nil' },
  { key: 'stream', field: 'stream', omit: 'ptr' },
  { key: 'stream_options', field: 'stream_options', omit: 'ptr', dto: STREAM_OPTIONS_FIELDS },
  { key: 'temperature', field: 'temperature', omit: 'ptr' },
  { key: 'text', field: 'text', omit: 'nil' },
  { key: 'tool_choice', field: 'tool_choice', omit: 'nil' },
  { key: 'tools', field: 'tools', omit: 'nil' },
  { key: 'top_p', field: 'top_p', omit: 'ptr' },
  { key: 'truncation', field: 'truncation', omit: 'nil' },
  { key: 'user', field: 'user', omit: 'nil' },
  { key: 'max_tool_calls', field: 'max_tool_calls', omit: 'ptr' },
  { key: 'prompt', field: 'prompt', omit: 'nil' },
  { key: 'client_metadata', field: 'client_metadata', omit: 'nil' },
  { key: 'enable_thinking', field: 'enable_thinking', omit: 'nil' },
  { key: 'thinking_budget', field: 'thinking_budget', omit: 'nil' },
  { key: 'chat_template_kwargs', field: 'chat_template_kwargs', omit: 'nil' },
  { key: 'top_k', field: 'top_k', omit: 'nil' },
  { key: 'min_p', field: 'min_p', omit: 'nil' },
  { key: 'repetition_penalty', field: 'repetition_penalty', omit: 'nil' },
  { key: 'stop', field: 'stop', omit: 'nil' },
  { key: 'cache_salt', field: 'cache_salt', omit: 'nil' },
  { key: 'preset', field: 'preset', omit: 'nil' },
  { key: 'reasoning_conversion', field: 'reasoningConversion', omit: 'never' },
];

export { MEDIA_CONTENT_FIELDS, MESSAGE_FIELDS };
