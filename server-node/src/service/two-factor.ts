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
 * Port of the user two-factor (TOTP) management flow.
 *
 * Sources: `service/twofa.go:11-66` (`TwoFASetup`, `StartTwoFASetup`,
 * `FinishTwoFASetup`), `model/twofa_enrollment.go:15-114` (the enrollment flow
 * token), `model/twofa.go:144-274` (backup-code replacement and disable),
 * `model/twofa.go:340-363` (statistics), `common/totp.go:26-151` (secret,
 * backup-code and otpauth generation) and `controller/twofa.go:22-225` for the
 * behaviour each entry point must present.
 *
 * The properties this service exists to keep:
 *
 * - A factor is never enabled before a code has been verified. `startTwoFASetup`
 *   stages a disabled pending row plus its recovery codes and hands out a flow
 *   token; only `enableTwoFA` flips `is_enabled`, and it does so in the same
 *   transaction that consumes that token and advances `users.auth_version`
 *   (`model/twofa_enrollment.go:70-114`).
 * - The flow token is single-use and expiring. Consumption is a
 *   `consumed_at IS NULL AND expires_at > now()` claim, and a rejected code
 *   rolls the whole transaction back so the same token may be retried — the
 *   retry behaviour of `model/twofa_enrollment.go:68-69`.
 * - The pending secret is never trusted from the payload: the payload carries an
 *   HMAC of it under `twofa-enrollment:` + `SessionSecret`
 *   (`model/twofa_enrollment.go:53`), compared in constant time before the code
 *   is checked, so a swapped or re-created row cannot be approved.
 * - `two_fas.secret` holds the base32 secret exactly as Go writes it and is
 *   `json:"-"` there; it leaves this process only in the `setup` response, and
 *   backup codes only in the `setup` and `backup_codes` responses, once each.
 *   Audit rows and logs carry no secret material.
 */

import { Injectable } from '@nestjs/common';

import { generateHMACWithKey, hmacEqual } from '../common/crypto';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sessionSecret } from '../common/session-secret';
import { sysError } from '../common/sys-log';
import {
  VerificationCodeError,
  generateBackupCodes,
  generateQRCodeData,
  generateTOTPSecret,
  validateNumericCode,
  validateTOTPCode,
} from '../common/totp';
import { DatabaseService } from '../db/database';
import {
  AUTH_FLOW_PURPOSE_2FA_SETUP,
  AuthFlowError,
  AuthFlowInvalidError,
  consumeAuthFlowWithAction,
  createAuthFlow,
  getAuthFlow,
  type AuthFlowAuthorization,
  type AuthFlowRecord,
  type AuthSessionIdentity,
} from '../model/auth-flow';
import {
  TwoFACodeInvalidError,
  TwoFASetupInvalidError,
  disableTwoFA,
  disableTwoFAForSession,
  getTwoFAByUserId,
  getUnusedBackupCodeCount,
  isTwoFALocked,
  replaceBackupCodesForSession,
  replaceBackupCodesWithTx,
  twoFAStats,
} from '../model/twofa';
import { getUserCache, incrementUserAuthVersionWithTx } from '../model/user';
import { publishUserCache } from '../model/auth-cache-port';
import { revokeAllUserSessions, validateAuthSessionWithTx } from '../model/user-session';
import { lockForUpdate } from '../model/sql-lock';
import { AuthSessionService, type AuthBundle } from './auth-session';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_2FA_SETUP,
  TwoFAAlreadyEnabledError,
} from './security-verification';

/** `service/twofa.go:35` — a setup that is not confirmed within five minutes dies. */
const TWO_FA_SETUP_TTL_MS = 5 * 60 * 1000;

/** `common/constants.go:15` `SystemName`, the issuer used when the option is unset. */
const DEFAULT_SYSTEM_NAME = 'New API';

/** `model/twofa_enrollment.go:15-19` `twoFAEnrollmentPayload`. */
interface TwoFAEnrollmentPayload {
  twofa_id: number;
  secret_hash: string;
  authorization?: {
    proof_id: number;
    user_id: number;
    session_id: string;
    auth_version: number;
    session_version: number;
    scope: string;
    context_hash: string;
    method: string;
  };
}

/** `service/twofa.go:11-17` `TwoFASetup` — the response body of `2fa/setup`. */
export interface TwoFASetupData {
  secret: string;
  qr_code_data: string;
  backup_codes: string[];
  flow_token: string;
  expires_at: number;
}

@Injectable()
export class TwoFactorService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly securityVerification: SecurityVerificationService,
  ) {}

  /**
   * `service/twofa.go:19` `StartTwoFASetup`. The factor is only staged here: the
   * caller still has to prove it holds the secret with a verified code.
   */
  async startTwoFASetup(
    identity: AuthSessionIdentity,
    authorization: AuthFlowAuthorization,
  ): Promise<TwoFASetupData> {
    await this.securityVerification.validateFlowAuthorization(
      identity,
      { scope: VERIFICATION_SCOPE_2FA_SETUP },
      authorization,
    );
    const user = await getUserCache(this.database.main, identity.userId);
    const secret = generateTOTPSecret();
    const backupCodes = generateBackupCodes();
    const expiresAt = new Date(Date.now() + TWO_FA_SETUP_TTL_MS);
    const flowToken = await this.createEnrollment(identity, authorization, secret, backupCodes, expiresAt);
    return {
      secret,
      qr_code_data: generateQRCodeData(secret, user.username, await this.issuer()),
      backup_codes: backupCodes,
      flow_token: flowToken,
      expires_at: Math.floor(expiresAt.getTime() / 1000),
    };
  }

  /**
   * `service/twofa.go:43` `FinishTwoFASetup`, followed by the session rotation
   * `controller/twofa.go:52` asks for. A code that fails verification leaves the
   * setup usable, because the consuming transaction rolls back.
   */
  async enableTwoFA(
    identity: AuthSessionIdentity,
    flowToken: string,
    code: string,
  ): Promise<AuthBundle | null> {
    await this.finishTwoFASetup(identity, flowToken, code);
    return this.authSession.advanceCurrentSessionToUserVersion(identity, 'twofa_enabled');
  }

  /** `controller/twofa.go:68-72` — remove the factor and rotate the session. */
  async disableTwoFA(identity: AuthSessionIdentity): Promise<AuthBundle | null> {
    await disableTwoFAForSession(this.database.main, this.database.mainSource.engine, identity);
    return this.authSession.advanceCurrentSessionToUserVersion(identity, 'twofa_disabled');
  }

  /**
   * `controller/twofa.go:121-153`. The new codes are returned here and nowhere
   * else: only their bcrypt hashes are stored, and the previous set is retired
   * in the same transaction that advances the auth version.
   */
  async regenerateBackupCodes(identity: AuthSessionIdentity): Promise<{
    backupCodes: string[];
    bundle: AuthBundle | null;
  }> {
    const backupCodes = generateBackupCodes();
    try {
      await replaceBackupCodesForSession(
        this.database.main,
        this.database.mainSource.engine,
        identity,
        backupCodes,
      );
    } catch (error) {
      sysError(logText(
        'failed to save backup codes: %s',
        error instanceof Error ? error.message : String(error),
      ));
      throw error;
    }
    const bundle = await this.authSession.advanceCurrentSessionToUserVersion(
      identity,
      'twofa_backup_codes_regenerated',
    );
    return { backupCodes, bundle };
  }

  /** `controller/twofa.go:85-118` `Get2FAStatus` — state, never the secret. */
  async status(userId: number): Promise<Record<string, unknown>> {
    const status: Record<string, unknown> = { enabled: false, locked: false };
    const twoFA = await getTwoFAByUserId(this.database.main, userId);
    if (!twoFA) return status;
    status['enabled'] = twoFA.isEnabled;
    status['locked'] = isTwoFALocked(twoFA);
    if (!twoFA.isEnabled) return status;
    try {
      status['backup_codes_remaining'] = await getUnusedBackupCodeCount(this.database.main, userId);
    } catch (error) {
      sysError(logText(
        'failed to count backup codes: %s',
        error instanceof Error ? error.message : String(error),
      ));
    }
    return status;
  }

  /** `controller/twofa.go:162` `Admin2FAStats`. */
  async stats(): Promise<Record<string, unknown>> {
    return twoFAStats(this.database.main);
  }

  /**
   * `controller/twofa.go:206-217`: drop the factor and invalidate every session
   * of the target account. The auth version already moved inside the disable
   * transaction, so access tokens issued under the old configuration fail too.
   */
  async adminDisableTwoFA(userId: number): Promise<void> {
    await disableTwoFA(this.database.main, this.database.mainSource.engine, userId);
    await revokeAllUserSessions(
      this.database.main,
      this.database.mainSource.engine,
      userId,
      'admin_twofa_disabled',
    );
  }

  /**
   * `model/twofa_enrollment.go:23` `CreateTwoFAEnrollment`. Re-running setup
   * replaces the previous pending credential and its codes, so an abandoned
   * setup cannot leave a second secret live.
   */
  private async createEnrollment(
    identity: AuthSessionIdentity,
    authorization: AuthFlowAuthorization,
    secret: string,
    backupCodes: string[],
    expiresAt: Date,
  ): Promise<string> {
    const engine = this.database.mainSource.engine;
    let flowToken = '';
    await this.database.main.$transaction(async (tx) => {
      if (!sameIdentity(identity, authorization)) throw new TwoFASetupInvalidError();
      await validateAuthSessionWithTx(tx, engine, identity);
      const locked = (await lockForUpdate(
        tx,
        engine,
        'two_fas',
        'user_id = ? AND deleted_at IS NULL',
        [identity.userId],
      )) > 0;
      const existing = locked
        ? await tx.twoFA.findFirst({ where: { user_id: identity.userId, deleted_at: null } })
        : null;
      if (existing !== null && existing.is_enabled) throw new TwoFAAlreadyEnabledError();
      // Go deletes a stale pending row `Unscoped()`; a repeat setup must not
      // leave a second secret behind for the unique index to collide with.
      if (existing !== null) await tx.twoFA.deleteMany({ where: { id: existing.id } });
      const now = new Date();
      const pending = await tx.twoFA.create({
        data: {
          user_id: identity.userId,
          secret,
          is_enabled: false,
          failed_attempts: 0,
          created_at: now,
          updated_at: now,
        },
      });
      await replaceBackupCodesWithTx(tx, identity.userId, backupCodes);
      const payload: TwoFAEnrollmentPayload = {
        twofa_id: pending.id,
        secret_hash: enrollmentSecretHash(secret),
        authorization: {
          proof_id: authorization.proofId,
          user_id: authorization.userId,
          session_id: authorization.sessionId,
          auth_version: authorization.userAuthVersion,
          session_version: authorization.sessionVersion,
          scope: authorization.scope,
          context_hash: authorization.contextHash,
          method: authorization.method,
        },
      };
      const created = await createAuthFlow(tx, {
        purpose: AUTH_FLOW_PURPOSE_2FA_SETUP,
        userId: identity.userId,
        sessionId: identity.sessionId,
        payload: marshal(payload),
        expiresAt,
      });
      flowToken = created.token;
    });
    return flowToken;
  }

  /**
   * `service/twofa.go:43-66`: read the flow without spending it, re-check the
   * authorisation stored in it, then consume and activate atomically.
   */
  private async finishTwoFASetup(
    identity: AuthSessionIdentity,
    flowToken: string,
    code: string,
  ): Promise<void> {
    let flow: AuthFlowRecord;
    try {
      flow = await getAuthFlow(this.database.main, flowToken, {
        purpose: AUTH_FLOW_PURPOSE_2FA_SETUP,
        userId: identity.userId,
        sessionId: identity.sessionId,
      });
    } catch (error) {
      // Unknown, expired and already-spent tokens give one answer: start the
      // setup again. The client is not told which case it hit.
      if (error instanceof AuthFlowError) throw new TwoFASetupInvalidError();
      throw error;
    }
    try {
      await this.securityVerification.validateFlowAuthorization(
        identity,
        { scope: VERIFICATION_SCOPE_2FA_SETUP },
        readEnrollmentPayload(flow.payload).authorization,
      );
    } catch (error) {
      if (error instanceof AuthFlowInvalidError) throw new TwoFASetupInvalidError();
      throw error;
    }
    await this.enableEnrollment(identity, flowToken, code);
  }

  /** `model/twofa_enrollment.go:70-114` `EnableTwoFAEnrollment`, on one transaction. */
  private async enableEnrollment(
    identity: AuthSessionIdentity,
    flowToken: string,
    code: string,
  ): Promise<void> {
    let cleanCode: string;
    try {
      cleanCode = validateNumericCode(code);
    } catch (error) {
      if (error instanceof VerificationCodeError) throw new TwoFACodeInvalidError();
      throw error;
    }
    const engine = this.database.mainSource.engine;
    try {
      await this.database.main.$transaction(async (tx) => {
        await consumeAuthFlowWithAction(
          tx,
          flowToken,
          {
            purpose: AUTH_FLOW_PURPOSE_2FA_SETUP,
            userId: identity.userId,
            sessionId: identity.sessionId,
          },
          async (flowTx, flow) => {
            const payload = readEnrollmentPayload(flow.payload);
            if (payload.authorization === null || !sameIdentity(identity, payload.authorization)) {
              throw new TwoFASetupInvalidError();
            }
            await validateAuthSessionWithTx(flowTx, engine, identity);
            if ((await lockForUpdate(flowTx, engine, 'two_fas', 'id = ? AND user_id = ? AND deleted_at IS NULL', [
              payload.twofaId,
              identity.userId,
            ])) === 0) {
              throw new TwoFASetupInvalidError();
            }
            const pending = await flowTx.twoFA.findFirst({
              where: { id: payload.twofaId, user_id: identity.userId, deleted_at: null },
            });
            if (pending === null || pending.is_enabled) throw new TwoFASetupInvalidError();
            if (!hmacEqual(payload.secretHash, enrollmentSecretHash(pending.secret))) {
              throw new TwoFASetupInvalidError();
            }
            if (!validateTOTPCode(pending.secret, cleanCode)) throw new TwoFACodeInvalidError();
            await incrementUserAuthVersionWithTx(flowTx, engine, identity.userId);
            await flowTx.twoFA.updateMany({
              where: { id: pending.id, deleted_at: null },
              data: { is_enabled: true, failed_attempts: 0, locked_until: null, updated_at: new Date() },
            });
          },
        );
      });
    } catch (error) {
      if (error instanceof AuthFlowError) throw new TwoFASetupInvalidError();
      throw error;
    }
    await publishUserCache(this.database.main, identity.userId);
  }

  /** `common/totp.go:116` `Get2FAIssuer`, from the persisted system name. */
  private async issuer(): Promise<string> {
    const row = await this.database.main.option.findUnique({
      where: { key: 'SystemName' },
      select: { value: true },
    });
    const value = row?.value.trim() ?? '';
    return value === '' ? DEFAULT_SYSTEM_NAME : value;
  }
}

/**
 * `model/twofa_enrollment.go:53` — the key label is part of the HMAC domain, so
 * it stays the literal Go uses. The value is a comparison token, never a secret.
 */
function enrollmentSecretHash(secret: string): string {
  return generateHMACWithKey(
    Buffer.from(`twofa-enrollment:${sessionSecret.value}`, 'utf8'),
    secret,
  );
}

/** `model/twofa_enrollment.go:24`: a flow only pays out to the session that opened it. */
function sameIdentity(identity: AuthSessionIdentity, authorization: AuthFlowAuthorization): boolean {
  return (
    identity.userId === authorization.userId &&
    identity.sessionId === authorization.sessionId &&
    identity.userAuthVersion === authorization.userAuthVersion &&
    identity.sessionVersion === authorization.sessionVersion &&
    authorization.proofId > 0
  );
}

/**
 * `model/twofa_enrollment.go:52-56` and `:78-84`. A payload that does not
 * describe one pending credential is a broken setup, not a server fault, so it
 * fails closed with the same answer as an expired token.
 */
function readEnrollmentPayload(raw: string | null): {
  twofaId: number;
  secretHash: string;
  authorization: AuthFlowAuthorization | null;
} {
  let parsed: unknown;
  try {
    parsed = unmarshal(raw ?? '');
  } catch {
    throw new TwoFASetupInvalidError();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TwoFASetupInvalidError();
  }
  const fields = parsed as Record<string, unknown>;
  const twofaId = fields['twofa_id'];
  const secretHash = fields['secret_hash'];
  if (
    typeof twofaId !== 'number' || !Number.isSafeInteger(twofaId) || twofaId <= 0 ||
    typeof secretHash !== 'string' || secretHash === ''
  ) {
    throw new TwoFASetupInvalidError();
  }
  const stored = fields['authorization'];
  if (stored === null || stored === undefined) return { twofaId, secretHash, authorization: null };
  if (typeof stored !== 'object' || Array.isArray(stored)) throw new TwoFASetupInvalidError();
  const wire = stored as Record<string, unknown>;
  const textFieldsOk =
    typeof wire['session_id'] === 'string' &&
    typeof wire['scope'] === 'string' &&
    typeof wire['context_hash'] === 'string' &&
    typeof wire['method'] === 'string';
  const numberFieldsOk =
    Number.isSafeInteger(wire['proof_id']) &&
    Number.isSafeInteger(wire['user_id']) &&
    Number.isSafeInteger(wire['auth_version']) &&
    Number.isSafeInteger(wire['session_version']);
  if (!textFieldsOk || !numberFieldsOk) throw new TwoFASetupInvalidError();
  return {
    twofaId,
    secretHash,
    authorization: {
      proofId: wire['proof_id'] as number,
      userId: wire['user_id'] as number,
      sessionId: wire['session_id'] as string,
      userAuthVersion: wire['auth_version'] as number,
      sessionVersion: wire['session_version'] as number,
      scope: wire['scope'] as string,
      contextHash: wire['context_hash'] as string,
      method: wire['method'] as string,
    },
  };
}
