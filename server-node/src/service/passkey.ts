import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  decodeClientDataJSON,
  parseAuthenticatorData,
  verifySignature,
} from '@simplewebauthn/server/helpers';
import { Injectable } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

import type { PasskeyCredential } from '../../generated/sqlite';

import { marshal, unmarshal } from '../common/json';
import { SYSTEM_NAME } from '../common/system-info';
import { DatabaseService } from '../db/database';
import {
  AUTH_FLOW_PURPOSE_LOGIN_PASSKEY,
  AUTH_FLOW_PURPOSE_PASSKEY_LOGIN,
  AUTH_FLOW_PURPOSE_PASSKEY_REGISTER,
  AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP,
  AuthFlowExpiredError,
  AuthFlowInvalidError,
  consumeAuthFlowWithAction,
  createAuthFlow,
  type AuthFlowAuthorization,
  type AuthFlowMatch,
  type AuthSessionIdentity,
} from '../model/auth-flow';
import {
  PasskeyDisabledError,
  PasskeyNotFoundError,
  PasskeyRPIDUnavailableError,
  deletePasskeyForSession,
  getPasskeyByCredentialID,
  getPasskeyByUserId,
  getPasskeySettings,
  isOriginAllowed,
  originsForRPID,
  registerPasskeyForSession,
  relyingPartyIDs,
  updatePasskeyAssertionState,
  type PasskeyCredentialInput,
  type PasskeySettings,
} from '../model/passkey';
import { UserNotFoundError, getUserCache, isUserEnabled } from '../model/user';
import { UserSessionInactiveError, validateAuthSessionWithTx } from '../model/user-session';
import {
  AuthSessionService,
  type AuthBundle,
  type SessionContext,
} from './auth-session';
import {
  VERIFICATION_METHOD_PASSKEY,
  LoginVerificationService,
} from './login-verification';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_PASSKEY_REGISTER,
  type SecurityProof,
  type VerificationOperation,
} from './security-verification';

const PASSKEY_FLOW_TTL_MS = 5 * 60 * 1000;
const WEBAUTHN_TIMEOUT_MS = 2 * 60 * 1000;

export class PasskeyInvalidRequestError extends Error {
  constructor(message = 'Invalid Passkey verification request') {
    super(message);
    this.name = 'PasskeyInvalidRequestError';
  }
}

export class PasskeyVerificationError extends Error {
  constructor() {
    super('Verification failed. Please try again.');
    this.name = 'PasskeyVerificationError';
  }
}

interface PasskeyFlowAuthorization {
  proof_id: number;
  user_id: number;
  session_id: string;
  auth_version: number;
  session_version: number;
  scope: string;
  context_hash: string;
  method: string;
}

interface PasskeyFlowPayload {
  session_data: {
    challenge: string;
    rpId: string;
    user_id: string | null;
    expires: string;
    userVerification: string;
  };
  security: {
    user_id: number;
    session_id: string;
    auth_version: number;
    session_version: number;
    scope: string;
    context_hash: string;
    login_flow_id?: number;
    login_expires_at?: number;
    authorization?: PasskeyFlowAuthorization;
  };
}

interface ParsedAssertion {
  response: AuthenticationResponseJSON;
  rawID: Uint8Array;
  userHandle: Uint8Array;
  clientData: {
    type: string;
    challenge: string;
    origin: string;
    crossOrigin?: boolean;
    topOrigin?: string;
  };
  authData: ReturnType<typeof parseAuthenticatorData>;
}

interface LoginDomain {
  rpId: string;
  rpIDs: string[];
  origins: string[];
}

export interface PasskeyBeginResult {
  options: {
    publicKey: PublicKeyCredentialCreationOptionsJSON | PublicKeyCredentialRequestOptionsJSON;
  };
  rp_ids?: string[];
  flow_token: string;
  expires_at: number;
}

@Injectable()
export class PasskeyService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly loginVerification: LoginVerificationService,
    private readonly securityVerification: SecurityVerificationService,
  ) {}

  async status(identity: AuthSessionIdentity): Promise<{ enabled: boolean; last_used_at?: Date | null }> {
    try {
      const credential = await getPasskeyByUserId(this.database.main, identity.userId);
      return { enabled: true, last_used_at: credential.last_used_at };
    } catch (error) {
      if (error instanceof PasskeyNotFoundError) return { enabled: false };
      throw error;
    }
  }

  async isEnabled(): Promise<boolean> {
    return (await getPasskeySettings(this.database.main)).enabled;
  }

  async beginRegistration(
    req: Request,
    identity: AuthSessionIdentity,
    authorization: AuthFlowAuthorization,
  ): Promise<PasskeyBeginResult> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const stored = await this.findCredential(identity.userId);
    const user = await this.database.main.user.findFirst({
      where: { id: identity.userId, deleted_at: null },
      select: { username: true, display_name: true },
    });
    if (!user) throw new UserNotFoundError();
    const domain = await this.selectLoginDomain(req, settings, '', '');
    const userName = goTrimSpace(user.username) || `user-${identity.userId}`;
    const generated = await generateRegistrationOptions({
      rpName: goTrimSpace(settings.rpDisplayName) || SYSTEM_NAME,
      rpID: domain.rpId,
      userName,
      userDisplayName: goTrimSpace(user.display_name) || userName,
      userID: Buffer.from(String(identity.userId), 'ascii'),
      timeout: WEBAUTHN_TIMEOUT_MS,
      attestationType: 'none',
      excludeCredentials: stored === null ? [] : [{
        id: Buffer.from(stored.credential_id, 'base64').toString('base64url'),
        ...(credentialTransports(stored.transports).length > 0
          ? { transports: credentialTransports(stored.transports) }
          : {}),
      }],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        ...(settings.attachmentPreference === 'platform' || settings.attachmentPreference === 'cross-platform'
          ? { authenticatorAttachment: settings.attachmentPreference }
          : {}),
      },
    });
    const flowExpiresAt = new Date(Date.now() + PASSKEY_FLOW_TTL_MS);
    const payload: PasskeyFlowPayload = {
      session_data: {
        challenge: generated.challenge,
        rpId: domain.rpId,
        user_id: Buffer.from(String(identity.userId), 'ascii').toString('base64'),
        expires: new Date(Date.now() + WEBAUTHN_TIMEOUT_MS).toISOString(),
        userVerification: 'required',
      },
      security: {
        user_id: identity.userId,
        session_id: identity.sessionId,
        auth_version: identity.userAuthVersion,
        session_version: identity.sessionVersion,
        scope: authorization.scope,
        context_hash: authorization.contextHash,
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
      },
    };
    const { token } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER,
      userId: identity.userId,
      sessionId: identity.sessionId,
      payload: marshal(payload),
      expiresAt: flowExpiresAt,
    });
    return {
      options: { publicKey: generated },
      flow_token: token,
      expires_at: Math.floor(flowExpiresAt.getTime() / 1000),
    };
  }

  async finishRegistration(
    req: Request,
    identity: AuthSessionIdentity,
    raw: unknown,
  ): Promise<AuthBundle | null> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const request = this.parseFinishEnvelope(raw);
    const credentialResponse = this.parseRegistration(request.credential);
    const flow = await this.consumeFlow(
      request.flowToken,
      { purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER, userId: identity.userId, sessionId: identity.sessionId },
      identity,
    );
    const storedAuthorization = flow.security.authorization;
    if (
      flow.session_data.userVerification !== 'required' ||
      flow.session_data.user_id !== Buffer.from(String(identity.userId), 'ascii').toString('base64') ||
      flow.security.scope !== VERIFICATION_SCOPE_PASSKEY_REGISTER ||
      storedAuthorization === undefined
    ) {
      throw new AuthFlowInvalidError();
    }
    const authorization: AuthFlowAuthorization = {
      proofId: storedAuthorization.proof_id,
      userId: storedAuthorization.user_id,
      sessionId: storedAuthorization.session_id,
      userAuthVersion: storedAuthorization.auth_version,
      sessionVersion: storedAuthorization.session_version,
      scope: storedAuthorization.scope,
      contextHash: storedAuthorization.context_hash,
      method: storedAuthorization.method,
    };
    if (!sameIdentity(identity, authorization)) throw new AuthFlowInvalidError();
    const operation: VerificationOperation = { scope: VERIFICATION_SCOPE_PASSKEY_REGISTER };
    await this.securityVerification.validateFlowAuthorization(identity, operation, authorization);
    const domain = await this.selectLoginDomain(req, settings, '', flow.session_data.rpId);
    const verified = await this.verifyRegistrationResponse(credentialResponse, flow.session_data, domain);
    const info = verified.registrationInfo;
    const credential: PasskeyCredentialInput = {
      user_id: identity.userId,
      rp_id: flow.session_data.rpId,
      credential_id: Buffer.from(info.credential.id, 'base64url').toString('base64'),
      public_key: Buffer.from(info.credential.publicKey).toString('base64'),
      attestation_type: info.fmt,
      aaguid: Buffer.from(info.aaguid.replaceAll('-', ''), 'hex').toString('base64'),
      sign_count: BigInt(info.credential.counter),
      clone_warning: false,
      user_present: true,
      user_verified: info.userVerified,
      backup_eligible: info.credentialDeviceType === 'multiDevice',
      backup_state: info.credentialBackedUp,
      transports: credentialResponse.response.transports === undefined
        ? ''
        : marshal(credentialResponse.response.transports),
      attachment: credentialResponse.authenticatorAttachment ?? '',
    };
    await registerPasskeyForSession(this.database.main, this.database.mainSource.engine, identity, credential);
    return this.authSession.advanceCurrentSessionToUserVersion(identity, 'passkey_registered');
  }

  async delete(identity: AuthSessionIdentity): Promise<AuthBundle | null> {
    await deletePasskeyForSession(this.database.main, this.database.mainSource.engine, identity);
    return this.authSession.advanceCurrentSessionToUserVersion(identity, 'passkey_deleted');
  }

  async beginStepUp(
    req: Request,
    identity: AuthSessionIdentity,
    operation: VerificationOperation,
    hint = '',
  ): Promise<PasskeyBeginResult> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const binding = await this.securityVerification.bindVerificationOperation(operation);
    await this.securityVerification.requireVerificationMethod(identity, binding.scope, VERIFICATION_METHOD_PASSKEY);
    const stored = await getPasskeyByUserId(this.database.main, identity.userId);
    const domain = await this.selectLoginDomain(req, settings, hint, stored.rp_id ?? '');
    const transports = credentialTransports(stored.transports);
    const generated = await generateAuthenticationOptions({
      rpID: domain.rpId,
      timeout: WEBAUTHN_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: [{
        id: Buffer.from(stored.credential_id, 'base64').toString('base64url'),
        ...(transports.length > 0 ? { transports } : {}),
      }],
    });
    const now = Date.now();
    const flowExpiresAt = new Date(now + PASSKEY_FLOW_TTL_MS);
    const payload: PasskeyFlowPayload = {
      session_data: {
        challenge: generated.challenge,
        rpId: domain.rpId,
        user_id: Buffer.from(String(identity.userId), 'ascii').toString('base64'),
        expires: new Date(now + WEBAUTHN_TIMEOUT_MS).toISOString(),
        userVerification: 'required',
      },
      security: {
        user_id: identity.userId,
        session_id: identity.sessionId,
        auth_version: identity.userAuthVersion,
        session_version: identity.sessionVersion,
        scope: binding.scope,
        context_hash: binding.contextHash,
      },
    };
    const { token } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP,
      userId: identity.userId,
      sessionId: identity.sessionId,
      payload: marshal(payload),
      expiresAt: flowExpiresAt,
    });
    return {
      options: { publicKey: generated },
      rp_ids: domain.rpIDs,
      flow_token: token,
      expires_at: Math.floor(flowExpiresAt.getTime() / 1000),
    };
  }

  async finishStepUp(
    req: Request,
    identity: AuthSessionIdentity,
    raw: unknown,
  ): Promise<SecurityProof> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const request = this.parseFinishRequest(raw);
    const flow = await this.consumeFlow(
      request.flowToken,
      { purpose: AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP, userId: identity.userId, sessionId: identity.sessionId },
      identity,
    );
    if (
      flow.session_data.userVerification !== 'required' ||
      flow.session_data.user_id !== Buffer.from(String(identity.userId), 'ascii').toString('base64') ||
      flow.security.scope === '' || flow.security.context_hash === ''
    ) {
      throw new AuthFlowInvalidError();
    }
    const stored = await getPasskeyByUserId(this.database.main, identity.userId);
    const domain = await this.selectLoginDomain(req, settings, '', flow.session_data.rpId);
    this.validateCeremony(request.assertion, flow.session_data, domain);
    await this.verifyCredentialAssertion(
      request.assertion,
      flow.session_data.rpId,
      stored,
      Buffer.from(String(identity.userId), 'ascii'),
      false,
    );
    await this.persistAssertion(request.assertion, flow.session_data.rpId, identity.userId);
    return this.securityVerification.completeSecurityVerification(
      identity,
      { scope: flow.security.scope, contextHash: flow.security.context_hash },
      VERIFICATION_METHOD_PASSKEY,
    );
  }

  private async findCredential(userId: number): Promise<PasskeyCredential | null> {
    try {
      return await getPasskeyByUserId(this.database.main, userId);
    } catch (error) {
      if (error instanceof PasskeyNotFoundError) return null;
      throw error;
    }
  }

  async beginLogin(req: Request, hint: string): Promise<PasskeyBeginResult> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const domain = await this.selectLoginDomain(req, settings, hint, '');
    const generated = await generateAuthenticationOptions({
      rpID: domain.rpId,
      timeout: WEBAUTHN_TIMEOUT_MS,
      userVerification: 'required',
    });
    const expiresAt = new Date(Date.now() + WEBAUTHN_TIMEOUT_MS);
    const payload: PasskeyFlowPayload = {
      session_data: {
        challenge: generated.challenge,
        rpId: domain.rpId,
        user_id: null,
        expires: expiresAt.toISOString(),
        userVerification: 'required',
      },
      security: {
        user_id: 0,
        session_id: '',
        auth_version: 0,
        session_version: 0,
        scope: '',
        context_hash: '',
      },
    };
    const flowExpiresAt = new Date(Date.now() + PASSKEY_FLOW_TTL_MS);
    const { token } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_PASSKEY_LOGIN,
      payload: marshal(payload),
      expiresAt: flowExpiresAt,
    });
    return {
      options: { publicKey: { ...generated } },
      rp_ids: domain.rpIDs,
      flow_token: token,
      expires_at: Math.floor(flowExpiresAt.getTime() / 1000),
    };
  }

  async beginLoginFactor(
    req: Request,
    flowToken: string,
    hint: string,
  ): Promise<PasskeyBeginResult> {
    const verification = await this.loginVerification.requireLoginVerification(
      flowToken,
      VERIFICATION_METHOD_PASSKEY,
    );
    const credential = await getPasskeyByUserId(this.database.main, verification.state.userId);
    const credentialRPID = credential.rp_id ?? '';
    const settings = await getPasskeySettings(this.database.main);
    const domain = await this.selectLoginDomain(req, settings, hint, credentialRPID);
    const transports = credentialTransports(credential.transports);
    const generated = await generateAuthenticationOptions({
      rpID: domain.rpId,
      timeout: WEBAUTHN_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: [{
        id: Buffer.from(credential.credential_id, 'base64').toString('base64url'),
        ...(transports.length > 0 ? { transports } : {}),
      }],
    });
    const now = Date.now();
    const loginExpiresAt = Math.floor(verification.flow.expiresAt.getTime() / 1000);
    const flowExpiresAt = new Date(Math.min(now + PASSKEY_FLOW_TTL_MS, loginExpiresAt * 1000));
    const payload: PasskeyFlowPayload = {
      session_data: {
        challenge: generated.challenge,
        rpId: domain.rpId,
        user_id: Buffer.from(String(verification.state.userId), 'ascii').toString('base64'),
        expires: new Date(now + WEBAUTHN_TIMEOUT_MS).toISOString(),
        userVerification: 'required',
      },
      security: {
        user_id: verification.state.userId,
        session_id: '',
        auth_version: verification.state.authVersion,
        session_version: 0,
        scope: '',
        context_hash: '',
        login_flow_id: verification.flow.id,
        login_expires_at: loginExpiresAt,
      },
    };
    const { token } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_LOGIN_PASSKEY,
      userId: verification.state.userId,
      payload: marshal(payload),
      expiresAt: flowExpiresAt,
    });
    return {
      options: { publicKey: { ...generated } },
      rp_ids: domain.rpIDs,
      flow_token: token,
      expires_at: Math.floor(flowExpiresAt.getTime() / 1000),
    };
  }

  async finishLoginFactor(
    req: Request,
    raw: unknown,
    context: SessionContext,
  ): Promise<AuthBundle> {
    const request = this.parseLoginFactorFinishRequest(raw);
    const verification = await this.loginVerification.requireLoginVerification(
      request.flowToken,
      VERIFICATION_METHOD_PASSKEY,
    );
    const identity: AuthSessionIdentity = {
      userId: verification.state.userId,
      sessionId: '',
      userAuthVersion: verification.state.authVersion,
      sessionVersion: 0,
    };
    const flow = await this.consumeFlow(
      request.passkeyFlowToken,
      { purpose: AUTH_FLOW_PURPOSE_LOGIN_PASSKEY, userId: identity.userId },
      identity,
    );
    if (
      flow.security.login_flow_id !== verification.flow.id ||
      flow.session_data.user_id !== Buffer.from(String(identity.userId), 'ascii').toString('base64') ||
      flow.session_data.userVerification !== 'required'
    ) {
      throw new AuthFlowInvalidError();
    }

    const stored = await getPasskeyByUserId(this.database.main, identity.userId);
    const expectedCredentialID = Buffer.from(stored.credential_id, 'base64');
    if (!expectedCredentialID.equals(Buffer.from(request.assertion.rawID))) {
      throw new PasskeyVerificationError();
    }
    const currentSettings = await getPasskeySettings(this.database.main);
    const domain = await this.selectLoginDomain(
      req,
      currentSettings,
      '',
      stored.rp_id ?? '',
    );
    this.validateCeremony(request.assertion, flow.session_data, domain);
    await this.verifyCredentialAssertion(
      request.assertion,
      flow.session_data.rpId,
      stored,
      Buffer.from(String(identity.userId), 'ascii'),
      false,
    );
    await this.persistAssertion(request.assertion, flow.session_data.rpId, stored.user_id);
    return this.loginVerification.completeLoginVerification(
      request.flowToken,
      verification,
      VERIFICATION_METHOD_PASSKEY,
      context,
    );
  }

  async finishLogin(
    req: Request,
    raw: unknown,
    context: SessionContext,
  ): Promise<AuthBundle> {
    const settings = await getPasskeySettings(this.database.main);
    if (!settings.enabled) throw new PasskeyDisabledError();
    const { flowToken, assertion } = this.parseFinishRequest(raw);
    const sessionData = (await this.consumeFlow(
      flowToken,
      { purpose: AUTH_FLOW_PURPOSE_PASSKEY_LOGIN },
    )).session_data;
    const currentSettings = await getPasskeySettings(this.database.main);
    const domain = await this.selectLoginDomain(req, currentSettings, '', sessionData.rpId);
    this.validateCeremony(assertion, sessionData, domain);

    let stored;
    try {
      stored = await getPasskeyByCredentialID(this.database.main, assertion.rawID);
    } catch (error) {
      if (error instanceof PasskeyNotFoundError) throw new PasskeyVerificationError();
      throw error;
    }
    let user;
    try {
      user = await getUserCache(this.database.main, stored.user_id);
    } catch (error) {
      if (error instanceof UserNotFoundError) throw new UserSessionInactiveError();
      throw error;
    }
    if (!isUserEnabled(user) || user.authVersion <= 0) throw new UserSessionInactiveError();

    // W3C WebAuthn L3 requires the discoverable credential's exact user handle.
    await this.verifyCredentialAssertion(
      assertion,
      sessionData.rpId,
      stored,
      Buffer.from(String(user.id), 'ascii'),
      true,
    );
    await this.persistAssertion(assertion, sessionData.rpId, user.id);
    return this.authSession.createLoginSessionAtAuthVersion(
      user.id,
      user.authVersion,
      'passkey',
      context,
    );
  }

  private parseLoginFactorFinishRequest(raw: unknown): {
    flowToken: string;
    passkeyFlowToken: string;
    assertion: ParsedAssertion;
  } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PasskeyInvalidRequestError('Invalid parameters');
    }
    const body = raw as Record<string, unknown>;
    if (
      typeof body.flow_token !== 'string' || body.flow_token === '' ||
      typeof body.passkey_flow_token !== 'string' || body.passkey_flow_token === '' ||
      body.credential === undefined
    ) {
      throw new PasskeyInvalidRequestError('Invalid parameters');
    }
    return {
      flowToken: body.flow_token,
      passkeyFlowToken: body.passkey_flow_token,
      assertion: this.parseAssertion(body.credential),
    };
  }

  private parseFinishEnvelope(raw: unknown): { flowToken: string; credential: unknown } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PasskeyInvalidRequestError();
    }
    const body = raw as Record<string, unknown>;
    if (
      typeof body.flow_token !== 'string' || body.flow_token === '' ||
      body.credential === undefined
    ) {
      throw new PasskeyInvalidRequestError();
    }
    return { flowToken: body.flow_token, credential: body.credential };
  }

  private parseFinishRequest(raw: unknown): { flowToken: string; assertion: ParsedAssertion } {
    const request = this.parseFinishEnvelope(raw);
    return { flowToken: request.flowToken, assertion: this.parseAssertion(request.credential) };
  }

  private parseRegistration(raw: unknown): RegistrationResponseJSON {
    try {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('credential');
      const credential = raw as Record<string, unknown>;
      if (credential.type !== 'public-key') throw new Error('type');
      if (typeof credential.rawId !== 'string' || credential.rawId === '') throw new Error('rawId');
      const rawID = decodeBase64URL(credential.rawId);
      if (rawID.byteLength === 0 || rawID.byteLength > 1023) throw new Error('rawId');
      if (credential.response === null || typeof credential.response !== 'object' || Array.isArray(credential.response)) {
        throw new Error('response');
      }
      const response = credential.response as Record<string, unknown>;
      for (const field of ['clientDataJSON', 'attestationObject']) {
        if (typeof response[field] !== 'string' || response[field] === '') throw new Error(field);
        decodeBase64URL(response[field] as string);
      }
      if (response.transports !== undefined && (
        !Array.isArray(response.transports) ||
        response.transports.length > 16 ||
        response.transports.some((transport) => typeof transport !== 'string' || Buffer.byteLength(transport) > 32)
      )) {
        throw new Error('transports');
      }
      if (
        credential.authenticatorAttachment !== undefined &&
        credential.authenticatorAttachment !== 'platform' &&
        credential.authenticatorAttachment !== 'cross-platform'
      ) {
        throw new Error('authenticatorAttachment');
      }
      const clientData = decodeClientDataJSON(response.clientDataJSON as string) as ParsedAssertion['clientData'];
      if (
        clientData === null || typeof clientData !== 'object' || Array.isArray(clientData) ||
        clientData.type !== 'webauthn.create' ||
        typeof clientData.challenge !== 'string' || typeof clientData.origin !== 'string' ||
        clientData.crossOrigin === true || Boolean(clientData.topOrigin)
      ) {
        throw new Error('clientData');
      }
      return {
        id: credential.rawId,
        rawId: credential.rawId,
        type: 'public-key',
        response: {
          clientDataJSON: response.clientDataJSON as string,
          attestationObject: response.attestationObject as string,
          ...(response.transports !== undefined ? { transports: response.transports as string[] } : {}),
        },
        ...(credential.authenticatorAttachment !== undefined
          ? { authenticatorAttachment: credential.authenticatorAttachment }
          : {}),
        clientExtensionResults: {},
      };
    } catch {
      throw new PasskeyVerificationError();
    }
  }

  private async verifyRegistrationResponse(
    response: RegistrationResponseJSON,
    sessionData: PasskeyFlowPayload['session_data'],
    domain: LoginDomain,
  ): Promise<Extract<Awaited<ReturnType<typeof verifyRegistrationResponse>>, { verified: true }>> {
    try {
      const verified = await verifyRegistrationResponse({
        response,
        expectedChallenge: sessionData.challenge,
        expectedOrigin: domain.origins,
        expectedRPID: sessionData.rpId,
        expectedType: 'webauthn.create',
        requireUserPresence: true,
        requireUserVerification: true,
      });
      if (!verified.verified) throw new Error('registration');
      return verified;
    } catch {
      throw new PasskeyVerificationError();
    }
  }

  private parseAssertion(raw: unknown): ParsedAssertion {
    try {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('credential');
      const credential = raw as Record<string, unknown>;
      if (credential.type !== 'public-key') throw new Error('type');
      if (typeof credential.rawId !== 'string' || credential.rawId === '') throw new Error('rawId');
      const rawIDText = credential.rawId;
      const rawID = decodeBase64URL(rawIDText);
      if (rawID.byteLength === 0 || rawID.byteLength > 1023) throw new Error('rawId');
      if (credential.response === null || typeof credential.response !== 'object' || Array.isArray(credential.response)) {
        throw new Error('response');
      }
      const response = credential.response as Record<string, unknown>;
      for (const field of ['clientDataJSON', 'authenticatorData', 'signature']) {
        if (typeof response[field] !== 'string' || response[field] === '') throw new Error(field);
        decodeBase64URL(response[field] as string);
      }
      if (response.userHandle !== undefined && typeof response.userHandle !== 'string') {
        throw new Error('userHandle');
      }
      const userHandle = response.userHandle === undefined
        ? new Uint8Array()
        : decodeBase64URL(response.userHandle as string);
      const clientData = decodeClientDataJSON(response.clientDataJSON as string) as ParsedAssertion['clientData'];
      if (
        clientData === null ||
        typeof clientData !== 'object' ||
        Array.isArray(clientData) ||
        typeof clientData.type !== 'string' ||
        typeof clientData.challenge !== 'string' ||
        typeof clientData.origin !== 'string' ||
        (clientData.crossOrigin !== undefined && typeof clientData.crossOrigin !== 'boolean')
      ) {
        throw new Error('clientData');
      }
      const authData = parseAuthenticatorData(decodeBase64URL(response.authenticatorData as string));
      return {
        // The original implementation binds by rawId; id is not an additional credential selector.
        response: {
          id: rawIDText,
          rawId: rawIDText,
          type: 'public-key',
          response: {
            clientDataJSON: response.clientDataJSON as string,
            authenticatorData: response.authenticatorData as string,
            signature: response.signature as string,
            ...(response.userHandle !== undefined ? { userHandle: response.userHandle as string } : {}),
          },
          clientExtensionResults: {},
        },
        rawID,
        userHandle,
        clientData,
        authData,
      };
    } catch {
      throw new PasskeyVerificationError();
    }
  }

  private validateCeremony(
    assertion: ParsedAssertion,
    sessionData: PasskeyFlowPayload['session_data'],
    domain: LoginDomain,
  ): void {
    const expectedRPIDHash = createHash('sha256').update(sessionData.rpId).digest();
    if (
      sessionData.userVerification !== 'required' ||
      assertion.clientData.type !== 'webauthn.get' ||
      assertion.clientData.challenge !== sessionData.challenge ||
      assertion.clientData.crossOrigin === true ||
      Boolean(assertion.clientData.topOrigin) ||
      !isOriginAllowed(assertion.clientData.origin, domain.origins) ||
      !assertion.authData.flags.up ||
      !assertion.authData.flags.uv ||
      assertion.authData.flags.at ||
      !timingSafeEqual(assertion.authData.rpIdHash, expectedRPIDHash)
    ) {
      throw new PasskeyVerificationError();
    }
  }

  private async verifyCredentialAssertion(
    assertion: ParsedAssertion,
    rpId: string,
    stored: PasskeyCredential,
    expectedHandle: Buffer,
    requireUserHandle: boolean,
  ): Promise<void> {
    if (stored.rp_id !== null && stored.rp_id !== '' && stored.rp_id !== rpId) {
      throw new PasskeyVerificationError();
    }
    if (
      (requireUserHandle && assertion.userHandle.byteLength === 0) ||
      (assertion.userHandle.byteLength > 0 && (
        assertion.userHandle.byteLength !== expectedHandle.length ||
        !assertion.userHandle.every((byte, index) => byte === expectedHandle[index])
      ))
    ) {
      throw new PasskeyVerificationError();
    }
    const storedCount = Number(stored.sign_count);
    if (!Number.isSafeInteger(storedCount) || storedCount < 0 || storedCount > 0xffffffff) {
      throw new PasskeyVerificationError();
    }
    if (assertion.authData.flags.be !== stored.backup_eligible) throw new PasskeyVerificationError();
    if (assertion.authData.flags.bs && !assertion.authData.flags.be) throw new PasskeyVerificationError();

    let publicKey: Uint8Array<ArrayBuffer>;
    try {
      const bytes = Buffer.from(stored.public_key, 'base64');
      if (bytes.toString('base64') !== stored.public_key) throw new Error('invalid public key');
      publicKey = Uint8Array.from(bytes);
    } catch {
      throw new PasskeyVerificationError();
    }

    // The original implementation canonicalizes origins but hashes the configured RP ID byte-for-byte.
    const authDataBytes = decodeBase64URL(assertion.response.response.authenticatorData);
    const clientDataHash = createHash('sha256')
      .update(decodeBase64URL(assertion.response.response.clientDataJSON))
      .digest();
    let verified: boolean;
    try {
      verified = await verifySignature({
        signature: decodeBase64URL(assertion.response.response.signature),
        data: Buffer.concat([authDataBytes, clientDataHash]),
        credentialPublicKey: publicKey,
      });
    } catch {
      throw new PasskeyVerificationError();
    }
    if (!verified) throw new PasskeyVerificationError();
  }

  private async persistAssertion(
    assertion: ParsedAssertion,
    rpId: string,
    userId: number,
  ): Promise<void> {
    await updatePasskeyAssertionState(
      this.database.main,
      this.database.mainSource.engine,
      userId,
      assertion.rawID,
      rpId,
      {
        signCount: assertion.authData.counter,
        userPresent: assertion.authData.flags.up,
        userVerified: assertion.authData.flags.uv,
        backupEligible: assertion.authData.flags.be,
        backupState: assertion.authData.flags.bs,
      },
      new Date(),
    );
  }

  private async consumeFlow(
    token: string,
    match: AuthFlowMatch,
    identity?: AuthSessionIdentity,
  ): Promise<PasskeyFlowPayload> {
    const result: { payload?: PasskeyFlowPayload } = {};
    await this.database.main.$transaction(async (tx) => {
      await consumeAuthFlowWithAction(
        tx,
        token,
        match,
        async (_actionTx, flow) => {
          const payload = parsePasskeyFlowPayload(flow.payload, match.purpose);
          if (identity !== undefined) {
            const security = payload.security;
            if (
              security.user_id !== identity.userId ||
              security.auth_version !== identity.userAuthVersion ||
              security.session_id !== identity.sessionId ||
              security.session_version !== identity.sessionVersion
            ) {
              throw new AuthFlowInvalidError();
            }
            if (
              match.purpose === AUTH_FLOW_PURPOSE_PASSKEY_REGISTER ||
              match.purpose === AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP
            ) {
              await validateAuthSessionWithTx(tx, this.database.mainSource.engine, identity);
            }
          }
          result.payload = payload;
        },
      );
    });
    if (result.payload === undefined) throw new AuthFlowInvalidError();
    return result.payload;
  }

  private async selectLoginDomain(
    req: Request,
    settings: PasskeySettings,
    hint: string,
    credentialRPID: string,
  ): Promise<LoginDomain> {
    const origins = resolvePasskeyOrigins(req, settings);
    const primary = resolvePasskeyRPID(settings, origins);
    const configured = [primary, ...relyingPartyIDs(settings)];
    const requestOrigin = req.get('origin') ?? '';
    const available: string[] = [];
    for (const rpId of configured) {
      if (credentialRPID !== '' && rpId !== credentialRPID) continue;
      const allowed = originsForRPID(origins, rpId);
      if (
        allowed.length > 0 &&
        (requestOrigin === '' || isOriginAllowed(requestOrigin, allowed)) &&
        !available.includes(rpId)
      ) {
        available.push(rpId);
      }
    }
    if (available.length === 0) throw new PasskeyRPIDUnavailableError();
    const selected = credentialRPID || hint || available[0];
    if (!available.includes(selected)) throw new PasskeyRPIDUnavailableError();
    return { rpId: selected, rpIDs: available, origins: originsForRPID(origins, selected) };
  }
}

function sameIdentity(left: AuthSessionIdentity, right: AuthSessionIdentity): boolean {
  return left.userId === right.userId &&
    left.sessionId === right.sessionId &&
    left.userAuthVersion === right.userAuthVersion &&
    left.sessionVersion === right.sessionVersion;
}

function goTrimSpace(value: string): string {
  return value.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
}

function decodeBase64URL(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid base64url');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) throw new Error('invalid base64url');
  return Uint8Array.from(decoded);
}

function parsePasskeyFlowPayload(payload: string | null, purpose: string): PasskeyFlowPayload {
  let parsed: PasskeyFlowPayload;
  try {
    parsed = unmarshal(payload ?? '') as PasskeyFlowPayload;
  } catch {
    throw new AuthFlowInvalidError();
  }
  const data = parsed?.session_data;
  const security = parsed?.security;
  if (
    parsed === null || typeof parsed !== 'object' ||
    data === null || typeof data !== 'object' ||
    security === null || typeof security !== 'object' ||
    typeof data.challenge !== 'string' || data.challenge === '' ||
    typeof data.rpId !== 'string' || data.rpId === '' ||
    (data.user_id !== null && typeof data.user_id !== 'string') ||
    typeof data.expires !== 'string' || data.expires === '' ||
    typeof data.userVerification !== 'string' ||
    !Number.isSafeInteger(security.user_id) || security.user_id < 0 ||
    typeof security.session_id !== 'string' ||
    !Number.isSafeInteger(security.auth_version) || security.auth_version < 0 ||
    !Number.isSafeInteger(security.session_version) || security.session_version < 0 ||
    typeof security.scope !== 'string' ||
    typeof security.context_hash !== 'string'
  ) {
    throw new AuthFlowInvalidError();
  }
  const expires = new Date(data.expires);
  if (!Number.isFinite(expires.getTime())) throw new AuthFlowInvalidError();
  if (expires.getTime() <= Date.now()) throw new AuthFlowExpiredError();
  if (purpose === AUTH_FLOW_PURPOSE_LOGIN_PASSKEY) {
    if (
      security.user_id <= 0 ||
      security.auth_version <= 0 ||
      security.session_id !== '' ||
      security.session_version !== 0 ||
      !Number.isSafeInteger(security.login_flow_id) || (security.login_flow_id ?? 0) <= 0 ||
      !Number.isSafeInteger(security.login_expires_at) || (security.login_expires_at ?? 0) <= 0 ||
      (security.login_expires_at ?? 0) * 1000 <= Date.now() ||
      data.user_id !== Buffer.from(String(security.user_id), 'ascii').toString('base64')
    ) {
      throw new AuthFlowInvalidError();
    }
  }
  if (purpose === AUTH_FLOW_PURPOSE_PASSKEY_REGISTER || purpose === AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP) {
    if (
      security.user_id <= 0 || security.auth_version <= 0 ||
      security.session_id === '' || security.session_version <= 0 ||
      security.scope === '' || security.context_hash === '' ||
      data.user_id !== Buffer.from(String(security.user_id), 'ascii').toString('base64')
    ) {
      throw new AuthFlowInvalidError();
    }
  }
  if (purpose === AUTH_FLOW_PURPOSE_PASSKEY_REGISTER) {
    const authorization = security.authorization;
    if (
      authorization === null || typeof authorization !== 'object' ||
      !Number.isSafeInteger(authorization.proof_id) || authorization.proof_id <= 0 ||
      typeof authorization.method !== 'string' ||
      authorization.user_id !== security.user_id ||
      authorization.auth_version !== security.auth_version ||
      authorization.session_id !== security.session_id ||
      authorization.session_version !== security.session_version ||
      authorization.scope !== security.scope ||
      authorization.context_hash !== security.context_hash
    ) {
      throw new AuthFlowInvalidError();
    }
  }
  return parsed;
}

function credentialTransports(value: string): AuthenticatorTransport[] {
  try {
    const parsed = unmarshal(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((transport): transport is AuthenticatorTransport => (
      transport === 'ble' || transport === 'hybrid' || transport === 'internal' ||
      transport === 'nfc' || transport === 'usb'
    ));
  } catch {
    return [];
  }
}

function resolvePasskeyRPID(settings: PasskeySettings, origins: readonly string[]): string {
  const rpId = settings.rpId.trim();
  if (rpId !== '') {
    if (rpId.includes(':') && !rpId.startsWith('[')) {
      const colon = rpId.indexOf(':');
      if (colon === rpId.lastIndexOf(':')) return rpId.slice(0, colon);
    }
    return rpId;
  }
  if (origins.length === 0) throw new Error('passkey origin is not configured, cannot derive the RP ID');
  try {
    const host = new URL(origins[0]).host;
    if (host === '') throw new Error('empty host');
    if (host.includes(':') && !host.startsWith('[')) return host.slice(0, host.indexOf(':'));
    return host;
  } catch {
    throw new Error('failed to parse the Passkey origin');
  }
}

function resolvePasskeyOrigins(req: Request, settings: PasskeySettings): string[] {
  const configured = settings.origins.trim();
  if (configured !== '') {
    const origins = configured.split(',').map((origin) => origin.trim()).filter((origin) => origin !== '');
    if (origins.length > 0) {
      if (!settings.allowInsecureOrigin && origins.some((origin) => origin.toLowerCase().startsWith('http://'))) {
        throw new Error('passkey does not allow the insecure origin');
      }
      return origins;
    }
  }

  const forwardedProtoHeader = req.get('x-forwarded-proto') ?? '';
  const forwardedProtocolHeader = req.get('x-forwarded-protocol') ?? '';
  const absoluteURL = /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(req.originalUrl);
  const requestScheme = absoluteURL
    ? req.originalUrl.slice(0, req.originalUrl.indexOf('://')).toLowerCase()
    : '';
  let scheme = 'http';
  if (forwardedProtoHeader !== '') scheme = firstHeader(forwardedProtoHeader);
  else if (req.secure) scheme = 'https';
  else if (requestScheme !== '') scheme = requestScheme;
  else if (forwardedProtocolHeader !== '') scheme = forwardedProtocolHeader.trim().toLowerCase();
  let host = req.get('host') ?? '';
  if (scheme === 'http' && !settings.allowInsecureOrigin && !isLoopbackHost(host)) {
    throw new Error('passkey requires HTTPS');
  }
  if (host === '' && settings.serverAddress !== '') {
    try {
      const parsed = new URL(settings.serverAddress);
      host = parsed.host;
      if (scheme === '' && parsed.protocol !== '') scheme = parsed.protocol.slice(0, -1);
    } catch {
      host = '';
    }
  }
  if (host === '') throw new Error('cannot determine the Passkey origin');
  if (scheme === '') scheme = 'https';
  return [`${scheme}://${host}`];
}

function firstHeader(value: string | undefined): string {
  return (value ?? '').split(',')[0].trim().toLowerCase();
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host.startsWith('localhost:') ||
    host === '127.0.0.1' || host.startsWith('127.0.0.1:');
}
