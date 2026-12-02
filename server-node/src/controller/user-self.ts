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
 * Port of the self-service half of `controller/user.go` — the `selfRoute`
 * entries of `router/api-router.go` that no other Node controller owns (the
 * session, passkey, 2FA, access-token, check-in and OAuth-binding routes live
 * with their own controllers), plus the anonymous `GET /api/user/groups`.
 *
 * The gates themselves are mounted in `src/user.module.ts`, the way Go attaches
 * them where the route is declared. What stays here is the response contract:
 * the fixed English sentences the console translates, the `data` shapes it reads
 * after a login or a password change, and the step-up verification scopes.
 *
 * Password changes and account deletion follow the OWASP guidance carried by
 * `service/security-verification.ts`: the proof is consumed server-side before
 * the write, the auth version moves inside the write transaction, the current
 * session is advanced to that version rather than revoked, and the audit row
 * records the outcome and the method used — never a password, a code or a token.
 */

import { Controller, Delete, Get, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { ROLE_ADMIN_USER } from '../common/constants';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { logText } from '../common/log-text';
import { parseAcceptLanguage } from '../i18n';
import type { Message } from '../common/message';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { getAuthIdentity, getStepUpIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { consumeSecurityProof } from '../middleware/secure-verification';
import { getUserTopUps, searchUserTopUps, type TopUpStore } from '../model/topup';
import { getSelfUserById } from '../model/user';
import { MsgSecurityEventPasswordUpdated } from '../i18n/keys';
import { AuthorizationService } from '../service/authorization';
import { AuditLogService } from '../service/audit-log';
import { AuthSessionService } from '../service/auth-session';
import { AuthTokenInvalidError } from '../service/auth-token';
import { OAuthFlowService } from '../service/oauth-flow';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_ACCOUNT_DELETE,
  VERIFICATION_SCOPE_PASSWORD_CHANGE,
  VERIFICATION_SCOPE_PASSWORD_SET,
} from '../service/security-verification';
import { RedemptionService } from '../service/redemption';
import {
  UserAdminService,
  marshalUserSetting,
  parseRequestURI,
  parseUserSetting,
  sanitizeLikePattern,
  validateUserFields,
} from '../service/user-admin';
import { isPaymentComplianceConfirmed } from '../setting/operation-setting/payment-setting';
import { authRotationData, writeSecurityOperationError } from './auth-response';
import { buildSelfUserData } from './self-user';

/** `controller/user.go` requirePaymentCompliance's fixed sentence. */
const PAYMENT_DISABLED_MESSAGE =
  'Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.';

/** `dto.NotifyType*` (`relaykit/dto/user_settings.go:23`). */
const NOTIFY_TYPES = new Set(['email', 'webhook', 'bark', 'gotify']);

/**
 * `controller/user.go:1276` `getTopUpLock` — one in-flight redemption per user.
 * A `Set` is the whole of it in a single-process runtime: the second request for
 * the same user id is refused instead of racing the redemption row.
 */
const topUpLocks = new Set<number>();

@Controller('api/user')
export class UserSelfController {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly authorization: AuthorizationService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
    private readonly oauthFlow: OAuthFlowService,
    private readonly redemptions: RedemptionService,
    private readonly users: UserAdminService,
  ) {}

  /** `apiRouter.GET("/user/groups", …)` — anonymous, so no identity is required. */
  @Get('groups')
  async groups(@Res() res: Response): Promise<void> {
    await this.writeGroups(res);
  }

  /** `selfRoute.GET("/self/groups", …)` — the same handler for a signed-in user. */
  @Get('self/groups')
  async selfGroups(@Res() res: Response): Promise<void> {
    await this.writeGroups(res);
  }

  /** `controller.GetUserGroups` — usable groups with their ratios and labels. */
  private async writeGroups(res: Response): Promise<void> {
    const userId = (res.locals[CONTEXT_KEY_USER_ID] as number | undefined) ?? 0;
    try {
      apiSuccess(res, await this.users.userGroups(userId));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `selfRoute.GET("/self", controller.GetSelf)`. */
  @Get('self')
  async getSelf(@Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    // Go derives the sidebar permissions and capabilities from the role that
    // authorized this request (`c.GetInt("role")`), not from the row.
    const role = res.locals['role'] as number;
    try {
      const user = await getSelfUserById(this.database.main, userId);
      apiSuccess(res, buildSelfUserData(user, role, this.authorization.capabilities(userId, role)));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `selfRoute.GET("/models", controller.GetUserModels)`. */
  @Get('models')
  async models(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    const group = typeof req.query['group'] === 'string' ? req.query['group'] : '';
    try {
      apiSuccess(res, await this.users.userModels(userId, group));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `selfRoute.GET("/aff", controller.GetAffCode)`. */
  @Get('aff')
  async affCode(@Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    try {
      apiSuccess(res, await this.users.ensureAffCode(userId));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `selfRoute.POST("/aff_transfer", controller.TransferAffQuota)`. */
  @Post('aff_transfer')
  async transferAffQuota(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!isPaymentComplianceConfirmed()) {
      apiErrorT(res, PAYMENT_DISABLED_MESSAGE);
      return;
    }
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    const body = (req.body ?? {}) as { quota?: unknown };
    // Go binds `quota` as an `int`, so an absent field is 0 and the model's
    // minimum-transfer check answers it; a non-number is a bind failure.
    if (body.quota !== undefined && typeof body.quota !== 'number') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const quota = typeof body.quota === 'number' && Number.isFinite(body.quota)
      ? Math.trunc(body.quota)
      : 0;
    try {
      await this.users.transferAffQuota(userId, quota);
    } catch (error) {
      // `controller/user.go:433` — a translated message passes through, anything
      // else becomes the generic transfer failure.
      if (error instanceof Error) {
        apiErrorT(res, 'Transfer failed {{error}}', { error: error.message });
      } else {
        apiError(res, error as Message);
      }
      return;
    }
    apiSuccessT(res, 'Transfer successful', null);
  }

  /** `selfRoute.POST("/topup", controller.TopUp)` — redemption-code recharge. */
  @Post('topup')
  async topUp(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!isPaymentComplianceConfirmed()) {
      apiErrorT(res, PAYMENT_DISABLED_MESSAGE);
      return;
    }
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    if (topUpLocks.has(userId)) {
      apiErrorT(res, 'Top-up is processing, please try again later');
      return;
    }
    topUpLocks.add(userId);
    try {
      const body = (req.body ?? {}) as { key?: unknown };
      if (body.key !== undefined && typeof body.key !== 'string') {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      let quota: number;
      try {
        ({ quota } = await this.redemptions.redeem(userId, typeof body.key === 'string' ? body.key : ''));
      } catch (error) {
        // The failure reason stays server-side: saying which check failed would
        // tell an attacker whether a code exists, is disabled, or is spent. The
        // key itself never reaches the log — it is a bearer credential.
        sysError(logText(
          'failed to redeem a top-up code (user_id=%d error_type=%s)',
          userId,
          error instanceof Error ? error.name : 'unknown',
        ));
        apiErrorT(res, 'Redemption failed, please try again later');
        return;
      }
      apiSuccess(res, quota);
    } finally {
      topUpLocks.delete(userId);
    }
  }

  /** `selfRoute.GET("/topup/self", controller.GetUserTopUps)`. */
  @Get('topup/self')
  async selfTopUps(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    const pageInfo = this.users.pageQuery(queryOf(req));
    const keyword = typeof req.query['keyword'] === 'string' ? req.query['keyword'] : '';
    try {
      const store = this.topUpStore();
      if (keyword === '') {
        apiSuccess(res, await pageBody(await getUserTopUps(store, userId, pageInfo), pageInfo));
        return;
      }
      const pattern = sanitizeLikePattern(keyword);
      if (typeof pattern !== 'string') {
        apiError(res, pattern);
        return;
      }
      apiSuccess(res, await pageBody(await searchUserTopUps(store, userId, pattern, pageInfo), pageInfo));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** `selfRoute.PUT("/self", controller.UpdateSelf)`. */
  @Put('self')
  async updateSelf(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const body: unknown = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const values = body as Record<string, unknown>;
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    const passwordValue = values['password'];
    // Go treats any non-nil, non-empty-string `password` key as a password write.
    const passwordRequested =
      'password' in values &&
      passwordValue !== null &&
      !(typeof passwordValue === 'string' && passwordValue === '');
    if (passwordRequested) {
      await this.changeOwnPassword(req, res, userId, values);
      return;
    }
    if ('sidebar_modules' in values) {
      await this.patchOwnSetting(res, userId, (setting) => {
        if (typeof values['sidebar_modules'] === 'string') setting.sidebar_modules = values['sidebar_modules'];
      });
      return;
    }
    if ('language' in values) {
      await this.patchOwnSetting(res, userId, (setting) => {
        if (typeof values['language'] === 'string') setting.language = values['language'];
      });
      return;
    }
    for (const key of ['username', 'display_name', 'email', 'remark']) {
      if (values[key] !== undefined && typeof values[key] !== 'string') {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
    }
    const invalid = validateUserFields({
      username: typeof values['username'] === 'string' ? values['username'] : '',
      display_name: typeof values['display_name'] === 'string' ? values['display_name'] : '',
      email: typeof values['email'] === 'string' ? values['email'] : '',
      remark: typeof values['remark'] === 'string' ? values['remark'] : '',
    });
    if (invalid !== null) {
      apiErrorT(res, 'Invalid input');
      return;
    }
    try {
      await this.users.updateSelfProfile(
        userId,
        typeof values['username'] === 'string' ? values['username'] : '',
        typeof values['display_name'] === 'string' ? values['display_name'] : '',
      );
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    res.status(200).json({ success: true, message: '' });
  }

  /** `selfRoute.DELETE("/self", controller.DeleteSelf)`. */
  @Delete('self')
  async deleteSelf(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let succeeded = false;
    let revokedAccessTokens = 0;
    try {
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ACCOUNT_DELETE,
      });
      if (authorization === null) return;
      const identity = getStepUpIdentity(res);
      if (identity === null) {
        writeSecurityOperationError(req, res, new AuthTokenInvalidError());
        return;
      }
      revokedAccessTokens = await this.users.deleteUserForSession(identity);
      succeeded = true;
      this.authSession.clearRefreshCookie(res);
      res.status(200).json({ success: true, message: '', data: {} });
    } catch (error) {
      writeSecurityOperationError(req, res, error);
    } finally {
      const params: Record<string, unknown> = { success: succeeded };
      if (succeeded) params['revoked_access_tokens'] = revokedAccessTokens;
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'user.account_delete', params);
    }
  }

  /** `selfRoute.PUT("/setting", controller.UpdateUserSetting)`. */
  @Put('setting')
  async updateSetting(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body: unknown = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const values = body as Record<string, unknown>;
    // Go binds this form into a struct, so a field present with the wrong JSON
    // type is a bind failure, not a silent default.
    const kinds: Record<string, 'string' | 'number' | 'integer' | 'boolean'> = {
      notify_type: 'string',
      quota_warning_threshold: 'number',
      quota_warning_enabled: 'boolean',
      webhook_url: 'string',
      webhook_secret: 'string',
      notification_email: 'string',
      bark_url: 'string',
      gotify_url: 'string',
      gotify_token: 'string',
      gotify_priority: 'integer',
      upstream_model_update_notify_enabled: 'boolean',
      channel_notify_enabled: 'boolean',
      accept_unset_model_ratio_model: 'boolean',
      record_ip_log: 'boolean',
    };
    for (const [key, kind] of Object.entries(kinds)) {
      const value = values[key];
      if (value === undefined) continue;
      const wrong =
        kind === 'string'
          ? typeof value !== 'string'
          : kind === 'boolean'
            ? typeof value !== 'boolean'
            : kind === 'integer'
              ? !Number.isInteger(value)
              : !Number.isFinite(value);
      if (wrong) {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
    }
    const notifyType = typeof values['notify_type'] === 'string' ? values['notify_type'] : '';
    if (!NOTIFY_TYPES.has(notifyType)) {
      apiErrorT(res, 'Invalid warning type');
      return;
    }
    const threshold = typeof values['quota_warning_threshold'] === 'number'
      ? values['quota_warning_threshold']
      : 0;
    if (threshold < 0) {
      apiErrorT(res, 'Reminder threshold cannot be negative');
      return;
    }
    const webhookUrl = stringField(values, 'webhook_url');
    const barkUrl = stringField(values, 'bark_url');
    const gotifyUrl = stringField(values, 'gotify_url');
    const gotifyToken = stringField(values, 'gotify_token');
    const notificationEmail = stringField(values, 'notification_email');
    if (notifyType === 'webhook') {
      if (webhookUrl === '') {
        apiErrorT(res, 'Webhook URL cannot be empty');
        return;
      }
      if (!parseRequestURI(webhookUrl)) {
        apiErrorT(res, 'Invalid Webhook URL');
        return;
      }
    }
    if (notifyType === 'email' && notificationEmail !== '' && !notificationEmail.includes('@')) {
      apiErrorT(res, 'Invalid email address');
      return;
    }
    if (notifyType === 'bark') {
      if (barkUrl === '') {
        apiErrorT(res, 'Bark push URL cannot be empty');
        return;
      }
      if (!parseRequestURI(barkUrl)) {
        apiErrorT(res, 'Invalid Bark push URL');
        return;
      }
      if (!barkUrl.startsWith('https://') && !barkUrl.startsWith('http://')) {
        apiErrorT(res, 'URL must start with http:// or https://');
        return;
      }
    }
    if (notifyType === 'gotify') {
      if (gotifyUrl === '') {
        apiErrorT(res, 'Gotify server URL cannot be empty');
        return;
      }
      if (gotifyToken === '') {
        apiErrorT(res, 'Gotify token cannot be empty');
        return;
      }
      if (!parseRequestURI(gotifyUrl)) {
        apiErrorT(res, 'Invalid Gotify server URL');
        return;
      }
      if (!gotifyUrl.startsWith('https://') && !gotifyUrl.startsWith('http://')) {
        apiErrorT(res, 'URL must start with http:// or https://');
        return;
      }
    }
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number;
    let row: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      row = await this.users.getUserById(userId, true);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    // Start from the saved settings: language, sidebar and billing preference are
    // not this form's to write, and an omitted switch keeps its stored value.
    const setting = parseUserSetting(row.setting);
    setting.notify_type = notifyType;
    setting.quota_warning_threshold = threshold;
    setting.accept_unset_model_ratio_model = booleanField(values, 'accept_unset_model_ratio_model');
    setting.record_ip_log = booleanField(values, 'record_ip_log');
    if (typeof values['quota_warning_enabled'] === 'boolean') {
      setting.quota_warning_enabled = values['quota_warning_enabled'];
    }
    if (row.role >= ROLE_ADMIN_USER) {
      if (typeof values['upstream_model_update_notify_enabled'] === 'boolean') {
        setting.upstream_model_update_notify_enabled = values['upstream_model_update_notify_enabled'];
      }
      if (typeof values['channel_notify_enabled'] === 'boolean') {
        setting.channel_notify_enabled = values['channel_notify_enabled'];
      }
    }
    // Only the chosen channel keeps its configuration.
    setting.webhook_url = '';
    setting.webhook_secret = '';
    setting.notification_email = '';
    setting.bark_url = '';
    setting.gotify_url = '';
    setting.gotify_token = '';
    setting.gotify_priority = 0;
    if (notifyType === 'webhook') {
      setting.webhook_url = webhookUrl;
      setting.webhook_secret = stringField(values, 'webhook_secret');
    } else if (notifyType === 'email') {
      setting.notification_email = notificationEmail;
    } else if (notifyType === 'bark') {
      setting.bark_url = barkUrl;
    } else {
      setting.gotify_url = gotifyUrl;
      setting.gotify_token = gotifyToken;
      const priority = numberField(values, 'gotify_priority', 0);
      // Gotify's usable range is 0-10; anything else falls back to 5.
      setting.gotify_priority = priority < 0 || priority > 10 ? 5 : priority;
    }
    try {
      await this.users.updateUserSetting(userId, marshalUserSetting(setting));
    } catch {
      apiErrorT(res, 'Update failed');
      return;
    }
    apiSuccessT(res, 'Settings updated', null);
  }

  /**
   * `controller.UpdateSelf`'s password branch: step-up identity, the set/change
   * scope decided by whether the account has a password yet, then the write, the
   * notice, and a forward move of the current session.
   */
  private async changeOwnPassword(
    req: Request,
    res: Response,
    userId: number,
    values: Record<string, unknown>,
  ): Promise<void> {
    let succeeded = false;
    let notificationFailed = false;
    try {
      const identity = getStepUpIdentity(res);
      if (identity === null) {
        writeSecurityOperationError(req, res, new AuthTokenInvalidError());
        return;
      }
      const password = values['password'];
      if (typeof password !== 'string') {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      let current: Awaited<ReturnType<UserAdminService['getUserById']>>;
      try {
        current = await this.users.getUserById(identity.userId, true);
      } catch (error) {
        writeSecurityOperationError(req, res, error);
        return;
      }
      const firstPassword = (current.password ?? '') === '';
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: firstPassword ? VERIFICATION_SCOPE_PASSWORD_SET : VERIFICATION_SCOPE_PASSWORD_CHANGE,
      });
      if (authorization === null) return;
      try {
        await this.users.changeUserPassword(
          identity,
          password,
          stringField(values, 'original_password'),
          firstPassword,
        );
      } catch (error) {
        writeSecurityOperationError(req, res, error);
        return;
      }
      succeeded = true;
      const lang = await this.oauthFlow.accountMailLanguage(
        identity,
        parseAcceptLanguage(req.headers['accept-language'] as string | undefined),
      );
      notificationFailed = !(await this.oauthFlow.notifyAccountSecurityChange(
        current.email,
        lang,
        MsgSecurityEventPasswordUpdated,
      ));
      let bundle: Awaited<ReturnType<AuthSessionService['advanceCurrentSessionToUserVersion']>>;
      try {
        bundle = await this.authSession.advanceCurrentSessionToUserVersion(identity, 'password_changed');
      } catch (error) {
        writeSecurityOperationError(req, res, error);
        return;
      }
      res.status(200).json({
        success: true,
        message: '',
        data: {
          ...authRotationData(bundle),
          has_password: true,
          notification_warning: notificationFailed,
        },
      });
    } finally {
      // Go records this audit row with a defer, so a refused or failed change is
      // recorded too. No password ever reaches the row.
      await this.auditLog.recordUserSecurityAudit(req, res, userId, 'user.password_change', {
        success: succeeded,
        notification_failed: notificationFailed,
      });
    }
  }

  /** UpdateSelf's `sidebar_modules` / `language` shortcuts (`model.UpdateUserSetting`). */
  private async patchOwnSetting(
    res: Response,
    userId: number,
    patch: (setting: ReturnType<typeof parseUserSetting>) => void,
  ): Promise<void> {
    let row: Awaited<ReturnType<UserAdminService['getUserById']>>;
    try {
      row = await this.users.getUserById(userId, false);
    } catch (error) {
      apiError(res, asError(error));
      return;
    }
    const setting = parseUserSetting(row.setting);
    patch(setting);
    try {
      await this.users.updateUserSetting(userId, marshalUserSetting(setting));
    } catch {
      apiErrorT(res, 'Update failed');
      return;
    }
    apiSuccessT(res, 'Update successful', null);
  }

  private topUpStore(): TopUpStore {
    return { db: this.database.main, engine: this.database.mainSource.engine };
  }
}

/** `controller.GetAllTopUps` / `GetUserTopUps` — the `pageInfo` response body. */
async function pageBody(
  result: { total: number; items: Record<string, unknown>[] },
  pageInfo: { page: number; page_size: number },
): Promise<Record<string, unknown>> {
  return { page: pageInfo.page, page_size: pageInfo.page_size, total: result.total, items: result.items };
}

function queryOf(req: Request): Record<string, unknown> {
  return req.query as Record<string, unknown>;
}

function stringField(values: Record<string, unknown>, key: string): string {
  return typeof values[key] === 'string' ? values[key] : '';
}

function numberField(values: Record<string, unknown>, key: string, fallback: number): number {
  const value = values[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function booleanField(values: Record<string, unknown>, key: string): boolean {
  return values[key] === true;
}

function asError(error: unknown): Error | Message {
  return error instanceof Error ? error : (error as Message);
}
