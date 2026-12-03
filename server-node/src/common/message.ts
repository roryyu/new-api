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
 * The text a web-console response shows.
 *
 * A `Message` is English source text plus the values that fill its `{{name}}`
 * placeholders. The backend renders only the English (`message.Error()`), and the
 * console renders the same pair through i18next, which is why a response carries
 * both `message` and `message_key`/`message_params`. Keeping the key stable is
 * what lets an operator change the wording without a rebuild, and keeping the
 * English text in `message` is what lets a non-browser API client read the error
 * at all.
 */

/** `common.Message`. `params` is omitted from JSON when empty, as the original implementation's `omitempty` does. */
export interface Message {
  key: string;
  params?: Record<string, unknown>;
}

/** `common.NewMessage`. */
export function newMessage(key: string, params?: Record<string, unknown>): Message {
  const message: Message = { key };
  if (params && Object.keys(params).length > 0) message.params = params;
  return message;
}

/**
 * `(*common.Message).Error`: one pass over the key, so a parameter value that
 * itself contains `{{name}}` is not substituted again. The original implementation builds the pass with
 * `strings.NewReplacer`; a single regex pass has the same property because
 * `String.replace` never re-scans what it just inserted.
 */
export function messageText(message: Message): string {
  if (!message.params || Object.keys(message.params).length === 0) return message.key;
  const names = Object.keys(message.params).map(escapeRegExp).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`{{(${names.join('|')})}}`, 'g');
  return message.key.replace(pattern, (_all, name: string) => formatValue(message.params![name]));
}

/**
 * `(*common.Message).Fields`: the response fields the console translates. The
 * field names are the wire contract with `web/src/i18n`, so they stay in the original implementation's
 * snake_case spelling.
 */
export function messageFields(message: Message): Record<string, unknown> {
  const fields: Record<string, unknown> = { message_key: message.key };
  if (message.params && Object.keys(message.params).length > 0) fields['message_params'] = message.params;
  return fields;
}

/**
 * `fmt.Sprint` for the values a caller puts in `params`. Those values are
 * display-ready strings and numbers by convention (`logger.FormatQuota` runs
 * before the call), so only the spellings the original implementation prints for them are reproduced: a
 * float that is a whole number loses the original implementation's trailing `.0` only in `%v`-of-int types,
 * and `undefined`/`null` render as the empty text rather than the original implementation's `<nil>`,
 * because no the original implementation caller passes a nil pointer here.
 */
function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value === undefined || value === null) return '';
  return String(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
