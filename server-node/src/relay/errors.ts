import type { OpenAIError } from '../http/error-shapes';
import { formatGoValue } from '../relaykit/kit/go-format';
import { ParamOverrideError, ParamOverrideRequestValueError } from './param-override';

export class RelayError extends Error {
  readonly code: string;

  constructor(
    readonly status: number,
    readonly error: OpenAIError,
    readonly skipRetry = false,
    readonly upstream = false,
    readonly retryable = false,
    readonly cause?: unknown,
  ) {
    super(error.message, cause === undefined ? undefined : { cause });
    this.name = 'RelayError';
    this.code = typeof error.code === 'string'
      ? error.code
      : error.code === null || error.code === undefined ? 'unknown_error' : formatGoValue(error.code);
  }
}

export function invalidApiKey(): RelayError {
  return new RelayError(401, {
    message: 'Invalid token',
    type: 'invalid_request_error',
    param: '',
    code: 'invalid_api_key',
  });
}

export function accessDenied(message: string, code = 'access_denied'): RelayError {
  return new RelayError(403, { message, type: 'permission_error', param: '', code });
}

/**
 * Errors rendered with the original implementation's dto.TaskError envelope ({code, message, data: null})
 * instead of the OpenAI envelope. The original implementation task submission errors go through
 * respondTaskError, which serializes the TaskError struct.
 */
export class TaskSubmissionError extends RelayError {}

/** The original implementation taskErr(code, message, statusCode) for task submission paths. */
export function taskError(status: number, code: string, message: string, cause?: unknown): TaskSubmissionError {
  return new TaskSubmissionError(status, { message, type: 'new_api_error', param: '', code }, true, false, false, cause);
}

export function invalidRequest(message: string, param = ''): RelayError {
  return new RelayError(400, { message, type: 'invalid_request_error', param, code: 'invalid_request' });
}

/**
 * The original implementation middleware abort bodies (gin.H) omit param/code entirely; the partial
 * payload renders the exact middleware shape.
 */
export function middlewareInvalidRequest(message: string): RelayError {
  return new RelayError(400, { message, type: 'invalid_request_error' } as OpenAIError);
}

export function internalError(): RelayError {
  return new RelayError(500, {
    message: 'Internal server error',
    type: 'new_api_error',
    param: '',
    code: 'internal_error',
  });
}

export function modelNotFound(model: string): RelayError {
  return new RelayError(503, {
    message: `No available channel for model ${model}`,
    type: 'new_api_error',
    param: '',
    code: 'model_not_found',
  });
}

export function affinityBindingUnavailable(): RelayError {
  return new RelayError(503, {
    message: 'strict_session_binding_unavailable',
    type: 'new_api_error',
    param: '',
    code: 'strict_session_binding_unavailable',
  });
}

export function channelOverrideInvalid(message: string, code: string): RelayError {
  return new RelayError(500, { message, type: 'new_api_error', param: '', code }, true);
}

export function paramOverrideError(error: unknown): RelayError {
  if (!(error instanceof ParamOverrideError)) throw error;
  if (error instanceof ParamOverrideRequestValueError) {
    return new RelayError(400, { message: error.message, type: error.type, param: '', code: error.code }, true);
  }
  return new RelayError(
    error.status,
    { message: error.message, type: error.type, param: '', code: error.code },
    error.skipRetry,
    false,
    error.retryable,
  );
}

export function pricingError(message: string): RelayError {
  return new RelayError(400, {
    message,
    type: 'invalid_request_error',
    param: 'model',
    code: 'model_price_error',
  });
}

export function upstreamError(status: number, message: string, code?: string, skipRetry = false, type?: string): RelayError {
  return new RelayError(status, {
    message,
    type: type ?? (status >= 500 ? 'upstream_error' : 'invalid_request_error'),
    param: '',
    code: code ?? (status >= 500 ? 'upstream_error' : 'upstream_rejected'),
  }, skipRetry, true);
}

export function rateLimitReached(message: string): RelayError {
  return new RelayError(429, { message, type: 'new_api_error', param: '', code: '' });
}

export function rateLimitCheckFailed(): RelayError {
  return new RelayError(500, {
    message: 'Failed to check the request rate limit',
    type: 'new_api_error',
    param: '',
    code: 'rate_limit_check_failed',
  });
}
