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
 * User-facing OAuth flow controllers.
 *
 * Port of `controller/oauth.go`, `controller/wechat.go`, `controller/telegram.go`
 * (legacy routes) and `controller/email_binding.go`, plus the user binding
 * list/unbind routes (`controller/user.go`).
 */

import type { Request, Response } from 'express';
import { Controller, Delete, Get, Post, Req, Res } from '@nestjs/common';

import { apiErrorStatus, apiErrorMsg, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { newMessage } from '../common/message';
import { USER_STATUS_ENABLED } from '../common/constants';
import { consumeAuthFlow } from '../model/auth-flow';
import type { AuthFlowMatch } from '../model/auth-flow';
import { getStepUpIdentity, getSessionAuthIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { consumeSecurityProof } from '../middleware/secure-verification';
import { writeSecurityOperationError, writeAuthSessionError, recordLoginAudit, completeLoginResponse } from './auth-response';
import { parseAcceptLanguage, translate } from '../i18n';
import { MsgEmailBindingNewValidity, MsgEmailBindingOldValidity, MsgSecurityEventLoginUnlinked } from '../i18n/keys';
import { AuthTokenInvalidError } from '../service/auth-token';
import { AuthorizationService } from '../service/authorization';
import { AuthSessionService } from '../service/auth-session';
import { LoginVerificationService } from '../service/login-verification';
import { SecurityVerificationService, VERIFICATION_SCOPE_ACCOUNT_BIND, VERIFICATION_SCOPE_ACCOUNT_UNBIND } from '../service/security-verification';
import { AuditLogService } from '../service/audit-log';
import { DatabaseService } from '../db/database';
import {
  OAuthFlowService,
  AccountBindingChangedError,
  AccountEmailInvalidError,
  AccountEmailRestrictedError,
  EmailAlreadyTakenError,
  EmailBindingCodeInvalidError,
  EmailBindingDeliveryError,
  EmailBindingLockedError,
  EmailBindingResendWaitError,
  ExternalIdentityAlreadyClaimedError,
  LastLoginMethodError,
  OAuthAccessDeniedError,
  OAuthAccountMismatchError,
  OAuthLegacyBindingNotConfirmedError,
  OAuthProviderError,
  OAuthRegistrationDisabledError,
  OAuthTrustLevelError,
  OAuthUserDeletedError,
  TelegramAccountNotBoundError,
  TelegramOAuthConflictError,
  TelegramOAuthFailedError,
  TelegramOAuthNotConfiguredError,
  VerificationFlowInvalidError,
} from '../service/oauth-flow';

const TELEGRAM_LEGACY_BODY = {
  success: false,
  code: 'TELEGRAM_LEGACY_AUTH_REMOVED',
  message: 'Telegram login has changed. Reload the page and start Telegram OAuth again.',
};

const DEFAULT_ACCESS_DENIED_MESSAGE =
  "Access denied: your account does not meet this provider's access requirements.";

/**
 * `controller/secure_verification.go writeSecurityOperationError` restricted to
 * the errors this controller introduces (the shared helper cannot know them).
 * Unknown errors fall through to the shared mapping, which covers the security
 * verification, auth session, and auth flow error tables.
 *
 * Exported because `controller/verification.ts` rejects the same email-policy
 * errors and must answer them identically.
 */
export function writeOAuthFlowError(req: Request, res: Response, error: unknown): void {
  // Go handleOAuthError: provider failures render their (possibly parameterized)
  // message at HTTP 200 with the message key preserved for the console.
  if (error instanceof OAuthProviderError) {
    res.locals['security_error_code'] = 'OAUTH_PROVIDER_ERROR';
    apiErrorT(res, error.messageKey, error.params);
    return;
  }
  const mapped = oauthFlowErrorCode(error);
  if (mapped !== null) {
    res.locals['security_error_code'] = mapped.code;
    if (mapped.status === 200) {
      apiErrorStatus(res, mapped.status, newMessage(mapped.message), { code: mapped.code });
    } else {
      res.status(mapped.status).json({ success: false, code: mapped.code, message: mapped.message });
    }
    return;
  }
  writeSecurityOperationError(req, res, error);
}

function oauthFlowErrorCode(error: unknown): { status: number; code: string; message: string } | null {
  if (error instanceof AccountEmailInvalidError) {
    return { status: 200, code: 'EMAIL_ADDRESS_REJECTED', message: 'Please enter a valid email address' };
  }
  if (error instanceof AccountEmailRestrictedError) {
    return {
      status: 200,
      code: 'EMAIL_ADDRESS_REJECTED',
      message: "This email address is not allowed by the administrator's email policy.",
    };
  }
  if (error instanceof EmailAlreadyTakenError) {
    return { status: 200, code: 'EMAIL_ALREADY_TAKEN', message: 'This email address is already in use.' };
  }
  if (error instanceof EmailBindingDeliveryError) {
    return {
      status: 200,
      code: 'EMAIL_BINDING_DELIVERY_FAILED',
      message: 'Verification email could not be sent. Start email verification again.',
    };
  }
  if (error instanceof EmailBindingCodeInvalidError) {
    return { status: 200, code: 'EMAIL_BINDING_CODE_INVALID', message: 'Email verification code is incorrect.' };
  }
  if (error instanceof EmailBindingLockedError) {
    return {
      status: 200,
      code: 'EMAIL_BINDING_LOCKED',
      message: 'Too many incorrect codes. Start email verification again.',
    };
  }
  if (error instanceof EmailBindingResendWaitError) {
    return {
      status: 429,
      code: 'EMAIL_BINDING_RESEND_WAIT',
      message: 'Please wait before requesting another verification code.',
    };
  }
  if (error instanceof AccountBindingChangedError) {
    return {
      status: 409,
      code: 'ACCOUNT_SECURITY_STATE_CHANGED',
      message: 'Account bindings have changed. Start this operation again.',
    };
  }
  if (error instanceof LastLoginMethodError) {
    return {
      status: 200,
      code: 'LAST_LOGIN_METHOD',
      message: 'Add another login method before unlinking this account.',
    };
  }
  if (error instanceof TelegramOAuthNotConfiguredError) {
    return {
      status: 200,
      code: 'TELEGRAM_OAUTH_NOT_CONFIGURED',
      message: 'Telegram OAuth is not configured or enabled. Please contact your administrator.',
    };
  }
  if (error instanceof TelegramOAuthConflictError) {
    return {
      status: 200,
      code: 'TELEGRAM_OAUTH_CONFLICT',
      message:
        'The telegram OAuth provider name is reserved. Ask your administrator to rename the conflicting custom provider.',
    };
  }
  if (error instanceof TelegramOAuthFailedError) {
    return { status: 200, code: 'TELEGRAM_OAUTH_FAILED', message: 'Telegram authorization failed. Please try again.' };
  }
  if (error instanceof TelegramAccountNotBoundError) {
    return {
      status: 200,
      code: 'TELEGRAM_ACCOUNT_NOT_BOUND',
      message: 'This Telegram account is not linked. Sign in using another method and link it first.',
    };
  }
  if (error instanceof OAuthAccountMismatchError) {
    return {
      status: 200,
      code: 'OAUTH_ACCOUNT_MISMATCH',
      message: 'The OAuth account does not match the account linked to your profile.',
    };
  }
  if (error instanceof ExternalIdentityAlreadyClaimedError) {
    return { status: 200, code: 'ACCOUNT_ALREADY_BOUND', message: 'This external account is already bound.' };
  }
  if (error instanceof VerificationFlowInvalidError) {
    return { status: 200, code: 'AUTH_FLOW_INVALID', message: 'Verification flow expired' };
  }
  if (error instanceof OAuthUserDeletedError) {
    return { status: 200, code: 'OAUTH_USER_DELETED', message: 'User has been deleted' };
  }
  if (error instanceof OAuthRegistrationDisabledError) {
    return {
      status: 200,
      code: 'OAUTH_REGISTRATION_DISABLED',
      message: 'New user registration has been disabled by administrator',
    };
  }
  if (error instanceof OAuthLegacyBindingNotConfirmedError) {
    return {
      status: 200,
      code: 'OAUTH_LEGACY_BINDING_NOT_CONFIRMED',
      message: `This ${error.provider} account cannot be linked to an existing account automatically, please sign in or register another way and then link ${error.provider} in account settings`,
    };
  }
  if (error instanceof OAuthAccessDeniedError) {
    return { status: 200, code: 'OAUTH_ACCESS_DENIED', message: DEFAULT_ACCESS_DENIED_MESSAGE };
  }
  if (error instanceof OAuthTrustLevelError) {
    return {
      status: 200,
      code: 'OAUTH_TRUST_LEVEL',
      message: 'Linux DO trust level does not meet the minimum required by administrator',
    };
  }
  return null;
}

@Controller('api/oauth')
export class OAuthFlowController {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly loginVerification: LoginVerificationService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
    private readonly oauthFlow: OAuthFlowService,
    private readonly authorization: AuthorizationService,
  ) {}

  // -- POST /api/oauth/state (Go GenerateOAuthCode) --------------------------

  @Post('state')
  async generateOAuthState(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = (req.body ?? {}) as {
      provider?: unknown;
      intent?: unknown;
      aff?: unknown;
      scope?: unknown;
      context?: unknown;
    };
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const intent = typeof body.intent === 'string' ? body.intent : '';
    const affiliate = typeof body.aff === 'string' ? body.aff : '';
    const scope = typeof body.scope === 'string' ? body.scope : undefined;
    const context = typeof body.context === 'object' && body.context !== null
      ? (body.context as Record<string, unknown>)
      : undefined;
    const needsSession = intent === 'bind' || intent === 'verify';
    const identity = getSessionAuthIdentity(res);
    if (needsSession && identity === null) {
      res.locals['security_error_code'] = 'AUTH_UNAUTHORIZED';
      apiErrorStatus(res, 401, newMessage('Sign in to bind an account'));
      return;
    }

    if (intent === 'bind') {
      const auditParams = { provider, success: false, notification_failed: true };
      try {
        const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
          scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
          context: { provider },
        });
        if (authorization === null) return;
        await this.auditLog.recordUserSecurityAudit(req, res, identity?.userId ?? 0, 'user.binding_start', {
          ...auditParams,
          success: true,
        });
        const result = await this.oauthFlow.generateOAuthCode({
          provider,
          intent,
          affiliate,
          identity,
          authorization,
          req,
        });
        if (result.kind === 'flow') {
          apiSuccess(res, {
            flow_token: result.flowToken,
            expires_at: result.expiresAt,
            ...(result.authorizationUrl !== undefined
              ? { authorization_url: result.authorizationUrl }
              : {}),
          });
        } else {
          apiSuccess(res, result.challenge);
        }
      } catch (error) {
        await this.auditLog.recordUserSecurityAudit(req, res, identity?.userId ?? 0, 'user.binding_start', auditParams).catch(() => undefined);
        writeOAuthFlowError(req, res, error);
      }
      return;
    }

    if (intent === 'verify') {
      try {
        const result = await this.oauthFlow.generateOAuthCode({
          provider,
          intent,
          affiliate,
          scope,
          context,
          identity,
          req,
        });
        if (result.kind === 'flow') {
          apiSuccess(res, {
            flow_token: result.flowToken,
            expires_at: result.expiresAt,
            ...(result.authorizationUrl !== undefined
              ? { authorization_url: result.authorizationUrl }
              : {}),
          });
        } else {
          apiSuccess(res, result.challenge);
        }
      } catch (error) {
        writeOAuthFlowError(req, res, error);
      }
      return;
    }

    try {
      const result = await this.oauthFlow.generateOAuthCode({
        provider,
        intent: intent === '' ? 'login' : intent,
        affiliate,
        identity: null,
        req,
      });
      if (result.kind === 'flow') {
        apiSuccess(res, {
          flow_token: result.flowToken,
          expires_at: result.expiresAt,
          ...(result.authorizationUrl !== undefined
            ? { authorization_url: result.authorizationUrl }
            : {}),
        });
      } else {
        apiSuccess(res, result.challenge);
      }
    } catch (error) {
      writeOAuthFlowError(req, res, error);
    }
  }

  // -- GET /api/oauth/wechat (Go WeChatAuth) ---------------------------------

  @Get('wechat')
  async weChatAuth(@Req() req: Request, @Res() res: Response): Promise<void> {
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    try {
      const user = await this.oauthFlow.weChatAuth(code);
      if (user.status !== USER_STATUS_ENABLED) {
        apiErrorMsg(res, 'User has been banned');
        return;
      }
      await this.finishLogin(res, req, user.id, Number(user.auth_version), 'wechat');
    } catch (error) {
      writeOAuthFlowError(req, res, error);
    }
  }

  // -- POST /api/oauth/wechat/bind (Go WeChatBind) ---------------------------

  @Post('wechat/bind')
  async weChatBind(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    const body = (req.body ?? {}) as { code?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const auditParams = { provider: 'wechat', success: false, notification_failed: true };
    try {
      if (!(await this.oauthFlow.weChatAuthEnabled())) {
        writeOAuthFlowError(req, res, new OAuthProviderError(
          '{{provider}} login and registration has not been enabled by administrator',
          { provider: 'WeChat' },
        ));
        return;
      }
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
        context: { provider: 'wechat', code: code.trim() },
      });
      if (authorization === null) return;
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_bind', {
        ...auditParams,
        success: true,
      });
      const result = await this.oauthFlow.weChatBind(identity, code);
      apiSuccess(res, { action: 'bind', notification_warning: result.notificationWarning });
    } catch (error) {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_bind', auditParams).catch(() => undefined);
      writeOAuthFlowError(req, res, error);
    }
  }

  // -- Telegram legacy routes (Go controller/telegram.go TelegramLegacyAuth) --

  @Get('telegram/login')
  telegramLegacyLogin(@Res() res: Response): void {
    res.status(410).json(TELEGRAM_LEGACY_BODY);
  }

  @Post('telegram/bind/start')
  telegramLegacyBindStart(@Res() res: Response): void {
    res.status(410).json(TELEGRAM_LEGACY_BODY);
  }

  @Get('telegram/bind/:flow_token')
  telegramLegacyBindFinish(@Res() res: Response): void {
    res.status(410).json(TELEGRAM_LEGACY_BODY);
  }

  // -- POST /api/oauth/email/bind/* (Go controller/email_binding.go) ---------

  @Post('email/bind/start')
  async emailBindStart(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    const body = (req.body ?? {}) as { email?: unknown };
    const email = typeof body.email === 'string' ? body.email : '';
    const auditParams = { provider: 'email', success: false, notification_failed: true };
    const lang = await this.oauthFlow.accountMailLanguage(
      identity,
      parseAcceptLanguage(req.headers['accept-language'] as string | undefined),
    );
    try {
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
        context: { provider: 'email', email: email.trim().toLowerCase() },
      });
      if (authorization === null) return;
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_start', {
        ...auditParams,
        success: true,
      });
      const data = await this.oauthFlow.startEmailBinding({
        identity,
        authorization,
        email,
        lang,
      });
      apiSuccess(res, {
        flow_token: data.flowToken,
        expires_at: data.expiresAt,
        require_old_code: data.requireOldCode,
        current_email: data.maskedCurrentEmail,
        email: data.maskedEmail,
        new_code_validity: translate(lang, MsgEmailBindingNewValidity),
        old_code_validity: translate(lang, MsgEmailBindingOldValidity),
      });
    } catch (error) {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_start', auditParams).catch(() => undefined);
      writeOAuthFlowError(req, res, error);
    }
  }

  @Post('email/bind/resend')
  async emailBindResend(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    const body = (req.body ?? {}) as { flow_token?: unknown };
    const flowToken = typeof body.flow_token === 'string' ? body.flow_token.trim() : '';
    const auditParams = { provider: 'email', success: false };
    const lang = await this.oauthFlow.accountMailLanguage(
      identity,
      parseAcceptLanguage(req.headers['accept-language'] as string | undefined),
    );
    try {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.email_binding_resend', {
        ...auditParams,
        success: true,
      });
      await this.oauthFlow.resendEmailBinding({ flowToken, lang });
      apiSuccess(res, {
        new_code_validity: translate(lang, MsgEmailBindingNewValidity),
        old_code_validity: translate(lang, MsgEmailBindingOldValidity),
      });
    } catch (error) {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.email_binding_resend', auditParams).catch(() => undefined);
      writeOAuthFlowError(req, res, error);
    }
  }

  @Post('email/bind')
  async emailBind(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    const body = (req.body ?? {}) as {
      flow_token?: unknown;
      email?: unknown;
      new_code?: unknown;
      old_code?: unknown;
    };
    const flowToken = typeof body.flow_token === 'string' ? body.flow_token.trim() : '';
    const email = typeof body.email === 'string' ? body.email : '';
    const newCode = typeof body.new_code === 'string' ? body.new_code : '';
    const oldCode = typeof body.old_code === 'string' ? body.old_code : '';
    const auditParams = { provider: 'email', success: false, notification_failed: true };
    const lang = await this.oauthFlow.accountMailLanguage(
      identity,
      parseAcceptLanguage(req.headers['accept-language'] as string | undefined),
    );
    try {
      const result = await this.oauthFlow.finishEmailBinding({
        identity,
        flowToken,
        email,
        newCode,
        oldCode,
        lang,
      });
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_bind', {
        ...auditParams,
        success: true,
      });
      apiSuccess(res, { notification_warning: result.notificationWarning });
    } catch (error) {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_bind', auditParams).catch(() => undefined);
      writeOAuthFlowError(req, res, error);
    }
  }

  // -- GET /api/oauth/:provider (Go HandleOAuth) ------------------------------

  @Get(':provider')
  async handleOAuth(@Req() req: Request, @Res() res: Response): Promise<void> {
    const provider = typeof req.params['provider'] === 'string' ? req.params['provider'] : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const error = typeof req.query.error === 'string' ? req.query.error : undefined;
    const errorDescription =
      typeof req.query.error_description === 'string' ? req.query.error_description : undefined;
    const identity = getSessionAuthIdentity(res);
    const match: AuthFlowMatch = { purpose: 'oauth', provider };
    try {
      const result = await this.oauthFlow.handleOAuth(
        { provider, code, state, error, errorDescription },
        identity,
        req,
      );
      if (result.kind === 'error') {
        if (result.messageKey !== undefined) {
          apiErrorT(res, result.messageKey, result.params ?? {});
        } else {
          apiErrorMsg(res, result.message);
        }
        return;
      }
      if (result.kind === 'bind') {
        apiSuccessT(res, 'Binding successful', {
          action: 'bind',
          notification_warning: result.notificationWarning,
        });
        return;
      }
      if (result.kind === 'verification') {
        apiSuccess(res, result.proof);
        return;
      }
      // Login: the flow token is single use — consume it before issuing a session.
      await consumeAuthFlow(this.database.main, state.trim(), match);
      if (result.user.status !== USER_STATUS_ENABLED) {
        apiErrorMsg(res, 'User has been banned');
        return;
      }
      if (result.migration !== null) {
        await this.auditLog
          .recordUserSecurityAudit(req, res, result.user.id, 'user.binding_bind', {
            provider: 'github',
            legacy_binding: true,
            success: result.migration.migrated,
            reason: result.migration.reason,
          })
          .catch(() => undefined);
        if (!result.migration.migrated && result.migration.reason === 'no_matching_evidence') {
          throw new OAuthLegacyBindingNotConfirmedError('GitHub');
        }
      }
      await this.finishLogin(res, req, result.user.id, Number(result.user.auth_version), result.loginMethod);
    } catch (error) {
      writeOAuthFlowError(req, res, error);
    }
  }

  /** `controller/user.go setupLogin`: verification challenge or a fresh session. */
  private async finishLogin(
    res: Response,
    req: Request,
    userId: number,
    authVersion: number,
    loginMethod: string,
  ): Promise<void> {
    const challenge = await this.loginVerification.startLoginVerification(
      { id: userId, authVersion },
      loginMethod,
    );
    if (challenge !== null) {
      setAuthNoStore(res);
      apiSuccess(res, challenge);
      return;
    }
    const context = {
      ip: req.ip ?? '',
      userAgent: String(req.headers['user-agent'] ?? ''),
    };
    const bundle =
      authVersion > 0
        ? await this.authSession.createLoginSessionAtAuthVersion(userId, authVersion, loginMethod, context)
        : await this.authSession.createLoginSession(userId, loginMethod, context);
    setAuthNoStore(res);
    await completeLoginResponse(this.database, this.authSession, this.authorization, res, bundle);
    recordLoginAudit(req, res, true, userId);
  }

}

@Controller('api/user/oauth')
export class OAuthBindingController {
  constructor(
    private readonly authSession: AuthSessionService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
    private readonly oauthFlow: OAuthFlowService,
  ) {}

  // -- GET /api/user/oauth/bindings ------------------------------------------

  @Get('bindings')
  async listBindings(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    try {
      const bindings = await this.oauthFlow.listUserOAuthBindings(identity);
      apiSuccess(res, bindings);
    } catch (error) {
      writeOAuthFlowError(req, res, error);
    }
  }

  // -- DELETE /api/user/oauth/bindings/:provider_id ---------------------------

  @Delete('bindings/:provider_id')
  async unbind(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeAuthSessionError(req, res, new AuthTokenInvalidError());
      return;
    }
    const providerIdRaw = req.params['provider_id'] ?? '';
    const providerId = Number(providerIdRaw);
    if (!Number.isInteger(providerId) || providerId <= 0) {
      apiErrorStatus(res, 400, newMessage('Invalid provider id'));
      return;
    }
    const auditParams = { provider_id: providerId, success: false, notification_failed: true };
    try {
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ACCOUNT_UNBIND,
        context: { provider_id: providerId },
      });
      if (authorization === null) return;
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_unbind', {
        ...auditParams,
        success: true,
      });
      const unbound = await this.oauthFlow.unbindUserOAuth(identity, providerId);
      if (unbound !== null && unbound.name !== '') {
        const lang = await this.oauthFlow.accountMailLanguage(
          identity,
          parseAcceptLanguage(req.headers['accept-language'] as string | undefined),
        );
        await this.oauthFlow.notifyAccountSecurityChange(unbound.email, lang, MsgSecurityEventLoginUnlinked, {
          Provider: unbound.name,
        });
      }
      apiSuccess(res, null);
    } catch (error) {
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.binding_unbind', auditParams).catch(() => undefined);
      writeOAuthFlowError(req, res, error);
    }
  }
}
