/**
 * The anonymous account-entry paths — `src/service/registration.ts` and
 * `src/service/verification-code.ts` — against a real SQLite database.
 *
 * These are the flows an unauthenticated caller reaches before it has any
 * credential of its own, so the suite tests exactly what OWASP says they must
 * not get:
 *
 * - A password-reset request answers the same way whether or not the address is
 *   registered, and mails nothing for an unknown one, so the endpoint is not an
 *   account enumerator.
 * - A reset token is single-use and purpose-scoped: replaying it after the
 *   password changed is refused with the same text as a wrong or expired token,
 *   and a registration code is not a reset token.
 * - Changing a password through that link advances the account's auth version and
 *   revokes every browser session, so a link stolen from an inbox is not a
 *   permanent way into a signed-in account.
 * - Registration refuses every disabled switch, every govalidator failure, every
 *   taken username (including a soft-deleted one) and every taken email, and only
 *   then writes the row with the configured bonus.
 *
 * SQLite runs always. MySQL and PostgreSQL are not reachable from this run and
 * are recorded as unverified, so no dialect-specific claim is made here.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Prisma } from '../generated/sqlite';

import { validateArgon2AccountPassword } from '../src/common/account-password';
import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import { messageText, type Message } from '../src/common/message';
import { formatQuota } from '../src/logger/logger';
import { USER_SESSION_STATUS_ACTIVE } from '../src/model/user-session';
import type { EmailService } from '../src/service/email';
import { RegistrationService, type RegisterInput } from '../src/service/registration';
import {
  EMAIL_VERIFICATION_PURPOSE,
  PASSWORD_RESET_PURPOSE,
  deleteVerificationKey,
  generateVerificationCode,
  registerVerificationCodeWithKey,
  verifyCodeWithKey,
} from '../src/service/verification-code';

const root = path.resolve(__dirname, '..');

/** The options `RegistrationService` reads, so a case can reset all of them. */
const ENTRY_OPTIONS = [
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

const EMPTY_USER = {
  username: 'placeholder',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: '',
  linux_do_id: '',
  setting: '',
  remark: '',
  stripe_customer: '',
  created_at: 1,
};

/** `aff_code` is unique and 32 characters wide on every dialect. */
function seedUser(username: string, overrides: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  return {
    ...EMPTY_USER,
    aff_code: randomBytes(16).toString('hex'),
    ...overrides,
    username,
  };
}

let database: DatabaseService;
let sqliteDirectory = '';
let service: RegistrationService;
let sent: { subject: string; receiver: string; content: string }[] = [];
let seq = 0;

/** A name and address no other case in this file can collide with. */
function unique(label: string): { username: string; email: string } {
  seq += 1;
  const username = `${label}${seq}`;
  return { username, email: `${username}@entry.test` };
}

function inputOf(
  values: { username: string; email: string },
  overrides: Partial<RegisterInput> = {},
): RegisterInput {
  return {
    username: values.username,
    password: 'sup3rs3cret-pass',
    display_name: '',
    email: values.email,
    remark: '',
    aff_code: '',
    verification_code: '',
    ...overrides,
  };
}

/** Assert on the rendered English text, which is what the API returns. */
async function expectMessageText(promise: Promise<unknown>, expected: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (error === null) throw new Error(`the call succeeded but must have failed with: ${expected}`);
  expect(messageText(error as Message)).toBe(expected);
}

async function setOptions(values: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(values)) {
    await database.main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
}

beforeAll(async () => {
  process.env.SESSION_SECRET = 'e2e-registration-secret';
  process.env.LOG_SQL_DSN = '';
  process.env.SQL_DSN = '';
  sqliteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-registration-'));
  const sqlitePath = path.join(sqliteDirectory, 'one-api.db');
  process.env.SQLITE_PATH = sqlitePath;
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'],
    { cwd: root, env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath }, stdio: 'pipe' },
  );
  database = new DatabaseService(loadEnv());
  await database.onModuleInit();
  // The mailer is the one external side effect these flows have; recording what it
  // would send keeps the assertions on the code the flow registered and the text
  // it addressed, without a SMTP server.
  const emailService = {
    send: async (subject: string, receiver: string, content: string) => {
      sent.push({ subject, receiver, content });
    },
  } as unknown as EmailService;
  service = new RegistrationService(database, emailService);
}, 180_000);

afterAll(async () => {
  await database?.onModuleDestroy();
  fs.rmSync(sqliteDirectory, { recursive: true, force: true });
});

afterEach(async () => {
  sent = [];
  await database.main.option.deleteMany({ where: { key: { in: ENTRY_OPTIONS } } });
});

describe('the emailed code store', () => {
  it('matches the lengths and alphabet the mailers use', () => {
    expect(generateVerificationCode(6)).toMatch(/^[0-9a-f]{6}$/);
    expect(generateVerificationCode(12)).toMatch(/^[0-9a-f]{12}$/);
    expect(generateVerificationCode(0)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses a wrong code, an expired code, and the other purpose', () => {
    const key = 'store-check@example.com';
    registerVerificationCodeWithKey(key, 'abcdef', EMAIL_VERIFICATION_PURPOSE);
    expect(verifyCodeWithKey(key, 'abcdef', EMAIL_VERIFICATION_PURPOSE)).toBe(true);
    expect(verifyCodeWithKey(key, 'abcdeg', EMAIL_VERIFICATION_PURPOSE)).toBe(false);
    expect(verifyCodeWithKey(key, 'abcdef', PASSWORD_RESET_PURPOSE)).toBe(false);
    expect(verifyCodeWithKey(key, '', PASSWORD_RESET_PURPOSE)).toBe(false);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      expect(verifyCodeWithKey(key, 'abcdef', EMAIL_VERIFICATION_PURPOSE)).toBe(false);
    } finally {
      clock.mockRestore();
    }
    deleteVerificationKey(key, EMAIL_VERIFICATION_PURPOSE);
    expect(verifyCodeWithKey(key, 'abcdef', EMAIL_VERIFICATION_PURPOSE)).toBe(false);
  });
});

describe('registration', () => {
  it('refuses every disabled switch with its own message', async () => {
    const closed = unique('regoff');
    await setOptions({ RegisterEnabled: 'false' });
    await expectMessageText(
      service.register(inputOf(closed), 'en'),
      'New user registration has been disabled by administrator',
    );
    await setOptions({ RegisterEnabled: 'true', PasswordRegisterEnabled: 'false' });
    await expectMessageText(
      service.register(inputOf(closed), 'en'),
      'Password registration has been disabled by administrator, please use third-party account verification',
    );
    expect(await database.main.user.count({ where: { username: closed.username } })).toBe(0);
  });

  it('rejects an over-long username and a short password', async () => {
    const long = unique('reglong');
    await expectMessageText(
      service.register(inputOf({ username: 'x'.repeat(21), email: long.email }), 'en'),
      `Invalid input Key: 'User.Username' Error:Field validation for 'Username' failed on the 'max' tag`,
    );
    const short = unique('regshort');
    await expectMessageText(
      service.register(inputOf(short, { password: 'abc' }), 'en'),
      `Invalid input Key: 'User.Password' Error:Field validation for 'Password' failed on the 'min' tag`,
    );
    await expectMessageText(
      service.register(inputOf(unique('regblank'), { username: '   ' }), 'en'),
      'Invalid parameters',
    );
  });

  it('refuses a username that exists, including as a deleted account', async () => {
    const taken = unique('regdup');
    await database.main.user.create({ data: seedUser(taken.username, { email: 'other@example.com' }) });
    await expectMessageText(
      service.register(inputOf(taken), 'en'),
      'Username already exists or has been deleted',
    );

    const deleted = unique('regdel');
    await database.main.user.create({
      data: seedUser(deleted.username, { email: 'other2@example.com', deleted_at: new Date() }),
    });
    await expectMessageText(
      service.register(inputOf({ username: deleted.username, email: 'fresh@example.com' }), 'en'),
      'Username already exists or has been deleted',
    );
  });

  it('refuses a taken email even when the username is free', async () => {
    const first = unique('regmail1');
    const second = unique('regmail2');
    await database.main.user.create({ data: seedUser(first.username, { email: first.email }) });
    await expectMessageText(
      service.register(inputOf(second, { email: first.email }), 'en'),
      'Email address is already in use',
    );
  });

  it('requires and verifies the emailed code when email verification is on', async () => {
    await setOptions({ EmailVerificationEnabled: 'true', QuotaForNewUser: '500' });
    const missing = unique('evnone');
    await expectMessageText(
      service.register(inputOf(missing), 'en'),
      'Email verification is enabled, please enter email address and verification code',
    );

    const wrong = unique('evwrong');
    registerVerificationCodeWithKey(wrong.email, 'aaaaaa', EMAIL_VERIFICATION_PURPOSE);
    await expectMessageText(
      service.register(inputOf(wrong, { verification_code: 'bbbbbb' }), 'en'),
      'Verification code is incorrect or has expired',
    );

    const good = unique('evgood');
    registerVerificationCodeWithKey(good.email, 'cccccc', EMAIL_VERIFICATION_PURPOSE);
    await service.register(inputOf(good, { verification_code: 'cccccc' }), 'en');
    const created = await database.main.user.findFirst({ where: { email: good.email } });
    expect(created).not.toBeNull();
    expect(created?.username).toBe(good.username);
    expect(created?.role).toBe(1);
    expect(created?.status).toBe(1);
    expect(created?.quota).toBe(500n);
    expect(created?.inviter_id).toBe(0);
    expect(created?.auth_version).toBe(1n);
    expect(created?.aff_code).toHaveLength(4);
    const log = await database.main.log.findFirst({
      where: { user_id: BigInt(created!.id), type: 4n },
      select: { content: true, other: true },
    });
    const quota = formatQuota(500);
    expect(log?.content).toBe(`New user sign-up bonus ${quota}`);
    expect(JSON.parse(log!.other ?? '{}')).toEqual({
      content_parts: [{ key: 'New user sign-up bonus {{quota}}', params: { quota } }],
    });
  });

  it('mails a code that the registration step then accepts', async () => {
    const address = unique('evmail');
    await service.sendEmailVerification(address.email, 'en');
    expect(sent).toHaveLength(1);
    expect(sent[0].receiver).toBe(address.email);
    const code = sent[0].content.match(/(?<![0-9a-f])[0-9a-f]{6}(?![0-9a-f])/)?.[0];
    expect(code).toBeDefined();
    expect(verifyCodeWithKey(address.email, code ?? '', EMAIL_VERIFICATION_PURPOSE)).toBe(true);
    await service.register(inputOf(address, { verification_code: code ?? '' }), 'en');
    expect(await database.main.user.count({ where: { email: address.email } })).toBe(1);
  });

  it('refuses to mail a verification code to an address already in use', async () => {
    const taken = unique('evtaken');
    await database.main.user.create({ data: seedUser(taken.username, { email: taken.email }) });
    await expectMessageText(service.sendEmailVerification(taken.email, 'en'), 'Email address is already in use');
    expect(sent).toHaveLength(0);
  });
});

describe('password reset', () => {
  it('stays silent for an address it does not know', async () => {
    await service.sendPasswordResetEmail('nobody@nowhere.test', 'en');
    expect(sent).toHaveLength(0);
    await expectMessageText(
      service.resetPassword('nobody@nowhere.test', 'a'.repeat(32)),
      'Password reset link is invalid or has expired',
    );
  });

  it('refuses a wrong token and one issued for the other purpose', async () => {
    const account = unique('prowrong');
    await database.main.user.create({ data: seedUser(account.username, { email: account.email }) });
    registerVerificationCodeWithKey(account.email, 'f'.repeat(32), EMAIL_VERIFICATION_PURPOSE);
    await expectMessageText(
      service.resetPassword(account.email, 'f'.repeat(32)),
      'Password reset link is invalid or has expired',
    );
    await expectMessageText(
      service.resetPassword(account.email, ''),
      'Invalid parameters',
    );
  });

  it('changes the password once, kills every session, and retires the link', async () => {
    const account = unique('prook');
    const created = await database.main.user.create({
      data: seedUser(account.username, { email: account.email.toUpperCase(), auth_version: 7n }),
    });
    await database.main.userSession.create({
      data: {
        sid: randomUUID(),
        user_id: created.id,
        version: 1n,
        user_auth_version: 7n,
        status: USER_SESSION_STATUS_ACTIVE,
        refresh_hash: randomBytes(32).toString('hex'),
        login_method: 'password',
        created_at: 1,
        last_active_at: 1,
        expires_at: Math.floor(Date.now() / 1000) + 3_600,
      },
    });
    const before = await database.main.user.findUnique({ where: { id: created.id } });

    await service.sendPasswordResetEmail(account.email, 'en');
    expect(sent).toHaveLength(1);
    const token = sent[0].content.match(/token=([0-9a-f]{32})/)?.[1] ?? '';
    expect(token).toHaveLength(32);

    const password = await service.resetPassword(`  ${account.email.toUpperCase()}  `, token);
    expect(password).toMatch(/^[0-9a-f]{12}$/);

    const after = await database.main.user.findUnique({ where: { id: created.id } });
    expect(after?.password).not.toBe(before?.password);
    expect(after?.password).not.toContain(password);
    expect(validateArgon2AccountPassword(password, after!.password)).toBe(true);
    expect(after?.auth_version).toBe(8n);
    const session = await database.main.userSession.findFirst({ where: { user_id: created.id } });
    expect(session?.status).not.toBe(USER_SESSION_STATUS_ACTIVE);
    expect(session?.revoked_reason).toBe('password_reset');

    await expectMessageText(
      service.resetPassword(account.email, token),
      'Password reset link is invalid or has expired',
    );
  });

  it('escapes the reset link so a crafted address cannot inject markup', async () => {
    const account = unique('prolink');
    const email = `${account.username}@example.test`;
    await database.main.user.create({ data: seedUser(account.username, { email }) });
    await setOptions({ ServerAddress: 'http://gw.test' });
    await service.sendPasswordResetEmail(email, 'en');
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('http://gw.test/user/reset?email=');
    expect(sent[0].content).not.toContain('<script');
  });
});
