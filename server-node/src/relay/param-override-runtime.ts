import { MAX_TOKENS_LIMIT } from '../common/constants';
import { unmarshal } from '../common/json';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';
import { invalidRequest } from './errors';
import { applyParamOverride, type ParamOverrideResult } from './param-override';

export interface ParamOverrideFailure {
  status: number;
  message: string;
  code: string;
  type: string;
  skipRetry: boolean;
}

export interface ParamOverrideRequestContext {
  clientHeaders?: Record<string, string>;
  requestUrl?: string;
  userId?: number;
  userGroup?: string;
  tokenGroup?: string;
  usingGroup?: string;
  originModel?: string;
  upstreamModel?: string;
  retryIndex?: number;
  lastError?: ParamOverrideFailure | null;
  headerOverride?: unknown;
  isChannelTest?: boolean;
  paramOverride?: unknown;
}

function overrideObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'string') {
    try {
      value = unmarshal(value);
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function validateOutboundBillingFields(request: Record<string, unknown>): void {
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'max_tokens_to_sample', 'min_tokens']) {
    const value = request[field];
    if (value !== undefined && value !== null &&
      (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_TOKENS_LIMIT)) {
      throw invalidRequest(field === 'min_tokens' ? 'min_tokens is invalid' : 'max_tokens is invalid', field);
    }
  }
  for (const field of ['n', 'batch_size']) {
    const value = request[field];
    if (value !== undefined && value !== null &&
      (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_IMAGE_N)) {
      throw invalidRequest(`${field} is invalid`, field);
    }
  }
  const generationConfig = request.generationConfig;
  if (generationConfig !== null && typeof generationConfig === 'object' && !Array.isArray(generationConfig)) {
    const value = (generationConfig as Record<string, unknown>).maxOutputTokens;
    if (value !== undefined && value !== null &&
      (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_TOKENS_LIMIT)) {
      throw invalidRequest('maxOutputTokens is invalid', 'generationConfig.maxOutputTokens');
    }
  }
}

export function applyRelayParamOverride(
  request: Record<string, unknown>,
  context: ParamOverrideRequestContext,
): ParamOverrideResult | undefined {
  const override = overrideObject(context.paramOverride);
  if (Object.keys(override).length === 0) return undefined;
  const retryIndex = context.retryIndex ?? 0;
  const lastError = context.lastError;
  const runtimeContext: Record<string, unknown> = {
    user_id: context.userId,
    user_group: context.userGroup ?? '',
    token_group: context.tokenGroup ?? context.userGroup ?? '',
    using_group: context.usingGroup ?? context.userGroup ?? '',
    model: context.upstreamModel || context.originModel || '',
    original_model: context.originModel ?? '',
    request_path: context.requestUrl ?? '',
    request_headers: context.clientHeaders ?? {},
    header_override: overrideObject(context.headerOverride),
    retry_index: retryIndex,
    is_retry: retryIndex > 0,
    retry: { index: retryIndex, is_retry: retryIndex > 0 },
    is_channel_test: context.isChannelTest === true,
  };
  if (context.upstreamModel) runtimeContext.upstream_model = context.upstreamModel;
  if (lastError !== undefined && lastError !== null) {
    runtimeContext.last_error = {
      status_code: lastError.status,
      message: lastError.message,
      code: lastError.code,
      error_code: lastError.code,
      type: lastError.type,
      error_type: lastError.type,
      skip_retry: lastError.skipRetry,
    };
    runtimeContext.last_error_status_code = lastError.status;
    runtimeContext.last_error_message = lastError.message;
    runtimeContext.last_error_code = lastError.code;
    runtimeContext.last_error_type = lastError.type;
  }
  return applyParamOverride(request, override, runtimeContext);
}
