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
 * The cookie read that `gin.Context.Cookie` performs, which is
 * `net/http`'s `ReadCookie` over the `Cookie` header.
 *
 * The gateway has no `cookie-parser` dependency: the session cookie is only ever
 * read by name inside the auth handlers, and a middleware that decodes every
 * cookie into `req.cookies` would also make those values reachable by any
 * handler that later learns to echo its request. Reproducing `ReadCookie` keeps
 * the two behaviours the auth code depends on — the first matching name wins, and
 * a value that fails to unescape is skipped rather than trusted — and nothing
 * more.
 */

import { Request } from 'express';

/**
 * `(*http.Request).Cookie`: split on `;`, take the first pair whose name
 * matches, strip optional quotes, and percent-decode with the original implementation's `PathUnescape`
 * (which, unlike a query decode, leaves a literal `+` alone).
 */
export function readCookie(req: Request, name: string): { value: string; ok: boolean } {
  const header = req.headers['cookie'];
  if (header === undefined) return { value: '', ok: false };
  const lines = Array.isArray(header) ? header : [header];
  for (const line of lines) {
    for (const pair of line.split(';')) {
      const separator = pair.indexOf('=');
      if (separator < 0) continue;
      if (pair.slice(0, separator).trim() !== name) continue;
      let value = pair.slice(separator + 1).trim();
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      try {
        return { value: pathUnescape(value), ok: true };
      } catch {
        // The original implementation skips an individually malformed cookie and keeps scanning.
        continue;
      }
    }
  }
  return { value: '', ok: false };
}

/**
 * `url.PathUnescape`: percent sequences decode as UTF-8, a stray `%` that cannot
 * start one is an error, and — unlike a query decode — a literal `+` stays a `+`.
 * `decodeURIComponent` has all three properties, including throwing on the same
 * malformed escapes and invalid UTF-8.
 */
function pathUnescape(value: string): string {
  return decodeURIComponent(value);
}
