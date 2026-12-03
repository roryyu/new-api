/**
 * The Anthropic Messages protocol DTOs.
 *
 * Two shapes drive everything here: `ClaudeRequest.system` and message content
 * are each either a plain string or a list of media blocks, which is why the
 * readers (`isStringSystem`, `getStringContent`, `parseSystem`) exist in pairs
 * rather than as one lenient accessor. `ClaudeRequest.getTokenCountMeta` is the
 * billing-critical one: it flattens system, messages and tools into a single text
 * joined with `\n`, and that exact order is the number a customer is billed.
 *
 * The original implementation keeps unmodelled JSON in `json.RawMessage` bytes so it can be re-emitted
 * verbatim; a parsed document cannot preserve literal spelling or member order,
 * so those fields hold the parsed value here (the divergence class already
 * accepted in `dto/values.ts`). The one place order is load-bearing for money is
 * `tools`, whose schema property order Claude preserves in strict mode, so tools
 * stay exactly as received until a reader needs them decoded.
 */

import { jsonText } from '../kit/json';
import { interface2String } from '../kit/value';
import type { ClaudeError } from '../types/error';
import {
  FileType,
  TokenType,
  newImageFileMeta,
  type FileMeta,
  type TokenCountMeta,
} from '../types/request-meta';
import { newFileSourceFromData, type FileSource } from '../types/file-source';
import { marshalBillingUsage, type BillingUsage } from './billing-usage';
import { marshalDto, registerDtoFields, type DtoField } from './marshal';

/** `dto.ContentTypeText`. */
export const CONTENT_TYPE_TEXT = 'text';

/** `dto.ClaudeMetadata`. */
export interface ClaudeMetadata {
  userId?: string;
}

/** `dto.ClaudeMessageSource`. */
export interface ClaudeMessageSource {
  /** Required (`json:"type"`, no `omitempty`). */
  type: string;
  mediaType?: string;
  /** `any`. */
  data?: unknown;
  url?: string;
}

/** `dto.Tool`. `inputSchema` has no `omitempty`, so an absent member still reaches the provider as null. */
export interface Tool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  strict?: boolean;
}

/** `dto.InputSchema`. */
export interface InputSchema {
  type: string;
  /** `any`. */
  properties?: unknown;
  /** `any`. */
  required?: unknown;
}

/** `dto.ClaudeWebSearchUserLocation`. */
export interface ClaudeWebSearchUserLocation {
  type: string;
  timezone?: string;
  country?: string;
  region?: string;
  city?: string;
}

/** `dto.ClaudeWebSearchTool`. */
export interface ClaudeWebSearchTool {
  type: string;
  name: string;
  maxUses?: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
  allowedCallers?: string[];
  responseInclusion?: string;
  userLocation?: ClaudeWebSearchUserLocation;
}

/** `dto.ClaudeToolChoice`. */
export interface ClaudeToolChoice {
  type: string;
  name?: string;
  disableParallelToolUse?: boolean;
}

/** `dto.OutputConfigForEffort` — effort extraction only. */
export interface OutputConfigForEffort {
  effort?: string;
}

/**
 * `dto.ClaudeMediaMessage` — the one struct covering text, image, document, tool
 * use/result, thinking, signature, server-tool and stream-delta blocks, so most
 * fields belong to only one of those kinds.
 */
export class ClaudeMediaMessage {
  type = '';
  text?: string;
  model = '';
  source?: ClaudeMessageSource;
  usage?: ClaudeUsage;
  stopReason?: string;
  partialJson?: string;
  role = '';
  thinking?: string;
  data = '';
  signature = '';
  delta = '';
  cacheControl?: unknown;

  // Text blocks and citations_delta events.
  citations?: unknown;
  citation?: unknown;

  // Server-tool and tool-result blocks.
  caller?: unknown;
  serverName = '';
  isError?: boolean;
  /** A relaykit compatibility extension; Claude nests provider codes in tool-result content. */
  errorCode = '';

  // Tool-use and tool-result blocks.
  id = '';
  name = '';
  /** `any`. */
  input?: any;
  /** `any`: a string or a list of media blocks. */
  content?: any;
  toolUseId = '';

  setText(s: string): void {
    this.text = s;
  }

  getText(): string {
    return this.text ?? '';
  }

  isStringContent(): boolean {
    return typeof this.content === 'string';
  }

  getStringContent(): string {
    if (typeof this.content === 'string') return this.content;
    if (!Array.isArray(this.content)) return '';
    let result = '';
    for (const item of this.content) {
      if (!isObjectRecord(item)) continue;
      if (item.type !== CONTENT_TYPE_TEXT) continue;
      if (typeof item.text === 'string') result += item.text;
    }
    return result;
  }

  setContent(content: unknown): void {
    this.content = content;
  }

  /** `ParseMediaContent`: the content list as media blocks; anything else yields none. */
  parseMediaContent(): ClaudeMediaMessage[] {
    return decodeMediaContent(this.content);
  }

  toFileSource(): FileSource | undefined {
    if (this.source === undefined || this.source === null) return undefined;
    let data = this.source.url ?? '';
    if (data === '') data = interface2String(this.source.data);
    if (data === '') return undefined;
    return newFileSourceFromData(data, this.source.mediaType ?? '');
  }

  /**
   * The block as the original implementation's encoder would write it: only the members carrying a value.
   * `getTokenCountMeta` bills the JSON text of a tool_result part whose type it
   * does not recognise, and a parsed block carries nothing beyond what arrived.
   */
  toWireObject(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    if (this.type !== '') result.type = this.type;
    if (this.text !== undefined) result.text = this.text;
    if (this.model !== '') result.model = this.model;
    if (this.source !== undefined) result.source = this.source;
    if (this.usage !== undefined) result.usage = this.usage.toWireObject();
    if (this.stopReason !== undefined) result.stop_reason = this.stopReason;
    if (this.partialJson !== undefined) result.partial_json = this.partialJson;
    if (this.role !== '') result.role = this.role;
    if (this.thinking !== undefined) result.thinking = this.thinking;
    if (this.data !== '') result.data = this.data;
    if (this.signature !== '') result.signature = this.signature;
    if (this.delta !== '') result.delta = this.delta;
    if (this.cacheControl !== undefined) result.cache_control = this.cacheControl;
    if (this.citations !== undefined) result.citations = this.citations;
    if (this.citation !== undefined) result.citation = this.citation;
    if (this.caller !== undefined) result.caller = this.caller;
    if (this.serverName !== '') result.server_name = this.serverName;
    if (this.isError !== undefined) result.is_error = this.isError;
    if (this.errorCode !== '') result.error_code = this.errorCode;
    if (this.id !== '') result.id = this.id;
    if (this.name !== '') result.name = this.name;
    if (this.input !== undefined) result.input = this.input;
    if (this.content !== undefined) result.content = this.content;
    if (this.toolUseId !== '') result.tool_use_id = this.toolUseId;
    return result;
  }
}

/**
 * `dto.ClaudeMessage` — one turn. `outputConfig` carries per-message effort (beta):
 * an effort-only system message has empty content and the level lives there.
 */
export class ClaudeMessage {
  role = '';
  /** `any`: a string or a list of media blocks. */
  content?: any;
  outputConfig?: unknown;

  isStringContent(): boolean {
    return typeof this.content === 'string';
  }

  getStringContent(): string {
    if (typeof this.content === 'string') return this.content;
    if (!Array.isArray(this.content)) return '';
    let result = '';
    for (const item of this.content) {
      if (!isObjectRecord(item)) continue;
      if (item.type !== CONTENT_TYPE_TEXT) continue;
      if (typeof item.text === 'string') result += item.text;
    }
    return result;
  }

  setStringContent(content: string): void {
    this.content = content;
  }

  setContent(content: unknown): void {
    this.content = content;
  }

  parseContent(): ClaudeMediaMessage[] {
    return decodeMediaContent(this.content);
  }
}

/** `dto.Thinking`. */
export class Thinking {
  type = '';
  budgetTokens?: number;
  display = '';
  blockBinding?: unknown;
  /**
   * `Extra` is `json:"-"`: in-memory state holding the fields this struct
   * does not model, so a native Claude request forwards them instead of silently
   * dropping them.
   */
  extra?: Record<string, unknown>;

  getBudgetTokens(): number {
    return this.budgetTokens ?? 0;
  }
}

/** `dto.ClaudeCacheCreationUsage`. */
export interface ClaudeCacheCreationUsage {
  ephemeral5mInputTokens?: number;
  ephemeral1hInputTokens?: number;
}

/** `dto.ClaudeServerToolUse`. */
export interface ClaudeServerToolUse {
  webSearchRequests?: number;
  webFetchRequests?: number;
  codeExecutionRequests?: number;
  toolSearchRequests?: number;
}

const CLAUDE_CACHE_CREATION_USAGE_FIELDS: readonly DtoField[] = [
  { key: 'ephemeral_5m_input_tokens', field: 'ephemeral5mInputTokens', omit: 'zero' },
  { key: 'ephemeral_1h_input_tokens', field: 'ephemeral1hInputTokens', omit: 'zero' },
];

const CLAUDE_SERVER_TOOL_USE_FIELDS: readonly DtoField[] = [
  { key: 'web_search_requests', field: 'webSearchRequests', omit: 'zero' },
  { key: 'web_fetch_requests', field: 'webFetchRequests', omit: 'zero' },
  { key: 'code_execution_requests', field: 'codeExecutionRequests', omit: 'zero' },
  { key: 'tool_search_requests', field: 'toolSearchRequests', omit: 'zero' },
];

/**
 * `dto.ClaudeUsage`'s tags. The four token counts carry no `omitempty`, so a
 * zero count is still sent — dropping it would tell Claude the turn cost nothing
 * rather than leaving the field for the provider to fill in.
 */
const CLAUDE_USAGE_FIELDS: readonly DtoField[] = [
  { key: 'input_tokens', field: 'inputTokens', omit: 'value' },
  { key: 'cache_creation_input_tokens', field: 'cacheCreationInputTokens', omit: 'value' },
  { key: 'cache_read_input_tokens', field: 'cacheReadInputTokens', omit: 'value' },
  { key: 'output_tokens', field: 'outputTokens', omit: 'value' },
  { key: 'cache_creation', field: 'cacheCreation', omit: 'ptr', dto: CLAUDE_CACHE_CREATION_USAGE_FIELDS },
  { key: 'claude_cache_creation_5_m_tokens', field: 'claudeCacheCreation5mTokens', omit: 'value' },
  { key: 'claude_cache_creation_1_h_tokens', field: 'claudeCacheCreation1hTokens', omit: 'value' },
  { key: 'server_tool_use', field: 'serverToolUse', omit: 'ptr', dto: CLAUDE_SERVER_TOOL_USE_FIELDS },
  { key: 'billing_usage', field: 'billingUsage', omit: 'ptr' },
];

/** `dto.ClaudeUsage`. */
export class ClaudeUsage {
  inputTokens = 0;
  cacheCreationInputTokens = 0;
  cacheReadInputTokens = 0;
  outputTokens = 0;
  cacheCreation?: ClaudeCacheCreationUsage;
  /** Claude cache creation split by TTL. */
  claudeCacheCreation5mTokens = 0;
  claudeCacheCreation1hTokens = 0;
  serverToolUse?: ClaudeServerToolUse;
  billingUsage?: BillingUsage;

  getCacheCreation5mTokens(): number {
    return this.cacheCreation?.ephemeral5mInputTokens ?? 0;
  }

  getCacheCreation1hTokens(): number {
    return this.cacheCreation?.ephemeral1hInputTokens ?? 0;
  }

  /** The flat field wins whenever it carries a value; otherwise sum the TTL sub-object. */
  getCacheCreationTotalTokens(): number {
    if (this.cacheCreationInputTokens > 0) return this.cacheCreationInputTokens;
    return this.getCacheCreation5mTokens() + this.getCacheCreation1hTokens();
  }

  /**
   * The usage as the original implementation's encoder writes it: every non-omitempty count is present,
   * so a zero token total still reaches the provider as `"input_tokens": 0`.
   * The nested sidecar serialises through its own registered table.
   */
  toWireObject(): Record<string, unknown> {
    const result = marshalDto(CLAUDE_USAGE_FIELDS, this as unknown as Record<string, unknown>);
    if (this.billingUsage !== undefined && this.billingUsage !== null) {
      result.billing_usage = marshalBillingUsage(this.billingUsage);
    }
    return result;
  }
}

/** `dto.ClaudeResponse` — a non-stream message and every stream event share this shape. */
export class ClaudeResponse {
  id = '';
  type = '';
  role = '';
  content?: ClaudeMediaMessage[];
  completion = '';
  stopReason = '';
  model = '';
  /** `any`: a Claude error body, a map, or a bare string. */
  error?: any;
  usage?: ClaudeUsage;
  index?: number;
  contentBlock?: ClaudeMediaMessage;
  delta?: ClaudeMediaMessage;
  message?: ClaudeMediaMessage;

  setIndex(i: number): void {
    this.index = i;
  }

  getIndex(): number {
    return this.index ?? 0;
  }

  /** `GetClaudeError`: pull a ClaudeError out of whatever the `error` member held. */
  getClaudeError(): ClaudeError | undefined {
    const error = this.error;
    if (error === undefined || error === null) return undefined;
    if (error instanceof ClaudeErrorBody) return error.toClaudeError();
    if (typeof error === 'string') return { type: 'upstream_error', message: error };
    if (isObjectRecord(error)) {
      const result: ClaudeError = {};
      if (typeof error.type === 'string') result.type = error.type;
      if (typeof error.message === 'string') result.message = error.message;
      return result;
    }
    // Unknown kind: the original implementation formats it with `%v`, which is its text for a scalar.
    return { type: 'unknown_upstream_error', message: `unknown_error: ${interface2String(error)}` };
  }
}

/**
 * A `types.ClaudeError` standing on its own, as opposed to the plain object
 * `getClaudeError` returns. Declared here because the shared error module exposes
 * `ClaudeError` as an interface, which `instanceof` cannot test.
 */
export class ClaudeErrorBody {
  constructor(
    readonly type = '',
    readonly message = '',
  ) {}

  toClaudeError(): ClaudeError {
    return { type: this.type, message: this.message };
  }
}

/**
 * `dto.ClaudeErrorWithStatusCode`. The original implementation has no constructor for it, so nothing here
 * decodes one; `localError` is untagged and never serialises.
 */
export class ClaudeErrorWithStatusCode {
  error: ClaudeError = {};
  statusCode = 0;
  /** Marks an error produced by this gateway rather than an upstream one. */
  localError = false;
}

/**
 * `dto.ClaudeRequest`. `system`, `tools` and `toolChoice` are `any`, and
 * `tools` deliberately keeps whatever it was given: client tools stay raw so
 * Claude's strict-mode schema property order survives, while decoded values stay
 * decoded. `prompt` is completion-style only.
 */
export class ClaudeRequest {
  model = '';
  prompt = '';
  /** `any`: a string or a list of media blocks. */
  system?: any;
  messages: ClaudeMessage[] = [];
  cacheControl?: unknown;
  /** Data-residency region; filtered by default, enabled by channel setting allow_inference_geo. */
  inferenceGeo = '';
  maxTokens?: number;
  maxTokensToSample?: number;
  stopSequences?: string[];
  temperature?: number;
  topP?: number;
  topK?: number;
  stream?: boolean;
  /** `any`: raw client JSON or a decoded/constructed list. */
  tools?: any;
  safeguards?: unknown;
  contextManagement?: unknown;
  outputConfig?: unknown;
  outputFormat?: unknown;
  container?: unknown;
  /** `any`. */
  toolChoice?: any;
  thinking?: Thinking;
  mcpServers?: unknown;
  metadata?: unknown;
  /** vLLM Messages extension; forwarded verbatim when present. */
  chatTemplateKwargs?: unknown;
  /** Inference speed mode; filtered by default, enabled by allow_speed. */
  speed?: unknown;
  /** Upstream service level that may affect billing; filtered by default, enabled by allow_service_tier. */
  serviceTier = '';

  isStringSystem(): boolean {
    return typeof this.system === 'string';
  }

  getStringSystem(): string {
    return typeof this.system === 'string' ? this.system : '';
  }

  setStringSystem(system: string): void {
    this.system = system;
  }

  parseSystem(): ClaudeMediaMessage[] {
    return decodeMediaContent(this.system);
  }

  /** The original implementation takes the request pointer only and never reads `ctx`, so the flag alone decides. */
  isStream(): boolean {
    return this.stream === true;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }

  addTool(tool: unknown): void {
    if (this.tools === undefined || this.tools === null) {
      this.tools = [tool];
      return;
    }
    if (Array.isArray(this.tools)) {
      this.tools = [...this.tools, tool];
      return;
    }
    // Not a list (also matches a raw JSON array here, which a parsed body cannot be).
    this.tools = [tool];
  }

  /** `GetTools`: a decoded view of the tool list; raw client items come back as parsed maps. */
  getTools(): unknown[] | undefined {
    if (!Array.isArray(this.tools)) return undefined;
    return this.tools;
  }

  getEfforts(): string {
    if (!isObjectRecord(this.outputConfig)) return '';
    // The original implementation unmarshals into a struct whose Effort is a string, so a non-string
    // member fails the whole decode and the answer is "".
    const effort = this.outputConfig.effort;
    return typeof effort === 'string' ? effort : '';
  }

  getTokenCountMeta(): TokenCountMeta {
    const texts: string[] = [];
    const fileMeta: FileMeta[] = [];
    let messagesCount = 0;
    let toolsCount = 0;

    if (this.system !== undefined && this.system !== null) {
      if (this.isStringSystem()) {
        const sys = this.getStringSystem();
        if (sys !== '') texts.push(sys);
      } else {
        for (const media of this.parseSystem()) {
          if (media.type === 'text') {
            texts.push(media.getText());
            continue;
          }
          if (media.type !== 'image') continue;
          const source = media.toFileSource();
          if (source !== undefined) fileMeta.push(newImageFileMeta(source, ''));
        }
      }
    }

    for (const message of this.messages) {
      messagesCount++;
      texts.push(message.role);
      if (message.isStringContent()) {
        const content = message.getStringContent();
        if (content !== '') texts.push(content);
        continue;
      }
      for (const media of message.parseContent()) {
        switch (media.type) {
          case 'text':
            texts.push(media.getText());
            break;
          case 'image': {
            const source = media.toFileSource();
            if (source !== undefined) fileMeta.push(newImageFileMeta(source, ''));
            break;
          }
          case 'tool_use':
            if (media.name !== '') texts.push(media.name);
            if (media.input !== undefined && media.input !== null) texts.push(jsonText(media.input));
            break;
          case 'tool_result': {
            // Count tool output as the text the model reads; JSON-encoding it
            // would escape newlines and quotes and count image base64 as text.
            if (media.isStringContent()) {
              texts.push(media.getStringContent());
              break;
            }
            for (const part of media.parseMediaContent()) {
              const source = part.toFileSource();
              if (source !== undefined) {
                fileMeta.push({
                  fileType: part.type === 'image' ? FileType.Image : FileType.File,
                  source,
                });
                continue;
              }
              if (part.type === 'text') {
                texts.push(part.getText());
                continue;
              }
              texts.push(jsonText(part.toWireObject()));
            }
            break;
          }
        }
      }
    }

    if (this.tools !== undefined && this.tools !== null) {
      const [normalTools, webSearchTools] = processTools(this.getTools());
      for (const tool of normalTools) {
        toolsCount++;
        if (tool.name !== '') texts.push(tool.name);
        if (tool.description !== undefined && tool.description !== '') texts.push(tool.description);
        if (tool.inputSchema !== undefined && tool.inputSchema !== null) {
          texts.push(jsonText(tool.inputSchema));
        }
      }
      for (const tool of webSearchTools) {
        toolsCount++;
        if (tool.name !== '') texts.push(tool.name);
        if (tool.userLocation !== undefined && tool.userLocation !== null) {
          texts.push(jsonText(tool.userLocation));
        }
      }
    }

    return {
      tokenType: TokenType.Tokenizer,
      maxTokens: this.maxTokens ?? 0,
      messagesCount,
      toolsCount,
      combineText: texts.join('\n'),
      files: fileMeta,
    };
  }
}

/** `dto.ProcessTools`: split a mixed tool list into normal and web-search tools. */
export function processTools(tools: unknown[] | undefined): [Tool[], ClaudeWebSearchTool[]] {
  const normalTools: Tool[] = [];
  const webSearchTools: ClaudeWebSearchTool[] = [];
  for (const tool of tools ?? []) {
    if (!isObjectRecord(tool)) continue;
    // Tools decoded from client JSON arrive as maps.
    if (readOptionalString(tool, 'type')?.startsWith('web_search')) {
      webSearchTools.push(decodeWebSearchTool(tool));
      continue;
    }
    normalTools.push(decodeTool(tool));
  }
  return [normalTools, webSearchTools];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * These readers mirror what `encoding/json` stores in a plain the original implementation field: a value of
 * another kind is a type error the decoder records without touching the field, so
 * the field keeps the zero value the struct already has. The lenient
 * `dto.StringValue`/`IntValue`/`BoolValue` converters apply only to the
 * fields actually typed that way — and
 * and no Anthropic field is. A number literal that is
 * not written as an integer (`12.0`, `1e3`) is a divergence shared with the other
 * request ports: `JSON.parse` has already lost the literal text the original implementation would reject.
 */
function readOptionalString(value: Record<string, unknown>, key: string): string | undefined {
  const member = value[key];
  return typeof member === 'string' ? member : undefined;
}

function readOptionalBool(value: Record<string, unknown>, key: string): boolean | undefined {
  const member = value[key];
  return typeof member === 'boolean' ? member : undefined;
}

/** `int`/`*int`: an integral literal inside int64, and nothing else. */
function readOptionalInt(value: Record<string, unknown>, key: string): number | undefined {
  const member = value[key];
  if (typeof member !== 'number' || !Number.isInteger(member)) return undefined;
  return Math.abs(member) > INT64_MAX ? undefined : member;
}

const INT64_MAX = 9223372036854775807;

function readOptionalNumber(value: Record<string, unknown>, key: string): number | undefined {
  const member = value[key];
  return typeof member === 'number' && Number.isFinite(member) ? member : undefined;
}

/** `*uint`: the original implementation rejects a negative number for an unsigned target, leaving the field nil. */
function readOptionalUint(value: Record<string, unknown>, key: string): number | undefined {
  const parsed = readOptionalInt(value, key);
  if (parsed === undefined || parsed < 0) return undefined;
  return parsed;
}

function readRequiredString(value: Record<string, unknown>, key: string): string {
  return readOptionalString(value, key) ?? '';
}

/** `[]string`: an element of another kind is a type error, so that element stays "". */
function readOptionalStringList(value: Record<string, unknown>, key: string): string[] | undefined {
  const member = value[key];
  if (!Array.isArray(member)) return undefined;
  return member.map((item) => (typeof item === 'string' ? item : ''));
}

/**
 * `kitutil.Any2Type[[]ClaudeMediaMessage]`: a list becomes media blocks item by
 * item, and anything else becomes no blocks at all.
 */
function decodeMediaContent(value: unknown): ClaudeMediaMessage[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => decodeClaudeMediaMessage(item));
}

export function decodeClaudeMessage(value: unknown): ClaudeMessage {
  const message = new ClaudeMessage();
  if (!isObjectRecord(value)) return message;
  message.role = readRequiredString(value, 'role');
  // `Content` is `any`: keep the string or the block list exactly as received.
  if (value.content !== undefined && value.content !== null) message.content = value.content;
  if (value.output_config !== undefined) message.outputConfig = value.output_config;
  return message;
}

export function decodeClaudeMediaMessage(value: unknown): ClaudeMediaMessage {
  const media = new ClaudeMediaMessage();
  if (!isObjectRecord(value)) return media;
  media.type = readRequiredString(value, 'type');
  media.text = readOptionalString(value, 'text');
  media.model = readRequiredString(value, 'model');
  if (isObjectRecord(value.source)) media.source = decodeClaudeMessageSource(value.source);
  if (isObjectRecord(value.usage)) media.usage = decodeClaudeUsage(value.usage);
  media.stopReason = readOptionalString(value, 'stop_reason');
  media.partialJson = readOptionalString(value, 'partial_json');
  media.role = readRequiredString(value, 'role');
  media.thinking = readOptionalString(value, 'thinking');
  media.data = readRequiredString(value, 'data');
  media.signature = readRequiredString(value, 'signature');
  media.delta = readRequiredString(value, 'delta');
  media.cacheControl = value.cache_control;
  media.citations = value.citations;
  media.citation = value.citation;
  media.caller = value.caller;
  media.serverName = readRequiredString(value, 'server_name');
  media.isError = readOptionalBool(value, 'is_error');
  media.errorCode = readRequiredString(value, 'error_code');
  media.id = readRequiredString(value, 'id');
  media.name = readRequiredString(value, 'name');
  media.input = value.input;
  media.content = value.content;
  media.toolUseId = readRequiredString(value, 'tool_use_id');
  return media;
}

function decodeClaudeMessageSource(value: Record<string, unknown>): ClaudeMessageSource {
  const source: ClaudeMessageSource = { type: readRequiredString(value, 'type') };
  const mediaType = readOptionalString(value, 'media_type');
  if (mediaType !== undefined) source.mediaType = mediaType;
  if (value.data !== undefined && value.data !== null) source.data = value.data;
  const url = readOptionalString(value, 'url');
  if (url !== undefined) source.url = url;
  return source;
}

export function decodeClaudeUsage(value: Record<string, unknown>): ClaudeUsage {
  const usage = new ClaudeUsage();
  usage.inputTokens = readOptionalInt(value, 'input_tokens') ?? 0;
  usage.cacheCreationInputTokens = readOptionalInt(value, 'cache_creation_input_tokens') ?? 0;
  usage.cacheReadInputTokens = readOptionalInt(value, 'cache_read_input_tokens') ?? 0;
  usage.outputTokens = readOptionalInt(value, 'output_tokens') ?? 0;
  if (isObjectRecord(value.cache_creation)) {
    usage.cacheCreation = {
      ephemeral5mInputTokens: readOptionalInt(value.cache_creation, 'ephemeral_5m_input_tokens') ?? 0,
      ephemeral1hInputTokens: readOptionalInt(value.cache_creation, 'ephemeral_1h_input_tokens') ?? 0,
    };
  }
  usage.claudeCacheCreation5mTokens = readOptionalInt(value, 'claude_cache_creation_5_m_tokens') ?? 0;
  usage.claudeCacheCreation1hTokens = readOptionalInt(value, 'claude_cache_creation_1_h_tokens') ?? 0;
  if (isObjectRecord(value.server_tool_use)) {
    usage.serverToolUse = {
      webSearchRequests: readOptionalInt(value.server_tool_use, 'web_search_requests') ?? 0,
      webFetchRequests: readOptionalInt(value.server_tool_use, 'web_fetch_requests') ?? 0,
      codeExecutionRequests: readOptionalInt(value.server_tool_use, 'code_execution_requests') ?? 0,
      toolSearchRequests: readOptionalInt(value.server_tool_use, 'tool_search_requests') ?? 0,
    };
  }
  if (isObjectRecord(value.billing_usage)) usage.billingUsage = decodeBillingUsage(value.billing_usage);
  return usage;
}

function decodeBillingUsage(value: Record<string, unknown>): BillingUsage {
  const billing: BillingUsage = {};
  const source = readOptionalString(value, 'source');
  if (source !== undefined) billing.source = source;
  const semantic = readOptionalString(value, 'semantic');
  if (semantic !== undefined) billing.semantic = semantic;
  const estimated = readOptionalBool(value, 'estimated');
  if (estimated !== undefined) billing.estimated = estimated;
  if (isObjectRecord(value.claude_usage)) billing.claudeUsage = decodeClaudeUsage(value.claude_usage);
  return billing;
}

export function decodeThinking(value: unknown): Thinking {
  const thinking = new Thinking();
  if (!isObjectRecord(value)) return thinking;
  thinking.type = readRequiredString(value, 'type');
  thinking.budgetTokens = readOptionalInt(value, 'budget_tokens');
  thinking.display = readRequiredString(value, 'display');
  thinking.blockBinding = value.block_binding;
  const known = ['type', 'budget_tokens', 'display', 'block_binding'];
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) extra[key] = value[key];
  }
  if (Object.keys(extra).length > 0) thinking.extra = extra;
  return thinking;
}

function decodeTool(value: Record<string, unknown>): Tool {
  const tool: Tool = { name: readRequiredString(value, 'name') };
  const description = readOptionalString(value, 'description');
  if (description !== undefined) tool.description = description;
  if (value.input_schema !== undefined) tool.inputSchema = value.input_schema;
  const strict = readOptionalBool(value, 'strict');
  if (strict !== undefined) tool.strict = strict;
  return tool;
}

function decodeWebSearchUserLocation(value: Record<string, unknown>): ClaudeWebSearchUserLocation {
  const location: ClaudeWebSearchUserLocation = { type: readRequiredString(value, 'type') };
  const timezone = readOptionalString(value, 'timezone');
  if (timezone !== undefined) location.timezone = timezone;
  const country = readOptionalString(value, 'country');
  if (country !== undefined) location.country = country;
  const region = readOptionalString(value, 'region');
  if (region !== undefined) location.region = region;
  const city = readOptionalString(value, 'city');
  if (city !== undefined) location.city = city;
  return location;
}

function decodeWebSearchTool(value: Record<string, unknown>): ClaudeWebSearchTool {
  const tool: ClaudeWebSearchTool = {
    type: readRequiredString(value, 'type'),
    name: readRequiredString(value, 'name'),
  };
  const maxUses = readOptionalInt(value, 'max_uses');
  if (maxUses !== undefined) tool.maxUses = maxUses;
  const allowedDomains = readOptionalStringList(value, 'allowed_domains');
  if (allowedDomains !== undefined) tool.allowedDomains = allowedDomains;
  const blockedDomains = readOptionalStringList(value, 'blocked_domains');
  if (blockedDomains !== undefined) tool.blockedDomains = blockedDomains;
  const allowedCallers = readOptionalStringList(value, 'allowed_callers');
  if (allowedCallers !== undefined) tool.allowedCallers = allowedCallers;
  const responseInclusion = readOptionalString(value, 'response_inclusion');
  if (responseInclusion !== undefined) tool.responseInclusion = responseInclusion;
  if (isObjectRecord(value.user_location)) {
    tool.userLocation = decodeWebSearchUserLocation(value.user_location);
  }
  return tool;
}

export function decodeClaudeResponse(value: unknown): ClaudeResponse {
  const response = new ClaudeResponse();
  if (!isObjectRecord(value)) return response;
  response.id = readRequiredString(value, 'id');
  response.type = readRequiredString(value, 'type');
  response.role = readRequiredString(value, 'role');
  if (Array.isArray(value.content)) {
    response.content = value.content.map((item) => decodeClaudeMediaMessage(item));
  }
  response.completion = readRequiredString(value, 'completion');
  response.stopReason = readRequiredString(value, 'stop_reason');
  response.model = readRequiredString(value, 'model');
  if (value.error !== undefined && value.error !== null) response.error = value.error;
  if (isObjectRecord(value.usage)) response.usage = decodeClaudeUsage(value.usage);
  response.index = readOptionalInt(value, 'index');
  if (isObjectRecord(value.content_block)) {
    response.contentBlock = decodeClaudeMediaMessage(value.content_block);
  }
  if (isObjectRecord(value.delta)) response.delta = decodeClaudeMediaMessage(value.delta);
  if (isObjectRecord(value.message)) response.message = decodeClaudeMediaMessage(value.message);
  return response;
}

/**
 * `ClaudeRequest.UnmarshalJSON` (lines 267-281): every field is decoded
 * normally except `tools`, which is kept exactly as received unless it is null,
 * so a strict-mode schema reaches Claude with its original property order.
 */
export function decodeClaudeRequest(value: unknown): ClaudeRequest {
  const request = new ClaudeRequest();
  if (!isObjectRecord(value)) return request;
  request.model = readRequiredString(value, 'model');
  request.prompt = readRequiredString(value, 'prompt');
  // `System` is `any`: keep the string or the block list exactly as received.
  if (value.system !== undefined && value.system !== null) request.system = value.system;
  if (Array.isArray(value.messages)) {
    request.messages = value.messages.map((item) => decodeClaudeMessage(item));
  }
  request.cacheControl = value.cache_control;
  request.inferenceGeo = readRequiredString(value, 'inference_geo');
  request.maxTokens = readOptionalUint(value, 'max_tokens');
  request.maxTokensToSample = readOptionalUint(value, 'max_tokens_to_sample');
  request.stopSequences = readOptionalStringList(value, 'stop_sequences');
  request.temperature = readOptionalNumber(value, 'temperature');
  request.topP = readOptionalNumber(value, 'top_p');
  request.topK = readOptionalInt(value, 'top_k');
  request.stream = readOptionalBool(value, 'stream');
  if (value.tools !== undefined && value.tools !== null) request.tools = value.tools;
  request.safeguards = value.safeguards;
  request.contextManagement = value.context_management;
  request.outputConfig = value.output_config;
  request.outputFormat = value.output_format;
  request.container = value.container;
  request.toolChoice = value.tool_choice;
  if (value.thinking !== undefined && value.thinking !== null) request.thinking = decodeThinking(value.thinking);
  request.mcpServers = value.mcp_servers;
  request.metadata = value.metadata;
  request.chatTemplateKwargs = value.chat_template_kwargs;
  request.speed = value.speed;
  request.serviceTier = readRequiredString(value, 'service_tier');
  return request;
}
