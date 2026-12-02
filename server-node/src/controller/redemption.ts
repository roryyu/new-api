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
 * Port of `controller/redemption.go`, bound to the `/api/redemption` group of
 * `router/api-router.go:318` — admin-only, `AdminAuth` on every route and no
 * audit middleware: the audits are handler-side (`controller/audit.go:144`
 * `recordManageAudit`), which the Node manage-audit helper reproduces. The
 * entries carry names, counts and formatted quota — never a redemption code.
 *
 * Route order matters here: `DELETE /invalid` is declared before `DELETE /:id`,
 * because Express matches `:id` against any segment. The redeem side of this
 * table lives at `POST /api/user/topup` in Go (`controller/user.go:1307`) and
 * calls `RedemptionService.redeem`.
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiErrorT, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { formatQuota } from '../logger/logger';
import { getPageQuery } from '../service/token-admin';
import {
  RedemptionInsertError,
  RedemptionOperationError,
  RedemptionService,
  type RedemptionRequestBody,
} from '../service/redemption';
import { AuditLogService } from '../service/audit-log';
import { isPaymentComplianceConfirmed } from '../setting/operation-setting/payment-setting';

/** `strconv.Atoi`, including Go's error text for malformed input. */
function goAtoiParam(raw: string): number {
  if (/^[-+]?[0-9]+$/.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value)) return value;
    throw new Error(`strconv.Atoi: parsing "${raw}": value out of range`);
  }
  throw new Error(`strconv.Atoi: parsing "${raw}": invalid syntax`);
}

/** `strconv.Atoi` with Go's `id, _ :=` discard: a malformed id falls back to 0. */
function goAtoiParamOrZero(raw: string): number {
  try {
    return goAtoiParam(raw);
  } catch {
    return 0;
  }
}

/**
 * The `model.Redemption` JSON binding of `AddRedemption`/`UpdateRedemption`:
 * every field has a zero default, and `count` is the request-only field of
 * `model/redemption.go:22`.
 */
function parseRedemptionRequestBody(body: unknown): RedemptionRequestBody & { count: number } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('invalid request body');
  }
  const raw = body as Record<string, unknown>;
  const intField = (key: string): number => {
    const value = raw[key];
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(key);
    return value;
  };
  const nameValue = raw['name'];
  if (nameValue !== undefined && typeof nameValue !== 'string') throw new TypeError('name');
  return {
    id: intField('id'),
    name: typeof nameValue === 'string' ? nameValue : '',
    status: intField('status'),
    quota: intField('quota'),
    expired_time: intField('expired_time'),
    count: intField('count'),
  };
}

/** `controller/redemption.go:214` — `binding:"required,min=1,max=1000,dive,gt=0"`. */
function parseRedemptionBatchIds(body: unknown): number[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('invalid request body');
  }
  const ids = (body as Record<string, unknown>)['ids'];
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > 1000 ||
    ids.some((entry) => typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0)
  ) {
    throw new TypeError('ids');
  }
  return ids as number[];
}

@Controller('api/redemption')
export class RedemptionController {
  constructor(
    private readonly redemptions: RedemptionService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `GetAllRedemptions`. */
  @Get()
  async getAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const pageInfo = getPageQuery(req.query as Record<string, unknown>);
      apiSuccess(res, await this.redemptions.listRedemptions(pageInfo));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `SearchRedemptions`. */
  @Get('search')
  async search(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const query = req.query as Record<string, unknown>;
      const keyword = typeof query['keyword'] === 'string' ? query['keyword'] : '';
      const status = typeof query['status'] === 'string' ? query['status'] : '';
      const pageInfo = getPageQuery(query);
      apiSuccess(res, await this.redemptions.searchRedemptions(keyword, status, pageInfo));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetRedemption`. */
  @Get(':id')
  async get(@Param('id') rawId: string, @Res() res: Response): Promise<void> {
    try {
      const redemption = await this.redemptions.getRedemption(goAtoiParam(rawId));
      res.status(200).json({ success: true, message: '', data: redemption });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `AddRedemption` — the compliance gate runs before the body is read. */
  @Post()
  async add(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    if (!isPaymentComplianceConfirmed()) {
      apiErrorT(res, 'Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.');
      return;
    }
    let request: RedemptionRequestBody & { count: number };
    try {
      request = parseRedemptionRequestBody(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const keys = await this.redemptions.addRedemption(userId, request, request.count);
      await this.auditLog.recordManageAudit(req, res, userId, userId, 'redemption.create', {
        name: request.name,
        count: request.count,
        quota: formatQuota(request.quota),
      });
      res.status(200).json({ success: true, message: '', data: keys });
    } catch (error) {
      if (error instanceof RedemptionInsertError) {
        // `controller/redemption.go:113` — respond with the keys created so far.
        apiErrorStatus(
          res,
          200,
          newMessage('Failed to create redemption code, please try again later'),
          { data: error.keys },
        );
        return;
      }
      this.writeError(res, error);
    }
  }

  /** `UpdateRedemption` — `?status_only=` toggles the status only. */
  @Put()
  async update(
    @Query('status_only') statusOnlyQuery: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ): Promise<void> {
    let request: RedemptionRequestBody & { count: number };
    try {
      request = parseRedemptionRequestBody(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const redemption = await this.redemptions.updateRedemption(request, (statusOnlyQuery ?? '') !== '');
      res.status(200).json({ success: true, message: '', data: redemption });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `DeleteInvalidRedemption` — used, disabled and expired codes. */
  @Delete('invalid')
  async removeInvalid(@Res() res: Response): Promise<void> {
    try {
      const rows = await this.redemptions.deleteInvalidRedemptions();
      res.status(200).json({ success: true, message: '', data: rows });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `DeleteRedemption` — Go's success body has no `data` key. */
  @Delete(':id')
  async remove(@Param('id') rawId: string, @Res() res: Response): Promise<void> {
    try {
      await this.redemptions.deleteRedemption(goAtoiParamOrZero(rawId));
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `DeleteRedemptionBatch`. */
  @Post('batch')
  async removeBatch(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let ids: number[];
    try {
      ids = parseRedemptionBatchIds(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const count = await this.redemptions.deleteRedemptionBatch(ids);
      await this.auditLog.recordManageAudit(req, res, userId, userId, 'redemption.delete_batch', {
        count,
        total: ids.length,
        requested_redemption_ids: ids,
      });
      apiSuccess(res, count);
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `common.ApiError` / `common.ApiErrorT` — Message errors carry their key. */
  private writeError(res: Response, error: unknown): void {
    if (error instanceof RedemptionOperationError) {
      apiError(res, error.detail);
      return;
    }
    if (error instanceof Error) {
      apiError(res, error);
      return;
    }
    apiError(res, newMessage(String(error)));
  }
}
