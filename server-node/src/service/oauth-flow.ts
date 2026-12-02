/**
 * User-facing OAuth flows and email binding.
 *
 * Ported from the Go gateway:
 * - `controller/oauth.go` (unified provider OAuth: state, callback, bind, verification)
 * - `controller/wechat.go` (WeChat login/bind), `controller/telegram.go` (legacy 410)
 * - `service/email_binding.go` + `model/email_binding.go` (email binding)
 * - `service/oauth_verification.go`, `service/account_security.go`,
 *   `model/account_security.go`, `model/external_identity_claim.go`
 *
 * Security model (OWASP ASVS v5 / OAuth cheat sheet): state is a server-generated,
 * single-use, short-expiry token whose HMAC is stored server side and bound to the
 * browser session and provider; provider token exchanges happen server side only;
 * access tokens are never logged, returned, or audited; binding requires an
 * authenticated session plus a security proof; email binding requires e-mail
 * verification codes; unbinding keeps at least one login method.
 */

import { createHash, createPublicKey, randomInt, verify as cryptoVerify } from 'node:crypto';
import type { webcrypto } from 'node:crypto';

type JsonWebKey = webcrypto.JsonWebKey;

/** A JSON Web Key as returned by a provider JWKS document. */
interface OAuthJwk extends JsonWebKey {
  kid?: string;
}
import type { Request } from 'express';
import { Prisma } from '../../generated/sqlite';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import {
  AUTH_FLOW_INTENT_BIND,
  AUTH_FLOW_INTENT_LOGIN,
  AUTH_FLOW_INTENT_VERIFY,
  AUTH_FLOW_PURPOSE_EMAIL_BINDING,
  AUTH_FLOW_PURPOSE_OAUTH,
  authFlowTokenHash,
  consumeAuthFlow,
  consumeAuthFlowWithAction,
  createAuthFlow,
  getAuthFlow,
} from '../model/auth-flow';
import type {
  AuthFlowAuthorization,
  AuthFlowExecutor,
  AuthFlowMatch,
  AuthFlowRecord,
  AuthSessionIdentity,
} from '../model/auth-flow';
import { validateAuthSessionWithTx } from '../model/user-session';
import { getPasskeySettings } from '../model/passkey';
import {
  getSelfUserById,
  getUserVerificationState,
  isPasswordLoginEnabled,
  UserNotFoundError,
} from '../model/user';
import { hashAccountPassword } from '../common/account-password';
import { generateRandomCharsKey, validatePasswordAndHash } from '../common/crypto';
import { VerificationCodeError, validateNumericCode } from '../common/totp';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { unmarshal } from '../common/json';
import { USER_STATUS_ENABLED } from '../common/constants';
import { EmailService } from './email';
import { protectedFetch } from './outbound-http';
import { LoginVerificationService, VerificationUnavailableError } from './login-verification';
import type { LoginChallenge } from './login-verification';
import {
  SecurityVerificationService,
  VERIFICATION_METHOD_2FA,
  VERIFICATION_METHOD_OAUTH,
  VERIFICATION_METHOD_PASSKEY,
  VERIFICATION_SCOPE_ACCOUNT_BIND,
} from './security-verification';
import { translate } from '../i18n';
import {
  MsgEmailBindingCode,
  MsgEmailBindingNewIntro,
  MsgEmailBindingNewValidity,
  MsgEmailBindingOldIntro,
  MsgEmailBindingOldValidity,
  MsgEmailBindingSubject,
  MsgEmailSecurityNoticeAdvice,
  MsgEmailSecurityNoticeChanged,
  MsgEmailSecurityNoticeSubject,
  MsgSecurityEventEmailChangeRequested,
  MsgSecurityEventEmailChanged,
  MsgSecurityEventEmailConfirmed,
  MsgSecurityEventLoginLinked,
  MsgSecurityEventWeChatLinked,
} from '../i18n/keys';
import { parseGoBool } from '../setting/config/config-manager';

type Executor = AuthFlowExecutor;

// ---------------------------------------------------------------------------
// Errors (Go: model/account_security.go, service/email_binding.go, oauth/*.go,
// controller/secure_verification.go mapping table)
// ---------------------------------------------------------------------------

export class OAuthUserDeletedError extends Error {}
export class OAuthRegistrationDisabledError extends Error {}
export class OAuthEmailAlreadyTakenError extends Error {}
export class OAuthLegacyBindingNotConfirmedError extends Error {
  constructor(public readonly provider: string) {
    super('legacy binding not confirmed');
  }
}
/** Go oauth.OAuthError: provider-agnostic failure with a translated message. */
export class OAuthProviderError extends Error {
  constructor(
    public readonly messageKey: string,
    public readonly params: Record<string, string> = {},
  ) {
    super(messageKey);
  }
}
export class OAuthAccessDeniedError extends Error {}
export class OAuthTrustLevelError extends Error {
  constructor(
    public readonly required: number,
    public readonly current: number,
  ) {
    super('trust level too low');
  }
}
export class AccountEmailInvalidError extends Error {}
export class AccountEmailRestrictedError extends Error {}
export class EmailAlreadyTakenError extends Error {}
export class EmailBindingDeliveryError extends Error {}
export class EmailBindingCodeInvalidError extends Error {}
export class EmailBindingLockedError extends Error {}
export class EmailBindingResendWaitError extends Error {}
export class AccountBindingChangedError extends Error {}
export class LastLoginMethodError extends Error {}
export class TelegramOAuthNotConfiguredError extends Error {}
export class TelegramOAuthConflictError extends Error {}
export class TelegramOAuthFailedError extends Error {}
export class TelegramAccountNotBoundError extends Error {}
export class OAuthAccountMismatchError extends Error {}
export class ExternalIdentityAlreadyClaimedError extends Error {}
export class VerificationFlowInvalidError extends Error {}

// ---------------------------------------------------------------------------
// Shared helpers (Go: model/user.go, common/str.go, common/constants.go)
// ---------------------------------------------------------------------------

export const USER_NAME_MAX_LENGTH = 20;

const EMAIL_DOMAIN_WHITELIST_DEFAULT = [
  'gmail.com',
  '163.com',
  '126.com',
  'qq.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
  'yahoo.com',
  'foxmail.com',
];

/** Go model.NormalizeEmail. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Go common.MaskEmail — masks the local part of an address for audit logs. */
export function maskEmail(email: string): string {
  const normalized = email.trim();
  if (normalized === '') return '***masked***';
  const index = normalized.indexOf('@');
  if (index < 0) return '***masked***';
  return '***' + normalized.substring(index);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function trimNonEmpty(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/** Go common.GetRandomString over digits: a six-digit numeric verification code. */
function generateNumericCode(length: number): string {
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += String(randomInt(0, 10));
  }
  return code;
}

interface OAuthUserRow {
  id: number;
  username: string;
  display_name: string;
  email: string;
  github_id: string;
  discord_id: string;
  oidc_id: string;
  wechat_id: string;
  telegram_id: string;
  linux_do_id: string;
  status: number;
  role: number;
  auth_version: bigint;
}

const userRowSelect = {
  id: true,
  username: true,
  display_name: true,
  email: true,
  github_id: true,
  discord_id: true,
  oidc_id: true,
  wechat_id: true,
  telegram_id: true,
  linux_do_id: true,
  status: true,
  role: true,
  auth_version: true,
} as const;

/** `model.LoadOptionsFromDatabase` restricted to `keys` — the options table as a map. */
export interface OptionsSnapshot {
  values: Map<string, string>;
}

/**
 * `common.OptionMap` read through the database: Go serves these flags from the
 * in-memory map its option sync keeps warm, so every reader of a gateway flag
 * takes the same snapshot instead of re-deriving it per feature.
 */
export async function loadOptionsSnapshot(executor: Executor, keys: string[]): Promise<OptionsSnapshot> {
  const rows = await executor.option.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true },
  });
  const values = new Map<string, string>();
  for (const row of rows) values.set(row.key, row.value);
  return { values };
}

// ---------------------------------------------------------------------------
// User binding helpers (Go: model/user.go, model/account_security.go,
// model/external_identity_claim.go)
// ---------------------------------------------------------------------------

/**
 * Go model.ensureEmailAvailableWithTx: no other live user may own the address.
 * Uses LOWER(email) so SQLite / MySQL / PostgreSQL behave identically.
 */
export async function ensureEmailAvailableWithTx(
  tx: Executor,
  email: string,
  excludeUserId: number,
): Promise<void> {
  const rows = await tx.$queryRaw<{ count: bigint | number }[]>`
    SELECT COUNT(*) AS count FROM users WHERE LOWER(email) = ${email} ${
      excludeUserId > 0 ? Prisma.sql`AND id <> ${excludeUserId}` : Prisma.empty
    }`;
  const count = Number(rows[0]?.count ?? 0);
  if (count > 0) {
    throw new EmailAlreadyTakenError();
  }
}

/**
 * Go model.lockNormalizedEmail: serialize concurrent email changes for the same
 * address. PostgreSQL takes a transaction advisory lock, MySQL locks a matching
 * row with FOR UPDATE, SQLite relies on its single-writer model.
 */
export async function lockNormalizedEmail(tx: Executor, engine: DatabaseEngine, email: string): Promise<void> {
  if (email === '') return;
  if (engine === 'postgres') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${email}))`;
    return;
  }
  if (engine === 'mysql') {
    await tx.$executeRaw`SELECT id FROM users WHERE email = ${email} FOR UPDATE`;
  }
  // SQLite: single writer per database; no extra statement is needed.
}

/** Go model.GetMaxUserId: highest existing id, including soft-deleted users. */
async function getMaxUserId(tx: Executor): Promise<number> {
  const row = await tx.user.findFirst({
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  return row?.id ?? 0;
}

/** Go model.GetUserIdByAffCode. */
export async function getUserIdByAffCode(executor: Executor, affCode: string): Promise<number> {
  if (affCode === '') return 0;
  const row = await executor.user.findFirst({
    where: { aff_code: affCode },
    select: { id: true },
  });
  return row?.id ?? 0;
}

/** Go model.CheckUserExistOrDeleted: username or email, ignoring soft delete. */
export async function checkUserExistOrDeleted(
  executor: Executor,
  username: string,
  email: string,
): Promise<boolean> {
  if (username === '' && email === '') return false;
  const normalized = normalizeEmail(email);
  if (username !== '') {
    const byName = await executor.user.findFirst({ where: { username }, select: { id: true } });
    if (byName !== null) return true;
  }
  if (normalized === '') return false;
  // LOWER(email) behaves the same on SQLite, MySQL, and PostgreSQL.
  const rows = await executor.$queryRaw<{ id: number }[]>`
    SELECT id FROM users WHERE LOWER(email) = ${normalized} LIMIT 1`;
  return rows.length > 0;
}

/**
 * Go model.Is*IdAlreadyTaken for builtin columns. GitHub/Discord/Telegram/WeChat
 * count include soft-deleted users, OIDC only counts live users, and all of them
 * treat exactly one match as "taken" (multi-row legacy data is tolerated).
 */
async function isColumnUserIdTaken(
  executor: Executor,
  column: 'github_id' | 'discord_id' | 'oidc_id' | 'wechat_id' | 'telegram_id' | 'linux_do_id',
  id: string,
): Promise<boolean> {
  if (id === '') return false;
  const count = await executor.user.count({
    where: column === 'oidc_id' ? { [column]: id, deleted_at: null } : { [column]: id },
  });
  return count === 1;
}

/** Go model.FillUserByProviderID for builtin columns: scoped lookup, oldest row. */
async function fillUserByColumn(
  executor: Executor,
  column: 'github_id' | 'discord_id' | 'oidc_id' | 'wechat_id' | 'telegram_id' | 'linux_do_id',
  id: string,
): Promise<OAuthUserRow | null> {
  if (id === '') return null;
  const row = await executor.user.findFirst({
    where: { [column]: id, deleted_at: null },
    orderBy: { id: 'asc' },
    select: userRowSelect,
  });
  return row as OAuthUserRow | null;
}

async function getUserByOAuthBinding(
  executor: Executor,
  providerId: number,
  providerUserId: string,
): Promise<OAuthUserRow | null> {
  if (providerId <= 0 || providerUserId === '') return null;
  const binding = await executor.userOAuthBinding.findFirst({
    where: { provider_id: providerId, provider_user_id: providerUserId },
    select: { user_id: true },
  });
  if (binding === null) return null;
  const row = await executor.user.findFirst({
    where: { id: binding.user_id, deleted_at: null },
    select: userRowSelect,
  });
  return row as OAuthUserRow | null;
}

async function isProviderUserIdTaken(
  executor: Executor,
  providerId: number,
  providerUserId: string,
): Promise<boolean> {
  if (providerId <= 0 || providerUserId === '') return false;
  const count = await executor.userOAuthBinding.count({
    where: { provider_id: providerId, provider_user_id: providerUserId },
  });
  return count > 0;
}

/**
 * Go model.UpdateUserBindColumnForSessionWithTx: claims a builtin provider id for
 * the authenticated session, rejecting ids owned by somebody else.
 */
async function updateUserBindColumnForSessionWithTx(
  tx: Executor,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  column: 'github_id' | 'discord_id' | 'oidc_id' | 'linux_do_id' | 'wechat_id',
  value: string,
): Promise<void> {
  if (value === '') throw new AccountBindingChangedError();
  await validateAuthSessionWithTx(tx, engine, identity);
  const count = await tx.user.count({
    where: { [column]: value, id: { not: identity.userId } },
  });
  if (count > 0) {
    throw new AccountBindingChangedError();
  }
  await tx.user.update({
    where: { id: identity.userId },
    data: { [column]: value },
  });
}

/**
 * Go model.UpdateUserOAuthBindingForSessionWithTx: upserts the provider subject
 * owned by the authenticated session.
 */
async function updateUserOAuthBindingForSessionWithTx(
  tx: Executor,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  providerId: number,
  providerUserId: string,
): Promise<void> {
  if (providerId <= 0 || providerUserId === '' || providerUserId.length > 256) {
    throw new AccountBindingChangedError();
  }
  await validateAuthSessionWithTx(tx, engine, identity);
  const existing = await tx.userOAuthBinding.findFirst({
    where: { user_id: identity.userId, provider_id: providerId },
    select: { id: true },
  });
  if (existing === null) {
    await tx.userOAuthBinding.create({
      data: {
        user_id: identity.userId,
        provider_id: providerId,
        provider_user_id: providerUserId,
        created_at: new Date(),
      },
    });
    return;
  }
  await tx.userOAuthBinding.update({
    where: { id: existing.id },
    data: { provider_user_id: providerUserId },
  });
}

/**
 * Go model.ClaimExternalIdentityWithTx: records the subject in the claims table
 * and refuses when another user already owns it.
 */
async function claimExternalIdentityWithTx(
  tx: Executor,
  provider: string,
  subject: string,
  userId: number,
): Promise<void> {
  const normalizedSubject = subject.trim();
  if (normalizedSubject === '') throw new ExternalIdentityAlreadyClaimedError();
  try {
    await tx.externalIdentityClaim.create({
      data: { provider, subject: normalizedSubject, user_id: userId, created_at: new Date() },
    });
  } catch (error) {
    // Go's OnConflict DoNothing: the row already exists, and the owner read-back
    // below decides whether this user may keep the subject.
    if (!((error as { code?: string }).code === 'P2002')) throw error;
  }
  const claim = await tx.externalIdentityClaim.findFirst({
    where: { provider, subject: normalizedSubject },
    select: { user_id: true },
  });
  if (claim !== null && claim.user_id !== userId) {
    throw new ExternalIdentityAlreadyClaimedError();
  }
  const userClaim = await tx.externalIdentityClaim.findFirst({
    where: { provider, user_id: userId },
    select: { subject: true },
  });
  if (userClaim !== null && userClaim.subject !== normalizedSubject) {
    throw new ExternalIdentityAlreadyClaimedError();
  }
}

/**
 * Go model.BindTelegramForSessionWithTx: telegram binds go through the claims
 * table so the same subject cannot be claimed twice.
 */
async function bindTelegramForSessionWithTx(
  tx: Executor,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  telegramId: string,
): Promise<void> {
  if (telegramId === '') throw new AccountBindingChangedError();
  await validateAuthSessionWithTx(tx, engine, identity);
  const user = await tx.user.findFirst({
    where: { id: identity.userId },
    select: { id: true, telegram_id: true },
  });
  if (user === null) throw new AccountBindingChangedError();
  if (trimNonEmpty(user.telegram_id) !== '') {
    throw new ExternalIdentityAlreadyClaimedError();
  }
  await claimExternalIdentityWithTx(tx, 'telegram', telegramId, identity.userId);
  const updated = await tx.user.updateMany({
    where: { id: identity.userId, telegram_id: '' },
    data: { telegram_id: telegramId },
  });
  if (updated.count !== 1) {
    throw new ExternalIdentityAlreadyClaimedError();
  }
}

/** Go model.MigrateLegacyGitHubBindingWithTx. */
async function migrateLegacyGitHubBindingWithTx(
  tx: Executor,
  userId: number,
  gitHubID: string,
  legacyID: string,
): Promise<boolean> {
  const count = await tx.user.count({
    where: { github_id: gitHubID, id: { not: userId } },
  });
  if (count > 0) {
    throw new ExternalIdentityAlreadyClaimedError();
  }
  const updated = await tx.user.updateMany({
    where: { id: userId, github_id: legacyID },
    data: { github_id: gitHubID },
  });
  return updated.count === 1;
}

// ---------------------------------------------------------------------------
// Account email validation (Go service/email_binding.go / service/account_email.go)
// ---------------------------------------------------------------------------

export interface EmailPolicy {
  restrictionEnabled: boolean;
  domainWhitelist: string[];
  aliasRestrictionEnabled: boolean;
}

export function readEmailPolicy(snapshot: OptionsSnapshot): EmailPolicy {
  const whitelistRaw = snapshot.values.get('EmailDomainWhitelist') ?? '';
  const whitelist = whitelistRaw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '');
  return {
    restrictionEnabled: parseGoBool(snapshot.values.get('EmailDomainRestrictionEnabled') ?? '') ?? false,
    domainWhitelist: whitelist.length > 0 ? whitelist : EMAIL_DOMAIN_WHITELIST_DEFAULT,
    aliasRestrictionEnabled: parseGoBool(snapshot.values.get('EmailAliasRestrictionEnabled') ?? '') ?? false,
  };
}

/**
 * Go ValidateAccountEmail: normalizes and validates the address against the
 * administrator's email policy.
 */
export function validateAccountEmail(email: string, policy: EmailPolicy): string {
  const normalized = normalizeEmail(email);
  if (normalized === '') {
    throw new AccountEmailInvalidError();
  }
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === normalized.length - 1 || normalized.length > 50) {
    throw new AccountEmailInvalidError();
  }
  const domain = normalized.substring(atIndex + 1);
  if (policy.restrictionEnabled && !policy.domainWhitelist.includes(domain)) {
    throw new AccountEmailRestrictedError();
  }
  const local = normalized.substring(0, atIndex);
  if (policy.aliasRestrictionEnabled && (local.includes('+') || local.includes('.'))) {
    throw new AccountEmailRestrictedError();
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Email binding state (Go model/email_binding.go)
// ---------------------------------------------------------------------------

const EMAIL_BINDING_TTL_MS = 10 * 60 * 1000;
const EMAIL_BINDING_RESEND_DELAY_SECONDS = 60;
const EMAIL_BINDING_MAX_ATTEMPTS = 5;

interface EmailBindingState {
  authorization: {
    proof_id: number;
    scope: string;
    context_hash: string;
    method: string;
    user_id: number;
    session_id: string;
    user_auth_version: number;
    session_version: number;
  };
  current_email: string;
  email: string;
  new_code_hash: string;
  old_code_hash?: string;
  failed_attempts: number;
  resend_at: number;
}

function parseEmailBindingState(flow: AuthFlowRecord): EmailBindingState | null {
  const payload = flow.payload ?? '';
  if (payload === '') return null;
  const state = unmarshal(payload) as EmailBindingState | null;
  if (state === null || typeof state !== 'object') return null;
  if (typeof state.email !== 'string' || state.email === '') return null;
  if (typeof state.new_code_hash !== 'string' || state.new_code_hash === '') return null;
  if (typeof state.authorization !== 'object' || state.authorization === null) return null;
  return state;
}

function emailBindingMatch(): AuthFlowMatch {
  return { purpose: AUTH_FLOW_PURPOSE_EMAIL_BINDING };
}

// ---------------------------------------------------------------------------
// Providers (Go oauth/*.go)
// ---------------------------------------------------------------------------

export interface OAuthToken {
  accessToken: string;
  tokenType: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  idToken: string;
  clientID: string;
}

export interface OAuthUser {
  providerUserID: string;
  username: string;
  displayName: string;
  email: string;
  extra: Record<string, string>;
}

const msgInvalidCode = 'Invalid authorization code';
const msgTokenFailed = 'Failed to get token from {{provider}}, please check settings';
const msgUserInfoEmpty = '{{provider}} returned empty user info, please check settings';
const msgConnectFailed = 'Unable to connect to {{provider}} server, please try again later';

function providerError(messageKey: string, provider: string): OAuthProviderError {
  return new OAuthProviderError(messageKey, { provider });
}

async function fetchJsonBody(
  response: { status: number; body: Buffer },
  provider: string,
  messageKey: string,
): Promise<Record<string, unknown>> {
  if (response.status !== 200) {
    throw providerError(messageKey, provider);
  }
  const parsed = unmarshal(response.body.toString('utf8')) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw providerError(messageKey, provider);
  }
  return parsed as Record<string, unknown>;
}

interface BuiltinProvider {
  readonly slug: string;
  readonly displayName: string;
  readonly column: 'github_id' | 'discord_id' | 'oidc_id' | 'linux_do_id';
  isEnabled(settings: OptionsSnapshot): boolean;
  exchangeToken(
    database: DatabaseService,
    settings: OptionsSnapshot,
    code: string,
    req: Request,
  ): Promise<OAuthToken>;
  getUserInfo(
    database: DatabaseService,
    settings: OptionsSnapshot,
    token: OAuthToken,
    req: Request,
  ): Promise<OAuthUser>;
}

// --- GitHub (Go oauth/github.go) ---

const githubProvider: BuiltinProvider = {
  slug: 'github',
  displayName: 'GitHub',
  column: 'github_id',
  isEnabled: (settings) => parseGoBool(settings.values.get('GitHubOAuthEnabled') ?? '') ?? false,
  async exchangeToken(_database, settings, code) {
    const clientId = trimNonEmpty(settings.values.get('GitHubClientId'));
    const clientSecret = trimNonEmpty(settings.values.get('GitHubClientSecret'));
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: 'https://github.com/login/oauth/access_token',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ client_id: clientId, client_secret: clientSecret, code })),
        timeoutMs: 20000,
      });
    } catch {
      throw providerError(msgConnectFailed, githubProvider.slug);
    }
    const parsed = await fetchJsonBody(response, githubProvider.slug, msgTokenFailed);
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (accessToken === '') {
      throw providerError(msgInvalidCode, githubProvider.slug);
    }
    return {
      accessToken,
      tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : '',
      refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      idToken: '',
      clientID: clientId,
    };
  },
  async getUserInfo(_database, _settings, token) {
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: 'https://api.github.com/user',
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          Accept: 'application/vnd.github+json',
        },
        timeoutMs: 20000,
      });
    } catch {
      throw providerError(msgConnectFailed, githubProvider.slug);
    }
    const parsed = await fetchJsonBody(response, githubProvider.slug, msgUserInfoEmpty);
    const id = parsed.id;
    const login = parsed.login;
    if (typeof id !== 'number' || typeof login !== 'string' || login === '') {
      throw providerError(msgUserInfoEmpty, githubProvider.slug);
    }
    return {
      providerUserID: String(id),
      username: login,
      displayName: typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : login,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      extra: { legacy_id: login },
    };
  },
};

/** Go oauth/github.go GetVerifiedEmails. */
async function getGitHubVerifiedEmails(token: OAuthToken): Promise<string[]> {
  let response;
  try {
    response = await protectedFetch({
      method: 'GET',
      url: 'https://api.github.com/user/emails',
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        Accept: 'application/vnd.github+json',
      },
      timeoutMs: 20000,
    });
  } catch {
    return [];
  }
  if (response.status !== 200) return [];
  const parsed = unmarshal(response.body.toString('utf8')) as unknown;
  if (!Array.isArray(parsed)) return [];
  const emails: string[] = [];
  for (const item of parsed) {
    if (
      typeof item === 'object' &&
      item !== null &&
      (item as { verified?: unknown }).verified === true &&
      typeof (item as { email?: unknown }).email === 'string'
    ) {
      const email = (item as { email: string }).email;
      if (email !== '') emails.push(email);
    }
  }
  return emails;
}

// --- Discord (Go oauth/discord.go) ---

const discordProvider: BuiltinProvider = {
  slug: 'discord',
  displayName: 'Discord',
  column: 'discord_id',
  isEnabled: (settings) => parseGoBool(settings.values.get('discord.enabled') ?? '') ?? false,
  async exchangeToken(_database, settings, code) {
    const clientId = trimNonEmpty(settings.values.get('discord.client_id'));
    const clientSecret = trimNonEmpty(settings.values.get('discord.client_secret'));
    const serverAddress = trimNonEmpty(settings.values.get('ServerAddress')) || 'http://localhost:3000';
    const redirectUri = `${serverAddress}/oauth/discord`;
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: 'https://discord.com/api/v10/oauth2/token',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(body.toString()),
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, discordProvider.slug);
    }
    const parsed = await fetchJsonBody(response, discordProvider.slug, msgTokenFailed);
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (accessToken === '') {
      throw providerError(msgInvalidCode, discordProvider.slug);
    }
    return {
      accessToken,
      tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : '',
      refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      idToken: typeof parsed.id_token === 'string' ? parsed.id_token : '',
      clientID: clientId,
    };
  },
  async getUserInfo(_database, _settings, token) {
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: 'https://discord.com/api/v10/users/@me',
        headers: { Authorization: `Bearer ${token.accessToken}` },
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, discordProvider.slug);
    }
    const parsed = await fetchJsonBody(response, discordProvider.slug, msgUserInfoEmpty);
    const id = parsed.id;
    const username = parsed.username;
    if (typeof id !== 'string' || id === '' || typeof username !== 'string' || username === '') {
      throw providerError(msgUserInfoEmpty, discordProvider.slug);
    }
    const displayName =
      typeof parsed.global_name === 'string' && parsed.global_name !== '' ? parsed.global_name : username;
    return {
      providerUserID: id,
      username,
      displayName,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      extra: {},
    };
  },
};

// --- OIDC (Go oauth/oidc.go) ---

const oidcProvider: BuiltinProvider = {
  slug: 'oidc',
  displayName: 'OIDC',
  column: 'oidc_id',
  isEnabled: (settings) => parseGoBool(settings.values.get('oidc.enabled') ?? '') ?? false,
  async exchangeToken(_database, settings, code) {
    const clientId = trimNonEmpty(settings.values.get('oidc.client_id'));
    const clientSecret = trimNonEmpty(settings.values.get('oidc.client_secret'));
    const tokenEndpoint = trimNonEmpty(settings.values.get('oidc.token_endpoint'));
    const serverAddress = trimNonEmpty(settings.values.get('ServerAddress')) || 'http://localhost:3000';
    if (tokenEndpoint === '') {
      throw providerError(msgTokenFailed, oidcProvider.slug);
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: `${serverAddress}/oauth/oidc`,
    });
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: tokenEndpoint,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(body.toString()),
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, oidcProvider.slug);
    }
    const parsed = await fetchJsonBody(response, oidcProvider.slug, msgTokenFailed);
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (accessToken === '') {
      throw providerError(msgInvalidCode, oidcProvider.slug);
    }
    return {
      accessToken,
      tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : '',
      refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      idToken: typeof parsed.id_token === 'string' ? parsed.id_token : '',
      clientID: clientId,
    };
  },
  async getUserInfo(_database, settings, token) {
    const userInfoEndpoint = trimNonEmpty(settings.values.get('oidc.user_info_endpoint'));
    const displayNameSetting = trimNonEmpty(settings.values.get('oidc.display_name'));
    if (userInfoEndpoint === '') {
      throw providerError(msgUserInfoEmpty, oidcProvider.slug);
    }
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: userInfoEndpoint,
        headers: {
          Authorization: `${token.tokenType || 'Bearer'} ${token.accessToken}`.trim(),
        },
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, oidcProvider.slug);
    }
    const parsed = await fetchJsonBody(response, oidcProvider.slug, msgUserInfoEmpty);
    const sub = parsed.sub;
    const email = parsed.email;
    if (typeof sub !== 'string' || sub === '' || typeof email !== 'string' || email === '') {
      throw providerError(msgUserInfoEmpty, oidcProvider.slug);
    }
    const username =
      typeof parsed.preferred_username === 'string' && parsed.preferred_username !== ''
        ? parsed.preferred_username
        : email;
    return {
      providerUserID: sub,
      username,
      displayName: displayNameSetting !== '' ? displayNameSetting : 'OIDC',
      email,
      extra: {},
    };
  },
};

// --- LinuxDO (Go oauth/linuxdo.go) ---

const linuxDoProvider: BuiltinProvider = {
  slug: 'linuxdo',
  displayName: 'LinuxDO',
  column: 'linux_do_id',
  isEnabled: (settings) => parseGoBool(settings.values.get('LinuxDOOAuthEnabled') ?? '') ?? false,
  async exchangeToken(_database, settings, code, req) {
    const clientId = trimNonEmpty(settings.values.get('LinuxDOClientId'));
    const clientSecret = trimNonEmpty(settings.values.get('LinuxDOClientSecret'));
    const tokenEndpoint =
      trimNonEmpty(settings.values.get('LINUX_DO_TOKEN_ENDPOINT')) ||
      'https://connect.linux.do/oauth2/token';
    const host = req.headers.host ?? '';
    const redirectUri = `${req.protocol}://${host}/api/oauth/linuxdo`;
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: tokenEndpoint,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        },
        body: Buffer.from(body.toString()),
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, linuxDoProvider.slug);
    }
    const parsed = await fetchJsonBody(response, linuxDoProvider.slug, msgTokenFailed);
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (accessToken === '') {
      throw providerError(msgInvalidCode, linuxDoProvider.slug);
    }
    return {
      accessToken,
      tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : '',
      refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      idToken: typeof parsed.id_token === 'string' ? parsed.id_token : '',
      clientID: clientId,
    };
  },
  async getUserInfo(_database, settings, token) {
    const userEndpoint =
      trimNonEmpty(settings.values.get('LINUX_DO_USER_ENDPOINT')) ||
      'https://connect.linux.do/api/user';
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: userEndpoint,
        headers: { Authorization: `Bearer ${token.accessToken}` },
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, linuxDoProvider.slug);
    }
    const parsed = await fetchJsonBody(response, linuxDoProvider.slug, msgUserInfoEmpty);
    const id = parsed.id;
    const username = parsed.username;
    if (typeof id !== 'number' || typeof username !== 'string' || username === '') {
      throw providerError(msgUserInfoEmpty, linuxDoProvider.slug);
    }
    const minimumTrustLevel =
      Number(trimNonEmpty(settings.values.get('LinuxDOMinimumTrustLevel')) || '0') || 0;
    const trustLevel = typeof parsed.trust_level === 'number' ? parsed.trust_level : 0;
    if (trustLevel < minimumTrustLevel) {
      throw new OAuthTrustLevelError(minimumTrustLevel, trustLevel);
    }
    return {
      providerUserID: String(id),
      username,
      displayName: typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : username,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      extra: {},
    };
  },
};

const builtinProviders: BuiltinProvider[] = [
  githubProvider,
  discordProvider,
  oidcProvider,
  linuxDoProvider,
];

// --- Telegram (Go oauth/telegram.go): PKCE flow with a JWT issued by
// https://oauth.telegram.org; verified against its remote JWKS. ---

const TELEGRAM_ISSUER = 'https://oauth.telegram.org';

interface TelegramOAuthFlow {
  code_verifier: string;
  client_id: string;
  redirect_uri: string;
}

interface TelegramJWKS {
  fetchedAt: number;
  keys: OAuthJwk[];
}

let telegramJwksCache: TelegramJWKS | null = null;
const TELEGRAM_JWKS_TTL_MS = 5 * 60 * 1000;

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padding), 'base64');
}

function s256CodeVerifier(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function fetchTelegramJwks(): Promise<OAuthJwk[]> {
  if (
    telegramJwksCache !== null &&
    Date.now() - telegramJwksCache.fetchedAt < TELEGRAM_JWKS_TTL_MS &&
    telegramJwksCache.keys.length > 0
  ) {
    return telegramJwksCache.keys;
  }
  const response = await protectedFetch({
    method: 'GET',
    url: `${TELEGRAM_ISSUER}/.well-known/jwks.json`,
    timeoutMs: 10000,
  });
  if (response.status !== 200) {
    throw new TelegramOAuthFailedError();
  }
  const parsed = unmarshal(response.body.toString('utf8')) as { keys?: OAuthJwk[] } | null;
  const keys = Array.isArray(parsed?.keys) ? (parsed?.keys as OAuthJwk[]) : [];
  telegramJwksCache = { fetchedAt: Date.now(), keys };
  return keys;
}

function encodeDerLength(length: number): Buffer {
  if (length <= 127) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.concat([Buffer.from([0x80 | bytes.length]), Buffer.from(bytes)]);
}

function encodeDerInteger(value: Buffer): Buffer {
  let trimmed = value;
  if ((trimmed[0] & 0x80) !== 0) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  } else {
    while (trimmed.length > 1 && trimmed[0] === 0x00 && (trimmed[1] & 0x80) === 0) {
      trimmed = trimmed.subarray(1);
    }
  }
  return Buffer.concat([Buffer.from([0x02]), encodeDerLength(trimmed.length), trimmed]);
}

/** DER-encode a raw 64-byte ES256 signature (SEQUENCE of two INTEGERs). */
function convertRawEs256ToDer(raw: Buffer): Buffer {
  const body = Buffer.concat([
    encodeDerInteger(raw.subarray(0, 32)),
    encodeDerInteger(raw.subarray(32)),
  ]);
  return Buffer.concat([Buffer.from([0x30]), encodeDerLength(body.length), body]);
}

/** Verify a Telegram ID token (RS256/ES256) against the issuer JWKS. */
async function verifyTelegramIdToken(
  idToken: string,
  clientId: string,
): Promise<Record<string, unknown>> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new TelegramOAuthFailedError();
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = unmarshal(base64UrlDecode(parts[0]).toString('utf8')) as { alg?: string; kid?: string };
    payload = unmarshal(base64UrlDecode(parts[1]).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new TelegramOAuthFailedError();
  }
  const alg = header.alg ?? '';
  if (alg !== 'RS256' && alg !== 'ES256') throw new TelegramOAuthFailedError();
  const keys = await fetchTelegramJwks();
  const jwk = keys.find((key) => key.kid === header.kid) ?? keys[0];
  if (jwk === undefined) throw new TelegramOAuthFailedError();
  let keyObject: ReturnType<typeof createPublicKey>;
  try {
    keyObject = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new TelegramOAuthFailedError();
  }
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlDecode(parts[2]);
  let valid = false;
  try {
    if (alg === 'RS256') {
      valid = cryptoVerify('RSA-SHA256', signed, keyObject, signature);
    } else {
      // JWT ES256 signatures are raw r||s; Node expects a DER-encoded signature.
      if (signature.length !== 64) throw new TelegramOAuthFailedError();
      valid = cryptoVerify('sha256', signed, keyObject, convertRawEs256ToDer(signature));
    }
  } catch (error) {
    if (error instanceof TelegramOAuthFailedError) throw error;
    throw new TelegramOAuthFailedError();
  }
  if (!valid) throw new TelegramOAuthFailedError();
  if (payload.iss !== TELEGRAM_ISSUER) throw new TelegramOAuthFailedError();
  if (payload.aud !== clientId) throw new TelegramOAuthFailedError();
  const exp = payload.exp;
  if (typeof exp !== 'number' || exp * 1000 <= Date.now()) {
    throw new TelegramOAuthFailedError();
  }
  return payload;
}

// --- Generic custom providers (Go oauth/generic.go) ---

interface CustomProviderConfig {
  id: number;
  name: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  tokenEndpoint: string;
  userInfoEndpoint: string;
  userIdField: string;
  usernameField: string;
  displayNameField: string;
  emailField: string;
  authStyle: number;
  accessPolicy: string;
  accessDeniedMessage: string;
}

type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };

function pickJsonField(payload: Record<string, unknown>, field: string): string {
  const parts = field.split('.');
  let current: JSONValue | undefined = payload as JSONValue;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return '';
    }
    current = (current as { [key: string]: JSONValue })[part];
  }
  if (typeof current === 'string') return current;
  if (typeof current === 'number') return String(current);
  if (typeof current === 'boolean') return current ? 'true' : 'false';
  return '';
}

interface AccessPolicyRule {
  path: string;
  op: string;
  value?: JSONValue;
}

interface AccessPolicyGroup {
  logic: 'and' | 'or';
  rules: (AccessPolicyRule | AccessPolicyGroup)[];
}

function parseAccessPolicy(raw: string): AccessPolicyGroup | null {
  if (raw.trim() === '') return null;
  const parsed = unmarshal(raw) as { logic?: unknown; rules?: unknown } | null;
  if (parsed === null || typeof parsed !== 'object') return null;
  const build = (items: unknown[]): (AccessPolicyRule | AccessPolicyGroup)[] | null => {
    const out: (AccessPolicyRule | AccessPolicyGroup)[] = [];
    for (const item of items) {
      if (typeof item !== 'object' || item === null) return null;
      const record = item as Record<string, unknown>;
      if (Array.isArray(record.rules)) {
        const nestedLogic = record.logic === 'or' ? 'or' : 'and';
        const nested = build(record.rules);
        if (nested === null) return null;
        out.push({ logic: nestedLogic, rules: nested });
        continue;
      }
      const path = typeof record.path === 'string' ? record.path : '';
      const op = typeof record.op === 'string' ? record.op : '';
      if (path === '' || op === '') return null;
      out.push({ path, op, value: record.value as JSONValue | undefined });
    }
    return out;
  };
  const rules = Array.isArray(parsed.rules) ? build(parsed.rules) : null;
  if (rules === null) return null;
  return { logic: parsed.logic === 'or' ? 'or' : 'and', rules };
}

function comparePolicyValues(
  current: JSONValue | undefined,
  op: string,
  required: JSONValue | undefined,
): boolean {
  const asNumber = (value: JSONValue | undefined): number | null => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return null;
  };
  switch (op) {
    case 'exists':
      return current !== undefined;
    case 'not_exists':
      return current === undefined;
    case 'eq':
      return current === required;
    case 'ne':
      return current !== required;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = asNumber(current);
      const b = asNumber(required);
      if (a === null || b === null) return false;
      if (op === 'gt') return a > b;
      if (op === 'gte') return a >= b;
      if (op === 'lt') return a < b;
      return a <= b;
    }
    case 'in':
    case 'not_in': {
      const contained = Array.isArray(required) && required.some((item) => item === current);
      return op === 'in' ? contained : !contained;
    }
    case 'contains':
    case 'not_contains': {
      if (Array.isArray(current)) {
        const contained = current.some((item) => item === required);
        return op === 'contains' ? contained : !contained;
      }
      if (typeof current === 'string' && typeof required === 'string') {
        const contained = current.includes(required);
        return op === 'contains' ? contained : !contained;
      }
      return op === 'not_contains';
    }
    default:
      return false;
  }
}

const DEFAULT_ACCESS_DENIED_MESSAGE =
  "Access denied: your account does not meet this provider's access requirements.";

function evaluateAccessPolicy(policy: AccessPolicyGroup, payload: Record<string, unknown>): void {
  const evaluate = (node: AccessPolicyRule | AccessPolicyGroup): boolean => {
    if ('rules' in node) {
      const results = node.rules.map(evaluate);
      return node.logic === 'and' ? results.every(Boolean) : results.some(Boolean);
    }
    const current = pickJsonField(payload, node.path);
    const currentValue: JSONValue | undefined = current === '' ? undefined : current;
    if (!comparePolicyValues(currentValue, node.op, node.value)) {
      throw new OAuthAccessDeniedError();
    }
    return true;
  };
  evaluate(policy);
}

function normalizeAuthorizationTokenType(tokenType: string): string {
  const normalized = tokenType.trim();
  if (normalized === '') return 'Bearer';
  if (normalized.toLowerCase() === 'bearer') return 'Bearer';
  if (normalized.toLowerCase() === 'mac') return 'MAC';
  if (normalized.toLowerCase() === 'basic') return 'Basic';
  return normalized;
}

// ---------------------------------------------------------------------------
// Payload plumbing types
// ---------------------------------------------------------------------------

interface BindPayload {
  user_id: number;
  session_id: string;
  user_auth_version: number;
  session_version: number;
  proof_id: number;
  scope: string;
  context_hash: string;
  method: string;
}

interface VerificationPayload {
  scope: string;
  context_hash: string;
  provider_user_id: string;
  user_auth_version: number;
  session_version: number;
}

export type ProviderHandle =
  | {
      kind: 'builtin';
      slug: string;
      name: string;
      builtin: BuiltinProvider;
      settings: OptionsSnapshot;
      providerId: number;
    }
  | {
      kind: 'telegram';
      slug: string;
      name: string;
      settings: OptionsSnapshot;
      providerId: number;
    }
  | {
      kind: 'custom';
      slug: string;
      name: string;
      config: CustomProviderConfig;
      settings: OptionsSnapshot;
      providerId: number;
    };

/** Outcome of the legacy GitHub binding migration check (Go recordLegacyGitHubBindingAudit). */
export interface LegacyGitHubMigration {
  gitHubID: string;
  legacyID: string;
  migrated: boolean;
  reason: 'verified_email_matched' | 'no_matching_evidence' | 'verified_emails_unavailable';
}

function flowIdentity(flow: AuthFlowRecord): AuthSessionIdentity | null {
  const payload = (flow.payload ? unmarshal(flow.payload) : null) as
    | { bind?: BindPayload; verification?: VerificationPayload }
    | null;
  const source = payload?.bind ?? payload?.verification;
  if (source === undefined) return null;
  if (typeof source.user_auth_version !== 'number' || typeof source.session_version !== 'number') {
    return null;
  }
  return {
    userId: flow.userId,
    sessionId: flow.sessionId ?? '',
    userAuthVersion: source.user_auth_version,
    sessionVersion: source.session_version,
  };
}

function flowAuthorizationFromPayload(payload: BindPayload): AuthFlowAuthorization {
  return {
    userId: payload.user_id,
    sessionId: payload.session_id,
    userAuthVersion: payload.user_auth_version,
    sessionVersion: payload.session_version,
    proofId: payload.proof_id,
    scope: payload.scope,
    contextHash: payload.context_hash,
    method: payload.method,
  };
}

function legacyIdEligible(legacyId: string | undefined): boolean {
  const value = legacyId ?? '';
  return value !== '' && /[^0-9]/.test(value);
}

function telegramErrorMessage(error: unknown): string {
  if (error instanceof TelegramOAuthConflictError) {
    return 'The telegram OAuth provider name is reserved. Ask your administrator to rename the conflicting custom provider.';
  }
  if (error instanceof TelegramOAuthNotConfiguredError) {
    return 'Telegram OAuth is not configured or enabled. Please contact your administrator.';
  }
  return 'Telegram authorization failed. Please try again.';
}

// ---------------------------------------------------------------------------
// OAuthFlowService
// ---------------------------------------------------------------------------

export class OAuthFlowService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: import('../service/auth-session').AuthSessionService,
    private readonly loginVerification: LoginVerificationService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly emailService: EmailService,
  ) {}

  private get engine(): DatabaseEngine {
    return this.database.mainSource.engine;
  }

  private async options(keys: string[]): Promise<OptionsSnapshot> {
    return loadOptionsSnapshot(this.database.main, keys);
  }

  private static readonly OPTION_KEYS = [
    'GitHubOAuthEnabled',
    'GitHubClientId',
    'GitHubClientSecret',
    'LinuxDOOAuthEnabled',
    'LinuxDOClientId',
    'LinuxDOClientSecret',
    'LinuxDOMinimumTrustLevel',
    'LINUX_DO_TOKEN_ENDPOINT',
    'LINUX_DO_USER_ENDPOINT',
    'WeChatAuthEnabled',
    'WeChatServerAddress',
    'WeChatServerToken',
    'RegisterEnabled',
    'SystemName',
    'ServerAddress',
    'EmailDomainRestrictionEnabled',
    'EmailDomainWhitelist',
    'EmailAliasRestrictionEnabled',
    'TelegramOAuthEnabled',
    'discord.enabled',
    'discord.client_id',
    'discord.client_secret',
    'oidc.enabled',
    'oidc.display_name',
    'oidc.client_id',
    'oidc.client_secret',
    'oidc.token_endpoint',
    'oidc.user_info_endpoint',
    'telegram.client_id',
    'telegram.client_secret',
    'QuotaForNewUser',
  ];

  private systemName(snapshot: OptionsSnapshot): string {
    return trimNonEmpty(snapshot.values.get('SystemName')) || 'New API';
  }

  private serverAddress(snapshot: OptionsSnapshot): string {
    return trimNonEmpty(snapshot.values.get('ServerAddress')) || 'http://localhost:3000';
  }

  private async customProviderConfigs(): Promise<CustomProviderConfig[]> {
    const rows = await this.database.main.customOAuthProvider.findMany({
      where: { enabled: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      clientId: row.client_id,
      clientSecret: row.client_secret,
      tokenEndpoint: row.token_endpoint,
      userInfoEndpoint: row.user_info_endpoint,
      userIdField: row.user_id_field || 'sub',
      usernameField: row.username_field || 'preferred_username',
      displayNameField: row.display_name_field || 'name',
      emailField: row.email_field || 'email',
      authStyle: row.auth_style,
      accessPolicy: row.access_policy,
      accessDeniedMessage: row.access_denied_message,
    }));
  }

  /** Go oauth.GetProvider: builtins first (telegram included), then customs by slug. */
  async getProvider(slug: string): Promise<ProviderHandle | null> {
    const snapshot = await this.options(OAuthFlowService.OPTION_KEYS);
    if (slug === 'telegram') {
      return {
        kind: 'telegram',
        slug,
        name: 'Telegram',
        settings: snapshot,
        providerId: 0,
      };
    }
    const builtin = builtinProviders.find((item) => item.slug === slug);
    if (builtin !== undefined) {
      return {
        kind: 'builtin',
        slug,
        name: builtin.displayName,
        builtin,
        settings: snapshot,
        providerId: 0,
      };
    }
    const custom = (await this.customProviderConfigs()).find((config) => config.slug === slug);
    if (custom !== undefined) {
      return {
        kind: 'custom',
        slug,
        name: custom.name,
        config: custom,
        settings: snapshot,
        providerId: custom.id,
      };
    }
    return null;
  }

  private async createOAuthFlowRecord(input: {
    provider: string;
    intent: string;
    userId: number;
    sessionId: string;
    payload: Record<string, unknown>;
  }): Promise<{ token: string; expiresAt: number }> {
    const { token, flow } = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_OAUTH,
      provider: input.provider,
      intent: input.intent,
      userId: input.userId > 0 ? input.userId : undefined,
      sessionId: input.sessionId !== '' ? input.sessionId : undefined,
      payload: JSON.stringify(input.payload),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });
    return { token, expiresAt: Math.floor(flow.expiresAt.getTime() / 1000) };
  }

  // -- Go GenerateOAuthCode (POST /api/oauth/state) -------------------------

  async generateOAuthCode(input: {
    provider: string;
    intent: string;
    affiliate?: string;
    scope?: string;
    context?: Record<string, unknown>;
    authorization?: AuthFlowAuthorization | null;
    identity: AuthSessionIdentity | null;
    req: Request;
  }): Promise<
    | { kind: 'flow'; flowToken: string; expiresAt: number; authorizationUrl?: string }
    | { kind: 'challenge'; challenge: LoginChallenge }
  > {
    const providerSlug = input.provider.trim();
    if (providerSlug === '') {
      throw new OAuthProviderError('Invalid provider', {});
    }
    const intent = input.intent.trim();
    if (
      intent !== AUTH_FLOW_INTENT_LOGIN &&
      intent !== AUTH_FLOW_INTENT_BIND &&
      intent !== AUTH_FLOW_INTENT_VERIFY
    ) {
      throw new OAuthProviderError('Invalid intent', {});
    }
    const affiliate = (input.affiliate ?? '').trim().substring(0, 32);
    if (intent !== AUTH_FLOW_INTENT_LOGIN && affiliate !== '') {
      throw new OAuthProviderError('Invalid affiliate code', {});
    }
    if (intent !== AUTH_FLOW_INTENT_VERIFY && (input.scope !== undefined || input.context !== undefined)) {
      throw new OAuthProviderError('Invalid request', {});
    }

    const provider = await this.getProvider(providerSlug);
    if (provider === null) {
      throw new OAuthProviderError(msgInvalidCode, { provider: providerSlug });
    }

    if (provider.kind === 'telegram') {
      const telegramFlow = await this.newTelegramOAuthFlow(provider.settings);
      if (intent !== AUTH_FLOW_INTENT_LOGIN) {
        if (input.identity === null) {
          throw new VerificationFlowInvalidError();
        }
        await this.authSession.validateLoginSession(input.identity);
      }
      let payload: Record<string, unknown> = { telegram: telegramFlow };
      if (intent === AUTH_FLOW_INTENT_BIND) {
        if (input.identity === null || input.authorization == null) {
          throw new VerificationFlowInvalidError();
        }
        payload = {
          ...payload,
          bind: {
            user_id: input.identity.userId,
            session_id: input.identity.sessionId,
            user_auth_version: input.identity.userAuthVersion,
            session_version: input.identity.sessionVersion,
            proof_id: input.authorization.proofId,
            scope: input.authorization.scope,
            context_hash: input.authorization.contextHash,
            method: input.authorization.method,
          },
        };
      }
      if (intent === AUTH_FLOW_INTENT_VERIFY) {
        if (input.scope === undefined || input.context === undefined || input.identity === null) {
          throw new VerificationFlowInvalidError();
        }
        const binding = await this.securityVerification.bindVerificationOperation({
          scope: input.scope,
          context: input.context,
        });
        const providerUserId = await this.getOAuthVerificationBinding(
          input.identity,
          binding.scope,
          providerSlug,
        );
        payload = {
          ...payload,
          verification: {
            scope: binding.scope,
            context_hash: binding.contextHash,
            provider_user_id: providerUserId,
            user_auth_version: input.identity.userAuthVersion,
            session_version: input.identity.sessionVersion,
          },
        };
      }
      const created = await this.createOAuthFlowRecord({
        provider: providerSlug,
        intent,
        userId: input.identity?.userId ?? 0,
        sessionId: input.identity?.sessionId ?? '',
        payload,
      });
      return {
        kind: 'flow',
        flowToken: created.token,
        expiresAt: created.expiresAt,
        authorizationUrl: telegramFlow.authorizationUrl.replace('state=', `state=${created.token}`),
      };
    }

    if (intent !== AUTH_FLOW_INTENT_LOGIN) {
      if (input.identity === null) {
        throw new VerificationFlowInvalidError();
      }
      await this.authSession.validateLoginSession(input.identity);
    }

    let payload: Record<string, unknown> = { aff: affiliate };
    if (intent === AUTH_FLOW_INTENT_BIND) {
      if (input.identity === null || input.authorization == null) {
        throw new VerificationFlowInvalidError();
      }
      payload = {
        ...payload,
        bind: {
          user_id: input.identity.userId,
          session_id: input.identity.sessionId,
          user_auth_version: input.identity.userAuthVersion,
          session_version: input.identity.sessionVersion,
          proof_id: input.authorization.proofId,
          scope: input.authorization.scope,
          context_hash: input.authorization.contextHash,
          method: input.authorization.method,
        },
      };
    } else if (intent === AUTH_FLOW_INTENT_VERIFY) {
      if (input.scope === undefined || input.context === undefined || input.identity === null) {
        throw new VerificationFlowInvalidError();
      }
      const binding = await this.securityVerification.bindVerificationOperation({
        scope: input.scope,
        context: input.context,
      });
      const providerUserId = await this.getOAuthVerificationBinding(
        input.identity,
        binding.scope,
        providerSlug,
      );
      payload = {
        ...payload,
        verification: {
          scope: binding.scope,
          context_hash: binding.contextHash,
          provider_user_id: providerUserId,
          user_auth_version: input.identity.userAuthVersion,
          session_version: input.identity.sessionVersion,
        },
      };
    }

    const created = await this.createOAuthFlowRecord({
      provider: providerSlug,
      intent,
      userId: input.identity?.userId ?? 0,
      sessionId: input.identity?.sessionId ?? '',
      payload,
    });
    return { kind: 'flow', flowToken: created.token, expiresAt: created.expiresAt };
  }

  // -- Go HandleOAuth (GET /api/oauth/:provider) -----------------------------

  async handleOAuth(
    input: HandleOAuthInput,
    identity: AuthSessionIdentity | null,
    req: Request,
  ): Promise<
    | { kind: 'login'; user: OAuthUserRow; migration: LegacyGitHubMigration | null; loginMethod: string }
    | { kind: 'bind'; notificationWarning: boolean }
    | { kind: 'verification'; proof: unknown }
    | { kind: 'error'; message: string; messageKey?: string; params?: Record<string, string> }
  > {
    const providerSlug = input.provider;
    const state = input.state.trim();
    const match: AuthFlowMatch = { purpose: AUTH_FLOW_PURPOSE_OAUTH, provider: providerSlug };
    let flow: AuthFlowRecord | null = null;
    try {
      flow = await getAuthFlow(this.database.main, state, match);
    } catch {
      flow = null;
    }
    if (flow === null || state === '') {
      return { kind: 'error', message: 'State parameter is empty or mismatched' };
    }
    const intent = flow.intent ?? AUTH_FLOW_INTENT_LOGIN;
    if (intent === AUTH_FLOW_INTENT_BIND || intent === AUTH_FLOW_INTENT_VERIFY) {
      const flowOwner = flowIdentity(flow);
      if (identity === null || !this.sameIdentity(identity, flowOwner)) {
        return { kind: 'error', message: 'State parameter is empty or mismatched' };
      }
    }
    const payload = (flow.payload ? unmarshal(flow.payload) : null) as
      | { aff?: string; bind?: BindPayload; verification?: VerificationPayload; telegram?: TelegramOAuthFlow }
      | null;
    if (payload === null || typeof payload !== 'object') {
      return { kind: 'error', message: 'State parameter is empty or mismatched' };
    }

    const provider = await this.getProvider(providerSlug);
    if (provider === null) {
      return { kind: 'error', message: 'State parameter is empty or mismatched' };
    }

    if (provider.kind === 'telegram') {
      const configurationError = await this.telegramConfigurationError(provider.settings);
      if (configurationError !== null) {
        await consumeAuthFlow(this.database.main, state, match).catch(() => undefined);
        return { kind: 'error', message: configurationError.message };
      }
      if (payload.telegram === undefined) {
        return { kind: 'error', message: 'State parameter is empty or mismatched' };
      }
      if (intent !== AUTH_FLOW_INTENT_LOGIN && identity !== null) {
        await this.authSession.validateLoginSession(identity);
      }
    } else if (provider.kind === 'builtin' && !provider.builtin.isEnabled(provider.settings)) {
      return {
        kind: 'error',
        message: '{{provider}} login and registration has not been enabled by administrator',
        messageKey: '{{provider}} login and registration has not been enabled by administrator',
        params: { provider: providerSlug },
      };
    }

    if (input.error !== undefined && input.error !== '') {
      await consumeAuthFlow(this.database.main, state, match).catch(() => undefined);
      return {
        kind: 'error',
        message:
          input.errorDescription !== undefined && input.errorDescription !== ''
            ? input.errorDescription
            : input.error,
      };
    }

    const code = input.code.trim();
    if (code === '') {
      return { kind: 'error', message: 'State parameter is empty or mismatched' };
    }

    let token: OAuthToken;
    let oauthUser: OAuthUser;
    try {
      token = await this.exchangeProviderToken(provider, code, payload, req);
      oauthUser = await this.providerUserInfo(provider, token, payload, req);
    } catch (error) {
      if (
        error instanceof TelegramOAuthFailedError ||
        error instanceof TelegramOAuthNotConfiguredError ||
        error instanceof TelegramOAuthConflictError
      ) {
        await consumeAuthFlow(this.database.main, state, match).catch(() => undefined);
        return { kind: 'error', message: telegramErrorMessage(error) };
      }
      throw error;
    }

    if (intent === AUTH_FLOW_INTENT_BIND) {
      if (payload.bind === undefined || identity === null) {
        return { kind: 'error', message: 'State parameter is empty or mismatched' };
      }
      await this.securityVerification.validateFlowAuthorization(
        identity,
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: providerSlug } },
        flowAuthorizationFromPayload(payload.bind),
      );
      const bindResult = await this.handleOAuthBind(identity, provider, oauthUser, state, match);
      return { kind: 'bind', notificationWarning: bindResult.notificationWarning };
    }
    if (intent === AUTH_FLOW_INTENT_VERIFY) {
      if (payload.verification === undefined || identity === null) {
        return { kind: 'error', message: 'State parameter is empty or mismatched' };
      }
      const proof = await this.finishOAuthVerification(
        identity,
        providerSlug,
        oauthUser.providerUserID,
        payload.verification,
      );
      return { kind: 'verification', proof };
    }
    const { user, migration } = await this.findOrCreateOAuthUser(provider, oauthUser, token, payload.aff ?? '');
    return { kind: 'login', user, migration, loginMethod: `oauth:${providerSlug}` };
  }

  private sameIdentity(a: AuthSessionIdentity, b: AuthSessionIdentity | null): boolean {
    return (
      b !== null &&
      a.userId === b.userId &&
      a.sessionId === b.sessionId &&
      a.userAuthVersion === b.userAuthVersion &&
      a.sessionVersion === b.sessionVersion
    );
  }

  private async exchangeProviderToken(
    provider: ProviderHandle,
    code: string,
    payload: { telegram?: TelegramOAuthFlow },
    req: Request,
  ): Promise<OAuthToken> {
    if (provider.kind === 'builtin') {
      return provider.builtin.exchangeToken(this.database, provider.settings, code, req);
    }
    if (provider.kind === 'telegram') {
      if (payload.telegram === undefined) {
        throw new TelegramOAuthFailedError();
      }
      return this.telegramExchangeToken(provider.settings, payload.telegram, code);
    }
    return this.customExchangeToken(provider.config, code);
  }

  private async providerUserInfo(
    provider: ProviderHandle,
    token: OAuthToken,
    payload: { telegram?: TelegramOAuthFlow },
    req: Request,
  ): Promise<OAuthUser> {
    if (provider.kind === 'builtin') {
      return provider.builtin.getUserInfo(this.database, provider.settings, token, req);
    }
    if (provider.kind === 'telegram') {
      return this.telegramGetUserInfo(token);
    }
    return this.customGetUserInfo(provider.config, token);
  }

  // -- Telegram sub-flow (Go oauth/telegram.go) ------------------------------

  /** Go TelegramConfigurationError: null when usable, otherwise the message. */
  private async telegramConfigurationError(
    settings: OptionsSnapshot,
  ): Promise<{ message: string } | null> {
    const custom = (await this.customProviderConfigs()).find((config) => config.slug === 'telegram');
    if (custom !== undefined) {
      return {
        message:
          'The telegram OAuth provider name is reserved. Ask your administrator to rename the conflicting custom provider.',
      };
    }
    const enabled = parseGoBool(settings.values.get('TelegramOAuthEnabled') ?? '') ?? false;
    const clientId = trimNonEmpty(settings.values.get('telegram.client_id'));
    const clientSecret = trimNonEmpty(settings.values.get('telegram.client_secret'));
    if (!enabled || clientId === '' || clientSecret === '') {
      return {
        message: 'Telegram OAuth is not configured or enabled. Please contact your administrator.',
      };
    }
    return null;
  }

  private async newTelegramOAuthFlow(
    settings: OptionsSnapshot,
  ): Promise<TelegramOAuthFlow & { authorizationUrl: string }> {
    const configurationError = await this.telegramConfigurationError(settings);
    if (configurationError !== null) {
      if (configurationError.message.startsWith('The telegram OAuth provider name is reserved')) {
        throw new TelegramOAuthConflictError();
      }
      throw new TelegramOAuthNotConfiguredError();
    }
    const clientId = trimNonEmpty(settings.values.get('telegram.client_id'));
    const serverAddress = this.serverAddress(settings).replace(/\/+$/, '');
    const redirectURI = `${serverAddress}/oauth/telegram`;
    const parsed = new URL(redirectURI);
    if (parsed.hostname === '' || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new TelegramOAuthNotConfiguredError();
    }
    const codeVerifier = generateRandomCharsKey(64);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectURI,
      response_type: 'code',
      scope: 'openid profile',
      state: '',
      code_challenge: s256CodeVerifier(codeVerifier),
      code_challenge_method: 'S256',
    });
    const authorizationUrl = `${TELEGRAM_ISSUER}/auth?${params.toString()}`;
    // The state query parameter is filled with the flow token by the caller.
    return { code_verifier: codeVerifier, client_id: clientId, redirect_uri: redirectURI, authorizationUrl };
  }

  private async telegramExchangeToken(
    settings: OptionsSnapshot,
    flow: TelegramOAuthFlow,
    code: string,
  ): Promise<OAuthToken> {
    const configurationError = await this.telegramConfigurationError(settings);
    if (configurationError !== null) {
      if (configurationError.message.startsWith('The telegram OAuth provider name is reserved')) {
        throw new TelegramOAuthConflictError();
      }
      throw new TelegramOAuthNotConfiguredError();
    }
    const clientId = trimNonEmpty(settings.values.get('telegram.client_id'));
    const clientSecret = trimNonEmpty(settings.values.get('telegram.client_secret'));
    const serverAddress = this.serverAddress(settings).replace(/\/+$/, '');
    if (
      flow.code_verifier === '' ||
      code === '' ||
      flow.client_id !== clientId ||
      flow.redirect_uri !== `${serverAddress}/oauth/telegram`
    ) {
      throw new TelegramOAuthFailedError();
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: flow.redirect_uri,
      code_verifier: flow.code_verifier,
    });
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: `${TELEGRAM_ISSUER}/token`,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        },
        body: Buffer.from(body.toString()),
        timeoutMs: 20000,
      });
    } catch {
      throw new TelegramOAuthFailedError();
    }
    if (response.status !== 200) {
      throw new TelegramOAuthFailedError();
    }
    const parsed = unmarshal(response.body.toString('utf8')) as Record<string, unknown> | null;
    const idToken = typeof parsed?.id_token === 'string' ? parsed.id_token : '';
    const accessToken = typeof parsed?.access_token === 'string' ? parsed.access_token : '';
    if (idToken === '' || accessToken === '') {
      throw new TelegramOAuthFailedError();
    }
    return {
      accessToken,
      tokenType: typeof parsed?.token_type === 'string' ? (parsed.token_type as string) : '',
      refreshToken: typeof parsed?.refresh_token === 'string' ? (parsed.refresh_token as string) : '',
      expiresIn: typeof parsed?.expires_in === 'number' ? (parsed.expires_in as number) : 0,
      scope: typeof parsed?.scope === 'string' ? (parsed.scope as string) : '',
      idToken,
      clientID: clientId,
    };
  }

  private async telegramGetUserInfo(token: OAuthToken): Promise<OAuthUser> {
    const claims = await verifyTelegramIdToken(token.idToken, token.clientID);
    const subject = typeof claims.sub === 'string' ? claims.sub : '';
    const rawId = claims.id;
    const id =
      typeof rawId === 'number' && Number.isFinite(rawId) && rawId > 0 ? String(Math.trunc(rawId)) : '';
    if (id === '' || subject === '') {
      throw new TelegramOAuthFailedError();
    }
    return {
      providerUserID: id,
      username: typeof claims.preferred_username === 'string' ? claims.preferred_username : '',
      displayName: typeof claims.name === 'string' ? claims.name : '',
      email: '',
      extra: {},
    };
  }

  // -- Custom provider sub-flow (Go oauth/generic.go) -----------------------

  private async customExchangeToken(config: CustomProviderConfig, code: string): Promise<OAuthToken> {
    const serverAddress = this.serverAddress(await this.options(['ServerAddress']));
    const redirectUri = `${serverAddress}/oauth/${config.slug}`;
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (config.authStyle === 2) {
      headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
    } else {
      params.set('client_id', config.clientId);
      params.set('client_secret', config.clientSecret);
    }
    let response;
    try {
      response = await protectedFetch({
        method: 'POST',
        url: config.tokenEndpoint,
        headers,
        body: Buffer.from(params.toString()),
        timeoutMs: 20000,
      });
    } catch {
      throw providerError(msgConnectFailed, config.slug);
    }
    const text = response.body.toString('utf8');
    let parsed = unmarshal(text) as Record<string, unknown> | null;
    if ((parsed === null || typeof parsed !== 'object' || parsed === undefined || !('access_token' in parsed)) && response.status === 200) {
      // Go oauth/generic.go falls back to url-encoded token responses.
      const form = new URLSearchParams(text);
      if (form.get('access_token') !== null) {
        parsed = Object.fromEntries(form.entries());
      }
    }
    if (response.status !== 200 || parsed === null || typeof parsed !== 'object') {
      throw providerError(msgTokenFailed, config.slug);
    }
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (accessToken === '') {
      throw providerError(msgInvalidCode, config.slug);
    }
    return {
      accessToken,
      tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : '',
      refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      idToken: typeof parsed.id_token === 'string' ? parsed.id_token : '',
      clientID: config.clientId,
    };
  }

  private async customGetUserInfo(config: CustomProviderConfig, token: OAuthToken): Promise<OAuthUser> {
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: config.userInfoEndpoint,
        headers: { Authorization: `${normalizeAuthorizationTokenType(token.tokenType)} ${token.accessToken}` },
        timeoutMs: 20000,
      });
    } catch {
      throw providerError(msgConnectFailed, config.slug);
    }
    if (response.status !== 200) {
      throw providerError(msgUserInfoEmpty, config.slug);
    }
    const parsed = unmarshal(response.body.toString('utf8')) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw providerError(msgUserInfoEmpty, config.slug);
    }
    const policy = parseAccessPolicy(config.accessPolicy);
    if (policy !== null) {
      try {
        evaluateAccessPolicy(policy, parsed);
      } catch (error) {
        if (error instanceof OAuthAccessDeniedError) {
          const message =
            config.accessDeniedMessage.trim() !== ''
              ? config.accessDeniedMessage
              : DEFAULT_ACCESS_DENIED_MESSAGE;
          throw new OAuthProviderError(message, {});
        }
        throw error;
      }
    }
    const providerUserID = pickJsonField(parsed, config.userIdField);
    if (providerUserID === '') {
      throw providerError(msgUserInfoEmpty, config.slug);
    }
    const username = pickJsonField(parsed, config.usernameField);
    const displayName = pickJsonField(parsed, config.displayNameField);
    const email = pickJsonField(parsed, config.emailField);
    return {
      providerUserID,
      username,
      displayName: displayName !== '' ? displayName : username,
      email,
      extra: {},
    };
  }

  // -- findOrCreateOAuthUser (Go controller/oauth.go) -----------------------

  async findOrCreateOAuthUser(
    provider: ProviderHandle,
    oauthUser: OAuthUser,
    token: OAuthToken,
    affiliateCode: string,
  ): Promise<{ user: OAuthUserRow; migration: LegacyGitHubMigration | null }> {
    const executor = this.database.main;

    if (provider.kind === 'telegram') {
      const user = await fillUserByColumn(executor, 'telegram_id', oauthUser.providerUserID);
      if (user === null) {
        throw new TelegramAccountNotBoundError();
      }
      return { user, migration: null };
    }

    const providerUserId = oauthUser.providerUserID;
    const taken = await this.isProviderUserIDTakenForHandle(executor, provider, providerUserId);
    if (taken) {
      const user = await this.fillUserByProviderIDForHandle(executor, provider, providerUserId);
      if (user === null) {
        throw new OAuthUserDeletedError();
      }
      return { user, migration: null };
    }

    // Legacy GitHub accounts were keyed by the account login name. When the
    // numeric id is unknown but the login is taken, evaluate migration evidence.
    const legacyID = oauthUser.extra['legacy_id'] ?? '';
    if (provider.kind === 'builtin' && provider.slug === 'github' && legacyIdEligible(legacyID)) {
      const legacyTaken = await isColumnUserIdTaken(executor, 'github_id', legacyID);
      if (legacyTaken) {
        const user = await fillUserByColumn(executor, 'github_id', legacyID);
        if (user === null) {
          throw new OAuthUserDeletedError();
        }
        const verificationState = await getUserVerificationState(executor, this.engine, user.id);
        if (verificationState.hasTwoFA || verificationState.hasPasskey) {
          // Go defers the rewrite until after 2FA/passkey verification; the Node
          // login-verification service has no migration payload, so the legacy
          // binding is kept and login proceeds (see handoff notes).
          return { user, migration: null };
        }
        const verifiedEmails = await getGitHubVerifiedEmails(token);
        if (verifiedEmails.length === 0) {
          return {
            user,
            migration: { gitHubID: providerUserId, legacyID, migrated: false, reason: 'verified_emails_unavailable' },
          };
        }
        if (!verifiedEmails.map((email) => normalizeEmail(email)).includes(normalizeEmail(user.email))) {
          return {
            user,
            migration: { gitHubID: providerUserId, legacyID, migrated: false, reason: 'no_matching_evidence' },
          };
        }
        const written = await this.database.main.$transaction(async (tx) =>
          migrateLegacyGitHubBindingWithTx(tx, user.id, providerUserId, legacyID),
        );
        return {
          user,
          migration: {
            gitHubID: providerUserId,
            legacyID,
            migrated: written,
            reason: written ? 'verified_email_matched' : 'no_matching_evidence',
          },
        };
      }
    }

    // New user registration (Go findOrCreateOAuthUser new-user path).
    const snapshot = provider.settings;
    const registerEnabled = parseGoBool(snapshot.values.get('RegisterEnabled') ?? '') ?? true;
    if (!registerEnabled) {
      throw new OAuthRegistrationDisabledError();
    }

    const prefix = provider.kind === 'custom' ? `${provider.config.slug}_` : provider.slug;
    const engine = this.engine;
    const maxUserId = await getMaxUserId(executor);
    let username = `${prefix}${maxUserId + 1}`;
    const oauthUsername = oauthUser.username.trim();
    if (
      oauthUsername !== '' &&
      oauthUsername.length <= USER_NAME_MAX_LENGTH &&
      !(await checkUserExistOrDeleted(executor, oauthUsername, ''))
    ) {
      username = oauthUsername;
    }
    const displayNameCandidate = oauthUser.displayName.trim();
    const displayName =
      displayNameCandidate !== ''
        ? displayNameCandidate
        : oauthUser.username.trim() !== ''
          ? oauthUser.username.trim()
          : `${oauthUser.username.trim() || 'User'} User`;
    const email = normalizeEmail(oauthUser.email);
    const inviterId = affiliateCode !== '' ? await getUserIdByAffCode(executor, affiliateCode) : 0;
    const quotaForNewUser = Number(trimNonEmpty(snapshot.values.get('QuotaForNewUser')) || '0') || 0;

    const created = await this.database.main.$transaction(async (tx) => {
      if (email !== '') {
        await lockNormalizedEmail(tx, engine, email);
        await ensureEmailAvailableWithTx(tx, email, 0);
      }
      const now = BigInt(Math.floor(Date.now() / 1000));
      const user = await tx.user.create({
        data: {
          username,
          password: '',
          display_name: displayName,
          email,
          github_id: '',
          discord_id: '',
          oidc_id: '',
          wechat_id: '',
          telegram_id: '',
          linux_do_id: '',
          role: 1,
          status: USER_STATUS_ENABLED,
          quota: BigInt(quotaForNewUser),
          used_quota: 0n,
          request_count: 0,
          group: 'default',
          aff_code: generateRandomCharsKey(4),
          aff_count: 0,
          aff_quota: 0n,
          inviter_id: inviterId,
          setting: '{}',
          remark: '',
          stripe_customer: '',
          created_at: now,
          last_login_at: 0n,
          auth_version: 1n,
        },
        select: userRowSelect,
      });
      if (provider.kind === 'custom') {
        await tx.userOAuthBinding.create({
          data: {
            user_id: user.id,
            provider_id: provider.config.id,
            provider_user_id: providerUserId,
            created_at: new Date(),
          },
        });
      } else if (provider.kind === 'builtin') {
        await tx.user.update({
          where: { id: user.id },
          data: {
            github_id: provider.slug === 'github' ? providerUserId : '',
            discord_id: provider.slug === 'discord' ? providerUserId : '',
            oidc_id: provider.slug === 'oidc' ? providerUserId : '',
            linux_do_id: provider.slug === 'linuxdo' ? providerUserId : '',
            wechat_id: '',
            telegram_id: '',
          },
        });
      }
      return user as unknown as OAuthUserRow;
    });
    return { user: created, migration: null };
  }

  private async isProviderUserIDTakenForHandle(
    executor: Executor,
    provider: ProviderHandle,
    providerUserId: string,
  ): Promise<boolean> {
    if (provider.kind === 'builtin') {
      return isColumnUserIdTaken(executor, provider.builtin.column, providerUserId);
    }
    if (provider.kind === 'telegram') {
      return isColumnUserIdTaken(executor, 'telegram_id', providerUserId);
    }
    return isProviderUserIdTaken(executor, provider.config.id, providerUserId);
  }

  private async fillUserByProviderIDForHandle(
    executor: Executor,
    provider: ProviderHandle,
    providerUserId: string,
  ): Promise<OAuthUserRow | null> {
    if (provider.kind === 'builtin') {
      return fillUserByColumn(executor, provider.builtin.column, providerUserId);
    }
    if (provider.kind === 'telegram') {
      return fillUserByColumn(executor, 'telegram_id', providerUserId);
    }
    return getUserByOAuthBinding(executor, provider.config.id, providerUserId);
  }

  // -- Bind (Go controller/oauth.go handleOAuthBind) --------------------------

  async handleOAuthBind(
    identity: AuthSessionIdentity,
    provider: ProviderHandle,
    oauthUser: OAuthUser,
    state: string,
    match: AuthFlowMatch,
  ): Promise<{ notificationWarning: boolean }> {
    const engine = this.engine;
    const providerUserId = oauthUser.providerUserID;
    const taken = await this.isProviderUserIDTakenForHandle(this.database.main, provider, providerUserId);
    if (taken) {
      if (provider.kind === 'telegram') {
        throw new OAuthProviderError('This Telegram account is already bound.', {});
      }
      throw new OAuthProviderError('This {{provider}} account has already been bound', {
        provider: provider.name,
      });
    }
    await consumeAuthFlowWithAction(this.database.main, state, match, async (tx) => {
      if (provider.kind === 'telegram') {
        await bindTelegramForSessionWithTx(tx, engine, identity, providerUserId);
        return;
      }
      if (provider.kind === 'custom') {
        await updateUserOAuthBindingForSessionWithTx(tx, engine, identity, provider.config.id, providerUserId);
        return;
      }
      await updateUserBindColumnForSessionWithTx(tx, engine, identity, provider.builtin.column, providerUserId);
    });
    const user = await getSelfUserById(this.database.main, identity.userId);
    const lang = await this.accountMailLanguage(identity, '');
    await this.notifyAccountSecurityChange(
      user.email,
      lang,
      MsgSecurityEventLoginLinked,
      { Provider: provider.name },
    );
    return { notificationWarning: true };
  }

  // -- OAuth verification (Go service/oauth_verification.go) -----------------

  /** Go service/security_verification.go GetOAuthVerificationBinding. */
  async getOAuthVerificationBinding(
    identity: AuthSessionIdentity,
    scope: string,
    providerSlug: string,
  ): Promise<string> {
    await this.securityVerification.requireVerificationMethod(identity, scope, VERIFICATION_METHOD_OAUTH);
    const executor = this.database.main;
    if (providerSlug === 'telegram') {
      const enabled = parseGoBool((await this.options(['TelegramOAuthEnabled'])).values.get('TelegramOAuthEnabled') ?? '') ?? false;
      if (!enabled) throw new VerificationUnavailableError();
      const row = await executor.user.findFirst({
        where: { id: identity.userId, deleted_at: null },
        select: { telegram_id: true },
      });
      const id = trimNonEmpty(row?.telegram_id);
      if (id === '') throw new VerificationUnavailableError();
      return id;
    }
    const builtin = builtinProviders.find((item) => item.slug === providerSlug);
    if (builtin !== undefined) {
      if (!builtin.isEnabled(await this.options(OAuthFlowService.OPTION_KEYS))) {
        throw new VerificationUnavailableError();
      }
      const row = await executor.user.findFirst({
        where: { id: identity.userId, deleted_at: null },
        select: { [builtin.column]: true },
      });
      const id = trimNonEmpty(row?.[builtin.column] as string | null | undefined);
      if (id === '') throw new VerificationUnavailableError();
      return id;
    }
    const custom = (await this.customProviderConfigs()).find((config) => config.slug === providerSlug);
    if (custom === undefined) throw new VerificationUnavailableError();
    const binding = await executor.userOAuthBinding.findFirst({
      where: { user_id: identity.userId, provider_id: custom.id },
      select: { provider_user_id: true },
    });
    const subject = trimNonEmpty(binding?.provider_user_id);
    if (subject === '') throw new VerificationUnavailableError();
    return subject;
  }

  async finishOAuthVerification(
    identity: AuthSessionIdentity,
    providerSlug: string,
    actualProviderUserId: string,
    flow: VerificationPayload,
  ): Promise<unknown> {
    if (
      flow.context_hash === '' ||
      flow.user_auth_version !== identity.userAuthVersion ||
      flow.session_version !== identity.sessionVersion
    ) {
      throw new VerificationFlowInvalidError();
    }
    const expected = await this.getOAuthVerificationBinding(identity, flow.scope, providerSlug);
    if (
      actualProviderUserId === '' ||
      expected === '' ||
      actualProviderUserId !== flow.provider_user_id ||
      actualProviderUserId !== expected
    ) {
      throw new OAuthAccountMismatchError();
    }
    return await this.securityVerification.completeSecurityVerification(
      identity,
      { scope: flow.scope, contextHash: flow.context_hash },
      VERIFICATION_METHOD_OAUTH,
    );
  }

  // -- Email binding (Go service/email_binding.go + controller/email_binding.go) --

  async startEmailBinding(input: {
    identity: AuthSessionIdentity;
    authorization: AuthFlowAuthorization | null;
    email: string;
    lang: string;
  }): Promise<{
    flowToken: string;
    expiresAt: number;
    requireOldCode: boolean;
    maskedCurrentEmail: string;
    maskedEmail: string;
  }> {
    const engine = this.engine;
    const snapshot = await this.options(OAuthFlowService.OPTION_KEYS);
    const policy = readEmailPolicy(snapshot);
    const normalized = validateAccountEmail(input.email, policy);

    await this.securityVerification.validateFlowAuthorization(
      input.identity,
      { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'email', email: normalized } },
      input.authorization ?? null,
    );
    const authorization = input.authorization;
    if (authorization === null) {
      throw new VerificationFlowInvalidError();
    }

    const user = await getSelfUserById(this.database.main, input.identity.userId);
    const currentEmail = normalizeEmail(user.email);
    const requireOld =
      currentEmail !== '' &&
      authorization.method !== VERIFICATION_METHOD_2FA &&
      authorization.method !== VERIFICATION_METHOD_PASSKEY;

    const nowMs = Date.now();
    const statePayload: EmailBindingState = {
      authorization: {
        proof_id: authorization.proofId,
        scope: authorization.scope,
        context_hash: authorization.contextHash,
        method: authorization.method,
        user_id: input.identity.userId,
        session_id: input.identity.sessionId,
        user_auth_version: input.identity.userAuthVersion,
        session_version: input.identity.sessionVersion,
      },
      current_email: currentEmail,
      email: normalized,
      new_code_hash: '',
      failed_attempts: 0,
      resend_at: Math.floor(nowMs / 1000) + EMAIL_BINDING_RESEND_DELAY_SECONDS,
    };
    if (requireOld) {
      statePayload.old_code_hash = '';
    }

    const newCode = generateNumericCode(6);
    const oldCode = requireOld ? generateNumericCode(6) : '';
    statePayload.new_code_hash = await hashAccountPassword(newCode);
    if (requireOld) {
      statePayload.old_code_hash = await hashAccountPassword(oldCode);
    }

    // Go model.CreateEmailBinding: validate the account and target address,
    // then create the one-time email binding flow.
    const { token, flow } = await this.database.main.$transaction(async (tx) => {
      await validateEmailBindingAccountWithTx(tx, engine, input.identity, statePayload);
      await ensureEmailAvailableWithTx(tx, normalized, input.identity.userId);
      return await createAuthFlow(tx, {
        purpose: AUTH_FLOW_PURPOSE_EMAIL_BINDING,
        payload: JSON.stringify(statePayload),
        expiresAt: new Date(nowMs + EMAIL_BINDING_TTL_MS),
      });
    });

    const lang = input.lang;
    const sent = await this.sendEmailBindingCodes(lang, currentEmail, normalized, oldCode, newCode);
    if (!sent) {
      await consumeAuthFlow(this.database.main, token, emailBindingMatch()).catch(() => undefined);
      throw new EmailBindingDeliveryError();
    }
    if (currentEmail !== '' && !requireOld) {
      await this.notifyAccountSecurityChange(
        currentEmail,
        lang,
        translate(lang, MsgSecurityEventEmailChangeRequested),
      );
    }
    return {
      flowToken: token,
      expiresAt: Math.floor(flow.expiresAt.getTime() / 1000),
      requireOldCode: requireOld,
      maskedCurrentEmail: maskEmail(currentEmail),
      maskedEmail: maskEmail(normalized),
    };
  }

  async resendEmailBinding(input: { flowToken: string; lang: string }): Promise<void> {
    if (input.flowToken.trim() === '') {
      throw new VerificationFlowInvalidError();
    }
    const flow = await getAuthFlow(this.database.main, input.flowToken.trim(), emailBindingMatch());
    const state = parseEmailBindingState(flow);
    if (state === null) {
      throw new VerificationFlowInvalidError();
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (state.resend_at > nowSeconds) {
      throw new EmailBindingResendWaitError();
    }
    if (state.failed_attempts >= EMAIL_BINDING_MAX_ATTEMPTS) {
      throw new EmailBindingLockedError();
    }
    const newCode = generateNumericCode(6);
    const oldCode = state.old_code_hash !== undefined ? generateNumericCode(6) : '';
    const sent = await this.sendEmailBindingCodes(input.lang, state.current_email, state.email, oldCode, newCode);
    if (!sent) {
      throw new EmailBindingDeliveryError();
    }
    state.new_code_hash = await hashAccountPassword(newCode);
    if (state.old_code_hash !== undefined) {
      state.old_code_hash = await hashAccountPassword(oldCode);
    }
    state.resend_at = nowSeconds + EMAIL_BINDING_RESEND_DELAY_SECONDS;
    await this.database.main.authFlow.update({
      where: { token_hash: flow.tokenHash },
      data: { payload: JSON.stringify(state) },
    });
  }

  async finishEmailBinding(input: {
    identity: AuthSessionIdentity;
    flowToken: string;
    email: string;
    newCode: string;
    oldCode: string;
    lang: string;
  }): Promise<{ notificationWarning: boolean }> {
    const engine = this.engine;
    const token = input.flowToken.trim();
    if (token === '') {
      throw new VerificationFlowInvalidError();
    }
    const snapshot = await this.options(OAuthFlowService.OPTION_KEYS);
    const policy = readEmailPolicy(snapshot);
    const normalized = validateAccountEmail(input.email, policy);

    const nowMs = Date.now();
    let boundEmail = '';
    let previousEmail = '';
    await this.database.main.$transaction(async (tx) => {
      // Go CompleteEmailBinding: lock the target address, then the flow row.
      await lockNormalizedEmail(tx, engine, normalized);
      await tx.$executeRaw`
        UPDATE auth_flows SET payload = payload
        WHERE token_hash = ${authFlowTokenHash(token)}
          AND purpose = ${AUTH_FLOW_PURPOSE_EMAIL_BINDING}
          AND consumed_at IS NULL
          AND expires_at > ${new Date(nowMs)}`;
      const flow = await getAuthFlow(tx, token, emailBindingMatch());
      const state = parseEmailBindingState(flow);
      if (state === null) {
        throw new VerificationFlowInvalidError();
      }
      const identity = input.identity;
      await validateEmailBindingAccountWithTx(tx, engine, identity, state);
      if (state.email !== normalized) {
        throw new EmailBindingCodeInvalidError();
      }
      let failed = false;
      try {
        const newCode = validateNumericCode(input.newCode);
        if (!(await validatePasswordAndHash(newCode, state.new_code_hash))) {
          failed = true;
        }
        if (!failed && state.old_code_hash !== undefined) {
          const oldCode = validateNumericCode(input.oldCode);
          if (!(await validatePasswordAndHash(oldCode, state.old_code_hash))) {
            failed = true;
          }
        }
      } catch (error) {
        if (error instanceof VerificationCodeError) {
          failed = true;
        } else {
          throw error;
        }
      }
      if (failed) {
        state.failed_attempts += 1;
        await tx.authFlow.update({
          where: { token_hash: flow.tokenHash },
          data: { payload: JSON.stringify(state) },
        });
        if (state.failed_attempts >= EMAIL_BINDING_MAX_ATTEMPTS) {
          throw new EmailBindingLockedError();
        }
        throw new EmailBindingCodeInvalidError();
      }
      await ensureEmailAvailableWithTx(tx, normalized, identity.userId);
      await tx.user.update({
        where: { id: identity.userId },
        data: { email: normalized },
      });
      await consumeAuthFlow(tx, token, emailBindingMatch());
      previousEmail = state.current_email;
      boundEmail = normalized;
    });

    const lang = input.lang;
    if (previousEmail !== '') {
      await this.notifyAccountSecurityChange(
        previousEmail,
        lang,
        translate(lang, MsgSecurityEventEmailChanged),
      );
    }
    await this.notifyAccountSecurityChange(boundEmail, lang, translate(lang, MsgSecurityEventEmailConfirmed));
    return { notificationWarning: true };
  }

  private async sendEmailBindingCodes(
    lang: string,
    currentEmail: string,
    newEmail: string,
    oldCode: string,
    newCode: string,
  ): Promise<boolean> {
    const subject = translate(lang, MsgEmailBindingSubject, { SystemName: this.systemName(await this.options(['SystemName'])) });
    try {
      if (oldCode !== '') {
        const content =
          `<p>${translate(lang, MsgEmailBindingOldIntro)}</p>` +
          `<p>${translate(lang, MsgEmailBindingCode, { Code: oldCode })}</p>` +
          `<p>${translate(lang, MsgEmailBindingOldValidity)}</p>`;
        await this.emailService.send(subject, currentEmail, content);
      }
      const content =
        `<p>${translate(lang, MsgEmailBindingNewIntro)}</p>` +
        `<p>${translate(lang, MsgEmailBindingCode, { Code: newCode })}</p>` +
        `<p>${translate(lang, MsgEmailBindingNewValidity)}</p>`;
      await this.emailService.send(subject, newEmail, content);
      return true;
    } catch (error) {
      sysError(logText('Failed to send email binding verification: %s', (error as Error).name));
      return false;
    }
  }

  // -- Account security: bindings list + unbind (Go service/account_security.go,
  // model/account_security.go) ----------------------------------------------

  async listUserOAuthBindings(identity: AuthSessionIdentity): Promise<
    { provider_id: number; provider: string; name: string; provider_user_id: string; created_at: number }[]
  > {
    const executor = this.database.main;
    const bindings: {
      provider_id: number;
      provider: string;
      name: string;
      provider_user_id: string;
      created_at: number;
    }[] = [];
    const snapshot = await this.options(OAuthFlowService.OPTION_KEYS);
    const user = await executor.user.findFirst({
      where: { id: identity.userId, deleted_at: null },
      select: userRowSelect,
    });
    if (user === null) {
      throw new UserNotFoundError();
    }
    const telegramEnabled = parseGoBool(snapshot.values.get('TelegramOAuthEnabled') ?? '') ?? false;
    const builtinSlugs: [string, string, 'github_id' | 'discord_id' | 'oidc_id' | 'linux_do_id' | 'telegram_id'][] = [
      ['github', 'GitHub', 'github_id'],
      ['discord', 'Discord', 'discord_id'],
      ['oidc', 'OIDC', 'oidc_id'],
      ['linuxdo', 'LinuxDO', 'linux_do_id'],
      ['telegram', 'Telegram', 'telegram_id'],
    ];
    for (const [slug, name, column] of builtinSlugs) {
      const enabled =
        slug === 'telegram'
          ? telegramEnabled
          : (builtinProviders.find((item) => item.slug === slug)?.isEnabled(snapshot) ?? false);
      if (!enabled) continue;
      const value = trimNonEmpty((user as unknown as Record<string, string>)[column]);
      if (value !== '') {
        bindings.push({ provider_id: 0, provider: slug, name, provider_user_id: value, created_at: 0 });
      }
    }
    const customBindings = await executor.userOAuthBinding.findMany({
      where: { user_id: identity.userId },
      orderBy: { id: 'asc' },
    });
    const configs = await this.customProviderConfigs();
    for (const binding of customBindings) {
      const config = configs.find((item) => item.id === binding.provider_id);
      if (config === undefined) continue;
      bindings.push({
        provider_id: config.id,
        provider: config.slug,
        name: config.name,
        provider_user_id: binding.provider_user_id,
        created_at: Number(binding.created_at),
      });
    }
    return bindings;
  }

  /** Go service/account_security.go UnbindAccountOAuth + model.UnbindUserOAuthForSession. */
  async unbindUserOAuth(
    identity: AuthSessionIdentity,
    providerId: number,
  ): Promise<{ provider: string; name: string; email: string } | null> {
    const engine = this.engine;
    const snapshot = await this.options(OAuthFlowService.OPTION_KEYS);
    const enabledColumns: string[] = [];
    if (builtinProviders.find((item) => item.slug === 'github')?.isEnabled(snapshot)) enabledColumns.push('github_id');
    if (builtinProviders.find((item) => item.slug === 'discord')?.isEnabled(snapshot)) enabledColumns.push('discord_id');
    if (builtinProviders.find((item) => item.slug === 'oidc')?.isEnabled(snapshot)) enabledColumns.push('oidc_id');
    if (builtinProviders.find((item) => item.slug === 'linuxdo')?.isEnabled(snapshot)) enabledColumns.push('linux_do_id');
    if (parseGoBool(snapshot.values.get('TelegramOAuthEnabled') ?? '') ?? false) enabledColumns.push('telegram_id');
    const wechatEnabled = parseGoBool(snapshot.values.get('WeChatAuthEnabled') ?? '') ?? false;
    const passwordEnabled = await isPasswordLoginEnabled(this.database.main);
    const passkeyEnabled = await getPasskeySettings(this.database.main)
      .then((settings) => settings.enabled)
      .catch(() => false);
    const customProviderIds = (await this.customProviderConfigs()).map((config) => config.id);

    await this.database.main.$transaction(async (tx) => {
      await validateAuthSessionWithTx(tx, engine, identity);
      const binding = await tx.userOAuthBinding.findFirst({
        where: { user_id: identity.userId, provider_id: providerId },
        select: { id: true },
      });
      if (binding === null) {
        throw new AccountBindingChangedError();
      }
      const user = await tx.user.findFirst({
        where: { id: identity.userId },
        select: { password: true, wechat_id: true, github_id: true, discord_id: true, oidc_id: true, linux_do_id: true, telegram_id: true },
      });
      if (user === null) {
        throw new AccountBindingChangedError();
      }
      let hasLogin = false;
      if (passwordEnabled && trimNonEmpty(user.password) !== '') hasLogin = true;
      if (wechatEnabled && trimNonEmpty(user.wechat_id) !== '') hasLogin = true;
      for (const column of enabledColumns) {
        if (trimNonEmpty((user as unknown as Record<string, string>)[column]) !== '') hasLogin = true;
      }
      if (!hasLogin && passkeyEnabled) {
        const count = await tx.passkeyCredential.count({ where: { user_id: identity.userId } });
        if (count > 0) hasLogin = true;
      }
      if (!hasLogin && customProviderIds.length > 0) {
        const others = await tx.userOAuthBinding.count({
          where: { user_id: identity.userId, provider_id: { not: providerId, in: customProviderIds } },
        });
        if (others > 0) hasLogin = true;
      }
      if (!hasLogin) {
        throw new LastLoginMethodError();
      }
      await tx.userOAuthBinding.delete({ where: { id: binding.id } });
    });
    const config = (await this.customProviderConfigs()).find((item) => item.id === providerId);
    if (config === undefined) return null;
    const user = await getSelfUserById(this.database.main, identity.userId);
    return { provider: config.slug, name: config.name, email: user.email };
  }

  // -- Notifications (Go service/account_security.go) ------------------------

  /**
   * Go NotifyAccountSecurityChange: no-op on an empty address, never throws. The
   * boolean is Go's `err == nil` so a caller can audit delivery separately from
   * the change it announced.
   */
  async notifyAccountSecurityChange(
    email: string,
    lang: string,
    eventKey: string,
    params: Record<string, string> = {},
  ): Promise<boolean> {
    if (email.trim() === '') return true;
    const snapshot = await this.options(['SystemName']);
    const systemName = this.systemName(snapshot);
    const event = escapeHtml(translate(lang, eventKey, params));
    const subject = translate(lang, MsgEmailSecurityNoticeSubject, { SystemName: systemName });
    const content =
      `<p>${translate(lang, MsgEmailSecurityNoticeChanged, { Event: event })}</p>` +
      `<p>${translate(lang, MsgEmailSecurityNoticeAdvice)}</p>`;
    try {
      await this.emailService.send(subject, email, content);
      return true;
    } catch (error) {
      sysError(logText('Failed to send account security notice: %s', (error as Error).name));
      return false;
    }
  }

  /** Go AccountMailLanguage(c, userId): stored user language or the stated language. */
  async accountMailLanguage(identity: AuthSessionIdentity, statedLang: string): Promise<string> {
    const user = await this.database.main.user.findFirst({
      where: { id: identity.userId },
      select: { setting: true },
    });
    const setting = user?.setting ?? '';
    if (setting !== '') {
      const parsed = unmarshal(setting) as { language?: string } | null;
      const language = typeof parsed?.language === 'string' ? parsed.language : '';
      if (language !== '') return language;
    }
    return statedLang;
  }

  // -- WeChat (Go controller/wechat.go) --------------------------------------

  async getWeChatIdByCode(code: string): Promise<string> {
    const snapshot = await this.options(['WeChatServerAddress', 'WeChatServerToken']);
    const serverAddress = trimNonEmpty(snapshot.values.get('WeChatServerAddress'));
    const serverToken = trimNonEmpty(snapshot.values.get('WeChatServerToken'));
    if (serverAddress === '') {
      throw new OAuthProviderError('Verification code is incorrect or has expired', {});
    }
    let response;
    try {
      response = await protectedFetch({
        method: 'GET',
        url: `${serverAddress.replace(/\/+$/, '')}/api/wechat/user?code=${encodeURIComponent(code)}`,
        headers: { Authorization: serverToken },
        timeoutMs: 5000,
      });
    } catch {
      throw providerError(msgConnectFailed, 'WeChat');
    }
    if (response.status !== 200) {
      throw new OAuthProviderError('Verification code is incorrect or has expired', {});
    }
    const parsed = unmarshal(response.body.toString('utf8')) as
      | { success?: boolean; message?: string; data?: string }
      | null;
    if (parsed === null || parsed.success !== true) {
      const message = trimNonEmpty(parsed?.message);
      throw new OAuthProviderError(message !== '' ? message : 'Verification code is incorrect or has expired', {});
    }
    const wechatId = trimNonEmpty(parsed.data);
    if (wechatId === '') {
      throw new OAuthProviderError('Verification code is incorrect or has expired', {});
    }
    return wechatId;
  }

  async weChatAuth(code: string): Promise<OAuthUserRow> {
    const snapshot = await this.options(['WeChatAuthEnabled', 'RegisterEnabled', 'QuotaForNewUser']);
    const enabled = parseGoBool(snapshot.values.get('WeChatAuthEnabled') ?? '') ?? false;
    if (!enabled) {
      throw new OAuthProviderError('{{provider}} login and registration has not been enabled by administrator', {
        provider: 'WeChat',
      });
    }
    const wechatId = await this.getWeChatIdByCode(code);
    const executor = this.database.main;
    const existing = await fillUserByColumn(executor, 'wechat_id', wechatId);
    let user: OAuthUserRow;
    if (existing !== null) {
      user = existing;
    } else {
      const registerEnabled = parseGoBool(snapshot.values.get('RegisterEnabled') ?? '') ?? true;
      if (!registerEnabled) {
        throw new OAuthRegistrationDisabledError();
      }
      const maxUserId = await getMaxUserId(executor);
      const quotaForNewUser = Number(trimNonEmpty(snapshot.values.get('QuotaForNewUser')) || '0') || 0;
      user = (await executor.user.create({
        data: {
          username: `wechat_${maxUserId + 1}`,
          password: '',
          display_name: 'WeChat User',
          email: '',
          github_id: '',
          discord_id: '',
          oidc_id: '',
          wechat_id: wechatId,
          telegram_id: '',
          linux_do_id: '',
          role: 1,
          status: USER_STATUS_ENABLED,
          quota: BigInt(quotaForNewUser),
          used_quota: 0n,
          request_count: 0,
          group: 'default',
          aff_code: generateRandomCharsKey(4),
          aff_count: 0,
          aff_quota: 0n,
          inviter_id: 0,
          setting: '{}',
          remark: '',
          stripe_customer: '',
          created_at: BigInt(Math.floor(Date.now() / 1000)),
          last_login_at: 0n,
          auth_version: 1n,
        },
        select: userRowSelect,
      })) as unknown as OAuthUserRow;
    }
    if (user.status !== USER_STATUS_ENABLED) {
      throw new OAuthProviderError('User has been banned', {});
    }
    return user;
  }

  /** Go controller/wechat.go: the administrator toggle checked before the proof. */
  async weChatAuthEnabled(): Promise<boolean> {
    const snapshot = await this.options(['WeChatAuthEnabled']);
    return parseGoBool(snapshot.values.get('WeChatAuthEnabled') ?? '') ?? false;
  }

  async weChatBind(identity: AuthSessionIdentity, code: string): Promise<{ notificationWarning: boolean }> {
    const engine = this.engine;
    const snapshot = await this.options(['WeChatAuthEnabled']);
    const enabled = parseGoBool(snapshot.values.get('WeChatAuthEnabled') ?? '') ?? false;
    if (!enabled) {
      throw new OAuthProviderError('{{provider}} login and registration has not been enabled by administrator', {
        provider: 'WeChat',
      });
    }
    const trimmedCode = code.trim();
    if (trimmedCode === '') {
      throw new OAuthProviderError('Verification code is incorrect or has expired', {});
    }
    const wechatId = await this.getWeChatIdByCode(trimmedCode);
    const taken = await isColumnUserIdTaken(this.database.main, 'wechat_id', wechatId);
    if (taken) {
      throw new OAuthProviderError('This {{provider}} account has already been bound', { provider: 'WeChat' });
    }
    await this.database.main.$transaction(async (tx) => {
      await updateUserBindColumnForSessionWithTx(tx, engine, identity, 'wechat_id', wechatId);
    });
    const user = await getSelfUserById(this.database.main, identity.userId);
    const lang = await this.accountMailLanguage(identity, '');
    await this.notifyAccountSecurityChange(user.email, lang, MsgSecurityEventWeChatLinked, { Provider: 'WeChat' });
    return { notificationWarning: true };
  }
}

// ---------------------------------------------------------------------------
// Email binding account validation (Go model/email_binding.go
// validateEmailBindingAccountWithTx)
// ---------------------------------------------------------------------------

async function validateEmailBindingAccountWithTx(
  tx: Executor,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  state: EmailBindingState,
): Promise<void> {
  if (state.authorization.proof_id <= 0) {
    throw new AccountBindingChangedError();
  }
  if (
    state.authorization.user_id !== identity.userId ||
    state.authorization.session_id !== identity.sessionId ||
    state.authorization.user_auth_version !== identity.userAuthVersion ||
    state.authorization.session_version !== identity.sessionVersion
  ) {
    throw new AccountBindingChangedError();
  }
  if (state.authorization.scope !== VERIFICATION_SCOPE_ACCOUNT_BIND) {
    throw new AccountBindingChangedError();
  }
  if (state.authorization.context_hash === '') {
    throw new AccountBindingChangedError();
  }
  const normalizedEmail = normalizeEmail(state.email);
  if (state.email !== normalizedEmail || state.new_code_hash === '') {
    throw new AccountBindingChangedError();
  }
  await validateAuthSessionWithTx(tx, engine, identity);
  const user = await tx.user.findFirst({
    where: { id: identity.userId },
    select: { email: true },
  });
  if (user === null || normalizeEmail(user.email) !== state.current_email) {
    throw new AccountBindingChangedError();
  }
  if (state.current_email === state.email) {
    throw new AccountBindingChangedError();
  }
  if (state.failed_attempts >= EMAIL_BINDING_MAX_ATTEMPTS) {
    throw new EmailBindingLockedError();
  }
}

interface HandleOAuthInput {
  provider: string;
  code: string;
  state: string;
  error?: string;
  errorDescription?: string;
}
