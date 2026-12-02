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
 * Port of `controller/token.go`, bound to the `/api/token` group of
 * `router/api-router.go:292` — the same ten endpoints with the same response
 * bodies, including the success replies that carry no `data` key at all
 * (`AddToken`, `DeleteToken`). The audit calls are the handler-side half of
 * `middleware/audit.go:210` `TokenOperationAudit`: the Node audit helper
 * (`src/service/audit-log.ts`) records success rows only, so each handler
 * invokes it after its success response with exactly the allowlisted params
 * Go's middleware would have persisted — ids, names and change lists, never a
 * token key.
 *
 * Route order matters here: `search` and `auto-groups` are declared before the
 * `:id` read, because Express matches `api/token/:id` against every segment.
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorT, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { CONTEXT_KEY_USER_GROUP, CONTEXT_KEY_USER_ID } from '../constant/context';
import {
  getPageQuery,
  TokenAdminService,
  TokenOperationError,
  type TokenAutoGroupsInput,
  type TokenRequestBody,
} from '../service/token-admin';
import { AuditLogService } from '../service/audit-log';

const TOKEN_KEY_VIEW_BATCH_LIMIT = 100;
const TOKEN_KEY_VIEW_AUDIT_ID_LIMIT = 100;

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
 * `controller/token.go:35` `tokenRequest` binding. Go decodes straight into
 * `model.Token`, so every field has a zero default; the outer
 * `AllowUserQuotaQuery *bool` shadows the embedded bool (Go's encoding/json
 * keeps the shallower field), which is why absent and explicit `null` both
 * land as `null` here. `auto_groups` presence is Go's `tokenAutoGroupsInput`:
 * an explicit `null` sets `Set` and clears the list, while an absent field
 * keeps the stored value.
 */
function parseTokenRequestBody(body: unknown): TokenRequestBody {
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
  const boolField = (key: string): boolean => {
    const value = raw[key];
    if (value === undefined) return false;
    if (typeof value !== 'boolean') throw new TypeError(key);
    return value;
  };
  const stringField = (key: string): string => {
    const value = raw[key];
    if (value === undefined) return '';
    if (typeof value !== 'string') throw new TypeError(key);
    return value;
  };
  const allowIpsField = (): string | null => {
    const value = raw['allow_ips'];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new TypeError('allow_ips');
    return value;
  };
  const allowUserQuotaQueryField = (): boolean | null => {
    const value = raw['allow_user_quota_query'];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'boolean') throw new TypeError('allow_user_quota_query');
    return value;
  };
  const autoGroupsField = (): TokenAutoGroupsInput => {
    const value = raw['auto_groups'];
    if (value === undefined) return { set: false, groups: null };
    if (value === null) return { set: true, groups: null };
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      throw new TypeError('auto_groups');
    }
    return { set: true, groups: value as string[] };
  };
  return {
    id: intField('id'),
    name: stringField('name'),
    status: intField('status'),
    expired_time: intField('expired_time'),
    remain_quota: intField('remain_quota'),
    unlimited_quota: boolField('unlimited_quota'),
    model_limits_enabled: boolField('model_limits_enabled'),
    model_limits: stringField('model_limits'),
    allow_ips: allowIpsField(),
    group: stringField('group'),
    cross_group_retry: boolField('cross_group_retry'),
    allow_user_quota_query: allowUserQuotaQueryField(),
    auto_groups: autoGroupsField(),
  };
}

/** `controller/token.go:514` `TokenBatch` — the ids array both batch endpoints bind. */
function parseTokenBatchIds(body: unknown): number[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('invalid request body');
  }
  const ids = (body as Record<string, unknown>)['ids'];
  if (!Array.isArray(ids) || ids.some((entry) => typeof entry !== 'number' || !Number.isSafeInteger(entry))) {
    throw new TypeError('ids');
  }
  return ids as number[];
}

/** `middleware/audit.go:187` `tokenBatchAuditParams` — bounded id list. */
function tokenBatchAuditParams(ids: number[]): Record<string, unknown> {
  const params: Record<string, unknown> = {
    total: ids.length,
    requested_ids: ids.slice(0, TOKEN_KEY_VIEW_AUDIT_ID_LIMIT),
  };
  if (ids.length > TOKEN_KEY_VIEW_AUDIT_ID_LIMIT) params['requested_ids_truncated'] = true;
  return params;
}

@Controller('api/token')
export class TokenController {
  constructor(
    private readonly tokens: TokenAdminService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `GetAllTokens`. */
  @Get()
  async getAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      const pageInfo = getPageQuery(req.query as Record<string, unknown>);
      apiSuccess(res, await this.tokens.listTokens(userId, pageInfo));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `SearchTokens` — declared before the `:id` read. */
  @Get('search')
  async search(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      const query = req.query as Record<string, unknown>;
      const keyword = typeof query['keyword'] === 'string' ? query['keyword'] : '';
      const tokenQuery = typeof query['token'] === 'string' ? query['token'] : '';
      const pageInfo = getPageQuery(query);
      apiSuccess(res, await this.tokens.searchTokens(userId, keyword, tokenQuery, pageInfo));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetTokenAutoGroups`. */
  @Get('auto-groups')
  async autoGroups(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      const contextGroup = (res.locals[CONTEXT_KEY_USER_GROUP] as string | undefined)
        ?? (res.locals['group'] as string | undefined)
        ?? '';
      const userGroup = await this.tokens.requestUserGroup(userId, contextGroup);
      apiSuccess(res, await this.tokens.autoGroupCatalog(userGroup));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetToken`. */
  @Get(':id')
  async get(@Param('id') rawId: string, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      const id = goAtoiParam(rawId);
      apiSuccess(res, await this.tokens.getToken(id, userId));
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /**
   * `GetTokenKey` — the unmasked key. The audit entry carries only the id and
   * name, exactly as `middleware/audit.go:225` records it.
   */
  @Post(':id/key')
  async getKey(@Param('id') rawId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let id: number;
    try {
      id = goAtoiParam(rawId);
    } catch (error) {
      this.writeError(res, error);
      return;
    }
    try {
      const token = await this.tokens.getTokenKey(id, userId);
      apiSuccess(res, { key: token.key });
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'token.key_view', {
        id: token.id,
        name: token.name,
      });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `AddToken` — Go's success body has no `data` key. */
  @Post()
  async add(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let request: TokenRequestBody;
    try {
      request = parseTokenRequestBody(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const userGroup = await this.requestUserGroup(res);
      const created = await this.tokens.addToken(userId, userGroup, request);
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'token.create', {
        id: created.id,
        name: created.name,
      });
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `UpdateToken` — `?status_only=` toggles the status only. */
  @Put()
  async update(
    @Query('status_only') statusOnlyQuery: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let request: TokenRequestBody;
    try {
      request = parseTokenRequestBody(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const statusOnly = (statusOnlyQuery ?? '') !== '';
    const auditParams: Record<string, unknown> = {};
    if (request.id > 0) auditParams['id'] = request.id;
    try {
      const userGroup = await this.requestUserGroup(res);
      const result = await this.tokens.updateToken(userId, userGroup, request, statusOnly);
      auditParams['name'] = request.name;
      if (statusOnly) {
        auditParams['from'] = result.statusFrom;
        auditParams['to'] = result.statusTo;
      } else {
        auditParams['changed_fields'] = result.changedFields;
      }
      apiSuccess(res, result.token);
      await this.auditLog.recordUserSecurityAudit(req, res, userId, statusOnly ? 'token.status_update' : 'token.update', auditParams);
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `DeleteToken` — Go's success body has no `data` key. */
  @Delete(':id')
  async remove(@Param('id') rawId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      const token = await this.tokens.deleteToken(goAtoiParamOrZero(rawId), userId);
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'token.delete', {
        id: token.id,
        name: token.name,
      });
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `DeleteTokenBatch`. */
  @Post('batch')
  async removeBatch(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let ids: number[];
    try {
      ids = parseTokenBatchIds(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    if (ids.length === 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const count = await this.tokens.deleteTokenBatch(ids, userId);
      const auditParams = tokenBatchAuditParams(ids);
      auditParams['count'] = count;
      apiSuccess(res, count);
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'token.delete_batch', auditParams);
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `GetTokenKeysBatch` — Go's audit entry lists the ids, never the keys. */
  @Post('batch/keys')
  async keysBatch(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let ids: number[];
    try {
      ids = parseTokenBatchIds(body);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    if (ids.length === 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    if (ids.length > TOKEN_KEY_VIEW_BATCH_LIMIT) {
      apiErrorT(res, 'Too many items in batch request, maximum is {{max}}', { max: TOKEN_KEY_VIEW_BATCH_LIMIT });
      return;
    }
    try {
      const { keys, returnedIds } = await this.tokens.tokenKeys(ids, userId);
      const auditParams = tokenBatchAuditParams(ids);
      auditParams['count'] = returnedIds.length;
      auditParams['returned_ids'] = returnedIds;
      apiSuccess(res, { keys });
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'token.key_view_batch', auditParams);
    } catch (error) {
      this.writeError(res, error);
    }
  }

  /** `controller/token.go:82` `getTokenRequestUserGroup`'s context fallbacks. */
  private async requestUserGroup(res: Response): Promise<string> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    const contextGroup = (res.locals[CONTEXT_KEY_USER_GROUP] as string | undefined)
      ?? (res.locals['group'] as string | undefined)
      ?? '';
    return this.tokens.requestUserGroup(userId, contextGroup);
  }

  /** `common.ApiError` / `common.ApiErrorT` — Message errors carry their key. */
  private writeError(res: Response, error: unknown): void {
    if (error instanceof TokenOperationError) {
      apiError(res, error.detail);
      return;
    }
    apiError(res, newMessage(error instanceof Error ? error.message : String(error)));
  }
}
