/**
 * The HTTP shapes the gateway owes clients, ported from
 * `relaykit/types/error.go` and `controller/relay.go`.
 */

import { Response } from 'express';

import { formatGoValue } from '../relaykit/kit/go-format';

/** `types.OpenAIError` — the wire shape of a relay error. */
export interface OpenAIError {
  message: string;
  type: string;
  param: string;
  code: unknown;
  metadata?: unknown;
}

export function openAIErrorBody(error: OpenAIError): { error: OpenAIError } {
  return { error };
}

export function claudeErrorBody(error: Pick<OpenAIError, 'message' | 'type' | 'code'>): {
  type: 'error';
  error: { type: string; message: string };
} {
  const code = typeof error.code === 'string' ? error.code : formatGoValue(error.code);
  return {
    type: 'error',
    error: { type: code || error.type || 'api_error', message: error.message },
  };
}

/**
 * `controller.RelayNotImplemented`: the answer for every route the Node port
 * has not implemented yet. It is a real status the SDKs understand, not a stub
 * that pretends to work.
 */
export function relayNotImplemented(res: Response): Response {
  return res
    .status(501)
    .json(openAIErrorBody({ message: 'API not implemented', type: 'new_api_error', param: '', code: 'api_not_implemented' }));
}

/**
 * `controller.RelayNotFound`: an unmatched API or asset path. The SPA fallback
 * may already have applied static-asset cache headers, and a missing API can
 * appear after an upgrade, so its 404 is never cacheable.
 */
export function relayNotFound(res: Response, method: string, path: string): Response {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  return res.status(404).json(
    openAIErrorBody({
      message: `Invalid URL (${method} ${path})`,
      type: 'invalid_request_error',
      param: '',
      code: '',
    }),
  );
}

/** `middleware.PanicRecover` — Gin's CustomRecoveryWithWriter JSON body. */
export function panicBody(message: string): { error: { message: string; type: string } } {
  // The issue URL is verbatim from middleware/recover.go; changing it would
  // send reporters somewhere the maintainers do not watch.
  return {
    error: {
      message: `Panic detected, error: ${message}. Please submit a issue here: https://github.com/Calcium-Ion/new-api`,
      type: 'new_api_panic',
    },
  };
}
