/**
 * The gateway's internal error type.
 *
 * Every relay failure travels as a `NewApiError`: it carries the `error`
 * text, the wire shape the client sees (`RelayError`, an OpenAI- or
 * Claude-format body), the status, whether the retry loop may skip the channel,
 * whether the error log is recorded, and the machine-readable code. The text a
 * client receives is produced by `toOpenAIError`/`toClaudeError`, both of which
 * run `MaskSensitiveInfo` over the message so an upstream address or credential
 * cannot leave the process. `ErrorCodeCountTokenFailed` is the one code exempted
 * from masking, because its message is generated locally.
 *
 * The original implementation distinguishes a nil `*NewAPIError` from a value, and every accessor
 * answers the zero value for nil. Here the same holds through optional
 * parameters (`err?: NewApiError | null`) so callers that may legitimately have
 * no error keep the original implementation's answers.
 */

import { formatGoValue } from '../kit/go-format';
import { maskSensitiveInfo } from '../kit/mask';
import { jsonText } from '../kit/json';
import { kitDebug } from '../kit/log';

/** `types.OpenAIError` — the OpenAI-format error body a client receives. */
export interface OpenAiError {
  message: string;
  type: string;
  param: string;
  /** `any`: a string for most providers, a number or object for others. */
  code: unknown;
  /**
   * `json.RawMessage`. Kept as the parsed value here; marshalling it
   * again is equivalent because the original implementation compacts a raw message when encoding.
   */
  metadata?: unknown;
}

/** `types.ClaudeError` — the Anthropic-format error body, both fields optional. */
export interface ClaudeError {
  type?: string;
  message?: string;
}

/** `types.ErrorType`. */
export const ErrorType = {
  NewApiError: 'new_api_error',
  OpenAiError: 'openai_error',
  ClaudeError: 'claude_error',
  MidjourneyError: 'midjourney_error',
  GeminiError: 'gemini_error',
  RerankError: 'rerank_error',
  UpstreamError: 'upstream_error',
} as const;

export type ErrorType = (typeof ErrorType)[keyof typeof ErrorType];

/** `types.ErrorCode` — the machine-readable code, verbatim values. */
export const ErrorCode = {
  InvalidRequest: 'invalid_request',
  SensitiveWordsDetected: 'sensitive_words_detected',
  RequestRejected: 'request_rejected',
  RequestPluginFailed: 'request_plugin_failed',
  ResponseRejected: 'response_rejected',
  ViolationFeeGrokCsam: 'violation_fee.grok.csam',

  // new api error
  CountTokenFailed: 'count_token_failed',
  ModelPriceError: 'model_price_error',
  InvalidApiType: 'invalid_api_type',
  JsonMarshalFailed: 'json_marshal_failed',
  DoRequestFailed: 'do_request_failed',
  GetChannelFailed: 'get_channel_failed',
  GenRelayInfoFailed: 'gen_relay_info_failed',

  // channel error
  ChannelNoAvailableKey: 'channel:no_available_key',
  ChannelParamOverrideInvalid: 'channel:param_override_invalid',
  ChannelHeaderOverrideInvalid: 'channel:header_override_invalid',
  ChannelModelMappedError: 'channel:model_mapped_error',
  ChannelAwsClientError: 'channel:aws_client_error',
  ChannelInvalidKey: 'channel:invalid_key',
  ChannelResponseTimeExceeded: 'channel:response_time_exceeded',

  // client request error
  ReadRequestBodyFailed: 'read_request_body_failed',
  ConvertRequestFailed: 'convert_request_failed',
  AccessDenied: 'access_denied',

  // request error
  BadRequestBody: 'bad_request_body',

  // response error
  ReadResponseBodyFailed: 'read_response_body_failed',
  BadResponseStatusCode: 'bad_response_status_code',
  BadResponse: 'bad_response',
  BadResponseBody: 'bad_response_body',
  EmptyResponse: 'empty_response',
  AwsInvokeError: 'aws_invoke_error',
  ModelNotFound: 'model_not_found',
  PromptBlocked: 'prompt_blocked',

  // sql error
  QueryDataError: 'query_data_error',
  UpdateDataError: 'update_data_error',

  // quota error
  InsufficientUserQuota: 'insufficient_user_quota',
  PreConsumeTokenQuotaFailed: 'pre_consume_token_quota_failed',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Options accepted by the constructors, the `NewAPIErrorOptions`. */
export type NewApiErrorOption = (error: NewApiError) => void;

/**
 * `types.NewAPIError`. `skipRetry` and `recordErrorLog` are unexported and
 * reachable only through the option functions, which is how the retry loop and
 * the error logger read them here as well.
 */
export class NewApiError extends Error {
  /** `RelayError`: the wire body, OpenAI- or Claude-format. */
  relayError?: OpenAiError | ClaudeError;
  errorType: ErrorType;
  errorCode: ErrorCode | '';
  statusCode: number;
  metadata?: unknown;

  skipRetryFlag = false;
  recordErrorLog?: boolean;

  constructor(message: string, errorCode: ErrorCode | '' = '') {
    super(message);
    this.name = 'NewApiError';
    this.errorCode = errorCode;
    this.errorType = ErrorType.NewApiError;
    this.statusCode = 500;
  }

  /** `ErrorWithStatusCode`: the text the original implementation writes into a wrapped error chain. */
  errorWithStatusCode(): string {
    return withStatusCode(this.message, this.statusCode);
  }

  /** `MaskSensitiveError`: the message with upstream addresses removed. */
  maskSensitiveError(...upstreamUrls: string[]): string {
    if (this.errorCode === ErrorCode.CountTokenFailed) return this.message;
    return maskSensitiveInfo(this.message, ...upstreamUrls);
  }

  /** `MaskSensitiveErrorWithStatusCode`. */
  maskSensitiveErrorWithStatusCode(...upstreamUrls: string[]): string {
    return withStatusCode(this.maskSensitiveError(...upstreamUrls), this.statusCode);
  }

  /** `SetMessage`: replace the underlying error text. */
  setMessage(message: string): void {
    this.message = message;
  }

  /** `ToOpenAIError`: the body sent to an OpenAI-format client. */
  toOpenAiError(...upstreamUrls: string[]): OpenAiError {
    let result: OpenAiError;
    if (this.errorType === ErrorType.OpenAiError) {
      const relay = this.relayError as OpenAiError | undefined;
      result =
        relay !== undefined && isPlainObjectLike(relay)
          ? { ...relay }
          : { message: '', type: '', param: '', code: '' };
    } else if (this.errorType === ErrorType.ClaudeError) {
      const relay = this.relayError as ClaudeError | undefined;
      result =
        relay !== undefined && isPlainObjectLike(relay)
          ? { message: this.message, type: relay.type ?? '', param: '', code: this.errorCode }
          : { message: '', type: '', param: '', code: '' };
    } else {
      result = { message: this.message, type: this.errorType, param: '', code: this.errorCode };
    }
    if (this.errorCode !== ErrorCode.CountTokenFailed) {
      result.message = maskSensitiveInfo(result.message, ...upstreamUrls);
    }
    if (result.message === '') result.message = this.errorType;
    return result;
  }

  /** `ToClaudeError`: the body sent to an Anthropic-format client. */
  toClaudeError(...upstreamUrls: string[]): ClaudeError {
    let result: ClaudeError;
    if (this.errorType === ErrorType.OpenAiError) {
      const relay = this.relayError as OpenAiError | undefined;
      result =
        relay !== undefined && isPlainObjectLike(relay)
          ? { message: this.message, type: formatGoValue(relay.code) }
          : {};
    } else if (this.errorType === ErrorType.ClaudeError) {
      const relay = this.relayError as ClaudeError | undefined;
      result = relay !== undefined && isPlainObjectLike(relay) ? { ...relay } : {};
    } else {
      result = { message: this.message, type: this.errorType };
    }
    if (this.errorCode !== ErrorCode.CountTokenFailed) {
      result.message = maskSensitiveInfo(result.message ?? '', ...upstreamUrls);
    }
    if (!result.message) result.message = this.errorType;
    return result;
  }
}

/** `fmt.Sprintf("status_code=%d, %s")`, with the empty-message branch. */
function withStatusCode(message: string, statusCode: number): string {
  if (statusCode === 0) return message;
  if (message === '') return `status_code=${statusCode}`;
  return `status_code=${statusCode}, ${message}`;
}

/**
 * The original implementation's type assertion `RelayError.(OpenAIError)` succeeds only for a value of
 * that exact type, so an error carrying the other shape contributes nothing.
 */
function isPlainObjectLike(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `errors.As(err, &newErr)`: the same unwrap walk over `cause`. */
function unwrapNewApiError(error: unknown): NewApiError | null {
  let current: unknown = error;
  while (current instanceof NewApiError) return current;
  if (current instanceof Error && current.cause !== undefined) {
    current = current.cause;
    if (current instanceof NewApiError) return current;
  }
  return null;
}

/** The text of any error, matching `err.Error()` for a non-error throw. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return formatGoValue(error);
}

/** `types.NewError`: a plain failure, 500, new_api_error type. */
export function newError(error: unknown, errorCode: ErrorCode, ...options: NewApiErrorOption[]): NewApiError {
  const existing = unwrapNewApiError(error);
  if (existing !== null) {
    for (const option of options) option(existing);
    return existing;
  }
  const wrapped = new NewApiError(errorText(error), errorCode);
  for (const option of options) option(wrapped);
  return wrapped;
}

/** `types.NewErrorWithStatusCode`: a failure that already knows its status. */
export function newErrorWithStatusCode(
  error: unknown,
  errorCode: ErrorCode,
  statusCode: number,
  ...options: NewApiErrorOption[]
): NewApiError {
  const wrapped = new NewApiError(errorText(error), errorCode);
  wrapped.relayError = { message: errorText(error), type: errorCode, param: '', code: '' };
  wrapped.statusCode = statusCode;
  for (const option of options) option(wrapped);
  return wrapped;
}

/** `types.NewOpenAIError`: report an upstream-shaped failure with a status. */
export function newOpenAiError(
  error: unknown,
  errorCode: ErrorCode,
  statusCode: number,
  ...options: NewApiErrorOption[]
): NewApiError {
  const existing = unwrapNewApiError(error);
  if (existing !== null) {
    if (existing.relayError === undefined) {
      existing.relayError = { message: existing.message, type: errorCode, param: '', code: errorCode };
    }
    for (const option of options) option(existing);
    return existing;
  }
  return withOpenAiError(
    { message: errorText(error), type: errorCode, param: '', code: errorCode },
    statusCode,
    ...options,
  );
}

/** `types.InitOpenAIError`: an error body without a message yet. */
export function initOpenAiError(errorCode: ErrorCode, statusCode: number, ...options: NewApiErrorOption[]): NewApiError {
  return withOpenAiError({ message: '', type: errorCode, param: '', code: errorCode }, statusCode, ...options);
}

/** `types.WithOpenAIError`: take an upstream OpenAI-format body. */
export function withOpenAiError(
  openAiError: OpenAiError,
  statusCode: number,
  ...options: NewApiErrorOption[]
): NewApiError {
  let code: string;
  if (typeof openAiError.code === 'string') {
    code = openAiError.code;
  } else if (openAiError.code === null || openAiError.code === undefined) {
    code = 'unknown_error';
  } else {
    code = formatGoValue(openAiError.code);
  }
  const body: OpenAiError = { ...openAiError };
  if (body.type === '') body.type = ErrorType.UpstreamError;

  const wrapped = new NewApiError(body.message, code as ErrorCode);
  wrapped.relayError = body;
  wrapped.errorType = ErrorType.OpenAiError;
  wrapped.statusCode = statusCode;

  // OpenRouter puts the detail in `metadata`, and the client must see it. The original implementation
  // tests the raw bytes, so `null` and `""` count as present and are appended
  // as their text.
  if (body.metadata !== undefined && jsonText(body.metadata) !== '') {
    body.message = `${body.message} (${jsonText(body.metadata)})`;
    wrapped.metadata = body.metadata;
    wrapped.message = body.message;
  }
  for (const option of options) option(wrapped);
  return wrapped;
}

/** `types.WithClaudeError`: take an upstream Anthropic-format body. */
export function withClaudeError(claudeError: ClaudeError, statusCode: number, ...options: NewApiErrorOption[]): NewApiError {
  const body: ClaudeError = { ...claudeError };
  if (!body.type) body.type = ErrorType.UpstreamError;
  const wrapped = new NewApiError(body.message ?? '', body.type as ErrorCode);
  wrapped.relayError = body;
  wrapped.errorType = ErrorType.ClaudeError;
  wrapped.statusCode = statusCode;
  for (const option of options) option(wrapped);
  return wrapped;
}

/** `types.IsChannelError`: the codes namespaced `channel:` are channel faults. */
export function isChannelError(error: NewApiError | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  return String(error.errorCode).startsWith('channel:');
}

/** `types.IsSkipRetryError`. */
export function isSkipRetryError(error: NewApiError | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  return error.skipRetryFlag;
}

/** `types.IsRecordErrorLog`: unset means record. */
export function isRecordErrorLog(error: NewApiError | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  return error.recordErrorLog ?? true;
}

/** `kitutil.Debug.Load()`, set once at startup from the environment. */
export function errOptionWithSkipRetry(): NewApiErrorOption {
  return (error) => {
    error.skipRetryFlag = true;
  };
}

/** `types.ErrOptionWithNoRecordErrorLog`. */
export function errOptionWithNoRecordErrorLog(): NewApiErrorOption {
  return (error) => {
    error.recordErrorLog = false;
  };
}

/** `types.ErrOptionWithStatusCode`. */
export function errOptionWithStatusCode(statusCode: number): NewApiErrorOption {
  return (error) => {
    error.statusCode = statusCode;
  };
}

/**
 * `types.ErrOptionWithHideErrMsg`: replace the client-visible text. Under debug
 * the original is still printed, as the original implementation does.
 */
export function errOptionWithHideErrMsg(replaceStr: string): NewApiErrorOption {
  return (error) => {
    if (kitDebug.enabled) {
      process.stdout.write(`ErrOptionWithHideErrMsg: ${replaceStr}, origin error: ${error.message}\n`);
    }
    error.message = replaceStr;
  };
}
