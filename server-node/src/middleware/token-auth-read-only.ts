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
 * `TokenAuthReadOnly` — the relaxed gate in
 * front of the read-only endpoints that a relay API key may call: `GET
 * /api/log/token` and `GET /api/usage/token/`
 *
 * The gate is deliberately weaker than `TokenAuth()`: an expired or exhausted
 * token still reads its own history, and only an explicitly disabled token, a
 * banned owner or a client IP outside the token's allowlist is refused. On
 * success it publishes the same three context keys the original implementation writes — `id`, `token_id`
 * and `token_key` — so a handler reads the caller exactly the way the original implementation
 * handler does. `role` stays unset: the original implementation never sets it here.
 *
 * Nothing in this file logs a key. The token value is looked up and discarded.
 */

import type { NextFunction, Request, Response } from 'express';

import { TOKEN_STATUS_DISABLED, USER_STATUS_ENABLED } from '../common/constants';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { DatabaseService } from '../db/database';
import { statedLang, translate } from '../i18n';
import {
  MsgAuthClientIPUnresolved,
  MsgAuthTokenIPNotAllowed,
  MsgAuthUserBanned,
  MsgDatabaseError,
  MsgTokenInvalid,
  MsgTokenNotProvided,
  MsgTokenStatusUnavailable,
} from '../i18n/keys';
import { tokenIpLimits } from '../model/relay-token';
import { getUserCache, UserNotFoundError } from '../model/user';
import { isIpInCidrList } from '../relaykit/kit/net-ip';

/** `constant.ContextKeyTokenId` and `ContextKeyTokenKey`, the gate's own keys. */
export const CONTEXT_KEY_TOKEN_ID = 'token_id';
export const CONTEXT_KEY_TOKEN_KEY = 'token_key';

/** The row `model.GetTokenByKey` answers with, narrowed to what the gate reads. */
interface TokenKeyRow {
  id: number;
  user_id: number;
  status: number;
  key: string;
  allow_ips: string | null;
}

/**
 * `middleware.TokenAuthReadOnly`. A denied request gets the original implementation's status and
 * translated message and the returned handler never calls `next()`.
 */
export function createTokenAuthReadOnly(
  database: DatabaseService,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    // A relay token has no settings row of its own, so only the stated
    // Accept-Language can pick the message language here.
    const lang = statedLang({
      userSettingLoaded: false,
      acceptLanguage: typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined,
    });
    let key = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : '';
    if (key === '') {
      res.status(401).json({ success: false, message: translate(lang, MsgTokenNotProvided) });
      return;
    }
    if (key.startsWith('Bearer ') || key.startsWith('bearer ')) key = key.slice(7).trim();
    key = key.replace(/^sk-/, '');
    key = key.split('-')[0] ?? '';

    let token: TokenKeyRow | null = null;
    try {
      token = await database.main.token.findFirst({
        where: { key, deleted_at: null },
        select: { id: true, user_id: true, status: true, key: true, allow_ips: true },
      });
    } catch (error) {
      sysLog(logText('TokenAuthReadOnly GetTokenByKey database error: %s', error instanceof Error ? error.message : String(error)));
      res.status(500).json({ success: false, message: translate(lang, MsgDatabaseError) });
      return;
    }
    if (token === null) {
      res.status(401).json({ success: false, message: translate(lang, MsgTokenInvalid) });
      return;
    }
    // Read-only queries keep working for expired and exhausted tokens; only an
    // explicitly disabled token is denied.
    if (token.status === TOKEN_STATUS_DISABLED) {
      res.status(401).json({ success: false, message: translate(lang, MsgTokenStatusUnavailable) });
      return;
    }

    const allowedIps = tokenIpLimits(token.allow_ips);
    if (allowedIps.length > 0) {
      const ip = req.ip ?? '';
      if (ip === '' || !isIpLiteral(ip)) {
        res.status(403).json({ success: false, message: translate(lang, MsgAuthClientIPUnresolved) });
        return;
      }
      if (!isIpInCidrList(ip, allowedIps)) {
        res.status(403).json({ success: false, message: translate(lang, MsgAuthTokenIPNotAllowed) });
        return;
      }
    }

    let userStatus: number;
    try {
      const user = await getUserCache(database.main, token.user_id);
      userStatus = user.status;
    } catch (error) {
      if (error instanceof UserNotFoundError) {
        // A self-deleted account keeps its API keys; they must read as invalid.
        res.status(401).json({ success: false, message: translate(lang, MsgTokenInvalid) });
        return;
      }
      sysLog(logText('TokenAuthReadOnly GetUserCache error for user %d: %v', token.user_id, error instanceof Error ? error.message : String(error)));
      res.status(500).json({ success: false, message: translate(lang, MsgDatabaseError) });
      return;
    }
    if (userStatus !== USER_STATUS_ENABLED) {
      res.status(403).json({ success: false, message: translate(lang, MsgAuthUserBanned) });
      return;
    }

    res.locals[CONTEXT_KEY_USER_ID] = token.user_id;
    res.locals[CONTEXT_KEY_TOKEN_ID] = token.id;
    res.locals[CONTEXT_KEY_TOKEN_KEY] = token.key;
    next();
  };
}

/** `net.ParseIP` — accepts v4 dotted and v6 forms. */
function isIpLiteral(value: string): boolean {
  if (value.includes(':')) {
    return /^[0-9a-fA-F:.]+$/.test(value) && value.includes(':');
  }
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^[0-9]+$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}
