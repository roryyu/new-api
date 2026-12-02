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
 * Port of `controller/usedata.go`, bound to the `/api/data` group of
 * `router/api-router.go:361-367`.
 *
 * Two input rules differ between the halves of this group and both are Go's.
 * The bucket endpoints parse their timestamps leniently — junk or an absent
 * value becomes 0 — and then query `created_at >= start AND created_at <= end`
 * with those zeros, so `GET /api/data/` without an end timestamp legitimately
 * matches nothing. The flow endpoints instead require both bounds above zero and
 * an ordered range before they run anything, and answer with a plain message.
 * The row detail a caller gets is role-based, never parameter-based.
 */

import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorMsg, apiSuccess } from '../common/api-response';
import { ROLE_COMMON_USER } from '../common/constants';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { limitLogTimeRange, goIntQuery, goTextQuery } from './log';
import { QuotaDataQueryService } from '../service/data-quota';

@Controller('api/data')
export class DataController {
  constructor(private readonly quotaData: QuotaDataQueryService) {}

  /** `GetAllQuotaDates` — model buckets, or one named user's when given. */
  @UseGuards(AdminAuthGuard)
  @Get()
  async all(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = req.query as Record<string, unknown>;
    try {
      apiSuccess(res, await this.quotaData.allQuotaDates(
        goIntQuery(query, 'start_timestamp'),
        goIntQuery(query, 'end_timestamp'),
        goTextQuery(query, 'username'),
      ));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetQuotaDatesByUser` — username buckets for the whole deployment. */
  @UseGuards(AdminAuthGuard)
  @Get('users')
  async byUser(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = req.query as Record<string, unknown>;
    try {
      apiSuccess(res, await this.quotaData.quotaDatesByUser(
        goIntQuery(query, 'start_timestamp'),
        goIntQuery(query, 'end_timestamp'),
      ));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetUserQuotaDates` — the caller's buckets, inside the longest log range. */
  @UseGuards(UserAuthGuard)
  @Get('self')
  async self(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = req.query as Record<string, unknown>;
    const endTimestamp = goIntQuery(query, 'end_timestamp');
    const limited = limitLogTimeRange(goIntQuery(query, 'start_timestamp'), endTimestamp);
    if (limited.error !== null) {
      apiError(res, limited.error);
      return;
    }
    try {
      // The id is the session's, so a `user_id` in the query cannot reach another
      // account's buckets.
      apiSuccess(res, await this.quotaData.quotaDatesForUser(userIdOf(res), limited.start, endTimestamp));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetAllFlowQuotaDates` — the flow view at the caller's own role detail level. */
  @UseGuards(AdminAuthGuard)
  @Get('flow')
  async flow(@Req() req: Request, @Res() res: Response): Promise<void> {
    const range = parseFlowQuotaTimeRange(req, res);
    if (range === null) return;
    try {
      apiSuccess(res, await this.quotaData.flowQuotaData(
        range.start,
        range.end,
        goTextQuery(req.query as Record<string, unknown>, 'username'),
        0,
        roleOf(res),
      ));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetUserFlowQuotaDates` — the caller's own flow, forced to the self detail level. */
  @UseGuards(UserAuthGuard)
  @Get('flow/self')
  async flowSelf(@Req() req: Request, @Res() res: Response): Promise<void> {
    const range = parseFlowQuotaTimeRange(req, res);
    if (range === null) return;
    // Go checks the range but queries with the caller's own bounds, so only an
    // over-long window is refused.
    const limited = limitLogTimeRange(range.start, range.end);
    if (limited.error !== null) {
      apiError(res, limited.error);
      return;
    }
    try {
      apiSuccess(res, await this.quotaData.flowQuotaData(range.start, range.end, '', userIdOf(res), ROLE_COMMON_USER));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/**
 * `controller/usedata.go:13` `parseFlowQuotaTimeRange` — both bounds are required
 * to parse and be positive, and the range must be ordered. `null` means the
 * caller already got its error answer.
 */
function parseFlowQuotaTimeRange(req: Request, res: Response): { start: number; end: number } | null {
  const query = req.query as Record<string, unknown>;
  const startTimestamp = goIntQuery(query, 'start_timestamp');
  if (startTimestamp <= 0) {
    apiErrorMsg(res, 'invalid start_timestamp');
    return null;
  }
  const endTimestamp = goIntQuery(query, 'end_timestamp');
  if (endTimestamp <= 0) {
    apiErrorMsg(res, 'invalid end_timestamp');
    return null;
  }
  if (endTimestamp < startTimestamp) {
    apiErrorMsg(res, 'invalid time range');
    return null;
  }
  return { start: startTimestamp, end: endTimestamp };
}

function userIdOf(res: Response): number {
  return typeof res.locals[CONTEXT_KEY_USER_ID] === 'number' ? (res.locals[CONTEXT_KEY_USER_ID] as number) : 0;
}

function roleOf(res: Response): number {
  // `c.GetInt("role")` reads zero when no role was set.
  return typeof res.locals['role'] === 'number' ? (res.locals['role'] as number) : 0;
}
