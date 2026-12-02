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
 * Port of `controller/twofa.go:22-225` — user two-factor (TOTP) management.
 *
 * Routes are `router/api-router.go:138-142` and `:171-172`; their Gin gates
 * (`DisableCache()`, `UserAuth()`, `UserCriticalRateLimit("security-verification")`,
 * `AdminAuth()`, and the step-up proof each handler asks for) are attached in
 * `src/twofa.module.ts` and by `consumeSecurityProof` here, in Go's order.
 *
 * Only the `2fa/...` paths and the administrative `:id/2fa` route are declared
 * in this file, so the `/api/user` CRUD controller cannot collide with them.
 *
 * Nothing here echoes a credential: `status` reports booleans and a count, the
 * `setup` and `backup_codes` responses carry the secret material exactly once as
 * Go does, and every failure path answers with a fixed English key the console
 * translates.
 */

import { Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorStatus, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { ROLE_ROOT_USER } from '../common/constants';
import { unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { DatabaseService } from '../db/database';
import { getStepUpIdentity } from '../middleware/dashboard-auth';
import { consumeSecurityProof } from '../middleware/secure-verification';
import {
  TwoFACodeInvalidError,
  TwoFANotEnabledError,
  TwoFASetupInvalidError,
} from '../model/twofa';
import { UserNotFoundError, getUserCache } from '../model/user';
import { AuditLogService } from '../service/audit-log';
import { AuthTokenInvalidError } from '../service/auth-token';
import { TwoFactorService } from '../service/two-factor';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_2FA_BACKUP_CODES,
  VERIFICATION_SCOPE_2FA_DISABLE,
  VERIFICATION_SCOPE_2FA_SETUP,
  VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE,
} from '../service/security-verification';
import { authRotationData, writeSecurityOperationError } from './auth-response';

/** `controller/twofa.go:17-20` `Verify2FARequest`; `code` is `binding:"required"`. */
interface VerifyTwoFARequest {
  code: string;
  flowToken: string;
}

@Controller('api/user')
export class TwoFactorController {
  constructor(
    private readonly twoFactor: TwoFactorService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `controller/twofa.go:85` `Get2FAStatus`. */
  @Get('2fa/status')
  async status(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.twoFactor.status(res.locals[CONTEXT_KEY_USER_ID] as number));
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }

  /** `controller/twofa.go:22` `Setup2FA` — stage a credential, prove it next. */
  @Post('2fa/setup')
  async setup(@Req() req: Request, @Res() res: Response): Promise<void> {
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_2FA_SETUP,
    });
    const identity = getStepUpIdentity(res);
    if (authorization === null || identity === null) return;
    try {
      const setup = await this.twoFactor.startTwoFASetup(identity, authorization);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.2fa_setup', {});
      apiSuccess(res, setup);
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }

  /** `controller/twofa.go:37` `Enable2FA` — the verified code is what enables the factor. */
  @Post('2fa/enable')
  async enable(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (identity === null) {
      writeSecurityOperationError(req, res, new AuthTokenInvalidError());
      return;
    }
    const request = decodeVerifyRequest(req);
    if (request === null) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const bundle = await this.twoFactor.enableTwoFA(identity, request.flowToken, request.code);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.2fa_enable', {});
      apiSuccess(res, authRotationData(bundle));
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }

  /** `controller/twofa.go:62` `Disable2FA`. */
  @Post('2fa/disable')
  async disable(@Req() req: Request, @Res() res: Response): Promise<void> {
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_2FA_DISABLE,
    });
    const identity = getStepUpIdentity(res);
    if (authorization === null || identity === null) return;
    try {
      const bundle = await this.twoFactor.disableTwoFA(identity);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.2fa_disable_self', {});
      apiSuccessT(res, 'Two-factor authentication disabled', authRotationData(bundle));
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }

  /** `controller/twofa.go:121` `RegenerateBackupCodes` — the codes are shown once. */
  @Post('2fa/backup_codes')
  async backupCodes(@Req() req: Request, @Res() res: Response): Promise<void> {
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_2FA_BACKUP_CODES,
    });
    const identity = getStepUpIdentity(res);
    if (authorization === null || identity === null) return;
    try {
      const { backupCodes, bundle } = await this.twoFactor.regenerateBackupCodes(identity);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.2fa_backup_codes', {});
      apiSuccessT(res, 'Backup codes regenerated successfully', {
        ...authRotationData(bundle),
        backup_codes: backupCodes,
      });
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }
}

@Controller('api/user')
export class TwoFactorAdminController {
  constructor(
    private readonly database: DatabaseService,
    private readonly twoFactor: TwoFactorService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `controller/twofa.go:161` `Admin2FAStats`. */
  @Get('2fa/stats')
  async stats(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.twoFactor.stats());
    } catch (error) {
      writeTwoFactorError(req, res, error);
    }
  }

  /** `controller/twofa.go:176` `AdminDisable2FA`. */
  @Delete(':id/2fa')
  async disable(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') rawId: string,
  ): Promise<void> {
    const userId = parseUserId(rawId);
    if (userId === null) {
      apiErrorT(res, 'Invalid user ID');
      return;
    }
    let target: Awaited<ReturnType<typeof getUserCache>>;
    try {
      target = await getUserCache(this.database.main, userId);
    } catch (error) {
      if (error instanceof UserNotFoundError) {
        apiErrorT(res, 'User does not exist');
        return;
      }
      writeTwoFactorError(req, res, error);
      return;
    }
    // `controller/user.go:383` `canManageTargetRole`: root may act on equals,
    // anyone else only on a strictly lower role.
    const operatorRole = res.locals['role'] as number;
    if (operatorRole !== ROLE_ROOT_USER && operatorRole <= target.role) {
      apiErrorT(res, 'No permission to change the 2FA settings of users at the same or higher level');
      return;
    }
    const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE,
      context: { user_id: userId },
    });
    if (authorization === null) return;
    try {
      await this.twoFactor.adminDisableTwoFA(userId);
    } catch (error) {
      if (error instanceof TwoFANotEnabledError) {
        apiErrorT(res, 'Two-factor authentication is not enabled.');
        return;
      }
      writeTwoFactorError(req, res, error);
      return;
    }
    await this.auditLog.recordManageAudit(
      req,
      res,
      res.locals[CONTEXT_KEY_USER_ID] as number,
      userId,
      'user.2fa_disable',
      { username: target.username, verification_method: authorization.method },
    );
    apiSuccessT(res, 'Two-factor authentication reset', null);
  }
}

/**
 * `common.DecodeJson(c.Request.Body, &req)` plus the `required` tag: a body that
 * is not an object, or carries no code, is the same "Invalid parameters" answer.
 * The engine's JSON parser normally hands over an object; a raw body is decoded
 * here so both spellings behave alike.
 */
function decodeVerifyRequest(req: Request): VerifyTwoFARequest | null {
  let body: unknown = req.body;
  if (Buffer.isBuffer(body)) {
    try {
      body = unmarshal(body.toString('utf8'));
    } catch {
      return null;
    }
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const fields = body as Record<string, unknown>;
  const code = fields['code'];
  const flowToken = fields['flow_token'];
  if (typeof code !== 'string' || code === '') return null;
  if (flowToken !== undefined && flowToken !== null && typeof flowToken !== 'string') return null;
  return { code, flowToken: typeof flowToken === 'string' ? flowToken : '' };
}

/** `strconv.Atoi` with Go's `userId <= 0` rejection folded in. */
function parseUserId(value: string): number | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const userId = Number(value);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

/**
 * `controller/secure_verification.go:102-110` — the two 2FA states that have no
 * error value of their own to carry, then the shared security mapping.
 */
function writeTwoFactorError(req: Request, res: Response, error: unknown): void {
  if (error instanceof TwoFASetupInvalidError) {
    res.locals['security_error_code'] = 'TWOFA_SETUP_INVALID';
    apiErrorStatus(res, 409, newMessage(error.message), { code: 'TWOFA_SETUP_INVALID' });
    return;
  }
  if (error instanceof TwoFACodeInvalidError) {
    res.locals['security_error_code'] = 'TWOFA_CODE_INVALID';
    apiErrorStatus(res, 200, newMessage(error.message), { code: 'TWOFA_CODE_INVALID' });
    return;
  }
  writeSecurityOperationError(req, res, error);
}
