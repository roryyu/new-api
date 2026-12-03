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
 * The administrator half of the user controller, the two console-only
 * top-up routes, and the two admin OAuth-binding routes.
 *
 * This is the route table behind
 * `middleware.AdminAuth()`: the paged user list and search, the paged top-up list
 * and the root-only manual order completion, the read/patch/delete trio, the
 * targeted `manage` dispatch, and binding clear plus OAuth binding list/unbind.
 * Every gate message, response body and audit payload mirrors the original handler —
 * including the places where the original answers with free text (`invalid user id`) rather
 * than a translatable key, and where the delete gate uses `myRole <= target.Role`
 * instead of the `canManageTargetRole` helper the other routes share.
 *
 * Sensitive mutations require a step-up proof for the *target* account
 * (`requireAdminUserProof`), consumed before any write and recorded in the audit
 * row only as the method name. Nothing here logs a password, secret or token.
 */

import { Controller, Delete, Get, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorMsg, apiErrorT, apiSuccess } from '../common/api-response';
import {
  ROLE_ADMIN_USER,
  ROLE_COMMON_USER,
  ROLE_GUEST_USER,
  ROLE_ROOT_USER,
  USER_STATUS_DISABLED,
  USER_STATUS_ENABLED,
  isValidRole,
} from '../common/constants';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { type Message } from '../common/message';
import { DatabaseService } from '../db/database';
import { revokeAllUserSessions } from '../model/user-session';
import { getAllTopUps, searchAllTopUps, type TopUpStore } from '../model/topup';
import { consumeSecurityProof } from '../middleware/secure-verification';
import { withOrderLock } from '../service/payment/epay';
import { AuditLogService, auditContentEN, markAuditLogged } from '../service/audit-log';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
  VERIFICATION_SCOPE_ADMIN_USER_CREATE,
  VERIFICATION_SCOPE_ADMIN_USER_DELETE,
  VERIFICATION_SCOPE_ADMIN_USER_MANAGE,
  VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
} from '../service/security-verification';
import {
  UserAdminService,
  adminUserJson,
  canManageTargetRole,
  manageUserJson,
  resolveUserSort,
  sanitizeLikePattern,
  strconvAtoiError,
  validateUserFields,
  UserQuotaAdjustmentInvalidError,
  UserQuotaPermissionError,
  type UserWriteRequest,
} from '../service/user-admin';

/** `model.LogTypeTopup` — the quota adjustment writes a top-up log row. */
const LOG_TYPE_TOPUP = 1;

@Controller('api/user')
export class UserAdminController {
  constructor(
    private readonly database: DatabaseService,
    private readonly users: UserAdminService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `adminRoute.GET("/", controller.GetAllUsers)` — soft-deleted rows included. */
  @Get()
  async getAllUsers(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = queryOf(req);
    const pageInfo = this.users.pageQuery(query);
    const sort = resolveUserSort(queryString(query['sort_by']), queryString(query['sort_order']));
    try {
      const { total, users } = await this.users.getAllUsers(pageInfo, sort);
      apiSuccess(res, {
        page: pageInfo.page,
        page_size: pageInfo.page_size,
        total,
        items: users.map(adminUserJson),
      });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `adminRoute.GET("/search", controller.SearchUsers)`. */
  @Get('search')
  async searchUsers(@Req() req: Request, @Res() res: Response): Promise<void> {
    const query = queryOf(req);
    // The original implementation ignores an unparseable `role`/`status` and leaves the filter unset.
    const pageInfo = this.users.pageQuery(query);
    const sort = resolveUserSort(queryString(query['sort_by']), queryString(query['sort_order']));
    try {
      const { total, users } = await this.users.searchUsers(
        queryString(query['keyword']),
        queryString(query['group']),
        atoiQuery(query['role']),
        atoiQuery(query['status']),
        pageInfo,
        sort,
      );
      apiSuccess(res, {
        page: pageInfo.page,
        page_size: pageInfo.page_size,
        total,
        items: users.map(adminUserJson),
      });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `adminRoute.GET("/topup", controller.GetAllTopUps)`. */
  @Get('topup')
  async getAllTopUps(@Req() req: Request, @Res() res: Response): Promise<void> {
    const pageInfo = this.users.pageQuery(queryOf(req));
    const keyword = queryString(queryOf(req)['keyword']);
    try {
      const store = this.topUpStore();
      if (keyword === '') {
        const result = await getAllTopUps(store, pageInfo);
        apiSuccess(res, { page: pageInfo.page, page_size: pageInfo.page_size, total: result.total, items: result.items });
        return;
      }
      const pattern = sanitizeLikePattern(keyword);
      if (typeof pattern !== 'string') {
        apiError(res, pattern);
        return;
      }
      const result = await searchAllTopUps(store, pattern, pageInfo);
      apiSuccess(res, { page: pageInfo.page, page_size: pageInfo.page_size, total: result.total, items: result.items });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /**
   * `adminRoute.POST("/topup/complete", controller.AdminCompleteTopUp)` — the
   * manual top-up of an order the gateway never confirmed, under the per-order
   * mutex so two admins cannot credit the same trade number.
   */
  @Post('topup/complete')
  async adminCompleteTopUp(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = req.body as { trade_no?: unknown } | null;
    const tradeNo = typeof body?.trade_no === 'string' ? body.trade_no : '';
    if (tradeNo === '') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      await withOrderLock(tradeNo, () => this.users.manualCompleteTopUp(tradeNo, req.ip ?? ''));
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    apiSuccess(res, null);
  }

  /**
   * `adminRoute.GET("/:id/oauth/bindings", controller.GetUserOAuthBindingsByAdmin)`
   * read-only, so the original implementation gates it on the role comparison alone and answers a bad id
   * with free text.
   */
  @Get(':id/oauth/bindings')
  async getUserOAuthBindingsByAdmin(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') idParam: string,
  ): Promise<void> {
    const userId = parseUserId(idParam);
    if (userId === null) {
      apiErrorMsg(res, 'invalid user id');
      return;
    }
    try {
      const target = await this.users.getUserById(userId, false);
      if (!canManageTargetRole(operatorRole(res), target.role)) {
        apiErrorMsg(res, 'no permission');
        return;
      }
      apiSuccess(res, await this.users.userOAuthBindings(userId));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /**
   * `adminRoute.DELETE("/:id/oauth/bindings/:provider_id", controller.UnbindCustomOAuthByAdmin)`
   * — the admin path clears a custom OAuth binding without touching the account's
   * auth version, so it needs a step-up proof in place of a password recheck.
   */
  @Delete(':id/oauth/bindings/:provider_id')
  async unbindCustomOAuthByAdmin(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') idParam: string,
    @Param('provider_id') providerIdParam: string,
  ): Promise<void> {
    const userId = parseUserId(idParam);
    if (userId === null) {
      apiErrorMsg(res, 'invalid user id');
      return;
    }
    let target: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      target = await this.users.getUserById(userId, false);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    if (!canManageTargetRole(operatorRole(res), target.role)) {
      apiErrorMsg(res, 'no permission');
      return;
    }
    const providerId = parseUserId(providerIdParam);
    if (providerId === null || providerId <= 0) {
      apiErrorT(res, 'Invalid provider ID');
      return;
    }
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
      context: { user_id: userId, provider_id: providerId },
    });
    if (authorization === null) return;
    try {
      await this.users.deleteUserOAuthBinding(userId, providerId);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    await this.auditLog.recordManageAudit(req, res, operatorId(res), userId, 'user.binding_clear', {
      bindingType: 'custom_oauth',
      provider_id: providerId,
      username: target.username,
      verification_method: authorization.method,
    });
    res.status(200).json({ success: true, message: 'success' });
  }

  /**
   * `adminRoute.DELETE("/:id/bindings/:binding_type", controller.AdminClearUserBinding)`
   * The original implementation answers a bad id here with a translatable key, unlike the OAuth routes.
   */
  @Delete(':id/bindings/:binding_type')
  async adminClearUserBinding(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') idParam: string,
    @Param('binding_type') bindingTypeParam: string,
  ): Promise<void> {
    const userId = parseUserId(idParam);
    if (userId === null) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const bindingType = bindingTypeParam.trim().toLowerCase();
    if (bindingType === '') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    let target: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      target = await this.users.getUserById(userId, false);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    if (!canManageTargetRole(operatorRole(res), target.role)) {
      apiErrorT(res, 'No permission to access users of same or higher level');
      return;
    }
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
      context: { user_id: userId, binding_type: bindingType },
    });
    if (authorization === null) return;
    try {
      await this.users.clearUserBinding(userId, bindingType);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    await this.auditLog.recordManageAudit(req, res, operatorId(res), userId, 'user.binding_clear', {
      bindingType,
      username: target.username,
      verification_method: authorization.method,
    });
    res.status(200).json({ success: true, message: 'success' });
  }

  /** `adminRoute.GET("/:id", controller.GetUser)`. */
  @Get(':id')
  async getUser(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') idParam: string,
  ): Promise<void> {
    const userId = parseUserIdStrict(idParam);
    if (userId instanceof Error) {
      apiError(res, userId);
      return;
    }
    try {
      const user = await this.users.getUserById(userId, false);
      if (!canManageTargetRole(operatorRole(res), user.role)) {
        apiErrorT(res, 'No permission to access users of same or higher level');
        return;
      }
      res.status(200).json({
        success: true,
        message: '',
        data: { ...adminUserJson(user), admin_permissions: this.users.capabilities(user.id, user.role) },
      });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /**
   * `adminRoute.POST("/", controller.CreateUser)` — the created account gets the
   * role the operator asked for, never a quota edit, and creating an administrator
   * grants privilege just like promoting one, so it needs a step-up proof.
   */
  @Post()
  async createUser(@Req() req: Request, @Res() res: Response): Promise<void> {
    const input = decodeUserWrite(req.body);
    const username = input === null ? '' : input.username.trim();
    if (input === null || username === '' || input.password === '') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const invalid = validateUserFields(
      { username, display_name: input.display_name, email: input.email, remark: input.remark },
      { password: input.password },
    );
    if (invalid !== null) {
      apiErrorT(res, 'Invalid input {{error}}', { error: invalid });
      return;
    }
    if (!isValidRole(input.role)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const displayName = input.display_name === '' ? username : input.display_name;
    const myRole = operatorRole(res);
    if (input.role >= myRole) {
      apiErrorT(res, 'Cannot create users with permission level equal to or higher than yourself');
      return;
    }
    const auditParams: Record<string, unknown> = { role: input.role };
    if (input.role >= ROLE_ADMIN_USER) {
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_CREATE,
        context: { role: input.role },
      });
      if (authorization === null) return;
      auditParams['verification_method'] = authorization.method;
    }
    let created: { id: number; quotaForNewUser: number; authzTouched: boolean };
    try {
      created = await this.users.createUserInTx(myRole, {
        username,
        password: input.password,
        display_name: displayName,
        role: input.role,
        admin_permissions: input.admin_permissions,
      });
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    if (created.authzTouched) {
      try {
        await this.users.bumpAuthzSync();
      } catch (error) {
        apiError(res, asError(error));
        return;
      }
    }
    // The original implementation ignores FinishInsert's errors: the account exists and the response
    // succeeds regardless of the sidebar seed or bonus log row.
    await this.users.finishInsert(created.id, created.quotaForNewUser);
    auditParams['username'] = username;
    await this.auditLog.recordManageAudit(req, res, operatorId(res), created.id, 'user.create', auditParams);
    res.status(200).json({ success: true, message: '' });
  }

  /**
   * `adminRoute.POST("/manage", controller.ManageUser)` — the dispatch for
   * enable/disable/delete/promote/demote plus the quota adjustment.
   */
  @Post('manage')
  async manageUser(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = req.body as { id?: unknown; action?: unknown; value?: unknown; mode?: unknown } | null;
    if (body === null || typeof body !== 'object') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const id = goInt(body.id);
    const action = typeof body.action === 'string' ? body.action : '';
    const mode = typeof body.mode === 'string' ? body.mode : '';
    const value = manageQuotaValue(body.value);
    const myRole = operatorRole(res);
    if (action === 'add_quota') {
      // The original implementation aborts on a `DecodeJson` error, so an unusable number must never reach
      // the quota adjustment: coercing it to zero would turn an out-of-range
      // override into an empty balance instead of a refusal.
      if (value === null) {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      await this.manageUserQuota(req, res, id, mode, value, myRole);
      return;
    }
    // `DB.Unscoped().Where(&user).First(&user)`: a soft-deleted row is still a
    // target, and `user.Id == 0` is the only existence check.
    const target = await this.users.findManageTarget(id);
    if (target === null) {
      apiErrorT(res, 'User does not exist');
      return;
    }
    if (!canManageTargetRole(myRole, target.role)) {
      apiErrorT(res, 'No permission to update users of same or higher permission level');
      return;
    }
    const change: { role?: number; status?: number } = {};
    if (action === 'disable') {
      if (target.role === ROLE_ROOT_USER) {
        apiErrorT(res, 'Cannot disable super administrator user');
        return;
      }
      change.status = USER_STATUS_DISABLED;
    } else if (action === 'enable') {
      change.status = USER_STATUS_ENABLED;
    } else if (action === 'delete') {
      if (target.role === ROLE_ROOT_USER) {
        apiErrorT(res, 'Cannot delete super administrator account');
        return;
      }
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_DELETE,
        context: { user_id: target.id },
      });
      if (authorization === null) return;
      let revokedAccessTokens: number;
      try {
        revokedAccessTokens = await this.users.softDeleteUser(target.id);
      } catch (error) {
        apiError(res, asError(error));
        return;
      }
      // `InvalidateUserTokensCache` is the Redis token-cache purge; pending in
      // the cache lane, and it never affects this response.
      await this.auditLog.recordManageAudit(req, res, operatorId(res), target.id, 'user.manage', {
        action,
        username: target.username,
        id: target.id,
        verification_method: authorization.method,
        revoked_access_tokens: revokedAccessTokens,
      });
      res.status(200).json({ success: true, message: '' });
      return;
    } else if (action === 'promote') {
      if (myRole !== ROLE_ROOT_USER) {
        apiErrorT(res, 'Regular administrators cannot promote other users to administrator');
        return;
      }
      if (target.role >= ROLE_ADMIN_USER) {
        apiErrorT(res, 'This user is already an administrator');
        return;
      }
      change.role = ROLE_ADMIN_USER;
    } else if (action === 'demote') {
      if (target.role === ROLE_ROOT_USER) {
        apiErrorT(res, 'Cannot demote super administrator user');
        return;
      }
      if (target.role === ROLE_COMMON_USER) {
        apiErrorT(res, 'This user is already a common user');
        return;
      }
      change.role = ROLE_COMMON_USER;
    } else {
      apiErrorT(res, 'Invalid parameters');
      return;
    }

    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_MANAGE,
      context: { user_id: target.id, action },
    });
    if (authorization === null) return;
    let saved: { role: number; status: number };
    try {
      saved = await this.users.applyManageUserChange(target.id, change, action === 'demote');
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    await this.auditLog.recordManageAudit(req, res, operatorId(res), target.id, 'user.manage', {
      action,
      username: target.username,
      id: target.id,
      verification_method: authorization.method,
    });
    res.status(200).json({
      success: true,
      message: '',
      data: manageUserJson(saved.role, saved.status),
    });
  }

  /**
   * `adminRoute.PUT("/", controller.UpdateUser)` — the profile edit. The role in
   * the body is advisory: the original implementation keeps the stored role and rejects a change attempt.
   */
  @Put()
  async updateUser(@Req() req: Request, @Res() res: Response): Promise<void> {
    const input = decodeUserWrite(req.body);
    if (input === null || input.id === 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const username = input.username.trim();
    if (username === '') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    // `StructExcept(&updatedUser, "Password")` — an edit may leave the stored
    // password alone, so its length rules do not apply here.
    const invalid = validateUserFields(
      { username, display_name: input.display_name, email: input.email, remark: input.remark },
      {},
    );
    if (invalid !== null) {
      apiErrorT(res, 'Invalid input {{error}}', { error: invalid });
      return;
    }
    let origin: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      origin = await this.users.getUserById(input.id, false);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    if (input.role !== ROLE_GUEST_USER && input.role !== origin.role) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const myRole = operatorRole(res);
    if (!canManageTargetRole(myRole, origin.role)) {
      apiErrorT(res, 'No permission to update users of same or higher permission level');
      return;
    }
    const updatePassword = input.password !== '';
    const auditParams: Record<string, unknown> = { username: origin.username, id: input.id };
    // Resetting a password or rewriting the admin permission matrix changes what
    // the managed account can do or who can sign in to it.
    if (updatePassword || input.admin_permissions !== null) {
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
        context: { user_id: input.id },
      });
      if (authorization === null) return;
      auditParams['verification_method'] = authorization.method;
      auditParams['password_reset'] = updatePassword;
      auditParams['admin_permissions_updated'] = input.admin_permissions !== null;
    }
    let result: { authChanged: boolean; authzTouched: boolean };
    try {
      result = await this.users.updateUserInTx(
        myRole,
        {
          id: input.id,
          username,
          password: input.password,
          display_name: input.display_name,
          group: input.group,
          remark: input.remark,
        },
        updatePassword,
        input.admin_permissions,
        origin.role,
      );
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    if (result.authzTouched) {
      try {
        await this.users.bumpAuthzSync();
      } catch (error) {
        apiError(res, asError(error));
        return;
      }
    }
    if (result.authChanged) {
      try {
        await revokeAllUserSessions(this.database.main, this.database.mainSource.engine, input.id, 'admin_user_update');
      } catch (error) {
        apiError(res, asError(error));
        return;
      }
    }
    // `PublishUserAuthCache` publishes the new auth-version floor to Redis; it is
    // part of the cache lane and does not change this response.
    await this.auditLog.recordManageAudit(req, res, operatorId(res), input.id, 'user.update', auditParams);
    res.status(200).json({ success: true, message: '' });
  }

  /**
   * `adminRoute.DELETE("/:id", controller.DeleteUser)` — the hard delete. The original implementation uses
   * a plain `myRole <= originUser.Role` comparison here, not `canManageTargetRole`,
   * so a root admin cannot delete itself through this route.
   */
  @Delete(':id')
  async deleteUser(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') idParam: string,
  ): Promise<void> {
    const userId = parseUserIdStrict(idParam);
    if (userId instanceof Error) {
      apiError(res, userId);
      return;
    }
    let origin: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      origin = await this.users.getUserById(userId, false);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    const myRole = operatorRole(res);
    if (myRole <= origin.role) {
      apiErrorT(res, 'No permission to update users of same or higher permission level');
      return;
    }
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_DELETE,
      context: { user_id: origin.id },
    });
    if (authorization === null) return;
    let revokedAccessTokens: number;
    try {
      revokedAccessTokens = await this.users.hardDeleteUser(userId);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    await this.auditLog.recordManageAudit(req, res, operatorId(res), origin.id, 'user.delete', {
      username: origin.username,
      id: origin.id,
      verification_method: authorization.method,
      revoked_access_tokens: revokedAccessTokens,
    });
    res.status(200).json({ success: true, message: '' });
  }

  /**
   * `manageUserQuota` — the audit row is written
   * after the response, with `success` deciding between the rendered adjustment
   * and the original implementation's fixed failure sentence, and the request info carrying no path.
   */
  private async manageUserQuota(
    req: Request,
    res: Response,
    targetUserId: number,
    mode: string,
    value: number,
    myRole: number,
  ): Promise<void> {
    const route = `${req.baseUrl}${req.route?.path ?? req.path}`;
    let action = 'generic';
    const params: Record<string, unknown> = {
      target_user_id: targetUserId,
      mode,
      requested_quota: value,
    };
    if (mode === 'add') action = 'user.quota_add';
    else if (mode === 'subtract') action = 'user.quota_subtract';
    else if (mode === 'override') action = 'user.quota_override';
    else {
      params['action'] = 'add_quota';
      params['method'] = req.method;
      params['route'] = route;
    }
    let success = false;
    try {
      try {
        const adjustment = await this.users.adjustUserQuota(targetUserId, myRole, mode, value);
        params['target_username'] = adjustment.username;
        params['from'] = adjustment.before;
        params['to'] = adjustment.after;
        if (mode !== 'override') params['quota'] = value;
        success = true;
        // The user-visible log row records the same rendered sentence.
        await this.users.recordUserLogRow(adjustment.userId, LOG_TYPE_TOPUP, auditContentEN(action, params), {
          admin_info: this.operatorInfo(req, res),
          op: { action, params },
        });
      } catch (error) {
        const quotaLimitExceeded = !(error instanceof Error) && (error as Message).key === 'Wallet quota limit exceeded';
        if (error instanceof UserQuotaAdjustmentInvalidError) {
          params['failure_reason'] = 'invalid_parameters';
          if ((mode === 'add' || mode === 'subtract') && value <= 0) {
            apiErrorT(res, 'Quota change amount cannot be zero');
          } else {
            apiErrorT(res, 'Invalid parameters');
          }
        } else if (error instanceof UserQuotaPermissionError) {
          params['failure_reason'] = 'permission_denied';
          apiErrorT(res, 'No permission to update users of same or higher permission level');
        } else if (quotaLimitExceeded) {
          params['failure_reason'] = 'quota_limit_exceeded';
          apiError(res, error as Message);
        } else if ((error as { name?: string })?.name === 'UserNotFoundError') {
          params['failure_reason'] = 'target_not_found';
          apiErrorT(res, 'User does not exist');
        } else {
          params['failure_reason'] = 'database_error';
          apiError(res, asError(error));
        }
        return;
      }
      res.status(200).json({ success: true, message: '' });
    } finally {
      const content = success ? auditContentEN(action, params) : 'Failed user quota adjustment';
      await this.auditLog.recordOperationAudit(
        req,
        res,
        operatorId(res),
        action,
        params,
        content,
        { method: req.method, route, path: '', status: res.statusCode, success },
      );
      markAuditLogged(res);
    }
  }

  /** `auditOperatorInfo` — non-secret operator context. */
  private operatorInfo(req: Request, res: Response): Record<string, unknown> {
    const username = res.locals['username'];
    const info: Record<string, unknown> = {};
    const adminId = operatorId(res);
    if (adminId !== 0) info['admin_id'] = adminId;
    if (typeof username === 'string' && username !== '') info['admin_username'] = username;
    const role = operatorRole(res);
    if (role !== 0) info['admin_role'] = role;
    info['auth_method'] = res.locals['use_access_token'] === true ? 'access_token' : 'session';
    return info;
  }

  private topUpStore(): TopUpStore {
    return { db: this.database.main, engine: this.database.mainSource.engine };
  }
}

/** `c.GetInt("role")` for the routes behind `AdminAuth()`. */
function operatorRole(res: Response): number {
  const role = res.locals['role'];
  return typeof role === 'number' ? role : 0;
}

function operatorId(res: Response): number {
  const userId = res.locals[CONTEXT_KEY_USER_ID];
  return typeof userId === 'number' ? userId : 0;
}

/** `strconv.Atoi` for an id whose failure is a distinct response per route. */
function parseUserId(value: string): number | null {
  const parsed = /^[-+]?[0-9]+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** `strconv.Atoi` whose the original implementation error text is what `ApiError` reports. */
function parseUserIdStrict(value: string): number | Error {
  const parsed = parseUserId(value);
  return parsed === null ? strconvAtoiError(value) : parsed;
}

/** `strconv.Atoi` on a query value; the original implementation leaves the filter unset on failure. */
function atoiQuery(value: unknown): number | null {
  return typeof value === 'string' ? parseUserId(value) : null;
}

/** `json.Unmarshal` of a number into the original implementation's `int`: fractions and nulls are rejected. */
function goInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

/**
 * `ManageRequest.Value int`: the original implementation rejects a JSON body whose number will not bind to
 * an `int`, and a number it does bind is later bounded by the wallet limit. A
 * magnitude too large for an exact JS number keeps its sign so that bound is what
 * refuses it.
 */
function manageQuotaValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (!Number.isSafeInteger(value)) return value > 0 ? Number.MAX_VALUE : -Number.MAX_VALUE;
  return value;
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function queryOf(req: Request): Record<string, unknown> {
  return req.query as Record<string, unknown>;
}

function asError(error: unknown): Error | Message {
  return error instanceof Error ? error : (error as Message);
}

/**
 * `common.DecodeJson` into `model.User` for the create/update routes: any field
 * whose JSON type differs from the struct's is a decode failure, and an absent
 * or null field keeps the original implementation's zero value.
 */
function decodeUserWrite(body: unknown): (UserWriteRequest & { id: number }) | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const fields = body as Record<string, unknown>;
  const text = (name: string): string | null => {
    const value = fields[name];
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : null;
  };
  const result: UserWriteRequest & { id: number } = {
    id: 0,
    username: '',
    password: '',
    display_name: '',
    email: '',
    group: '',
    remark: '',
    role: 0,
    admin_permissions: null,
  };
  for (const name of ['username', 'password', 'display_name', 'email', 'group', 'remark'] as const) {
    const value = text(name);
    if (value === null) return null;
    result[name] = value;
  }
  for (const name of ['id', 'role'] as const) {
    const value = fields[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
    result[name] = value;
  }
  const permissions = fields['admin_permissions'];
  if (permissions !== undefined && permissions !== null) {
    if (typeof permissions !== 'object' || Array.isArray(permissions)) return null;
    const normalized: Record<string, Record<string, boolean>> = {};
    for (const [resource, actions] of Object.entries(permissions)) {
      if (typeof actions !== 'object' || actions === null || Array.isArray(actions)) return null;
      const bools: Record<string, boolean> = {};
      for (const [action, allowed] of Object.entries(actions)) {
        if (typeof allowed !== 'boolean') return null;
        bools[action] = allowed;
      }
      normalized[resource] = bools;
    }
    result.admin_permissions = normalized;
  }
  return result;
}
