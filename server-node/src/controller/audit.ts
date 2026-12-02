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
 * Port of `controller/access_token.go:345` `GetAuditLogs`, bound to
 * `router/api-router.go:335-336`.
 *
 * One handler answers both routes and the route decides the viewer: the admin
 * route is `AdminAuth` plus the `authz.AuditRead` permission, the self route is
 * plain `UserAuth` and forces the filter onto the caller's own id. Because the
 * self view rewrites `user_id` from the session, a client-supplied `username`
 * or `user_id` can never widen the rows the caller sees, and the projection
 * inside `AuditLogService.list` drops the privileged `other` blocks per viewer.
 */

import { Controller, Get, Injectable, OnModuleInit, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorMsg, apiSuccess } from '../common/api-response';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { PermissionGuard } from '../middleware/permission.guard';
import { registerAccessTokenPermissionRoute } from '../middleware/access-token-routes';
import { AUDIT_READ, AuthorizationService } from '../service/authorization';
import {
  AuditLogService,
  validAuditCategory,
  validTokenFingerprint,
  type AuditLogFilter,
} from '../service/audit-log';
import { getPageQuery } from '../service/token-admin';
import { goTextQuery } from './log';

/** `middleware.RequirePermission(authz.AuditRead)` for the admin audit route. */
@Injectable()
export class AuditReadGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, AUDIT_READ);
  }
}

@Controller()
export class AuditController implements OnModuleInit {
  constructor(private readonly audits: AuditLogService) {}

  /** Go declares the admin audit route through `DeclareAccessTokenPermissionRoute`. */
  onModuleInit(): void {
    registerAccessTokenPermissionRoute('GET', '/api/audit', AUDIT_READ);
  }

  /** `GetAuditLogs` behind `DisableCache + AdminAuth + RequirePermission(audit:read)`. */
  @Get('api/audit')
  @UseGuards(AdminAuthGuard, AuditReadGuard)
  async all(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.render(req, res, false);
  }

  /** `GetAuditLogs` behind `DisableCache + UserAuth`, scoped to the caller. */
  @Get('api/audit/self')
  @UseGuards(UserAuthGuard)
  async self(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.render(req, res, true);
  }

  /**
   * The shared body. `selfView` follows Go's `c.FullPath() == "/api/audit/self"`
   * check, which is why the two routes are one function.
   */
  private async render(req: Request, res: Response, selfView: boolean): Promise<void> {
    const query = req.query as Record<string, unknown>;
    const page = getPageQuery(query);
    if (page.page < 1 || page.page_size < 1 || page.page > 100000000) {
      apiErrorMsg(res, 'Invalid audit pagination');
      return;
    }
    const filter: AuditLogFilter = {
      selfView,
      userId: 0,
      username: goTextQuery(query, 'username'),
      category: goTextQuery(query, 'category'),
      tokenRef: goTextQuery(query, 'token_ref'),
      excludeTokenRef: goTextQuery(query, 'exclude_token_ref'),
      requestId: goTextQuery(query, 'request_id'),
      startTimestamp: 0,
      endTimestamp: 0,
      success: null,
    };
    const viewerRole = typeof res.locals['role'] === 'number' ? (res.locals['role'] as number) : 0;
    if (selfView) {
      filter.userId = typeof res.locals[CONTEXT_KEY_USER_ID] === 'number' ? (res.locals[CONTEXT_KEY_USER_ID] as number) : 0;
      filter.username = '';
    }
    if (!validAuditCategory(filter.category) || !validTokenFingerprint(filter.tokenRef) || !validTokenFingerprint(filter.excludeTokenRef)) {
      apiErrorMsg(res, 'Invalid audit filters');
      return;
    }
    for (const name of ['start_timestamp', 'end_timestamp'] as const) {
      const raw = goTextQuery(query, name);
      if (raw === '') continue;
      const parsed = parseGoInt64(raw);
      if (parsed === null || parsed < 0) {
        apiErrorMsg(res, 'Invalid audit time range');
        return;
      }
      if (name === 'start_timestamp') filter.startTimestamp = parsed;
      else filter.endTimestamp = parsed;
    }
    if (filter.endTimestamp > 0 && filter.endTimestamp < filter.startTimestamp) {
      apiErrorMsg(res, 'Invalid audit time range');
      return;
    }
    const rawSuccess = goTextQuery(query, 'success');
    if (rawSuccess !== '') {
      if (rawSuccess !== 'true' && rawSuccess !== 'false') {
        apiErrorMsg(res, 'Invalid audit result');
        return;
      }
      filter.success = rawSuccess === 'true';
    }
    try {
      const result = await this.audits.list(filter, (page.page - 1) * page.page_size, page.page_size, viewerRole);
      apiSuccess(res, { page: page.page, page_size: page.page_size, total: result.total, items: result.items });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/**
 * `strconv.ParseInt(raw, 10, 64)`, with the two failure modes (not a number, out
 * of int64 range) folded into `null`. Values past `Number.MAX_SAFE_INTEGER` but
 * inside int64 keep Go's accept-but-imprecise reading.
 */
function parseGoInt64(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const value = BigInt(raw);
  if (value > 9223372036854775807n || value < -9223372036854775808n) return null;
  return Number(value);
}
