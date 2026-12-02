import { Injectable, Optional } from '@nestjs/common';

import { decryptPassword, PasswordEncryptionError } from '../common/password-crypto';
import { generateHMACWithKey, hmacEqual, validatePasswordAndHash } from '../common/crypto';
import { isValidRole, ROLE_ADMIN_USER, ROLE_ROOT_USER, USER_STATUS_ENABLED } from '../common/constants';
import { marshal } from '../common/json';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import {
  AUTH_FLOW_PURPOSE_SECURITY_PROOF,
  AuthFlowConsumedError,
  AuthFlowExpiredError,
  AuthFlowInvalidError,
  consumeAuthFlowWithAction,
  type AuthFlowAuthorization,
  type AuthSessionIdentity,
} from '../model/auth-flow';
import { getPasskeySettings } from '../model/passkey';
import {
  TwoFANotEnabledError,
  getTwoFAByUserId,
  isTwoFALocked,
  verifyTwoFactorCode,
} from '../model/twofa';
import {
  UserNotFoundError,
  getUserVerificationState,
  isPasswordLoginEnabled,
  type UserVerificationState,
} from '../model/user';
import { validateAuthSessionWithTx } from '../model/user-session';
import { AccessTokenService } from './access-token';
import { AuthSessionService } from './auth-session';
import {
  AuthTokenExpiredError,
  AuthTokenInvalidError,
  ProofConsumedError,
  ProofContextError,
  ProofMethodError,
  ProofScopeError,
  authSigningKey,
  issueSecurityProof,
  verifySecurityProof,
  type VerificationBinding,
} from './auth-token';
import {
  VerificationFailedError,
  VerificationLockedError,
  VerificationUnavailableError,
} from './login-verification';
import { VerificationCodeError, validateNumericCode } from '../common/totp';

export const VERIFICATION_METHOD_2FA = '2fa';
export const VERIFICATION_METHOD_PASSKEY = 'passkey';
export const VERIFICATION_METHOD_PASSWORD = 'password';
export const VERIFICATION_METHOD_OAUTH = 'oauth';
export const VERIFICATION_METHOD_SESSION = 'session';

export const VERIFICATION_SCOPE_CHANNEL_KEY_READ = 'channel.key.read';
export const VERIFICATION_SCOPE_PASSKEY_REGISTER = 'passkey.register';
export const VERIFICATION_SCOPE_PASSKEY_DELETE = 'passkey.delete';
export const VERIFICATION_SCOPE_2FA_SETUP = '2fa.setup';
export const VERIFICATION_SCOPE_2FA_DISABLE = '2fa.disable';
export const VERIFICATION_SCOPE_2FA_BACKUP_CODES = '2fa.backup_codes.regenerate';
export const VERIFICATION_SCOPE_LOGIN = 'auth.login';
export const VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE = 'access_token.generate';
export const VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE = 'access_token.revoke';
export const VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE = 'access_token.update';
export const VERIFICATION_SCOPE_ACCOUNT_BIND = 'account.binding.bind';
export const VERIFICATION_SCOPE_ACCOUNT_UNBIND = 'account.binding.unbind';
export const VERIFICATION_SCOPE_PASSWORD_SET = 'account.password.set';
export const VERIFICATION_SCOPE_PASSWORD_CHANGE = 'account.password.change';
export const VERIFICATION_SCOPE_ACCOUNT_DELETE = 'account.delete';
export const VERIFICATION_SCOPE_ADMIN_USER_CREATE = 'admin.user.create';
export const VERIFICATION_SCOPE_ADMIN_USER_UPDATE = 'admin.user.update';
export const VERIFICATION_SCOPE_ADMIN_USER_DELETE = 'admin.user.delete';
export const VERIFICATION_SCOPE_ADMIN_USER_MANAGE = 'admin.user.manage';
export const VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET = 'admin.user.passkey.reset';
export const VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE = 'admin.user.2fa.disable';
export const VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR = 'admin.user.binding.clear';

const ADMIN_USER_SCOPE_PREFIX = 'admin.user.';
const ADMIN_USER_MANAGE_ACTIONS = new Set(['disable', 'enable', 'promote', 'demote']);
const BUILTIN_OAUTH_PROVIDERS = new Set(['github', 'discord', 'oidc', 'linuxdo', 'telegram']);
const PASSWORD_POLICY_SCOPES = new Set([
  VERIFICATION_SCOPE_ACCOUNT_BIND,
  VERIFICATION_SCOPE_ACCOUNT_UNBIND,
  VERIFICATION_SCOPE_PASSWORD_SET,
  VERIFICATION_SCOPE_PASSWORD_CHANGE,
  VERIFICATION_SCOPE_ACCOUNT_DELETE,
  VERIFICATION_SCOPE_ADMIN_USER_CREATE,
  VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
  VERIFICATION_SCOPE_ADMIN_USER_DELETE,
  VERIFICATION_SCOPE_ADMIN_USER_MANAGE,
  VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET,
  VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE,
  VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
]);

export class SecurityContextInvalidError extends Error {
  constructor() {
    super('The action details are invalid.');
    this.name = 'SecurityContextInvalidError';
  }
}

export class SecurityActionForbiddenError extends Error {
  constructor() {
    super('You do not have permission to perform this action.');
    this.name = 'SecurityActionForbiddenError';
  }
}

export class SecurityVerificationFlowRequiredError extends Error {
  constructor() {
    super('This verification method requires its dedicated verification flow.');
    this.name = 'SecurityVerificationFlowRequiredError';
  }
}

export class TwoFAAlreadyEnabledError extends Error {
  constructor() {
    super('Two-factor authentication is already enabled.');
    this.name = 'TwoFAAlreadyEnabledError';
  }
}

export interface VerificationOperation {
  scope: string;
  context?: unknown;
}

export interface VerificationMethodOption {
  method: string;
  available: boolean;
  reason?: string;
}

export interface VerificationOAuthProvider {
  slug: string;
  name: string;
}

export interface VerificationRequirements {
  scope: string;
  methods: VerificationMethodOption[];
  oauth_providers: VerificationOAuthProvider[];
  password_encryption_enabled: boolean;
}

export interface SecurityProof {
  proof_token: string;
  expires_at: number;
  method: string;
  scope: string;
}

export interface VerificationInput {
  method: string;
  scope: string;
  context?: unknown;
  code?: string;
  password?: string;
  password_encrypted?: string;
  encryption_key_id?: string;
}

interface OAuthVerificationProviders {
  providers: VerificationOAuthProvider[];
  telegramError: string | null;
}

@Injectable()
export class SecurityVerificationService {
  private readonly env: ServerEnv;

  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  async bindVerificationOperation(operation: VerificationOperation): Promise<VerificationBinding> {
    const fields = operation.context === undefined ? {} : objectFields(operation.context);
    let context: Record<string, unknown>;
    switch (operation.scope) {
      case VERIFICATION_SCOPE_CHANNEL_KEY_READ:
        context = { channel_id: positiveInteger(fields, 'channel_id', 1) };
        break;
      case VERIFICATION_SCOPE_ACCOUNT_BIND:
        context = await this.normalizeBindingContext(fields);
        break;
      case VERIFICATION_SCOPE_ACCOUNT_UNBIND:
        context = { provider_id: positiveInteger(fields, 'provider_id', 1) };
        break;
      case VERIFICATION_SCOPE_ADMIN_USER_UPDATE:
      case VERIFICATION_SCOPE_ADMIN_USER_DELETE:
      case VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET:
      case VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE:
        context = { user_id: positiveInteger(fields, 'user_id', 1) };
        break;
      case VERIFICATION_SCOPE_ADMIN_USER_MANAGE: {
        requireFieldCount(fields, 2);
        const userId = positiveInteger(fields, 'user_id', 2);
        const action = stringField(fields, 'action');
        if (!ADMIN_USER_MANAGE_ACTIONS.has(action)) throw new SecurityContextInvalidError();
        context = { user_id: userId, action };
        break;
      }
      case VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR: {
        requireFieldCount(fields, 2);
        const userId = positiveInteger(fields, 'user_id', 2);
        const providerID = optionalNonnegativeInteger(fields, 'provider_id');
        const bindingType = goTrimSpace(optionalString(fields, 'binding_type')).toLowerCase();
        if ((bindingType === '') === (providerID === 0) || utf8Length(bindingType) > 32) {
          throw new SecurityContextInvalidError();
        }
        context = { user_id: userId };
        if (bindingType !== '') context['binding_type'] = bindingType;
        if (providerID !== 0) context['provider_id'] = providerID;
        break;
      }
      case VERIFICATION_SCOPE_ADMIN_USER_CREATE: {
        requireFieldCount(fields, 1);
        const role = integerField(fields, 'role');
        if (role < ROLE_ADMIN_USER || !isValidRole(role)) throw new SecurityContextInvalidError();
        context = { role };
        break;
      }
      case VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE: {
        requireFieldCount(fields, 2);
        const scopes = normalizeScopeList(fields['scopes']);
        const expiresAt = integerField(fields, 'expires_at');
        if (expiresAt < 0) throw new SecurityContextInvalidError();
        context = { scopes, expires_at: expiresAt };
        break;
      }
      case VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE: {
        requireFieldCount(fields, 2);
        context = {
          token_id: positiveInteger(fields, 'token_id', 2),
          scopes: normalizeScopeList(fields['scopes']),
        };
        break;
      }
      case VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE: {
        requireFieldCount(fields, 1);
        const tokenID = optionalNonnegativeInteger(fields, 'token_id');
        const legacy = optionalBoolean(fields, 'legacy');
        if ((tokenID > 0) === legacy) throw new SecurityContextInvalidError();
        context = {};
        if (tokenID > 0) context['token_id'] = tokenID;
        if (legacy) context['legacy'] = true;
        break;
      }
      case VERIFICATION_SCOPE_PASSKEY_REGISTER:
      case VERIFICATION_SCOPE_PASSKEY_DELETE:
      case VERIFICATION_SCOPE_2FA_SETUP:
      case VERIFICATION_SCOPE_2FA_DISABLE:
      case VERIFICATION_SCOPE_2FA_BACKUP_CODES:
      case VERIFICATION_SCOPE_PASSWORD_SET:
      case VERIFICATION_SCOPE_PASSWORD_CHANGE:
      case VERIFICATION_SCOPE_ACCOUNT_DELETE:
        requireFieldCount(fields, 0);
        context = {};
        break;
      default:
        throw new ProofScopeError();
    }
    const payload = marshal({ scope: operation.scope, context });
    return {
      scope: operation.scope,
      contextHash: generateHMACWithKey(authSigningKey('verification-context'), payload),
    };
  }

  async getVerificationRequirements(identity: AuthSessionIdentity, scope: string): Promise<VerificationRequirements> {
    if (scope === VERIFICATION_SCOPE_LOGIN) throw new ProofScopeError();
    const state = await getUserVerificationState(this.database.main, this.database.mainSource.engine, identity.userId);
    if (state.status !== USER_STATUS_ENABLED || state.authVersion !== identity.userAuthVersion) {
      throw new AuthTokenInvalidError();
    }
    if (scope === VERIFICATION_SCOPE_CHANNEL_KEY_READ && state.role !== ROLE_ROOT_USER) {
      throw new SecurityActionForbiddenError();
    }
    if (scope.startsWith(ADMIN_USER_SCOPE_PREFIX) && state.role < ROLE_ADMIN_USER) {
      throw new SecurityActionForbiddenError();
    }
    await this.accessTokens.requireVerificationScope(identity, scope);
    const methods = await this.securityVerificationPolicy(scope, state);
    const passwordEnabled = await isPasswordLoginEnabled(this.database.main);
    for (const option of methods) {
      if (option.method === VERIFICATION_METHOD_PASSWORD && !passwordEnabled && PASSWORD_POLICY_SCOPES.has(scope)) {
        option.available = false;
        option.reason = 'Password authentication is disabled.';
      }
    }
    const requirements: VerificationRequirements = {
      scope,
      methods,
      oauth_providers: [],
      password_encryption_enabled: this.env.database.passwordLoginEncryptionEnabled,
    };
    if (!methods.some((option) => option.method === VERIFICATION_METHOD_OAUTH)) return requirements;
    if (identity.sessionId.startsWith('pat:')) {
      this.markUnavailable(methods, VERIFICATION_METHOD_OAUTH,
        'OAuth verification requires a browser sign-in. Enable two-factor authentication or a Passkey to continue.');
      return requirements;
    }
    const oauth = await this.verificationOAuthProviders(identity.userId);
    requirements.oauth_providers = oauth.providers;
    if (oauth.providers.length === 0) {
      this.markUnavailable(methods, VERIFICATION_METHOD_OAUTH,
        oauth.telegramError ?? 'No linked OAuth provider is available.');
    }
    return requirements;
  }

  async requireVerificationMethod(
    identity: AuthSessionIdentity,
    scope: string,
    method: string,
  ): Promise<VerificationRequirements> {
    const requirements = await this.getVerificationRequirements(identity, scope);
    const option = requirements.methods.find((candidate) => candidate.method === method);
    if (!option) throw new ProofMethodError();
    if (!option.available) throw new VerificationUnavailableError();
    return requirements;
  }

  async completeSecurityVerification(
    identity: AuthSessionIdentity,
    binding: VerificationBinding,
    method: string,
  ): Promise<SecurityProof> {
    await this.authSession.validateStepUpIdentity(identity);
    await this.requireVerificationMethod(identity, binding.scope, method);
    const { token, expiresAt } = await issueSecurityProof(this.database.main, identity, method, binding);
    return { proof_token: token, expires_at: expiresAt, method, scope: binding.scope };
  }

  async consumeOperationProof(
    raw: string,
    identity: AuthSessionIdentity,
    operation: VerificationOperation,
  ): Promise<AuthFlowAuthorization> {
    const binding = await this.bindVerificationOperation(operation);
    const claims = await verifySecurityProof(raw, identity, binding);
    await this.authSession.validateStepUpIdentity(identity);
    await this.requireVerificationMethod(identity, binding.scope, claims.method ?? '');
    let flow;
    try {
      flow = await consumeAuthFlowWithAction(
        this.database.main,
        claims.jti ?? '',
        {
          purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF,
          userId: identity.userId,
          sessionId: identity.sessionId,
        },
        async (tx) => validateAuthSessionWithTx(tx, this.database.mainSource.engine, identity),
      );
    } catch (error) {
      if (error instanceof AuthFlowConsumedError) throw new ProofConsumedError();
      if (error instanceof AuthFlowExpiredError) throw new AuthTokenExpiredError();
      if (error instanceof AuthFlowInvalidError) throw new AuthTokenInvalidError();
      throw error;
    }
    return {
      ...identity,
      proofId: flow.id,
      scope: binding.scope,
      contextHash: binding.contextHash,
      method: claims.method ?? '',
    };
  }

  async validateFlowAuthorization(
    identity: AuthSessionIdentity,
    operation: VerificationOperation,
    authorization: AuthFlowAuthorization | null | undefined,
  ): Promise<void> {
    if (!authorization || authorization.proofId <= 0 || !sameIdentity(identity, authorization)) {
      throw new AuthFlowInvalidError();
    }
    const binding = await this.bindVerificationOperation(operation);
    if (authorization.scope !== binding.scope || !hmacEqual(authorization.contextHash, binding.contextHash)) {
      throw new AuthFlowInvalidError();
    }
    await this.authSession.validateStepUpIdentity(identity);
    await this.requireVerificationMethod(identity, binding.scope, authorization.method);
  }

  async verifySecurityInput(identity: AuthSessionIdentity, input: VerificationInput): Promise<SecurityProof> {
    const binding = await this.bindVerificationOperation({ scope: input.scope, context: input.context });
    await this.requireVerificationMethod(identity, input.scope, input.method);
    switch (input.method) {
      case VERIFICATION_METHOD_PASSWORD: {
        let password = input.password ?? '';
        if (this.env.database.passwordLoginEncryptionEnabled) {
          try {
            password = decryptPassword(input.password_encrypted ?? '', input.encryption_key_id ?? '');
          } catch (error) {
            if (error instanceof PasswordEncryptionError) throw new VerificationFailedError();
            throw error;
          }
        }
        const user = await this.database.main.user.findFirst({
          where: { id: identity.userId, deleted_at: null },
          select: { password: true },
        });
        if (!user) throw new UserNotFoundError();
        if (password === '' || user.password === '' || !(await validatePasswordAndHash(password, user.password))) {
          throw new VerificationFailedError();
        }
        break;
      }
      case VERIFICATION_METHOD_2FA: {
        if (input.scope === VERIFICATION_SCOPE_2FA_BACKUP_CODES) {
          try {
            validateNumericCode(input.code ?? '');
          } catch (error) {
            if (error instanceof VerificationCodeError) throw new VerificationFailedError();
            throw error;
          }
        }
        const twoFA = await getTwoFAByUserId(this.database.main, identity.userId);
        if (!twoFA || !twoFA.isEnabled) throw new TwoFANotEnabledError();
        if (isTwoFALocked(twoFA)) throw new VerificationLockedError();
        if (!(await verifyTwoFactorCode(this.database.main, twoFA, input.code ?? ''))) {
          throw new VerificationFailedError();
        }
        break;
      }
      case VERIFICATION_METHOD_PASSKEY:
      case VERIFICATION_METHOD_OAUTH:
        throw new SecurityVerificationFlowRequiredError();
      default:
        throw new ProofMethodError();
    }
    return this.completeSecurityVerification(identity, binding, input.method);
  }

  private async normalizeBindingContext(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
    const provider = goTrimSpace(stringField(fields, 'provider'));
    if (provider === 'email') {
      requireFieldCount(fields, 2);
      const email = goTrimSpace(optionalString(fields, 'email')).toLowerCase();
      if (!isEmail(email) || optionalString(fields, 'code') !== '') throw new SecurityContextInvalidError();
      return { provider, email };
    }
    if (provider === 'wechat') {
      requireFieldCount(fields, 2);
      const code = goTrimSpace(optionalString(fields, 'code'));
      if (code === '' || utf8Length(code) > 128 || optionalString(fields, 'email') !== '') {
        throw new SecurityContextInvalidError();
      }
      return { provider, code };
    }
    requireFieldCount(fields, 1);
    if (provider === '' || utf8Length(provider) > 64 || !(await this.oauthProviderExists(provider))) {
      throw new SecurityContextInvalidError();
    }
    return { provider };
  }

  private async oauthProviderExists(slug: string): Promise<boolean> {
    if (BUILTIN_OAUTH_PROVIDERS.has(slug)) return true;
    const provider = await this.database.main.customOAuthProvider.findUnique({
      where: { slug },
      select: { id: true },
    });
    return provider !== null;
  }

  private async securityVerificationPolicy(
    scope: string,
    state: UserVerificationState,
  ): Promise<VerificationMethodOption[]> {
    const methods: string[] = [];
    if (state.hasTwoFA) methods.push(VERIFICATION_METHOD_2FA);
    if (state.hasPasskey) methods.push(VERIFICATION_METHOD_PASSKEY);
    switch (scope) {
      case VERIFICATION_SCOPE_CHANNEL_KEY_READ:
      case VERIFICATION_SCOPE_PASSKEY_DELETE:
      case VERIFICATION_SCOPE_LOGIN:
        break;
      case VERIFICATION_SCOPE_2FA_DISABLE:
      case VERIFICATION_SCOPE_2FA_BACKUP_CODES:
        if (!state.hasTwoFA) throw new TwoFANotEnabledError();
        break;
      case VERIFICATION_SCOPE_PASSKEY_REGISTER:
      case VERIFICATION_SCOPE_2FA_SETUP:
      case VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE:
      case VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE:
      case VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE:
      case VERIFICATION_SCOPE_ACCOUNT_BIND:
      case VERIFICATION_SCOPE_ACCOUNT_UNBIND:
      case VERIFICATION_SCOPE_PASSWORD_SET:
      case VERIFICATION_SCOPE_PASSWORD_CHANGE:
      case VERIFICATION_SCOPE_ACCOUNT_DELETE:
      case VERIFICATION_SCOPE_ADMIN_USER_CREATE:
      case VERIFICATION_SCOPE_ADMIN_USER_UPDATE:
      case VERIFICATION_SCOPE_ADMIN_USER_DELETE:
      case VERIFICATION_SCOPE_ADMIN_USER_MANAGE:
      case VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET:
      case VERIFICATION_SCOPE_ADMIN_USER_2FA_DISABLE:
      case VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR:
        if (scope === VERIFICATION_SCOPE_ACCOUNT_DELETE && state.role === ROLE_ROOT_USER) {
          throw new SecurityActionForbiddenError();
        }
        if (scope === VERIFICATION_SCOPE_2FA_SETUP && state.hasTwoFA) throw new TwoFAAlreadyEnabledError();
        if ((scope === VERIFICATION_SCOPE_PASSWORD_SET && state.hasPassword) ||
            (scope === VERIFICATION_SCOPE_PASSWORD_CHANGE && !state.hasPassword)) {
          throw new SecurityActionForbiddenError();
        }
        if (methods.length === 0) methods.push(state.hasPassword ? VERIFICATION_METHOD_PASSWORD : VERIFICATION_METHOD_OAUTH);
        break;
      default:
        throw new ProofScopeError();
    }
    const passkeyEnabled = (await getPasskeySettings(this.database.main)).enabled;
    return methods.map((method) => {
      const option: VerificationMethodOption = { method, available: true };
      if (method === VERIFICATION_METHOD_2FA && state.twoFALocked) {
        option.available = false;
        option.reason = 'Two-factor authentication is temporarily locked.';
      }
      if ((method === VERIFICATION_METHOD_PASSKEY || scope === VERIFICATION_SCOPE_PASSKEY_REGISTER) && !passkeyEnabled) {
        option.available = false;
        option.reason = 'Passkey authentication is disabled.';
      }
      return option;
    });
  }

  private async verificationOAuthProviders(userId: number): Promise<OAuthVerificationProviders> {
    const [user, options, customProviders] = await Promise.all([
      this.database.main.user.findFirst({
        where: { id: userId, deleted_at: null },
        select: {
          github_id: true,
          discord_id: true,
          oidc_id: true,
          telegram_id: true,
          linux_do_id: true,
        },
      }),
      this.database.main.option.findMany({
        where: {
          key: {
            in: [
              'GitHubOAuthEnabled', 'LinuxDOOAuthEnabled', 'TelegramOAuthEnabled',
              'discord.enabled', 'oidc.enabled', 'oidc.display_name',
              'telegram.client_id', 'telegram.client_secret',
            ],
          },
        },
        select: { key: true, value: true },
      }),
      this.database.main.customOAuthProvider.findMany({
        select: { id: true, slug: true, name: true, enabled: true },
      }),
    ]);
    if (!user) throw new UserNotFoundError();
    const values = new Map(options.map((option) => [option.key, option.value]));
    const enabledCustomProviders = customProviders.filter((provider) => provider.enabled);
    const providers: VerificationOAuthProvider[] = [];
    if (values.get('GitHubOAuthEnabled') === 'true' && user.github_id !== '') {
      providers.push({ slug: 'github', name: 'GitHub' });
    }
    if (values.get('discord.enabled') === 'true' && user.discord_id !== '') {
      providers.push({ slug: 'discord', name: 'Discord' });
    }
    if (values.get('oidc.enabled') === 'true' && user.oidc_id !== '') {
      const displayName = values.get('oidc.display_name')?.trim() || 'OIDC';
      providers.push({ slug: 'oidc', name: displayName });
    }
    if (values.get('LinuxDOOAuthEnabled') === 'true' && user.linux_do_id !== '') {
      providers.push({ slug: 'linuxdo', name: 'Linux DO' });
    }
    if (values.get('TelegramOAuthEnabled') === 'true' && user.telegram_id !== '' &&
        (values.get('telegram.client_id') ?? '').trim() !== '' &&
        (values.get('telegram.client_secret') ?? '').trim() !== '') {
      providers.push({ slug: 'telegram', name: 'Telegram' });
    }
    if (enabledCustomProviders.length > 0) {
      const bindings = await this.database.main.userOAuthBinding.findMany({
        where: { user_id: userId, provider_id: { in: enabledCustomProviders.map((provider) => provider.id) } },
        select: { provider_id: true, provider_user_id: true },
      });
      const bound = new Set(bindings.filter((binding) => binding.provider_user_id !== '').map((binding) => binding.provider_id));
      for (const provider of enabledCustomProviders) {
        if (bound.has(provider.id)) providers.push({ slug: provider.slug, name: provider.name });
      }
    }
    providers.sort((left, right) => Buffer.compare(Buffer.from(left.slug), Buffer.from(right.slug)));
    let telegramError: string | null = null;
    if (user.telegram_id !== '') {
      if (customProviders.some((provider) => provider.slug === 'telegram')) {
        telegramError = 'The telegram OAuth provider name is reserved. Ask your administrator to rename the conflicting custom provider.';
      } else if (values.get('TelegramOAuthEnabled') !== 'true' ||
          (values.get('telegram.client_id') ?? '').trim() === '' ||
          (values.get('telegram.client_secret') ?? '').trim() === '') {
        telegramError = 'Telegram OAuth is not configured or enabled. Please contact your administrator.';
      }
    }
    return { providers, telegramError };
  }

  private markUnavailable(methods: VerificationMethodOption[], method: string, reason: string): void {
    const option = methods.find((candidate) => candidate.method === method);
    if (!option) return;
    option.available = false;
    option.reason = reason;
  }
}

function objectFields(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SecurityContextInvalidError();
  }
  return value as Record<string, unknown>;
}

function requireFieldCount(fields: Record<string, unknown>, count: number): void {
  if (Object.keys(fields).length !== count) throw new SecurityContextInvalidError();
}

function integerField(fields: Record<string, unknown>, key: string): number {
  const value = fields[key];
  if (!Number.isSafeInteger(value)) throw new SecurityContextInvalidError();
  return value as number;
}

function positiveInteger(fields: Record<string, unknown>, key: string, count: number): number {
  requireFieldCount(fields, count);
  const value = integerField(fields, key);
  if (value <= 0) throw new SecurityContextInvalidError();
  return value;
}

function optionalNonnegativeInteger(fields: Record<string, unknown>, key: string): number {
  const value = fields[key];
  if (value === undefined) return 0;
  const integer = integerField(fields, key);
  if (integer < 0) throw new SecurityContextInvalidError();
  return integer;
}

function optionalBoolean(fields: Record<string, unknown>, key: string): boolean {
  const value = fields[key];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new SecurityContextInvalidError();
  return value;
}

function stringField(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (typeof value !== 'string') throw new SecurityContextInvalidError();
  return value;
}

function optionalString(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new SecurityContextInvalidError();
  return value;
}

function normalizeScopeList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) {
    throw new SecurityContextInvalidError();
  }
  const scopes: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new SecurityContextInvalidError();
    const scope = goTrimSpace(item);
    if (scope === '' || utf8Length(scope) > 64) throw new SecurityContextInvalidError();
    scopes.push(scope);
  }
  return [...new Set(scopes)].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function goTrimSpace(value: string): string {
  return value.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
}

function isEmail(value: string): boolean {
  return /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(value);
}

function sameIdentity(left: AuthSessionIdentity, right: AuthSessionIdentity): boolean {
  return left.userId === right.userId &&
    left.sessionId === right.sessionId &&
    left.userAuthVersion === right.userAuthVersion &&
    left.sessionVersion === right.sessionVersion;
}
