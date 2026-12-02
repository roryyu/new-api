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
 * Regression tests for the ported two-factor (TOTP) management flow:
 * `controller/twofa.go:22-225`, `service/twofa.go:19-66`,
 * `model/twofa_enrollment.go:15-114` and `model/twofa.go:144-363`.
 *
 * The database is an in-memory stand-in for the Prisma client that keeps the
 * semantics this flow depends on: predicate matching, `WHERE`-scoped
 * `updateMany` counts, the row count `lockForUpdate`'s raw statement reports,
 * and the rollback of a transaction whose callback throws. So the assertions run
 * against the real transactions, the real flow-token claim and the real
 * auth-version bump. The step-up authorisation and the session rotation are
 * stubbed, because those controls live in `SecurityVerificationService` and
 * `AuthSessionService` and have their own suites; what is asserted here is that
 * this flow demands them, in Go's order, and only after the version moved.
 *
 * The cases are the security ones: a used authenticator code cannot be replayed,
 * a used or replaced backup code stops working, an expired or already-spent flow
 * token sends the user back to setup, enabling without a verified code leaves the
 * factor disabled and still retryable, and an administrator cannot reach an
 * account at their own level or above.
 */

import { createHmac } from 'node:crypto';

import type { Request, Response } from 'express';

import { describe, expect, it, jest } from '@jest/globals';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER, USER_STATUS_ENABLED } from '../common/constants';
import {
  AuthFlowInvalidError,
  type AuthFlowAuthorization,
  type AuthSessionIdentity,
} from '../model/auth-flow';
import { USER_SESSION_STATUS_ACTIVE } from '../model/user-session';
import {
  TwoFACodeInvalidError,
  TwoFANotEnabledError,
  TwoFASetupInvalidError,
  replaceBackupCodesWithTx,
  validateBackupCode,
} from '../model/twofa';
import { DatabaseService } from '../db/database';
import type { AuditLogService } from '../service/audit-log';
import type { AuthBundle, AuthSessionService } from '../service/auth-session';
import type { SecurityVerificationService } from '../service/security-verification';
import { TwoFactorService } from '../service/two-factor';
import { TwoFactorAdminController, TwoFactorController } from './twofa';

/** The account under test: an enabled user on a live session at auth version 3. */
const USER_ID = 7;
const SESSION_ID = 'session-abc';
const AUTH_VERSION = 3;
const SESSION_VERSION = 1;

const identity: AuthSessionIdentity = {
  userId: USER_ID,
  sessionId: SESSION_ID,
  userAuthVersion: AUTH_VERSION,
  sessionVersion: SESSION_VERSION,
};

/** A spent step-up proof for `identity`, as `consumeOperationProof` hands it over. */
function proof(overrides: Partial<AuthFlowAuthorization> = {}): AuthFlowAuthorization {
  return {
    ...identity,
    proofId: 91,
    scope: '2fa.setup',
    contextHash: 'context-hash',
    method: 'password',
    ...overrides,
  };
}

interface Harness {
  service: TwoFactorService;
  /** The same tables the service reads, for the model-level backup-code checks. */
  client: Executor;
  tables: Tables;
  /** The reasons the flow asked the session to rotate for, in call order. */
  rotations: { reason: string; authVersion: number }[];
}

function buildHarness(options: { enabled?: boolean } = {}): Harness {
  const tables = createTables(options.enabled === true);
  const client = createPrismaDouble(tables);
  const rotations: { reason: string; authVersion: number }[] = [];
  const authSession = {
    advanceCurrentSessionToUserVersion: jest.fn(async (
      current: AuthSessionIdentity,
      reason: string,
    ): Promise<AuthBundle | null> => {
      const user = tables.user.find((row) => row.id === current.userId);
      const session = tables.userSession.find((row) => row.sid === current.sessionId);
      const stored = Number(user?.auth_version);
      // `service/auth-session.go:206` refuses a rotation whose version did not
      // move, so a flow that forgot to advance it cannot report a new session.
      if (!session || !Number.isInteger(stored) || stored <= current.userAuthVersion) {
        throw new Error('auth version did not advance');
      }
      // What the real rotation writes: this session now lives at the new auth
      // version, so the next request from this browser carries it.
      session.version = BigInt(Number(session.version) + 1);
      session.user_auth_version = BigInt(stored);
      rotations.push({ reason, authVersion: stored });
      return {
        access_token: 'rotated-token',
        token_type: 'bearer',
        access_expires_at: 0,
        session: { session_id: current.sessionId },
        refreshToken: '',
      } as unknown as AuthBundle;
    }),
  } as unknown as AuthSessionService;
  const securityVerification = {
    validateFlowAuthorization: jest.fn(async (
      current: AuthSessionIdentity,
      _operation: unknown,
      authorization: AuthFlowAuthorization | null,
    ): Promise<void> => {
      if (
        !authorization ||
        authorization.proofId <= 0 ||
        authorization.userId !== current.userId ||
        authorization.sessionId !== current.sessionId
      ) {
        throw new AuthFlowInvalidError();
      }
    }),
  } as unknown as SecurityVerificationService;
  return {
    service: new TwoFactorService(
      buildDatabase(client),
      authSession,
      securityVerification,
    ),
    client,
    tables,
    rotations,
  };
}

function buildDatabase(client: unknown): DatabaseService {
  return { main: client, mainSource: { engine: 'sqlite' } } as unknown as DatabaseService;
}

/** Start a setup and return the credential it staged. */
async function openSetup(harness: Harness): Promise<{ secret: string; flowToken: string; codes: string[] }> {
  const setup = await harness.service.startTwoFASetup(identity, proof());
  return { secret: setup.secret, flowToken: setup.flow_token, codes: setup.backup_codes };
}

/**
 * The identity the same browser holds after the flow rotated its session, which
 * is what the next request of a multi-step change has to carry.
 */
function currentIdentity(harness: Harness): AuthSessionIdentity {
  const user = harness.tables.user.find((row) => row.id === USER_ID);
  const session = harness.tables.userSession.find((row) => row.sid === SESSION_ID);
  return {
    userId: USER_ID,
    sessionId: SESSION_ID,
    userAuthVersion: Number(user?.auth_version),
    sessionVersion: Number(session?.version),
  };
}

describe('two-factor setup and enable', () => {
  it('stages a disabled factor with an expiring single-use flow token', async () => {
    const harness = buildHarness();
    const { secret, flowToken, codes } = await openSetup(harness);

    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(harness.tables.twoFA).toHaveLength(1);
    expect(harness.tables.twoFA[0].secret).toBe(secret);
    expect(harness.tables.twoFA[0].is_enabled).toBe(false);

    const flow = harness.tables.authFlow[0];
    expect(flow.token_hash).not.toBe(flowToken);
    expect(flow.consumed_at).toBeFalsy();
    expect((flow.expires_at as Date).getTime()).toBeGreaterThan(Date.now());

    // The plaintext codes are returned once; only bcrypt hashes are stored.
    expect(codes).toHaveLength(4);
    for (const code of codes) expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(harness.tables.twoFABackupCode).toHaveLength(4);
    for (const row of harness.tables.twoFABackupCode) {
      expect(String(row.code_hash)).toMatch(/^\$2[aby]\$/);
      expect(codes.some((code) => String(row.code_hash).includes(code))).toBe(false);
    }
    expect(harness.rotations).toHaveLength(0);
  });

  it('enables the factor only on a verified code and rotates the session once', async () => {
    const harness = buildHarness();
    const { secret, flowToken } = await openSetup(harness);
    const code = totpAt(secret, Date.now());

    await harness.service.enableTwoFA(identity, flowToken, code);

    expect(harness.tables.twoFA[0].is_enabled).toBe(true);
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION + 1);
    expect(harness.tables.authFlow[0].consumed_at).toBeTruthy();
    expect(harness.rotations).toEqual([{ reason: 'twofa_enabled', authVersion: AUTH_VERSION + 1 }]);

    // The same request again: the TOTP window is still open, so only the spent
    // flow token can stop it.
    await expect(harness.service.enableTwoFA(identity, flowToken, code)).rejects.toThrow(TwoFASetupInvalidError);
    await expect(harness.service.enableTwoFA(identity, '', code)).rejects.toThrow(TwoFASetupInvalidError);
    expect(harness.rotations).toHaveLength(1);
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION + 1);
  });

  it('does not enable the factor without a verified code, and keeps the setup retryable', async () => {
    const harness = buildHarness();
    const { secret, flowToken } = await openSetup(harness);

    // A code two windows ahead: wrong now, and never accidentally in range.
    await expect(
      harness.service.enableTwoFA(identity, flowToken, totpAt(secret, Date.now(), 2)),
    ).rejects.toThrow(TwoFACodeInvalidError);

    expect(harness.tables.twoFA[0].is_enabled).toBe(false);
    expect(harness.tables.authFlow[0].consumed_at).toBeFalsy();
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION);
    expect(harness.rotations).toHaveLength(0);

    await harness.service.enableTwoFA(identity, flowToken, totpAt(secret, Date.now()));
    expect(harness.tables.twoFA[0].is_enabled).toBe(true);
    expect(harness.rotations).toEqual([{ reason: 'twofa_enabled', authVersion: AUTH_VERSION + 1 }]);
  });

  it('rejects an expired flow token and leaves the staged factor disabled', async () => {
    const harness = buildHarness();
    const { secret, flowToken } = await openSetup(harness);
    for (const row of harness.tables.authFlow) row.expires_at = new Date(Date.now() - 1000);

    await expect(
      harness.service.enableTwoFA(identity, flowToken, totpAt(secret, Date.now())),
    ).rejects.toThrow(TwoFASetupInvalidError);

    expect(harness.tables.twoFA[0].is_enabled).toBe(false);
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION);
    expect(harness.rotations).toHaveLength(0);
  });

  it('refuses a flow token belonging to another session', async () => {
    const harness = buildHarness();
    const { secret, flowToken } = await openSetup(harness);
    const other: AuthSessionIdentity = { ...identity, sessionId: 'session-other' };

    await expect(
      harness.service.enableTwoFA(other, flowToken, totpAt(secret, Date.now())),
    ).rejects.toThrow(TwoFASetupInvalidError);
    expect(harness.tables.twoFA[0].is_enabled).toBe(false);
  });
});

describe('two-factor status, backup codes and disable', () => {
  it('reports status without exposing the secret', async () => {
    const harness = buildHarness();
    expect(await harness.service.status(USER_ID)).toEqual({ enabled: false, locked: false });

    const { secret, flowToken } = await openSetup(harness);
    await harness.service.enableTwoFA(identity, flowToken, totpAt(secret, Date.now()));

    const status = await harness.service.status(USER_ID);
    expect(Object.keys(status).sort()).toEqual(['backup_codes_remaining', 'enabled', 'locked']);
    expect(status.enabled).toBe(true);
    expect(status.backup_codes_remaining).toBe(4);
  });

  it('makes each backup code usable once and retires a replaced set', async () => {
    const harness = buildHarness({ enabled: true });

    const first = await harness.service.regenerateBackupCodes(identity);
    expect(first.backupCodes).toHaveLength(4);
    expect(harness.rotations).toEqual([
      { reason: 'twofa_backup_codes_regenerated', authVersion: AUTH_VERSION + 1 },
    ]);

    expect(await validateBackupCode(harness.client, USER_ID, first.backupCodes[0])).toBe(true);
    // Single use: the same code cannot open a second login.
    expect(await validateBackupCode(harness.client, USER_ID, first.backupCodes[0])).toBe(false);

    // The second call comes from the rotated session the first one handed back.
    const second = await harness.service.regenerateBackupCodes(currentIdentity(harness));
    expect(second.backupCodes).not.toEqual(first.backupCodes);
    for (const code of first.backupCodes) {
      expect(await validateBackupCode(harness.client, USER_ID, code)).toBe(false);
    }
    expect(
      harness.tables.twoFABackupCode.filter((row) => !row.deleted_at && !row.is_used),
    ).toHaveLength(4);
    expect(await validateBackupCode(harness.client, USER_ID, second.backupCodes[0])).toBe(true);
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION + 2);

    // A code issued for another account never validates for this one.
    await replaceBackupCodesWithTx(harness.client, USER_ID + 1, ['ZZZZ-9999']);
    expect(await validateBackupCode(harness.client, USER_ID, 'ZZZZ-9999')).toBe(false);
  });

  it('disables the factor, clears its recovery codes and rotates the session', async () => {
    const harness = buildHarness({ enabled: true });
    await replaceBackupCodesWithTx(harness.client, USER_ID, ['AAAA-1111']);
    expect(harness.tables.twoFABackupCode).toHaveLength(1);

    await harness.service.disableTwoFA(identity);

    expect(harness.tables.twoFA).toHaveLength(0);
    expect(harness.tables.twoFABackupCode).toHaveLength(0);
    expect(Number(harness.tables.user[0].auth_version)).toBe(AUTH_VERSION + 1);
    expect(harness.rotations).toEqual([{ reason: 'twofa_disabled', authVersion: AUTH_VERSION + 1 }]);

    // A second disable arrives on the rotated session and finds no factor left.
    await expect(harness.service.disableTwoFA(currentIdentity(harness))).rejects.toThrow(
      TwoFANotEnabledError,
    );
  });
});

describe('administrative two-factor control', () => {
  const TARGET_ID = 42;

  interface AdminHarness {
    controller: TwoFactorAdminController;
    res: FakeResponse;
    tables: Tables;
    manageAudits: string[];
  }

  function buildAdminHarness(options: {
    operatorRole: number;
    targetRole: number;
    proofError?: unknown;
  }): AdminHarness {
    const harness = buildHarness();
    harness.tables.user.push(userRow(TARGET_ID, 'bea', options.targetRole));
    harness.tables.userSession.push(sessionRow('session-def', TARGET_ID));
    harness.tables.twoFA.push(twoFARow(12, TARGET_ID));
    const securityVerification = {
      consumeOperationProof: jest.fn(async (): Promise<AuthFlowAuthorization> => {
        if (options.proofError !== undefined) throw options.proofError;
        return proof({ scope: 'admin.user.2fa.disable' });
      }),
    } as unknown as SecurityVerificationService;
    const manageAudits: string[] = [];
    const auditLog = {
      recordManageAudit: jest.fn(async (
        _req: Request,
        _res: Response,
        _userId: number,
        _targetUserId: number,
        action: string,
      ): Promise<void> => {
        manageAudits.push(action);
      }),
      recordUserSecurityAudit: jest.fn(async (): Promise<void> => undefined),
    } as unknown as AuditLogService;
    const res = createResponse({ id: 1, role: options.operatorRole });
    res.locals.auth_identity = { userId: 1, sessionId: 'session-admin', userAuthVersion: 2, sessionVersion: 1 };
    return {
      controller: new TwoFactorAdminController(
        buildDatabase(harness.client),
        harness.service,
        securityVerification,
        auditLog,
      ),
      res,
      tables: harness.tables,
      manageAudits,
    };
  }

  it('refuses an administrator acting on an equal or higher role', async () => {
    const harness = buildAdminHarness({ operatorRole: ROLE_ADMIN_USER, targetRole: ROLE_ADMIN_USER });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response, String(TARGET_ID));

    expect(harness.res.body).toMatchObject({
      success: false,
      message: 'No permission to change the 2FA settings of users at the same or higher level',
    });
    expect(harness.tables.twoFA[0].is_enabled).toBe(true);
    expect(harness.tables.userSession[1].status).toBe(USER_SESSION_STATUS_ACTIVE);
    expect(harness.manageAudits).toHaveLength(0);
  });

  it('resets a lower-ranked account and revokes all of its sessions', async () => {
    const harness = buildAdminHarness({ operatorRole: ROLE_ROOT_USER, targetRole: ROLE_ADMIN_USER });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response, String(TARGET_ID));

    expect(harness.res.body).toMatchObject({
      success: true,
      message: 'Two-factor authentication reset',
      data: null,
    });
    expect(harness.tables.twoFA.filter((row) => row.user_id === TARGET_ID)).toHaveLength(0);
    expect(Number(harness.tables.user[1].auth_version)).toBe(AUTH_VERSION + 1);
    expect(harness.tables.userSession[1].status).toBe('revoked');
    expect(harness.tables.userSession[1].revoked_reason).toBe('admin_twofa_disabled');
    expect(harness.manageAudits).toEqual(['user.2fa_disable']);
  });

  it('does not touch the factor when the step-up proof is refused', async () => {
    const harness = buildAdminHarness({
      operatorRole: ROLE_ADMIN_USER,
      targetRole: ROLE_COMMON_USER,
      proofError: new AuthFlowInvalidError(),
    });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response, String(TARGET_ID));

    expect(harness.res.body).toMatchObject({ success: false });
    expect(harness.tables.twoFA[0].is_enabled).toBe(true);
    expect(harness.manageAudits).toHaveLength(0);
  });

  it('rejects an unusable or unknown user id', async () => {
    const harness = buildAdminHarness({ operatorRole: ROLE_ADMIN_USER, targetRole: ROLE_COMMON_USER });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response, '0');
    expect(harness.res.body).toMatchObject({ success: false, message: 'Invalid user ID' });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response, '404');
    expect(harness.res.body).toMatchObject({ success: false, message: 'User does not exist' });
    expect(harness.tables.twoFA[0].is_enabled).toBe(true);
  });

  it('reports statistics as a rate over live accounts', async () => {
    const harness = buildAdminHarness({ operatorRole: ROLE_ADMIN_USER, targetRole: ROLE_COMMON_USER });

    await harness.controller.stats(createRequest(), harness.res as unknown as Response);

    expect(harness.res.body).toMatchObject({
      success: true,
      data: { total_users: 2, enabled_users: 1, enabled_rate: '50.0%' },
    });
  });
});

describe('self-service two-factor controller', () => {
  interface SelfHarness {
    controller: TwoFactorController;
    res: FakeResponse;
    audits: string[];
  }

  function buildSelfController(twoFactor: Record<string, unknown>): SelfHarness {
    const securityVerification = {
      consumeOperationProof: jest.fn(async (): Promise<AuthFlowAuthorization> => proof()),
      validateFlowAuthorization: jest.fn(async (): Promise<void> => undefined),
    } as unknown as SecurityVerificationService;
    const audits: string[] = [];
    const auditLog = {
      recordUserSecurityAudit: jest.fn(async (
        _req: Request,
        _res: Response,
        _userId: number,
        action: string,
      ): Promise<void> => {
        audits.push(action);
      }),
    } as unknown as AuditLogService;
    const res = createResponse({ id: USER_ID, role: ROLE_COMMON_USER });
    res.locals.auth_identity = identity;
    return {
      controller: new TwoFactorController(
        twoFactor as unknown as TwoFactorService,
        securityVerification,
        auditLog,
      ),
      res,
      audits,
    };
  }

  it('returns the staged setup and audits it', async () => {
    const startTwoFASetup = jest.fn(async (
      _identity: AuthSessionIdentity,
      _authorization: AuthFlowAuthorization,
    ) => ({
      secret: 'SECRETVALUESECRETVALUESECRETVA',
      qr_code_data: 'otpauth://totp/New API:alice (New API)?secret=SECRETVALUE',
      backup_codes: ['AAAA-1111'],
      flow_token: 'flow-token',
      expires_at: 1,
    }));
    const harness = buildSelfController({ startTwoFASetup });

    await harness.controller.setup(createRequest(), harness.res as unknown as Response);

    expect(startTwoFASetup).toHaveBeenCalledWith(identity, proof());
    expect(harness.res.body).toMatchObject({ success: true, data: { flow_token: 'flow-token' } });
    expect(harness.audits).toEqual(['user.2fa_setup']);
  });

  it('answers a missing authenticator code as an invalid request', async () => {
    const enableTwoFA = jest.fn();
    const harness = buildSelfController({ enableTwoFA });

    await harness.controller.enable(
      createRequest({ body: { flow_token: 'flow-token' } }),
      harness.res as unknown as Response,
    );

    expect(enableTwoFA).not.toHaveBeenCalled();
    expect(harness.res.body).toMatchObject({ success: false, message: 'Invalid parameters' });
  });

  it('refuses to enable without an authenticated identity', async () => {
    const enableTwoFA = jest.fn();
    const harness = buildSelfController({ enableTwoFA });
    delete harness.res.locals.auth_identity;

    await harness.controller.enable(
      createRequest({ body: { code: '111111', flow_token: 'flow-token' } }),
      harness.res as unknown as Response,
    );

    expect(enableTwoFA).not.toHaveBeenCalled();
    expect(harness.res.body).toMatchObject({ success: false });
    expect(harness.res.statusCode).toBe(401);
  });

  async function expectEnableError(
    ErrorType: new () => Error,
    expectedStatus: number,
    expectedCode: string,
  ): Promise<void> {
    const enableTwoFA = jest.fn(async (): Promise<never> => {
      throw new ErrorType();
    });
    const harness = buildSelfController({ enableTwoFA });

    await harness.controller.enable(
      createRequest({ body: { code: '111111', flow_token: 'flow-token' } }),
      harness.res as unknown as Response,
    );

    expect(harness.res.statusCode).toBe(expectedStatus);
    expect(harness.res.body).toMatchObject({ success: false, code: expectedCode });
    expect(harness.audits).toHaveLength(0);
  }

  it('maps a wrong code to the retryable answer with no audit', () =>
    expectEnableError(TwoFACodeInvalidError, 200, 'TWOFA_CODE_INVALID'));

  it('maps an expired or changed setup to the start-again answer', () =>
    expectEnableError(TwoFASetupInvalidError, 409, 'TWOFA_SETUP_INVALID'));

  it('returns regenerated codes once, beside the rotated session', async () => {
    const backupCodes = ['AAAA-1111', 'BBBB-2222', 'CCCC-3333', 'DDDD-4444'];
    const regenerateBackupCodes = jest.fn(async () => ({
      backupCodes,
      bundle: {
        access_token: 'rotated-token',
        token_type: 'bearer',
        access_expires_at: 0,
        session: { session_id: SESSION_ID },
        refreshToken: '',
      } as unknown as AuthBundle,
    }));
    const harness = buildSelfController({ regenerateBackupCodes });

    await harness.controller.backupCodes(createRequest(), harness.res as unknown as Response);

    expect(harness.res.body).toMatchObject({
      success: true,
      message: 'Backup codes regenerated successfully',
      data: { backup_codes: backupCodes, access_token: 'rotated-token' },
    });
    expect(harness.audits).toEqual(['user.2fa_backup_codes']);
  });

  it('answers a disable with the fixed English key', async () => {
    const disableTwoFA = jest.fn(async (): Promise<AuthBundle | null> => null);
    const harness = buildSelfController({ disableTwoFA });

    await harness.controller.disable(createRequest(), harness.res as unknown as Response);

    expect(harness.res.body).toMatchObject({
      success: true,
      message: 'Two-factor authentication disabled',
      data: {},
    });
    expect(harness.audits).toEqual(['user.2fa_disable_self']);
  });
});

/**
 * RFC 6238 over a fixture clock, to hand the flow the challenge an authenticator
 * app would produce. `common/totp.spec.ts` pins the algorithm to published
 * vectors, so this only has to derive a code for a given step.
 */
function totpAt(secret: string, at: number, stepOffset = 0): string {
  const counter = Math.floor(at / 1000 / 30) + stepOffset;
  const block = Buffer.alloc(8);
  block.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32ToBuffer(secret)).update(block).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** 6).padStart(6, '0');
}

function base32ToBuffer(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const character of secret.toUpperCase()) {
    const index = alphabet.indexOf(character);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

type Row = Record<string, unknown>;
/** The database handle the model functions take, without naming the generated client. */
type Executor = Parameters<typeof validateBackupCode>[0];
type TableName = 'user' | 'userSession' | 'twoFA' | 'twoFABackupCode' | 'authFlow' | 'option';
type Tables = Record<TableName, Row[]>;

const TABLE_NAMES = Object.keys({
  user: [],
  userSession: [],
  twoFA: [],
  twoFABackupCode: [],
  authFlow: [],
  option: [],
}) as TableName[];

/** The SQL names `lockForUpdate` quotes, mapped back to the doubles above. */
const RAW_TABLE_NAMES: Record<string, TableName> = {
  users: 'user',
  user_sessions: 'userSession',
  two_fas: 'twoFA',
  two_fa_backup_codes: 'twoFABackupCode',
  auth_flows: 'authFlow',
  options: 'option',
};

/** A Prisma-shaped client over in-memory tables, with transaction rollback. */
function createPrismaDouble(tables: Tables): Executor {
  const nextId = {} as Record<TableName, number>;
  for (const name of TABLE_NAMES) {
    nextId[name] = tables[name].reduce((max, row) => Math.max(max, Number(row.id ?? 0)), 0) + 1;
  }

  const delegate = (name: TableName) => ({
    findFirst: async (args: { where?: Row } = {}) =>
      tables[name].find((row) => matchesWhere(row, args.where)) ?? null,
    findMany: async (args: { where?: Row; take?: number } = {}) => {
      const rows = tables[name].filter((row) => matchesWhere(row, args.where));
      return args.take === undefined ? rows : rows.slice(0, args.take);
    },
    findUnique: async (args: { where?: Row } = {}) =>
      tables[name].find((row) => matchesWhere(row, args.where)) ?? null,
    count: async (args: { where?: Row } = {}) =>
      tables[name].filter((row) => matchesWhere(row, args.where)).length,
    create: async (args: { data: Row }) => {
      const row: Row = { deleted_at: null, ...args.data, id: args.data.id ?? nextId[name]++ };
      tables[name].push(row);
      return row;
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      let count = 0;
      for (const row of tables[name]) {
        if (!matchesWhere(row, args.where)) continue;
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    },
    deleteMany: async (args: { where?: Row }) => {
      const kept = tables[name].filter((row) => !matchesWhere(row, args.where));
      const count = tables[name].length - kept.length;
      tables[name] = kept;
      return { count };
    },
  });

  const client: Record<string, unknown> = {
    $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
      const table = /FROM\s+`(\w+)`/.exec(sql)?.[1];
      const where = /WHERE\s+(.+?)(?:\s+FOR UPDATE)?$/s.exec(sql)?.[1];
      if (!table || !where) throw new Error(`unsupported raw SQL in test double: ${sql}`);
      const name = RAW_TABLE_NAMES[table];
      if (!name) throw new Error(`unknown table in raw SQL: ${table}`);
      return tables[name].filter((row) => {
        const cursor = { index: 0 };
        return where.split(' AND ').every((term) => matchesRawPredicate(row, term, args, cursor));
      });
    },
    $transaction: async (fn: (tx: Record<string, unknown>) => Promise<unknown>) => {
      const snapshot = structuredClone(tables);
      try {
        return await fn(client);
      } catch (error) {
        // A rolled-back transaction leaves nothing spent, which is what makes a
        // rejected authenticator code retryable.
        for (const name of TABLE_NAMES) tables[name] = snapshot[name];
        throw error;
      }
    },
  };
  for (const name of TABLE_NAMES) client[name] = delegate(name);
  return client as unknown as Executor;
}

function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([column, condition]) => {
    if (column === 'OR') return (condition as Row[]).some((alt) => matchesWhere(row, alt));
    if (column === 'AND') return (condition as Row[]).every((alt) => matchesWhere(row, alt));
    return matchesCondition(row[column], condition);
  });
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition === undefined) return true;
  if (condition === null) return value === null || value === undefined;
  if (condition instanceof Date || typeof condition !== 'object') return valuesEqual(value, condition);
  return Object.entries(condition as Row).every(([operator, operand]) => {
    switch (operator) {
      case 'equals':
        return valuesEqual(value, operand);
      case 'in':
        return (operand as unknown[]).some((item) => valuesEqual(value, item));
      case 'not':
        return operand === null
          ? value !== null && value !== undefined
          : !valuesEqual(value, operand);
      case 'gt':
        return compareValues(value, operand) > 0;
      case 'gte':
        return compareValues(value, operand) >= 0;
      case 'lt':
        return compareValues(value, operand) < 0;
      case 'lte':
        return compareValues(value, operand) <= 0;
      default:
        throw new Error(`unsupported where operator in test double: ${operator}`);
    }
  });
}

function matchesRawPredicate(
  row: Row,
  term: string,
  args: readonly unknown[],
  cursor: { index: number },
): boolean {
  const text = term.trim();
  const list = /^(\w+)\s+IN\s+\((.*)\)$/s.exec(text);
  if (list) {
    const count = (list[2].match(/\?/g) ?? []).length;
    const values = args.slice(cursor.index, cursor.index + count);
    cursor.index += count;
    return values.some((value) => valuesEqual(row[list[1]], value));
  }
  if (text.endsWith('IS NULL')) {
    const column = text.slice(0, -' IS NULL'.length);
    return row[column] === null || row[column] === undefined;
  }
  const equal = /^(\w+)\s*=\s*\?$/.exec(text);
  if (!equal) throw new Error(`unsupported raw predicate in test double: ${text}`);
  return valuesEqual(row[equal[1]], args[cursor.index++]);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || right === undefined) return false;
  if (typeof left === 'boolean' || typeof right === 'boolean') return left === right;
  if (left instanceof Date || right instanceof Date) return toNumber(left) === toNumber(right);
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  return toNumber(left) === toNumber(right);
}

function compareValues(left: unknown, right: unknown): number {
  const a = toNumber(left);
  const b = toNumber(right);
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function toNumber(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return Number.NaN;
  return Number(value);
}

function userRow(id: number, username: string, role: number): Row {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    username,
    password: '',
    role,
    status: USER_STATUS_ENABLED,
    email: `${username}@example.com`,
    group: 'default',
    quota: BigInt(0),
    used_quota: BigInt(0),
    aff_quota: BigInt(0),
    aff_history_quota: BigInt(0),
    inviter_id: 0,
    setting: '',
    auth_version: BigInt(AUTH_VERSION),
    deleted_at: null,
    created_at: BigInt(now),
    last_login_at: BigInt(now),
  };
}

function sessionRow(sid: string, userId: number): Row {
  const now = Math.floor(Date.now() / 1000);
  return {
    sid,
    user_id: userId,
    version: BigInt(SESSION_VERSION),
    user_auth_version: BigInt(AUTH_VERSION),
    status: USER_SESSION_STATUS_ACTIVE,
    refresh_hash: '',
    previous_refresh_hash: '',
    previous_valid_until: BigInt(0),
    login_method: 'password',
    ip: '',
    user_agent: '',
    created_at: BigInt(now),
    last_active_at: BigInt(now),
    expires_at: BigInt(now + 86_400),
    revoked_at: BigInt(0),
    revoked_reason: '',
    deleted_at: null,
  };
}

function twoFARow(id: number, userId: number): Row {
  return {
    id,
    user_id: userId,
    secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
    is_enabled: true,
    failed_attempts: 0,
    locked_until: null,
    last_used_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    deleted_at: null,
  };
}

function createTables(enabled: boolean): Tables {
  return {
    user: [userRow(USER_ID, 'alice', ROLE_COMMON_USER)],
    userSession: [sessionRow(SESSION_ID, USER_ID)],
    twoFA: enabled ? [twoFARow(11, USER_ID)] : [],
    twoFABackupCode: [],
    authFlow: [],
    option: [{ key: 'SystemName', value: 'New API' }],
  };
}

interface FakeResponse {
  statusCode: number;
  body: Record<string, unknown> | undefined;
  locals: Record<string, unknown>;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
  setHeader(name: string, value: string): FakeResponse;
  header(name: string, value: string): FakeResponse;
  cookie(name: string, value: string, options?: unknown): FakeResponse;
}

function createResponse(locals: Record<string, unknown>): FakeResponse {
  return {
    statusCode: 0,
    body: undefined,
    locals: { ...locals },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body as Record<string, unknown>;
      return this;
    },
    setHeader() {
      return this;
    },
    header() {
      return this;
    },
    cookie() {
      return this;
    },
  };
}

function createRequest(options: { body?: unknown } = {}): Request {
  return {
    method: 'POST',
    path: '/api/user/2fa',
    baseUrl: '',
    body: options.body ?? {},
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    route: { path: '/' },
    get: () => 'proof-token',
  } as unknown as Request;
}
