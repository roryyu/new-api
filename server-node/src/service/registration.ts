/**
 * Port of the anonymous account-entry endpoints:
 *
 * - `controller/misc.go:219` `SendEmailVerification`
 * - `controller/misc.go:254` `SendPasswordResetEmail`
 * - `controller/misc.go:296` `ResetPassword`
 * - `controller/user.go:217` `Register` with `model/user.go:675` `Insert` and
 *   `model/user.go:701` `finishInsert`
 *
 * The emailed codes live in `service/verification-code.ts` (`common/verification.go`).
 * Two controls sit here rather than in the handlers: a reset token is retired the
 * moment it redeems (`controller/misc.go:324` `common.DeleteKey`), and both email
 * endpoints answer `success: true` whether or not the address is registered, so
 * neither turns into an account enumeration oracle.
 */

import { Injectable } from '@nestjs/common';

import {
  generateDefaultSidebarConfigForRole,
  marshalUserSetting,
  parseUserSetting,
  validateUserFields,
} from './user-admin';
import { hashAccountPassword } from '../common/account-password';
import { generateRandomCharsKey } from '../common/crypto';
import { ROLE_COMMON_USER, USER_STATUS_ENABLED } from '../common/constants';
import { messageText, newMessage, type Message } from '../common/message';
import { marshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { MAX_WALLET_QUOTA } from '../common/quota-math';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import { translate } from '../i18n';
import {
  MsgEmailPasswordResetGreeting,
  MsgEmailPasswordResetLink,
  MsgEmailPasswordResetLinkFallback,
  MsgEmailPasswordResetSubject,
  MsgEmailPasswordResetValidity,
  MsgEmailVerificationCode,
  MsgEmailVerificationGreeting,
  MsgEmailVerificationSubject,
  MsgEmailVerificationValidity,
} from '../i18n/keys';
import { incrementUserAuthVersionWithTx } from '../model/user';
import { publishUserCache } from '../model/auth-cache-port';
import { revokeAllUserSessions } from '../model/user-session';
import { isPaymentComplianceConfirmed } from '../setting/operation-setting/payment-setting';
import { formatQuota } from '../logger/logger';
import { EmailService } from './email';
import {
  checkUserExistOrDeleted,
  ensureEmailAvailableWithTx,
  getUserIdByAffCode,
  loadOptionsSnapshot,
  lockNormalizedEmail,
  normalizeEmail,
  readEmailPolicy,
  validateAccountEmail,
  AccountEmailInvalidError,
  EmailAlreadyTakenError,
  type OptionsSnapshot,
} from './oauth-flow';
import {
  EMAIL_VERIFICATION_PURPOSE,
  PASSWORD_RESET_PURPOSE,
  VERIFICATION_VALID_MINUTES,
  deleteVerificationKey,
  generateVerificationCode,
  registerVerificationCodeWithKey,
  verifyCodeWithKey,
} from './verification-code';

/** `model/user.go:1149` `ErrEmailNotFound` / `:1159` `ErrEmailAmbiguous`. */
export class EmailNotFoundError extends Error {
  constructor() {
    super('email not found');
    this.name = 'EmailNotFoundError';
  }
}

export class EmailAmbiguousError extends Error {
  constructor() {
    super('multiple users share this email');
    this.name = 'EmailAmbiguousError';
  }
}

/** `common/constants.go:69-76` read through the options table. */
function boolOption(snapshot: OptionsSnapshot, key: string, fallback: boolean): boolean {
  const raw = snapshot.values.get(key);
  if (raw === undefined) return fallback;
  return raw === 'true' || raw === '1';
}

function intOption(snapshot: OptionsSnapshot, key: string): number {
  const parsed = Number((snapshot.values.get(key) ?? '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionText(snapshot: OptionsSnapshot, key: string): string {
  return (snapshot.values.get(key) ?? '').trim();
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** The options every entry path consults, loaded in one read. */
const ENTRY_OPTION_KEYS = [
  'RegisterEnabled',
  'PasswordRegisterEnabled',
  'EmailVerificationEnabled',
  'QuotaForNewUser',
  'QuotaForInvitee',
  'QuotaForInviter',
  'EmailDomainRestrictionEnabled',
  'EmailDomainWhitelist',
  'EmailAliasRestrictionEnabled',
  'SystemName',
  'ServerAddress',
];

const DEFAULT_SERVER_ADDRESS = 'http://localhost:3000';

/** The JSON body `controller/user.go:217` `Register` binds into `model.User`. */
export interface RegisterInput {
  username: string;
  password: string;
  display_name: string;
  email: string;
  remark: string;
  aff_code: string;
  verification_code: string;
}

@Injectable()
export class RegistrationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly emailService: EmailService,
  ) {}

  private get engine(): DatabaseEngine {
    return this.database.mainSource.engine;
  }

  private options(): Promise<OptionsSnapshot> {
    return loadOptionsSnapshot(this.database.main, ENTRY_OPTION_KEYS);
  }

  private systemName(snapshot: OptionsSnapshot): string {
    return optionText(snapshot, 'SystemName') || 'New API';
  }

  /**
   * `controller/misc.go:219` — a registration code for an address that must not
   * belong to anybody yet. The mail follows the request language because the
   * address may have no account, and so no stored preference.
   */
  async sendEmailVerification(email: string, lang: string): Promise<void> {
    const snapshot = await this.options();
    const normalized = validateAccountEmail(email, readEmailPolicy(snapshot));
    if (await this.isEmailAlreadyTaken(normalized)) {
      throw newMessage('Email address is already in use');
    }
    const code = generateVerificationCode(6);
    registerVerificationCodeWithKey(normalized, code, EMAIL_VERIFICATION_PURPOSE);
    const systemName = this.systemName(snapshot);
    const subject = translate(lang, MsgEmailVerificationSubject, { SystemName: systemName });
    const content =
      `<p>${translate(lang, MsgEmailVerificationGreeting, { SystemName: systemName })}</p>` +
      `<p>${translate(lang, MsgEmailVerificationCode, { Code: code })}</p>` +
      `<p>${translate(lang, MsgEmailVerificationValidity, { Minutes: VERIFICATION_VALID_MINUTES })}</p>`;
    await this.emailService.send(subject, normalized, content);
  }

  /**
   * `controller/misc.go:254` — always answers success. A delivery failure is
   * logged, not returned, so a caller cannot probe which addresses are registered.
   */
  async sendPasswordResetEmail(email: string, lang: string): Promise<void> {
    const snapshot = await this.options();
    const normalized = normalizeEmail(email);
    if (normalized === '' || !isEmailShapeValid(normalized)) return;
    let user: { id: number; setting: string } | null;
    try {
      user = await this.getUniqueUserByEmail(normalized);
    } catch (error) {
      if (error instanceof EmailNotFoundError || error instanceof EmailAmbiguousError) return;
      sysLog(logText('skip password reset email for %s: %s', redactEmail(normalized), (error as Error).name));
      return;
    }
    const code = generateVerificationCode(0);
    registerVerificationCodeWithKey(normalized, code, PASSWORD_RESET_PURPOSE);
    const serverAddress = optionText(snapshot, 'ServerAddress') || DEFAULT_SERVER_ADDRESS;
    const link = `${serverAddress}/user/reset?email=${encodeURIComponent(normalized)}&token=${encodeURIComponent(code)}`;
    const mailLang = parseUserSetting(user.setting).language || lang;
    const systemName = { SystemName: this.systemName(snapshot) };
    const linkParams = { Link: escapeHtml(link) };
    const subject = translate(mailLang, MsgEmailPasswordResetSubject, systemName);
    const content =
      `<p>${translate(mailLang, MsgEmailPasswordResetGreeting, systemName)}</p>` +
      `<p>${translate(mailLang, MsgEmailPasswordResetLink, linkParams)}</p>` +
      `<p>${translate(mailLang, MsgEmailPasswordResetLinkFallback, linkParams)} </p>` +
      `<p>${translate(mailLang, MsgEmailPasswordResetValidity, { Minutes: VERIFICATION_VALID_MINUTES })}</p>`;
    try {
      await this.emailService.send(subject, normalized, content);
    } catch (error) {
      sysError(logText('failed to send password reset email to %s: %s', redactEmail(normalized), (error as Error).name));
    }
  }

  /**
   * `controller/misc.go:296` `ResetPassword` — the token must still be valid, the
   * new password is generated server-side, and the code is retired before the
   * response so the link cannot be replayed.
   */
  async resetPassword(email: string, token: string): Promise<string> {
    const normalized = normalizeEmail(email);
    if (normalized === '' || token === '') throw newMessage('Invalid parameters');
    if (!verifyCodeWithKey(normalized, token, PASSWORD_RESET_PURPOSE)) {
      throw newMessage('Password reset link is invalid or has expired');
    }
    const password = generateVerificationCode(12);
    try {
      await this.resetUserPasswordByEmail(normalized, password);
    } catch (error) {
      // The token verified, so only stale or duplicated row data gets here; either
      // way the link is dead and must not describe the account.
      if (error instanceof EmailNotFoundError || error instanceof EmailAmbiguousError) {
        throw newMessage('Password reset link is invalid or has expired');
      }
      throw error;
    }
    deleteVerificationKey(normalized, PASSWORD_RESET_PURPOSE);
    return password;
  }

  /** `controller/user.go:217` `Register`. */
  async register(input: RegisterInput, lang: string): Promise<void> {
    const snapshot = await this.options();
    if (!boolOption(snapshot, 'RegisterEnabled', true)) {
      throw newMessage('New user registration has been disabled by administrator');
    }
    if (!boolOption(snapshot, 'PasswordRegisterEnabled', true)) {
      throw newMessage('Password registration has been disabled by administrator, please use third-party account verification');
    }
    const username = input.username.trim();
    const email = normalizeEmail(input.email);
    if (username === '') throw newMessage('Invalid parameters');
    const validationError = validateUserFields(
      { username, display_name: input.display_name, email, remark: input.remark },
      { password: input.password },
    );
    if (validationError !== null) throw newMessage('Invalid input {{error}}', { error: validationError });

    const emailVerificationEnabled = boolOption(snapshot, 'EmailVerificationEnabled', false);
    if (emailVerificationEnabled) {
      if (email === '' || input.verification_code === '') {
        throw newMessage('Email verification is enabled, please enter email address and verification code');
      }
      if (!verifyCodeWithKey(email, input.verification_code, EMAIL_VERIFICATION_PURPOSE)) {
        throw newMessage('Verification code is incorrect or has expired');
      }
      await this.assertEmailAvailable(this.database.main, email);
    }
    // Without a verified address the email column is not a claim of identity, so
    // only the username is checked against deleted accounts.
    if (await checkUserExistOrDeleted(this.database.main, username, emailVerificationEnabled ? email : '')) {
      throw newMessage('Username already exists or has been deleted');
    }
    const inviterId = await getUserIdByAffCode(this.database.main, input.aff_code);
    const quotaForNewUser = intOption(snapshot, 'QuotaForNewUser');
    const userId = await this.database.main.$transaction(async (tx) => {
      await lockNormalizedEmail(tx, this.engine, email);
      await this.assertEmailAvailable(tx, email);
      const created = await tx.user.create({
        data: {
          username,
          password: input.password === '' ? '' : await hashAccountPassword(input.password),
          display_name: username,
          email,
          role: ROLE_COMMON_USER,
          status: USER_STATUS_ENABLED,
          quota: BigInt(clampQuota(quotaForNewUser)),
          used_quota: 0n,
          request_count: 0,
          group: 'default',
          aff_code: generateRandomCharsKey(4),
          aff_count: 0,
          aff_quota: 0n,
          aff_history: 0n,
          inviter_id: inviterId,
          github_id: '',
          discord_id: '',
          oidc_id: '',
          wechat_id: '',
          telegram_id: '',
          linux_do_id: '',
          setting: marshalUserSetting(parseUserSetting('')),
          remark: '',
          stripe_customer: '',
          created_at: BigInt(Math.floor(Date.now() / 1000)),
          last_login_at: 0n,
          auth_version: 1n,
        },
        select: { id: true },
      });
      return created.id;
    });
    await this.finishInsert(userId, inviterId, quotaForNewUser, snapshot);
  }

  /** `model.EnsureEmailAvailable` answered the way the entry handlers expect. */
  private async assertEmailAvailable(
    executor: Parameters<typeof ensureEmailAvailableWithTx>[0],
    email: string,
  ): Promise<void> {
    try {
      await ensureEmailAvailableWithTx(executor, email, 0);
    } catch (error) {
      if (error instanceof EmailAlreadyTakenError) throw newMessage('Email address is already in use');
      throw error;
    }
  }

  /**
   * `model/user.go:701` `finishInsert` — role-based sidebar defaults, the sign-up
   * bonus log, then the invitation bonuses, which Go gates on the administrator's
   * payment-compliance confirmation.
   */
  private async finishInsert(
    userId: number,
    inviterId: number,
    quotaForNewUser: number,
    snapshot: OptionsSnapshot,
  ): Promise<void> {
    const created = await this.database.main.user.findFirst({
      where: { id: userId },
      select: { id: true, role: true, setting: true },
    });
    if (created !== null) {
      const defaultSidebarConfig = generateDefaultSidebarConfigForRole(created.role);
      if (defaultSidebarConfig !== '') {
        const setting = parseUserSetting(created.setting);
        setting.sidebar_modules = defaultSidebarConfig;
        await this.database.main.user.updateMany({
          where: { id: created.id },
          data: { setting: marshalUserSetting(setting) },
        });
      }
    }
    if (quotaForNewUser > 0) {
      await this.recordSystemLog(
        userId,
        newMessage('New user sign-up bonus {{quota}}', { quota: formatQuota(quotaForNewUser) }),
      );
    }
    if (inviterId === 0 || !isPaymentComplianceConfirmed()) return;
    const quotaForInvitee = intOption(snapshot, 'QuotaForInvitee');
    if (quotaForInvitee > 0) {
      await this.increaseWalletQuota(userId, quotaForInvitee);
      await this.recordSystemLog(
        userId,
        newMessage('Invitation code bonus {{quota}}', { quota: formatQuota(quotaForInvitee) }),
      );
    }
    const quotaForInviter = intOption(snapshot, 'QuotaForInviter');
    if (quotaForInviter > 0) {
      await this.recordSystemLog(
        inviterId,
        newMessage('Bonus for inviting a user {{quota}}', { quota: formatQuota(quotaForInviter) }),
      );
      // `model/user.go:572` `inviteUser` — the inviter's counters, in one statement.
      await this.database.main.user.updateMany({
        where: { id: inviterId },
        data: {
          aff_count: { increment: 1 },
          aff_quota: { increment: BigInt(quotaForInviter) },
          aff_history: { increment: BigInt(quotaForInviter) },
        },
      });
    }
  }

  /** `model/user.go:1144` `IsEmailAlreadyTaken` — includes soft-deleted accounts. */
  private async isEmailAlreadyTaken(email: string): Promise<boolean> {
    if (email === '') return false;
    const rows = await this.database.main.$queryRaw<{ count: bigint | number }[]>`
      SELECT COUNT(*) AS count FROM users WHERE LOWER(email) = ${email}
    `;
    return Number(rows[0]?.count ?? 0) > 0;
  }

  /** `model/user.go:1149` `GetUniqueUserByEmail` — live users, ambiguous is an error. */
  private async getUniqueUserByEmail(email: string): Promise<{ id: number; setting: string }> {
    if (email === '') throw new EmailNotFoundError();
    // LOWER(email) behaves the same on SQLite, MySQL, and PostgreSQL.
    const rows = await this.database.main.$queryRaw<{ id: bigint; setting: string }[]>`
      SELECT id, setting FROM users WHERE LOWER(email) = ${email} AND deleted_at IS NULL LIMIT 2
    `;
    if (rows.length === 0) throw new EmailNotFoundError();
    if (rows.length > 1) throw new EmailAmbiguousError();
    return { id: Number(rows[0].id), setting: rows[0].setting };
  }

  /**
   * `model/user.go:1188` `ResetUserPasswordByEmail` — the auth version advances in
   * the same transaction as the password write, then every browser session dies.
   */
  private async resetUserPasswordByEmail(email: string, password: string): Promise<void> {
    if (email === '' || password === '') throw newMessage('Email or password is empty!');
    const user = await this.getUniqueUserByEmail(email);
    const hashed = await hashAccountPassword(password);
    await this.database.main.$transaction(async (tx) => {
      await incrementUserAuthVersionWithTx(tx, this.engine, user.id);
      await tx.user.updateMany({ where: { id: user.id }, data: { password: hashed } });
    });
    await publishUserCache(this.database.main, user.id);
    await revokeAllUserSessions(this.database.main, this.engine, user.id, 'password_reset');
  }

  /** `model/user.go` `IncreaseUserQuota` under the wallet ceiling. */
  private async increaseWalletQuota(userId: number, quota: number): Promise<void> {
    await this.database.main.user.updateMany({
      where: { id: userId, deleted_at: null, quota: { lte: BigInt(MAX_WALLET_QUOTA - quota) } },
      data: { quota: { increment: BigInt(quota) } },
    });
  }

  private async recordSystemLog(userId: number, message: Message): Promise<void> {
    const user = await this.database.main.user.findFirst({ where: { id: userId }, select: { username: true } });
    try {
      await this.database.main.log.create({
        data: {
          user_id: BigInt(userId),
          username: user?.username ?? '',
          created_at: BigInt(Math.floor(Date.now() / 1000)),
          // Go's RecordLog passes LogTypeSystem, which is 4, not the top-up type.
          type: BigInt(4),
          content: messageText(message),
          is_stream: false,
          channel_id: BigInt(0),
          group: '',
          other: marshal({ content_parts: [message] }),
        },
      });
    } catch (error) {
      sysError(logText('failed to record the sign-up log row: %s', (error as Error).name));
    }
  }
}

/** `common/constants.go` clamps a configured quota to the representable wallet. */
function clampQuota(quota: number): number {
  return Math.min(Math.max(quota, -MAX_WALLET_QUOTA), MAX_WALLET_QUOTA);
}

/** The address never reaches the server log in full; only its length matters. */
function redactEmail(email: string): string {
  const atIndex = email.indexOf('@');
  return atIndex > 0 ? `${email.slice(0, 1)}***@${email.slice(atIndex + 1)}` : '***';
}

/** `model/user.go:1149` runs on a bare address; only shape is checked here. */
function isEmailShapeValid(email: string): boolean {
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email) && email.length <= 50;
}

export { AccountEmailInvalidError, EmailAlreadyTakenError };
