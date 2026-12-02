import { createHash } from 'node:crypto';

import type { Prisma } from '../../generated/sqlite';

import { USER_STATUS_ENABLED } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { logText } from '../common/log-text';
import type { DatabaseEngine } from '../db/dsn';
import type { AuthSessionIdentity } from './auth-flow';
import { lockForUpdate } from './sql-lock';
import { UserNotFoundError } from './user';
import { UserSessionInactiveError } from './session-errors';

export const ACCESS_TOKEN_PREFIX = 'nap_';
export const ACCESS_TOKEN_SESSION_PREFIX = 'pat:';
export const ACCESS_TOKEN_SESSION_VERSION = 1;
export const ACCESS_TOKEN_MAX_PER_USER = 20;
export const ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS = 30;
export const ACCESS_TOKEN_TOUCH_INTERVAL_SECONDS = 60;
export const ACCESS_TOKEN_CLEANUP_BATCH_SIZE = 500;

const LEGACY_ACCESS_TOKEN_RETIRE_AT_KEY = 'LegacyAccessTokenRetireAt';
const LEGACY_ACCESS_TOKEN_TRANSITION_DAYS = 30;

export class AccessTokenNotFoundError extends Error {
  constructor() {
    super('access token not found');
    this.name = 'AccessTokenNotFoundError';
  }
}

export class AccessTokenLimitError extends Error {
  constructor() {
    super('access token limit reached');
    this.name = 'AccessTokenLimitError';
  }
}

export class AccessTokenExpiredError extends Error {
  constructor() {
    super('access token has expired');
    this.name = 'AccessTokenExpiredError';
  }
}

export class LegacyAccessTokenRetiredError extends Error {
  constructor() {
    super('legacy access token has been retired');
    this.name = 'LegacyAccessTokenRetiredError';
  }
}

export interface UserAccessTokenRecord {
  id: number;
  userId: number;
  name: string;
  tokenHash: string;
  tokenHint: string;
  scopes: string;
  expiresAt: number;
  lastUsedAt: number;
  lastUsedIp: string;
  createdAt: number;
}

export interface LegacyAccessTokenStatus {
  exists: boolean;
  tokenHint: string;
  tokenRef: string;
  createdAt: number;
  lastUsedAt: number;
  lastUsedIp: string;
}

let legacyRetireAt = 0;

export function accessTokenFingerprint(token: string): string {
  const normalized = token.replace(/ +$/, '');
  return normalized === '' ? '' : createHash('sha256').update(normalized).digest('hex');
}

export function accessTokenHint(token: string): string {
  const normalized = token.replace(/ +$/, '');
  return normalized.length <= 4 ? '' : normalized.slice(-4);
}

export function accessTokenSessionId(id: number): string {
  return `${ACCESS_TOKEN_SESSION_PREFIX}${id}`;
}

export function parseAccessTokenSessionId(sid: string): number | null {
  if (!sid.startsWith(ACCESS_TOKEN_SESSION_PREFIX)) return null;
  const raw = sid.slice(ACCESS_TOKEN_SESSION_PREFIX.length);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && String(id) === raw ? id : null;
}

export function accessTokenScopes(token: Pick<UserAccessTokenRecord, 'scopes'>): string[] {
  if (token.scopes === '') return [];
  try {
    const value = unmarshal(token.scopes);
    if (!Array.isArray(value) || value.some((scope) => typeof scope !== 'string')) throw new TypeError('invalid scopes');
    return value as string[];
  } catch (error) {
    sysError(logText('invalid access token scopes: %s', error instanceof Error ? error.message : String(error)));
    return [];
  }
}

export function encodeAccessTokenScopes(scopes: string[]): string {
  return marshal(scopes);
}

export function accessTokenExpired(token: Pick<UserAccessTokenRecord, 'expiresAt'>, now: number): boolean {
  return token.expiresAt > 0 && token.expiresAt <= now;
}

function mapAccessToken(row: {
  id: number;
  user_id: number;
  name: string;
  token_hash: string;
  token_hint: string;
  scopes: string;
  expires_at: bigint;
  last_used_at: bigint;
  last_used_ip: string;
  created_at: bigint;
}): UserAccessTokenRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    tokenHash: row.token_hash,
    tokenHint: row.token_hint,
    scopes: row.scopes,
    expiresAt: Number(row.expires_at),
    lastUsedAt: Number(row.last_used_at),
    lastUsedIp: row.last_used_ip,
    createdAt: Number(row.created_at),
  };
}

export async function findUserAccessTokenByHash(
  executor: Prisma.TransactionClient,
  hash: string,
): Promise<UserAccessTokenRecord | null> {
  if (hash === '') return null;
  const row = await executor.userAccessToken.findUnique({ where: { token_hash: hash } });
  return row === null ? null : mapAccessToken(row);
}

export async function getUserAccessToken(
  executor: Prisma.TransactionClient,
  userId: number,
  id: number,
): Promise<UserAccessTokenRecord> {
  const row = await executor.userAccessToken.findFirst({ where: { id, user_id: userId } });
  if (row === null) throw new AccessTokenNotFoundError();
  return mapAccessToken(row);
}

export async function listUserAccessTokens(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<UserAccessTokenRecord[]> {
  const rows = await executor.userAccessToken.findMany({
    where: { user_id: userId },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
  });
  return rows.map(mapAccessToken);
}

export async function createUserAccessToken(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
  token: Omit<UserAccessTokenRecord, 'id' | 'userId'>,
  now: number,
): Promise<UserAccessTokenRecord> {
  if (userId <= 0 || token.tokenHash === '') throw new AccessTokenNotFoundError();
  if ((await lockForUpdate(executor, engine, 'users', 'id = ?', [userId])) === 0) throw new UserNotFoundError();
  const count = await executor.userAccessToken.count({ where: { user_id: userId } });
  if (count >= ACCESS_TOKEN_MAX_PER_USER) throw new AccessTokenLimitError();
  const row = await executor.userAccessToken.create({
    data: {
      user_id: userId,
      name: token.name,
      token_hash: token.tokenHash,
      token_hint: token.tokenHint,
      scopes: token.scopes,
      expires_at: BigInt(token.expiresAt),
      last_used_at: BigInt(token.lastUsedAt),
      last_used_ip: token.lastUsedIp,
      created_at: BigInt(token.createdAt === 0 ? now : token.createdAt),
    },
  });
  return mapAccessToken(row);
}

export async function updateUserAccessToken(
  executor: Prisma.TransactionClient,
  userId: number,
  id: number,
  name: string,
  scopes: string[] | null,
): Promise<UserAccessTokenRecord> {
  const result = await executor.userAccessToken.updateMany({
    where: { id, user_id: userId },
    data: { name, ...(scopes === null ? {} : { scopes: encodeAccessTokenScopes(scopes) }) },
  });
  if (result.count === 0) throw new AccessTokenNotFoundError();
  return getUserAccessToken(executor, userId, id);
}

export async function deleteUserAccessToken(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
  id: number,
): Promise<UserAccessTokenRecord> {
  if ((await lockForUpdate(executor, engine, 'user_access_tokens', 'id = ? AND user_id = ?', [id, userId])) === 0) {
    throw new AccessTokenNotFoundError();
  }
  const token = await getUserAccessToken(executor, userId, id);
  await executor.userAccessToken.delete({ where: { id } });
  return token;
}

export async function deleteUserAccessTokensWithTx(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<number> {
  const result = await executor.userAccessToken.deleteMany({ where: { user_id: userId } });
  return result.count;
}

export async function touchUserAccessToken(
  executor: Prisma.TransactionClient,
  id: number,
  ip: string,
  now: number,
): Promise<void> {
  await executor.userAccessToken.updateMany({
    where: { id, last_used_at: { lt: BigInt(now - ACCESS_TOKEN_TOUCH_INTERVAL_SECONDS) } },
    data: { last_used_at: BigInt(now), last_used_ip: ip.slice(0, 64) },
  });
}

export async function deleteExpiredUserAccessTokens(
  executor: Prisma.TransactionClient,
  before: number,
): Promise<void> {
  for (;;) {
    const rows = await executor.userAccessToken.findMany({
      where: { expires_at: { gt: 0n, lt: BigInt(before) } },
      orderBy: { id: 'asc' },
      take: ACCESS_TOKEN_CLEANUP_BATCH_SIZE,
      select: { id: true },
    });
    if (rows.length === 0) return;
    await executor.userAccessToken.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
    if (rows.length < ACCESS_TOKEN_CLEANUP_BATCH_SIZE) return;
  }
}

export async function ensureLegacyAccessTokenRetireAt(
  executor: Prisma.TransactionClient,
  now: number,
): Promise<void> {
  // `model/user_access_token.go:307` creates the row with
  // `clause.OnConflict{DoNothing: true}`, which on every start after the first
  // means "keep the stored deadline". A unique violation is the dialect-neutral
  // form of that outcome, so a duplicate insert is swallowed and the read below
  // returns whichever value won.
  try {
    await executor.option.create({
      data: { key: LEGACY_ACCESS_TOKEN_RETIRE_AT_KEY, value: String(now + LEGACY_ACCESS_TOKEN_TRANSITION_DAYS * 86400) },
    });
  } catch (error) {
    if (
      typeof error !== 'object' ||
      error === null ||
      !('code' in error) ||
      error.code !== 'P2002'
    ) {
      throw error;
    }
  }
  const option = await executor.option.findUnique({ where: { key: LEGACY_ACCESS_TOKEN_RETIRE_AT_KEY } });
  if (option === null) throw new Error('LegacyAccessTokenRetireAt option is missing');
  const deadline = Number(option.value.trim());
  if (!Number.isSafeInteger(deadline) || deadline <= 0) throw new Error('invalid LegacyAccessTokenRetireAt option value');
  legacyRetireAt = deadline;
}

export function legacyAccessTokenRetireAt(): number {
  return legacyRetireAt;
}

export function legacyAccessTokensRetired(now: number): boolean {
  return legacyRetireAt <= 0 || now >= legacyRetireAt;
}

export async function validateLegacyAccessToken(
  executor: Prisma.TransactionClient,
  token: string,
  now: number,
): Promise<number | null> {
  if (token === '') return null;
  if (legacyAccessTokensRetired(now)) throw new LegacyAccessTokenRetiredError();
  const normalized = token.replace(/^Bearer /, '');
  const user = await executor.user.findFirst({
    where: { access_token: normalized, deleted_at: null },
    select: { id: true },
  });
  return user?.id ?? null;
}

export async function getLegacyAccessTokenStatus(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<LegacyAccessTokenStatus> {
  const user = await executor.user.findFirst({
    where: { id: userId, deleted_at: null },
    select: { access_token: true, access_token_created_at: true },
  });
  if (user === null) throw new UserNotFoundError();
  const token = (user.access_token ?? '').replace(/ +$/, '');
  if (token === '') return { exists: false, tokenHint: '', tokenRef: '', createdAt: 0, lastUsedAt: 0, lastUsedIp: '' };
  return {
    exists: true,
    tokenHint: accessTokenHint(token),
    tokenRef: accessTokenFingerprint(token),
    createdAt: Number(user.access_token_created_at ?? 0n),
    lastUsedAt: 0,
    lastUsedIp: '',
  };
}

export async function revokeLegacyAccessToken(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
): Promise<string> {
  if ((await lockForUpdate(executor, engine, 'users', 'id = ?', [userId])) === 0) throw new UserNotFoundError();
  const user = await executor.user.findUnique({
    where: { id: userId },
    select: { access_token: true },
  });
  const ref = accessTokenFingerprint(user?.access_token ?? '');
  if (ref !== '') {
    await executor.user.update({
      where: { id: userId },
      data: { access_token: null, access_token_created_at: null },
    });
  }
  return ref;
}

async function checkAccessTokenIdentity(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  tokenId: number,
  identity: AuthSessionIdentity,
  lock: boolean,
): Promise<void> {
  if (identity.userId <= 0 || identity.userAuthVersion <= 0 || identity.sessionVersion !== ACCESS_TOKEN_SESSION_VERSION) {
    throw new UserSessionInactiveError();
  }
  if (lock && (await lockForUpdate(executor, engine, 'users', 'id = ?', [identity.userId])) === 0) {
    throw new UserSessionInactiveError();
  }
  const user = await executor.user.findFirst({
    where: { id: identity.userId, deleted_at: null },
    select: { status: true, auth_version: true },
  });
  if (user === null || user.status !== USER_STATUS_ENABLED || Number(user.auth_version) !== identity.userAuthVersion) {
    throw new UserSessionInactiveError();
  }
  if (lock && (await lockForUpdate(executor, engine, 'user_access_tokens', 'id = ? AND user_id = ?', [tokenId, identity.userId])) === 0) {
    throw new UserSessionInactiveError();
  }
  const token = await executor.userAccessToken.findFirst({ where: { id: tokenId, user_id: identity.userId } });
  if (token === null || accessTokenExpired(mapAccessToken(token), Math.floor(Date.now() / 1000))) {
    throw new UserSessionInactiveError();
  }
}

export async function validateAccessTokenIdentity(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
): Promise<void> {
  const tokenId = parseAccessTokenSessionId(identity.sessionId);
  if (tokenId === null) throw new UserSessionInactiveError();
  await checkAccessTokenIdentity(executor, engine, tokenId, identity, false);
}

export async function validateAccessTokenIdentityWithTx(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
): Promise<void> {
  const tokenId = parseAccessTokenSessionId(identity.sessionId);
  if (tokenId === null) throw new UserSessionInactiveError();
  await checkAccessTokenIdentity(executor, engine, tokenId, identity, true);
}
