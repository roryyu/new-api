import { Injectable, Optional } from '@nestjs/common';

import type { Prisma } from '../../generated/sqlite';

import { loadEnv, type ServerEnv } from '../config/env';
import { marshal, unmarshal } from '../common/json';
import { USER_STATUS_ENABLED } from '../common/constants';
import { DatabaseService } from '../db/database';
import {
  AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
  AuthFlowConsumedError,
  AuthFlowExpiredError,
  AuthFlowInvalidError,
  createAuthFlow,
  getAuthFlow,
  type AuthFlowRecord,
} from '../model/auth-flow';
import {
  UserSessionInactiveError,
  UserSessionLimitError,
  UserSessionIssuanceLimitError,
  createUserSessionFromLoginFlow,
  revokeUserSession,
} from '../model/user-session';
import { UserNotFoundError, getUserVerificationState, type UserVerificationState } from '../model/user';
import { PasskeyDisabledError, getPasskeySettings } from '../model/passkey';
import { TwoFANotEnabledError, getTwoFAByUserId, verifyTwoFactorCode } from '../model/twofa';
import {
  AuthSessionService,
  AuthTokenInvalidError,
  type AuthBundle,
  type SessionContext,
} from './auth-session';

export const LOGIN_VERIFICATION_TTL_MS = 5 * 60 * 1000;
export const VERIFICATION_METHOD_2FA = '2fa';
export const VERIFICATION_METHOD_PASSKEY = 'passkey';

export class VerificationFailedError extends Error {
  constructor() {
    super('Verification failed. Please try again.');
    this.name = 'VerificationFailedError';
  }
}

export class VerificationUnavailableError extends Error {
  constructor() {
    super('This verification method is currently unavailable.');
    this.name = 'VerificationUnavailableError';
  }
}

export class VerificationLockedError extends Error {
  constructor() {
    super('Two-factor authentication is temporarily locked.');
    this.name = 'VerificationLockedError';
  }
}

export class ProofMethodMismatchError extends Error {
  constructor() {
    super('This verification method is not allowed for this action.');
    this.name = 'ProofMethodMismatchError';
  }
}

export interface VerificationMethodOption {
  method: string;
  available: boolean;
  reason?: string;
}

export interface LoginChallenge {
  require_verification: boolean;
  flow_token: string;
  expires_at: number;
  methods: VerificationMethodOption[];
}

interface LoginFlowPayload {
  auth_version: number;
  login_method: string;
}

export interface LoginVerification {
  flow: AuthFlowRecord;
  state: UserVerificationState;
  payload: LoginFlowPayload;
}

@Injectable()
export class LoginVerificationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  private readonly env: ServerEnv;

  async startLoginVerification(
    user: { id: number; authVersion: number },
    loginMethod: string,
  ): Promise<LoginChallenge | null> {
    if (user.id <= 0 || user.authVersion <= 0 || loginMethod === '') {
      throw new AuthFlowInvalidError();
    }
    let state: UserVerificationState;
    try {
      state = await getUserVerificationState(this.database.main, this.engine, user.id);
    } catch (error) {
      if (error instanceof UserNotFoundError) throw new UserSessionInactiveError();
      throw error;
    }
    if (state.status !== USER_STATUS_ENABLED || state.authVersion !== user.authVersion) {
      throw new UserSessionInactiveError();
    }
    const methods = await loginVerificationMethods(this.database.main, state);
    if (methods.length === 0) return null;
    if (!methods.some((method) => method.available)) throw new VerificationUnavailableError();

    const payload: LoginFlowPayload = {
      auth_version: state.authVersion,
      login_method: loginMethod,
    };
    const expiresAt = new Date(Date.now() + LOGIN_VERIFICATION_TTL_MS);
    const { token } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
      userId: user.id,
      payload: marshal(payload),
      expiresAt,
    });
    return {
      require_verification: true,
      flow_token: token,
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      methods,
    };
  }

  async requireLoginVerification(token: string, method: string): Promise<LoginVerification> {
    const flow = await getAuthFlow(this.database.main, token, {
      purpose: AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
    });
    const payload = parseLoginFlowPayload(flow);
    let state: UserVerificationState;
    try {
      state = await getUserVerificationState(this.database.main, this.engine, flow.userId);
    } catch (error) {
      if (error instanceof UserNotFoundError) throw new UserSessionInactiveError();
      throw error;
    }
    if (state.status !== USER_STATUS_ENABLED || state.authVersion !== payload.auth_version) {
      throw new UserSessionInactiveError();
    }
    await requireLoginVerificationMethod(this.database.main, state, method);
    return { flow, state, payload };
  }

  async verifyLoginCode(
    token: string,
    code: string,
    context: SessionContext,
  ): Promise<AuthBundle> {
    const verification = await this.requireLoginVerification(token, VERIFICATION_METHOD_2FA);
    const twoFA = await getTwoFAByUserId(this.database.main, verification.state.userId);
    const valid = await verifyTwoFactorCode(this.database.main, twoFA, code);
    if (!valid) throw new VerificationFailedError();
    return this.completeLoginVerification(token, verification, VERIFICATION_METHOD_2FA, context);
  }

  async completeLoginVerification(
    token: string,
    verification: LoginVerification,
    method: string,
    context: SessionContext,
  ): Promise<AuthBundle> {
    const prepared = this.authSession.prepareLoginSession(
      verification.state.userId,
      verification.payload.auth_version,
      verification.payload.login_method,
      context,
    );
    const { security } = this.env;
    const session = await createUserSessionFromLoginFlow(
      this.database.main,
      this.engine,
      token,
      prepared.input,
      {
        active: security.userSessionActiveLimit,
        issuance: security.userSessionIssuanceLimit,
        issuanceWindowSeconds: security.userSessionIssuanceWindowSeconds,
      },
      async (tx, flow, state) => {
        const payload = parseLoginFlowPayload(flow);
        if (
          flow.id !== verification.flow.id ||
          payload.auth_version !== verification.payload.auth_version ||
          payload.login_method !== verification.payload.login_method
        ) {
          throw new AuthFlowInvalidError();
        }
        await requireLoginVerificationMethod(tx, state, method);
      },
    );
    try {
      return await this.authSession.issueAuthBundle(session, prepared.rawRefreshToken, true);
    } catch (error) {
      await revokeUserSession(
        this.database.main,
        this.engine,
        session.userId,
        session.sid,
        'token_issue_failed',
      );
      throw error;
    }
  }

  private get engine() {
    return this.database.mainSource.engine;
  }
}

async function loginVerificationMethods(
  executor: Prisma.TransactionClient,
  state: UserVerificationState,
): Promise<VerificationMethodOption[]> {
  const methods: VerificationMethodOption[] = [];
  if (state.hasTwoFA) {
    methods.push({
      method: VERIFICATION_METHOD_2FA,
      available: !state.twoFALocked,
      ...(state.twoFALocked ? { reason: new VerificationLockedError().message } : {}),
    });
  }
  if (state.hasPasskey) {
    const passkey = await getPasskeySettings(executor);
    methods.push({
      method: VERIFICATION_METHOD_PASSKEY,
      available: passkey.enabled,
      ...(!passkey.enabled ? { reason: new PasskeyDisabledError().message } : {}),
    });
  }
  return methods;
}

async function requireLoginVerificationMethod(
  executor: Prisma.TransactionClient,
  state: UserVerificationState,
  method: string,
): Promise<void> {
  const option = (await loginVerificationMethods(executor, state)).find(
    (candidate) => candidate.method === method,
  );
  if (!option) throw new ProofMethodMismatchError();
  if (!option.available) throw new VerificationUnavailableError();
}

function parseLoginFlowPayload(flow: AuthFlowRecord): LoginFlowPayload {
  try {
    const parsed = unmarshal(flow.payload ?? '') as Partial<LoginFlowPayload> | null;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      typeof parsed.auth_version !== 'number' ||
      parsed.auth_version <= 0 ||
      typeof parsed.login_method !== 'string' ||
      parsed.login_method === ''
    ) {
      throw new AuthFlowInvalidError();
    }
    return { auth_version: parsed.auth_version, login_method: parsed.login_method };
  } catch (error) {
    if (error instanceof AuthFlowInvalidError) throw error;
    throw new AuthFlowInvalidError();
  }
}

export function loginVerificationErrorCode(error: unknown): { status: number; code: string; message: string } | null {
  if (error instanceof VerificationFailedError) {
    return { status: 200, code: 'SECURITY_VERIFICATION_FAILED', message: error.message };
  }
  if (error instanceof VerificationUnavailableError) {
    return { status: 200, code: 'SECURITY_METHOD_UNAVAILABLE', message: error.message };
  }
  if (error instanceof ProofMethodMismatchError) {
    return { status: 200, code: 'SECURITY_PROOF_METHOD_MISMATCH', message: error.message };
  }
  if (error instanceof TwoFANotEnabledError) {
    return { status: 200, code: 'TWOFA_NOT_ENABLED', message: 'Two-factor authentication is not enabled.' };
  }
  if (
    error instanceof AuthFlowInvalidError ||
    error instanceof AuthFlowExpiredError ||
    error instanceof AuthFlowConsumedError
  ) {
    return { status: 200, code: 'AUTH_FLOW_INVALID', message: 'Verification flow expired' };
  }
  if (error instanceof UserSessionInactiveError) {
    return { status: 401, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' };
  }
  if (error instanceof UserSessionLimitError) {
    return { status: 409, code: 'AUTH_SESSION_LIMIT', message: 'Conflict' };
  }
  if (error instanceof UserSessionIssuanceLimitError) {
    return { status: 429, code: 'AUTH_SESSION_ISSUANCE_LIMIT', message: 'Too Many Requests' };
  }
  if (error instanceof AuthTokenInvalidError) {
    return { status: 401, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' };
  }
  return null;
}
