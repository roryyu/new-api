/**
 * `GET /api/usage/token/` — `TokenAuthReadOnly` plus
 * `GetTokenUsage`. The original implementation runs them as two chained
 * handlers on `usageRoute` (`CORS + CriticalRateLimit` then the token group);
 * here the gate is the shared `middleware/token-auth-read-only` handler mounted
 * in `PublicInfoModule` in the original implementation's order, and this file holds the controller body
 * with the same status codes and message keys.
 */

import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { statedLang, translate } from '../i18n';
import { MsgTokenGetInfoFailed } from '../i18n/keys';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';

interface UsageTokenRow {
  id: number;
  user_id: number;
  status: number;
  name: string;
  expired_time: bigint;
  remain_quota: bigint;
  used_quota: bigint;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  model_limits: string | null;
  allow_ips: string | null;
  allow_user_quota_query: boolean;
}

/** `controller.GetTokenUsage`, behind the `TokenAuthReadOnly` gate. */
@Controller('api/usage/token')
export class UsageQueryController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async getTokenUsage(@Req() req: Request, @Res() res: Response): Promise<void> {
    // A relay token has no user settings row of its own; the original implementation reads only the
    // middleware language and Accept-Language here.
    const lang = statedLang({ userSettingLoaded: false, acceptLanguage: req.headers['accept-language'] as string | undefined });
    await this.renderTokenUsage(lang, req, res);
  }

  private async renderTokenUsage(lang: string, req: Request, res: Response): Promise<void> {
    // `GetTokenUsage` re-parses the header itself and requires a strict
    // two-part Bearer shape, unlike the `TokenAuthReadOnly` gate in front of it.
    const headerValue = req.headers['authorization'];
    const authHeader = typeof headerValue === 'string' ? headerValue : '';
    if (authHeader === '') {
      res.status(401).json({ success: false, message: 'No Authorization header' });
      return;
    }
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
      res.status(401).json({ success: false, message: 'Invalid Bearer token' });
      return;
    }
    const tokenKey = parts[1].replace(/^sk-/, '');

    let row: UsageTokenRow | null = null;
    try {
      row = await this.database.main.token.findFirst({
        where: { key: tokenKey, deleted_at: null },
        select: {
          id: true,
          user_id: true,
          status: true,
          name: true,
          expired_time: true,
          remain_quota: true,
          used_quota: true,
          unlimited_quota: true,
          model_limits_enabled: true,
          model_limits: true,
          allow_ips: true,
          allow_user_quota_query: true,
        },
      });
    } catch (error) {
      sysError(logText('failed to get token by key: %s', error instanceof Error ? error.message : String(error)));
      res.status(200).json({ success: false, message: translate(lang, MsgTokenGetInfoFailed) });
      return;
    }
    if (row === null) {
      sysError(logText('failed to get token by key: %s', 'record not found'));
      res.status(200).json({ success: false, message: translate(lang, MsgTokenGetInfoFailed) });
      return;
    }

    let expiredAt = Number(row.expired_time);
    if (expiredAt === -1) expiredAt = 0;

    const modelLimits: Record<string, boolean> = {};
    if (row.model_limits !== null && row.model_limits !== '') {
      for (const limit of row.model_limits.split(',')) modelLimits[limit] = true;
    }

    const data: Record<string, unknown> = {
      object: 'token_usage',
      name: row.name,
      total_granted: Number(row.remain_quota) + Number(row.used_quota),
      total_used: Number(row.used_quota),
      total_available: Number(row.remain_quota),
      unlimited_quota: row.unlimited_quota,
      model_limits: modelLimits,
      model_limits_enabled: row.model_limits_enabled,
      expires_at: expiredAt,
    };
    // The user quota only comes back when the token allows it; the IP allowlist
    // has already been checked by the read-only gate.
    if (row.allow_user_quota_query) {
      try {
        const user = await this.database.main.user.findUnique({
          where: { id: row.user_id },
          select: { quota: true, used_quota: true },
        });
        if (user === null) throw new Error('user not found');
        data['user_quota'] = {
          total_available: Number(user.quota),
          total_used: Number(user.used_quota),
        };
      } catch (error) {
        sysError(logText('failed to get user quota: %s', error instanceof Error ? error.message : String(error)));
        res.status(200).json({ success: false, message: translate(lang, MsgTokenGetInfoFailed) });
        return;
      }
    }

    res.status(200).json({ code: true, message: 'ok', data });
  }
}
