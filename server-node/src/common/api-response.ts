/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * The web-console response helpers.
 *
 * The console reads `success`, `message`, `data` and, for a translatable line,
 * `message_key`/`message_params`. Every field name and default is the original implementation's, because
 * the shipped browser is written against it: an error that loses `message_key`
 * renders English text in every language, and a success that omits `data: null`
 * breaks the callers that read the property unconditionally.
 */

import { Response } from 'express';

import { messageFields, messageText, newMessage, type Message } from './message';

/** `common.ApiErrorStatus`, with the extra fields the original implementation passes as `gin.H`. */
export function apiErrorStatus(
  res: Response,
  status: number,
  error: Error | Message,
  ...fields: Record<string, unknown>[]
): Response {
  // `err.Error()`: for a `*common.Message` that is the rendered English text, and
  // for any other error its message.
  const body: Record<string, unknown> = {
    success: false,
    message: error instanceof Error ? error.message : messageText(error),
  };
  if (!(error instanceof Error)) Object.assign(body, messageFields(error));
  for (const extra of fields) Object.assign(body, extra);
  return res.status(status).json(body);
}

/** `common.ApiError` — the same body at HTTP 200, which is what the console expects. */
export function apiError(res: Response, error: Error | Message): Response {
  return apiErrorStatus(res, 200, error);
}

/** `common.ApiErrorT`. */
export function apiErrorT(
  res: Response,
  key: string,
  params?: Record<string, unknown>,
): Response {
  return apiError(res, newMessage(key, params));
}

/** `common.ApiErrorMsg`: free text with no translatable key. */
export function apiErrorMsg(res: Response, message: string): Response {
  return res.status(200).json({ success: false, message });
}

/** `common.ApiSuccess`. */
export function apiSuccess(res: Response, data: unknown): Response {
  return res.status(200).json({ success: true, message: '', data });
}

/** `common.ApiSuccessT`. */
export function apiSuccessT(
  res: Response,
  key: string,
  data: unknown,
  params?: Record<string, unknown>,
): Response {
  const message = newMessage(key, params);
  return res.status(200).json({
    success: true,
    message: messageText(message),
    data,
    ...messageFields(message),
  });
}
