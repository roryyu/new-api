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
 * The cross-origin gate in front of the two
 * endpoints that act on the HttpOnly refresh cookie.
 *
 * The cookie is the credential, and a browser will attach it to a POST from any
 * page that asks, so a cross-site request could rotate or revoke a session
 * without the attacker ever reading it (OWASP ASVS V4.2 CSRF for cookie-auth'd
 * state). This gate is the protection for those routes, and it is deliberately
 * narrow:
 *
 * - It runs only when `SESSION_COOKIE_SECURE=true`. In local development the
 *   gateway answers over plain `http` on a port the operator changes freely, and
 * The original implementation chose to keep the legacy behaviour there rather than lock everyone out;
 *   the port does the same and says so, because "no Origin check" is a real,
 *   documented difference between the two modes.
 * - It never emits CORS response headers. A request that fails the check gets a
 *   plain 403; nothing here tells a foreign page what is allowed.
 * - It must not be installed on relay routes, where `Authorization` — not a
 *   cookie — is the credential and a browser Origin is meaningless.
 */

import { timingSafeEqual } from 'node:crypto';

import { NextFunction, Request, Response } from 'express';

import { normalizeOrigin } from '../common/normalize-origin';
import type { ServerEnv } from '../config/env';

/**
 * `requestBrowserOrigin`.
 *
 * Node folds duplicate `Origin` headers into one comma-joined string, so the two
 * The original implementation refusals — more than one header value, or a value containing a comma —
 * collapse into the comma check and still reject the request. `Referer` is the
 * fallback only when it is a single, absolute, userinfo-free URL, and only its
 * scheme and host are considered.
 */
function requestBrowserOrigin(req: Request): { origin: string; ok: boolean } {
  const originHeader = req.headers['origin'];
  const origins = Array.isArray(originHeader) ? originHeader : [originHeader];
  const present = origins.filter((value) => typeof value === 'string' && value !== '');
  if (present.length > 1) return { origin: '', ok: false };
  if (present.length === 1) {
    const value = present[0] as string;
    if (value.includes(',')) return { origin: '', ok: false };
    try {
      return { origin: normalizeOrigin(value), ok: true };
    } catch {
      return { origin: '', ok: false };
    }
  }

  const refererHeader = req.headers['referer'];
  const referers = Array.isArray(refererHeader) ? refererHeader : [refererHeader];
  const refererValues = referers.filter((value) => typeof value === 'string' && value !== '');
  if (refererValues.length !== 1) return { origin: '', ok: false };
  let parsed: URL;
  try {
    parsed = new URL((refererValues[0] as string).trim());
  } catch {
    return { origin: '', ok: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { origin: '', ok: false };
  if (parsed.host === '') return { origin: '', ok: false };
  // `referer.User != nil`: a URL that carries credentials in its authority is not
  // an origin, and accepting one would let `https://a@b` stand in for `https://b`.
  if (parsed.username !== '' || parsed.password !== '') return { origin: '', ok: false };
  try {
    return { origin: normalizeOrigin(`${parsed.protocol.replace(':', '')}://${parsed.host}`), ok: true };
  } catch {
    return { origin: '', ok: false };
  }
}

/**
 * `isAllowedSessionOrigin`. The comparison is `subtle.ConstantTimeCompare`
 * and `timingSafeEqual` here, over equal-length buffers only: the lengths of two
 * origins differ in normal use, and the check is a same-origin test, not a secret
 * test — but the port keeps the original implementation's spelling so the audit of this function reads the
 * same as the original.
 */
function isAllowedSessionOrigin(req: Request, origin: string, env: ServerEnv): boolean {
  // The original implementation reads `request.TLS!= nil`, which only a real TLS handshake sets. Node's
  // `req.secure` also follows `X-Forwarded-Proto`, so the socket is consulted
  // directly: behind a TLS terminator the operator must list the public origin
  // in `SESSION_COOKIE_TRUSTED_URL`, exactly as the original implementation requires.
  const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const scheme = encrypted ? 'https' : 'http';
  const host = req.headers.host ?? '';
  let requestOrigin: string | null = null;
  try {
    requestOrigin = normalizeOrigin(`${scheme}://${host}`);
  } catch {
    requestOrigin = null;
  }
  if (requestOrigin !== null && constantEqual(origin, requestOrigin)) return true;
  return env.security.sessionCookieTrustedUrl.some((trusted) => constantEqual(origin, trusted));
}

function constantEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** `middleware.SessionCookieOriginGuard`. */
export function createSessionCookieOriginGuard(
  env: ServerEnv,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (!env.security.sessionCookieSecure) {
      next();
      return;
    }
    const { origin, ok } = requestBrowserOrigin(req);
    if (!ok || !isAllowedSessionOrigin(req, origin, env)) {
      res.status(403).json({
        success: false,
        code: 'AUTH_ORIGIN_FORBIDDEN',
        message: 'request origin is not allowed',
      });
      return;
    }
    next();
  };
}
