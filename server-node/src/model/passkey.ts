import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

import type { Prisma, PasskeyCredential } from '../../generated/sqlite';
import { parse as parsePublicSuffix } from 'tldts';

import { SYSTEM_NAME } from '../common/system-info';
import type { DatabaseEngine } from '../db/dsn';
import type { AuthSessionIdentity } from './auth-flow';
import { lockForUpdate, quoteIdentifier } from './sql-lock';
import { incrementUserAuthVersionWithTx } from './user';
import { publishUserCache } from './auth-cache-port';
import { UserSessionInactiveError, validateAuthSessionWithTx } from './user-session';

export const PASSKEY_DOMAIN_OPTION_KEYS = [
  'ServerAddress',
  'passkey.legacy_rp_ids',
  'passkey.origins',
  'passkey.rp_id',
] as const;

const PASSKEY_OPTION_KEYS = [
  ...PASSKEY_DOMAIN_OPTION_KEYS,
  'passkey.enabled',
  'passkey.rp_display_name',
  'passkey.allow_insecure_origin',
  'passkey.user_verification',
  'passkey.attachment_preference',
] as const;

export class PasskeyDisabledError extends Error {
  constructor() {
    super('Passkey authentication is disabled.');
    this.name = 'PasskeyDisabledError';
  }
}

export class PasskeyRPIDInvalidError extends Error {
  constructor() {
    super('Invalid Passkey domain. Enter a domain without a scheme, port, path or wildcard.');
    this.name = 'PasskeyRPIDInvalidError';
  }
}

export class PasskeyRPIDUnavailableError extends Error {
  constructor() {
    super('This Passkey domain is not available on this website. Use its original website or another verification method.');
    this.name = 'PasskeyRPIDUnavailableError';
  }
}

export class PasskeyNotFoundError extends Error {
  constructor() {
    super('passkey credential not found');
    this.name = 'PasskeyNotFoundError';
  }
}

export interface PasskeySettings {
  enabled: boolean;
  rpDisplayName: string;
  rpId: string;
  legacyRPIDs: string;
  origins: string;
  allowInsecureOrigin: boolean;
  userVerification: string;
  attachmentPreference: string;
  serverAddress: string;
}

function defaultPasskeySettings(): PasskeySettings {
  return {
    enabled: false,
    rpDisplayName: SYSTEM_NAME,
    rpId: '',
    legacyRPIDs: '',
    origins: '',
    allowInsecureOrigin: false,
    userVerification: 'preferred',
    attachmentPreference: '',
    serverAddress: '',
  };
}

export async function getPasskeySettings(executor: Prisma.TransactionClient): Promise<PasskeySettings> {
  const rows = await executor.option.findMany({
    where: { key: { in: [...PASSKEY_OPTION_KEYS] } },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const settings = defaultPasskeySettings();
  settings.enabled = values.get('passkey.enabled') === 'true';
  settings.rpDisplayName = values.get('passkey.rp_display_name') ?? SYSTEM_NAME;
  settings.rpId = values.get('passkey.rp_id') ?? '';
  settings.legacyRPIDs = values.get('passkey.legacy_rp_ids') ?? '';
  settings.origins = values.get('passkey.origins') ?? '';
  settings.allowInsecureOrigin = values.get('passkey.allow_insecure_origin') === 'true';
  settings.userVerification = values.get('passkey.user_verification') ?? 'preferred';
  settings.attachmentPreference = values.get('passkey.attachment_preference') ?? '';
  settings.serverAddress = values.get('ServerAddress') ?? '';
  return withPasskeyDefaults(settings);
}

export function withPasskeyDefaults(settings: PasskeySettings): PasskeySettings {
  const next = { ...settings };
  if (next.rpId === '' && next.serverAddress !== '') {
    const address = next.serverAddress.trim();
    try {
      next.rpId = new URL(address).host || address;
    } catch {
      next.rpId = address;
    }
  }
  if (next.origins === '' || next.origins === '[]') next.origins = next.serverAddress;
  return next;
}

export function hostWithoutPort(host: string): string {
  const value = host.trim();
  if (value === '') return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end >= 0 ? value.slice(1, end) : value;
  }
  const firstColon = value.indexOf(':');
  return firstColon >= 0 && firstColon === value.lastIndexOf(':') ? value.slice(0, firstColon) : value;
}

export function effectivePasskeyRPID(settings: PasskeySettings): string {
  let rpId = settings.rpId.trim();
  if (rpId === '') {
    for (const origin of settings.origins.split(',')) {
      try {
        const host = new URL(origin.trim()).host;
        if (host !== '') {
          rpId = host;
          break;
        }
      } catch {
        // The next configured origin may still identify the implicit RP.
      }
    }
  }
  return hostWithoutPort(rpId);
}

export function normalizePasskeyRPID(value: string, configuredOrigins: string[]): string {
  const ascii = domainToASCII(value.trim()).toLowerCase();
  if (
    ascii === '' ||
    ascii.length > 253 ||
    /[:/*@?#\\]/.test(ascii) ||
    isIP(ascii) !== 0
  ) {
    throw new PasskeyRPIDInvalidError();
  }
  for (const label of ascii.split('.')) {
    if (
      label === '' ||
      label.length > 63 ||
      label.startsWith('-') ||
      label.endsWith('-') ||
      !/^[a-z0-9-]+$/.test(label)
    ) {
      throw new PasskeyRPIDInvalidError();
    }
  }
  if (ascii === 'localhost') return ascii;

  const suffix = parsePublicSuffix(ascii, { allowPrivateDomains: true });
  if (suffix.domain !== null && (suffix.isIcann || suffix.isPrivate)) return ascii;
  if (ascii.includes('.')) throw new PasskeyRPIDInvalidError();
  for (const origins of configuredOrigins) {
    for (const origin of origins.split(',')) {
      try {
        const parsed = new URL(origin.trim());
        if (
          parsed.protocol === 'https:' &&
          parsed.username === '' &&
          parsed.password === '' &&
          (parsed.pathname === '' || parsed.pathname === '/') &&
          parsed.search === '' &&
          parsed.hash === '' &&
          parsed.hostname.toLowerCase() === ascii
        ) {
          return ascii;
        }
      } catch {
        // An invalid origin cannot authorize an internal single-label host.
      }
    }
  }
  throw new PasskeyRPIDInvalidError();
}

export function parsePasskeyRPIDs(value: string, configuredOrigins: string[]): string[] {
  const ids: string[] = [];
  for (const entry of value.split(/[,\r\n]/)) {
    const id = entry.trim();
    if (id === '') continue;
    normalizePasskeyRPID(id, configuredOrigins);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function relyingPartyIDs(settings: PasskeySettings): string[] {
  const ids: string[] = [];
  const primary = effectivePasskeyRPID(settings);
  if (primary !== '') ids.push(primary);
  try {
    for (const id of parsePasskeyRPIDs(settings.legacyRPIDs, [settings.origins])) {
      if (!ids.includes(id)) ids.push(id);
    }
  } catch {
    // The original implementation ignores the complete legacy list when any configured entry is invalid.
  }
  return ids;
}

export function originsForRPID(origins: readonly string[], rpId: string): string[] {
  const allowed: string[] = [];
  const domain = rpId.toLowerCase();
  for (const origin of origins) {
    try {
      const parsed = new URL(origin);
      if (
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        continue;
      }
      const host = parsed.hostname.toLowerCase();
      if (!domain.includes('.') && domain !== 'localhost') {
        if (host === domain && parsed.protocol === 'https:') allowed.push(origin);
      } else if (host === domain || host.endsWith(`.${domain}`)) {
        allowed.push(origin);
      }
    } catch {
      // Unparseable trust entries never broaden the allowed origin set.
    }
  }
  return allowed;
}

export function canonicalPasskeyOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isOriginAllowed(origin: string, allowedOrigins: readonly string[]): boolean {
  const canonical = canonicalPasskeyOrigin(origin);
  return canonical !== null && allowedOrigins.some(
    (candidate) => canonicalPasskeyOrigin(candidate) === canonical,
  );
}

export async function getPasskeyByCredentialID(
  executor: Prisma.TransactionClient,
  credentialID: Uint8Array,
): Promise<PasskeyCredential> {
  if (credentialID.byteLength === 0) throw new PasskeyNotFoundError();
  const encoded = Buffer.from(credentialID).toString('base64');
  const row = await executor.passkeyCredential.findFirst({
    where: { credential_id: encoded, deleted_at: null },
  });
  // MySQL can fold base64 letter case; binding is by the exact decoded bytes.
  if (row === null || row.credential_id !== encoded) throw new PasskeyNotFoundError();
  return row;
}

export async function getPasskeyByUserId(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<PasskeyCredential> {
  if (userId <= 0) throw new PasskeyNotFoundError();
  const row = await executor.passkeyCredential.findFirst({
    where: { user_id: userId, deleted_at: null },
  });
  if (row === null) throw new PasskeyNotFoundError();
  return row;
}

export interface PasskeyAssertionState {
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
}

export async function lockPasskeyDomainSettings(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
): Promise<PasskeySettings> {
  for (const key of PASSKEY_DOMAIN_OPTION_KEYS) {
    await tx.option.upsert({
      where: { key },
      create: { key, value: '' },
      update: {},
    });
  }
  for (const key of PASSKEY_DOMAIN_OPTION_KEYS) {
    await lockForUpdate(tx, engine, 'options', `${quoteIdentifier(engine, 'key')} = ?`, [key]);
  }
  return getPasskeySettings(tx);
}

export async function updatePasskeyAssertionState(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  userId: number,
  credentialID: Uint8Array,
  rpId: string,
  state: PasskeyAssertionState,
  lastUsedAt: Date,
): Promise<void> {
  if (userId <= 0 || credentialID.byteLength === 0 || rpId === '' || !Number.isFinite(lastUsedAt.getTime())) {
    throw new Error('failed to save the Passkey, please try again');
  }
  const encoded = Buffer.from(credentialID).toString('base64');
  await runner.$transaction(async (tx) => {
    await validatePasskeyRPIDWithTx(tx, engine, rpId);
    const where = { user_id: userId, credential_id: encoded, deleted_at: null };
    if ((await lockForUpdate(tx, engine, 'passkey_credentials', 'user_id = ? AND credential_id = ? AND deleted_at IS NULL', [userId, encoded])) === 0) {
      throw new PasskeyNotFoundError();
    }
    const stored = await tx.passkeyCredential.findFirst({ where });
    if (stored === null || stored.credential_id !== encoded) throw new PasskeyNotFoundError();
    if (stored.rp_id !== null && stored.rp_id !== '' && stored.rp_id !== rpId) {
      throw new PasskeyRPIDUnavailableError();
    }
    const storedCount = Number(stored.sign_count);
    if (!Number.isSafeInteger(storedCount) || storedCount < 0 || storedCount > 0xffffffff) {
      throw new Error('invalid stored Passkey signature counter');
    }
    const cloned = state.signCount <= storedCount && (state.signCount !== 0 || storedCount !== 0);
    const updated = await tx.passkeyCredential.updateMany({
      where: {
        ...where,
        OR: [{ rp_id: null }, { rp_id: '' }, { rp_id: rpId }],
      },
      data: {
        rp_id: rpId,
        sign_count: BigInt(cloned ? storedCount : state.signCount),
        clone_warning: stored.clone_warning || cloned,
        user_present: state.userPresent,
        user_verified: state.userVerified,
        backup_eligible: state.backupEligible,
        backup_state: state.backupState,
        last_used_at: lastUsedAt,
      },
    });
    if (updated.count !== 1) throw new PasskeyNotFoundError();
  });
}

export interface PasskeyCredentialInput {
  user_id: number;
  rp_id: string;
  credential_id: string;
  public_key: string;
  attestation_type: string;
  aaguid: string;
  sign_count: bigint;
  clone_warning: boolean;
  user_present: boolean;
  user_verified: boolean;
  backup_eligible: boolean;
  backup_state: boolean;
  transports: string;
  attachment: string;
}

export async function registerPasskeyForSession(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  credential: PasskeyCredentialInput,
): Promise<void> {
  if (identity.userId <= 0 || credential.user_id <= 0) {
    throw new Error('failed to save the Passkey, please try again');
  }
  if (identity.userId !== credential.user_id) throw new UserSessionInactiveError();
  await runner.$transaction(async (tx) => {
    await validatePasskeyRPIDWithTx(tx, engine, credential.rp_id);
    await validateAuthSessionWithTx(tx, engine, identity);
    await incrementUserAuthVersionWithTx(tx, engine, credential.user_id);
    await tx.passkeyCredential.deleteMany({ where: { user_id: credential.user_id } });
    const now = new Date();
    await tx.passkeyCredential.create({
      data: { ...credential, created_at: now, updated_at: now },
    });
  });
  await publishUserCache(runner, credential.user_id);
}

export async function deletePasskeyForSession(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
): Promise<void> {
  await deletePasskeyWithAuthVersion(runner, engine, identity.userId, identity);
}

export async function deletePasskeyByUserIDWithAuthVersion(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  userId: number,
): Promise<void> {
  await deletePasskeyWithAuthVersion(runner, engine, userId);
}

async function deletePasskeyWithAuthVersion(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  userId: number,
  identity?: AuthSessionIdentity,
): Promise<void> {
  if (userId <= 0) throw new Error('failed to delete the Passkey, please try again');
  await runner.$transaction(async (tx) => {
    if (identity !== undefined) await validateAuthSessionWithTx(tx, engine, identity);
    if ((await lockForUpdate(tx, engine, 'passkey_credentials', 'user_id = ? AND deleted_at IS NULL', [userId])) === 0) {
      throw new PasskeyNotFoundError();
    }
    const stored = await tx.passkeyCredential.findFirst({ where: { user_id: userId, deleted_at: null } });
    if (stored === null) throw new PasskeyNotFoundError();
    await incrementUserAuthVersionWithTx(tx, engine, userId);
    const deleted = await tx.passkeyCredential.deleteMany({ where: { id: stored.id } });
    if (deleted.count !== 1) throw new PasskeyNotFoundError();
  });
  await publishUserCache(runner, userId);
}

async function validatePasskeyRPIDWithTx(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
  rpId: string,
): Promise<void> {
  if (rpId === '') throw new PasskeyRPIDUnavailableError();
  const settings = await lockPasskeyDomainSettings(tx, engine);
  if (
    settings.rpId !== '' ||
    settings.legacyRPIDs !== '' ||
    settings.origins !== '' ||
    settings.serverAddress !== ''
  ) {
    if (!relyingPartyIDs(settings).includes(rpId)) throw new PasskeyRPIDUnavailableError();
  }
}
