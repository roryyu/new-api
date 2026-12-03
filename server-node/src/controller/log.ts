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
 * Bound to the `/api/log` group of
 *
 * Two shapes are worth naming before you read the handlers. The list and
 * statistics routes answer with the usual console envelope, but an export is a
 * line-delimited stream: the original implementation writes `application/x-ndjson`, one marshalled
 * `model.Log` per line, newest first, and closes with the API result object as
 * the last line because the status was already sent. There is no CSV writer in
 * this path. The other quirk is the time window: `limitLogTimeRange` clamps a
 * regular user's reach to the configured longest log range, and, because it also
 * fills in a missing start, an export without `start_timestamp` reads only that
 * trailing window on every role.
 *
 * The original implementation puts `AdminAuth` or `UserAuth` on each route of this group rather than
 * on the group, so the privilege floor lives on the handlers as guards: a guard
 * runs after routing and binds to exactly one handler, whereas a module path
 * pattern binds by URL shape and would also answer for its static siblings.
 */

import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorT, apiSuccess } from '../common/api-response';
import { newMessage, type Message } from '../common/message';
import { ROLE_ADMIN_USER, ROLE_ROOT_USER } from '../common/constants';
import { CONTEXT_KEY_USER_ID, CONTEXT_KEY_USER_NAME } from '../constant/context';
import { marshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { statedLang, translate } from '../i18n';
import { MsgTokenInvalid } from '../i18n/keys';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { maxRangeSeconds, getLogSetting } from '../setting/operation-setting/log-setting';
import { CONTEXT_KEY_TOKEN_ID } from '../middleware/token-auth-read-only';
import { getPageQuery } from '../service/token-admin';
import {
  formatLogOtherJson,
  LogQueryError,
  LogQueryService,
  type LogFilter,
  type LogView,
} from '../service/consume-log';

/**
 * `logFilterFromQuery`. `username` and `channel` are read
 * only for an administrator: a self route must never filter by somebody else.
 */
export function logFilterFromQuery(req: Request, admin: boolean): LogFilter {
  const query = req.query as Record<string, unknown>;
  const filter: LogFilter = {
    type: goIntQuery(query, 'type'),
    startTimestamp: goIntQuery(query, 'start_timestamp'),
    endTimestamp: goIntQuery(query, 'end_timestamp'),
    modelName: goTextQuery(query, 'model_name'),
    tokenName: goTextQuery(query, 'token_name'),
    group: goTextQuery(query, 'group'),
    requestId: goTextQuery(query, 'request_id'),
    upstreamRequestId: goTextQuery(query, 'upstream_request_id'),
    username: '',
    channel: 0,
  };
  if (admin) {
    filter.username = goTextQuery(query, 'username');
    filter.channel = goIntQuery(query, 'channel');
  }
  return filter;
}

/**
 * `limitLogTimeRange` — the start of a search kept inside
 * the longest log range. A missing start reaches back over the whole range, and
 * time after now does not count toward it.
 */
export function limitLogTimeRange(startTimestamp: number, endTimestamp: number): { start: number; error: Message | null } {
  const maxRange = maxRangeSeconds();
  let end = Math.floor(Date.now() / 1000);
  if (endTimestamp !== 0) end = Math.min(end, endTimestamp);
  if (startTimestamp === 0) return { start: end - maxRange, error: null };
  if (end - startTimestamp > maxRange) {
    return { start: 0, error: newMessage('The time range cannot exceed {{days}} days', { days: Math.trunc(maxRange / (24 * 60 * 60)) }) };
  }
  return { start: startTimestamp, error: null };
}

/** `c.Query(name)` for a text parameter. */
export function goTextQuery(query: Record<string, unknown>, name: string): string {
  const value = query[name];
  return typeof value === 'string' ? value : '';
}

/** `strconv.Atoi` / `strconv.ParseInt` with the original implementation's `value, _:=` discard: junk reads as 0. */
export function goIntQuery(query: Record<string, unknown>, name: string): number {
  const value = query[name];
  if (typeof value !== 'string' || !/^[+-]?[0-9]+$/.test(value)) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

@Controller('api/log')
export class LogController {
  constructor(private readonly logs: LogQueryService) {}

  /** `GetAllLogs` — every user's logs, newest first, at the caller's visibility. */
  @UseGuards(AdminAuthGuard)
  @Get()
  async getAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    const pageInfo = pageOf(req);
    const role = roleOf(res);
    try {
      const { items, total } = await this.logs.listAll(logFilterFromQuery(req, true), startIdx(pageInfo), pageInfo.page_size);
      // an administrator loses the root-only diagnostics,
      // root keeps them; the raw stored document reaches neither caller.
      for (const item of items) item.other = formatLogOtherJson(item.other, role >= ROLE_ROOT_USER ? 'root' : 'admin');
      apiSuccess(res, { ...pageInfo, total, items });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetLogsStat` — quota over the range, rpm/tpm over the last minute. */
  @UseGuards(AdminAuthGuard)
  @Get('stat')
  async stat(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = req.query as Record<string, unknown>;
    try {
      const stat = await this.logs.stat({
        logType: goIntQuery(query, 'type'),
        startTimestamp: goIntQuery(query, 'start_timestamp'),
        endTimestamp: goIntQuery(query, 'end_timestamp'),
        modelName: goTextQuery(query, 'model_name'),
        username: goTextQuery(query, 'username'),
        tokenName: goTextQuery(query, 'token_name'),
        channel: goIntQuery(query, 'channel'),
        group: goTextQuery(query, 'group'),
      });
      res.status(200).json({ success: true, message: '', data: { quota: stat.quota, rpm: stat.rpm, tpm: stat.tpm } });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetLogsSelfStat` — the same statistics for the caller's own username. */
  @UseGuards(UserAuthGuard)
  @Get('self/stat')
  async selfStat(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = req.query as Record<string, unknown>;
    let startTimestamp = goIntQuery(query, 'start_timestamp');
    const endTimestamp = goIntQuery(query, 'end_timestamp');
    if (roleOf(res) < ROLE_ADMIN_USER) {
      const limited = limitLogTimeRange(startTimestamp, endTimestamp);
      if (limited.error !== null) {
        apiError(res, limited.error);
        return;
      }
      startTimestamp = limited.start;
    }
    try {
      // The original implementation filters the self statistics by the authenticated username string, not
      // by id, so an account renamed since the log row was written falls out.
      const stat = await this.logs.stat({
        logType: goIntQuery(query, 'type'),
        startTimestamp,
        endTimestamp,
        modelName: goTextQuery(query, 'model_name'),
        username: typeof res.locals[CONTEXT_KEY_USER_NAME] === 'string' ? (res.locals[CONTEXT_KEY_USER_NAME] as string) : '',
        tokenName: goTextQuery(query, 'token_name'),
        channel: goIntQuery(query, 'channel'),
        group: goTextQuery(query, 'group'),
      });
      res.status(200).json({ success: true, message: '', data: { quota: stat.quota, rpm: stat.rpm, tpm: stat.tpm } });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetUserLogs` — the caller's own logs; the id comes from the session only. */
  @UseGuards(UserAuthGuard)
  @Get('self')
  async self(@Req() req: Request, @Res() res: Response): Promise<void> {
    const pageInfo = pageOf(req);
    const filter = logFilterFromQuery(req, false);
    if (roleOf(res) < ROLE_ADMIN_USER) {
      const limited = limitLogTimeRange(filter.startTimestamp, filter.endTimestamp);
      if (limited.error !== null) {
        apiError(res, limited.error);
        return;
      }
      filter.startTimestamp = limited.start;
    }
    try {
      const { items, total } = await this.logs.listUser(userIdOf(res), filter, startIdx(pageInfo), pageInfo.page_size);
      apiSuccess(res, { ...pageInfo, total, items });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `ExportAllLogs` — every user's logs matching the search, as NDJSON. */
  @UseGuards(AdminAuthGuard)
  @Get('export')
  async exportAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.exportLogs(req, res, logFilterFromQuery(req, true), true);
  }

  /** `ExportUserLogs` — the caller's own logs, when a regular user may export at all. */
  @UseGuards(UserAuthGuard)
  @Get('self/export')
  async exportSelf(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (roleOf(res) < ROLE_ADMIN_USER && !getLogSetting().userExportEnabled) {
      apiErrorT(res, 'Log export is disabled');
      return;
    }
    await this.exportLogs(req, res, logFilterFromQuery(req, false), false);
  }

  /**
   * `SearchAllLogs`, deprecated upstream: the shipped console no longer calls it
   * and the original implementation answers with a fixed failure. Kept registered so a stale client gets
   * the same reply rather than a route miss.
   */
  @UseGuards(AdminAuthGuard)
  @Get('search')
  search(@Res() res: Response): void {
    apiErrorT(res, 'This API is deprecated');
  }

  /** `SearchUserLogs`, deprecated, exactly as `SearchAllLogs`. */
  @UseGuards(UserAuthGuard)
  @Get('self/search')
  searchSelf(@Res() res: Response): void {
    apiErrorT(res, 'This API is deprecated');
  }

  /**
   * `GetLogByKey` — the history of the token that authenticated this request,
   * behind `middleware.TokenAuthReadOnly()` plus the group's `CORS()` and
   * `CriticalRateLimit()` (mounted in `PublicInfoModule.configure`).
   */
  @Get('token')
  async byToken(@Req() req: Request, @Res() res: Response): Promise<void> {
    const tokenId = typeof res.locals[CONTEXT_KEY_TOKEN_ID] === 'number' ? (res.locals[CONTEXT_KEY_TOKEN_ID] as number) : 0;
    if (tokenId === 0) {
      const lang = statedLang({
        userSettingLoaded: false,
        acceptLanguage: typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined,
      });
      res.status(200).json({ success: false, message: translate(lang, MsgTokenInvalid) });
      return;
    }
    try {
      const items = await this.logs.listByTokenId(tokenId);
      res.status(200).json({ success: true, message: '', data: items });
    } catch (error) {
      res.status(200).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * `exportLogs`. One export per user at a time, the whole
   * result inside the longest log range, then a row per line and a final result
   * line. The original implementation marshals the trailing object from a map, so its keys come out sorted.
   */
  private async exportLogs(req: Request, res: Response, filter: LogFilter, all: boolean): Promise<void> {
    const limited = limitLogTimeRange(filter.startTimestamp, filter.endTimestamp);
    if (limited.error !== null) {
      apiError(res, limited.error);
      return;
    }
    filter.startTimestamp = limited.start;

    const userId = userIdOf(res);
    const lock = await this.logs.acquireExportLock(userId);
    if (lock.kind === 'error') {
      sysError(logText('failed to lock log export: %s', lock.error instanceof Error ? lock.error.message : String(lock.error)));
      apiErrorT(res, 'Failed to export logs');
      return;
    }
    if (lock.kind === 'busy') {
      apiErrorT(res, 'Another log export is running. Try again after it finishes.');
      return;
    }

    try {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.status(200);

      let count = 0;
      const writeRow = (log: LogView): boolean => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(`${marshal(log)}\n`);
        count += 1;
        return true;
      };
      try {
        if (all) await this.logs.streamAll(filter, roleOf(res), writeRow);
        else await this.logs.streamUser(userId, filter, writeRow);
      } catch (error) {
        sysError(logText('failed to export logs: %s', error instanceof Error ? error.message : String(error)));
        writeJsonLine(res, { success: false, message: 'Failed to export logs', message_key: 'Failed to export logs' });
        return;
      }
      if (!res.writableEnded && !res.destroyed) writeJsonLine(res, { success: true, message: '', data: { count } });
      res.end();
    } finally {
      lock.release();
    }
  }

  /** `common.ApiError` / `common.ApiErrorT`: a query failure keeps its key. */
  private writeError(res: Response, error: unknown): void {
    if (error instanceof LogQueryError) {
      apiError(res, error.detail);
      return;
    }
    // A plain error renders as free text with no message key, which is what the original implementation's
    // `errors.As(err, &message)` fails to find.
    apiError(res, error instanceof Error ? error : new Error(String(error)));
  }
}

/** The result object of an export line, with the original implementation's map key ordering. */
function writeJsonLine(res: Response, value: Record<string, unknown>): void {
  res.write(`${marshal(value, true)}\n`);
}

/** `common.GetPageQuery`, with the `start_idx` the original implementation's queries offset by. */
function pageOf(req: Request): { page: number; page_size: number } {
  const pageInfo = getPageQuery(req.query as Record<string, unknown>);
  return { page: pageInfo.page, page_size: pageInfo.page_size };
}

function startIdx(pageInfo: { page: number; page_size: number }): number {
  return (pageInfo.page - 1) * pageInfo.page_size;
}

function roleOf(res: Response): number {
  return typeof res.locals['role'] === 'number' ? (res.locals['role'] as number) : 0;
}

function userIdOf(res: Response): number {
  return typeof res.locals[CONTEXT_KEY_USER_ID] === 'number' ? (res.locals[CONTEXT_KEY_USER_ID] as number) : 0;
}
