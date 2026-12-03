/**
 * Reading an upstream error body of unknown shape.
 *
 * Providers disagree on where the sentence goes: OpenAI puts an object in
 * `error`, some put a bare string there, Mistral-style bodies use `message`,
 * others `msg`, `err`, `error_msg`, `detail`, `header.message`, or
 * `response.error.message`. `generalErrorMessage` walks that chain in exactly
 * The original implementation's priority order, so the text a client sees from a given upstream does not
 * change between the gateway implementations.
 *
 * The original implementation decodes this shape into a struct whose fields are typed, so a body with
 * `"message": 123` fails the whole unmarshal and the caller reports a decode
 * error. Here a field of the wrong type reads as absent and the next link in the
 * chain is tried; when the relay error paths are ported, that difference is the
 * one to re-check against the upstream handlers.
 */

import { jsonText, memberJsonType } from '../kit/json';
import type { OpenAiError } from '../types/error';

/** The string fields the original implementation's struct declares, read leniently as described above. */
function readString(body: unknown, ...path: string[]): string {
  let current: unknown = body;
  for (const key of path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return '';
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'string' ? current : '';
}

/**
 * `types.OpenAIError` decoded from a member, or `null` where the original implementation's unmarshal
 * fails: the value must be an object, and `message`, `type`, and `param` must be
 * strings. `code` is `any`, and `metadata` is kept as the parsed value.
 */
export function parseOpenAiError(value: unknown): OpenAiError | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const error = value as Record<string, unknown>;
  for (const key of ['message', 'type', 'param']) {
    if (Object.hasOwn(error, key) && typeof error[key] !== 'string') return null;
  }
  const parsed: OpenAiError = {
    message: typeof error.message === 'string' ? error.message : '',
    type: typeof error.type === 'string' ? error.type : '',
    param: typeof error.param === 'string' ? error.param : '',
    code: Object.hasOwn(error, 'code') ? error.code : null,
  };
  if (Object.hasOwn(error, 'metadata')) parsed.metadata = error.metadata;
  return parsed;
}

/**
 * `GeneralErrorResponse.TryToOpenAIError`: the body carries a usable OpenAI
 * error only when `error` is an object with a non-empty message.
 */
export function tryToOpenAiError(body: unknown): OpenAiError | null {
  if (memberJsonType(body, 'error') !== 'object') return null;
  const parsed = parseOpenAiError((body as Record<string, unknown>).error);
  return parsed !== null && parsed.message !== '' ? parsed : null;
}

/**
 * `GeneralErrorResponse.ToMessage`: the message a client should see, in the original implementation's
 * priority order, or an empty string when the body says nothing.
 */
export function generalErrorMessage(body: unknown): string {
  switch (memberJsonType(body, 'error')) {
    case 'object': {
      const parsed = parseOpenAiError((body as Record<string, unknown>).error);
      if (parsed !== null && parsed.message !== '') return parsed.message;
      break;
    }
    case 'string': {
      const message = (body as Record<string, unknown>).error;
      if (message !== '') return message as string;
      break;
    }
    case 'unknown':
      break;
    default:
      // A number, boolean, array or null in `error` is shown as its text.
      return jsonText((body as Record<string, unknown>).error);
  }
  for (const path of [
    ['message'],
    ['msg'],
    ['err'],
    ['error_msg'],
    ['detail'],
    ['header', 'message'],
    ['response', 'error', 'message'],
  ]) {
    const value = readString(body, ...path);
    if (value !== '') return value;
  }
  return '';
}
