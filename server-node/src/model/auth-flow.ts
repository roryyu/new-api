/**
 * Port of `model/auth_flow.go`: the one-time, short-lived state an
 * authentication ceremony leaves behind in the database.
 *
 * Three properties carry over because they are what the ceremonies depend on:
 *
 * - Only an HMAC of the token is stored (`authFlowTokenHash`), so a database
 *   dump cannot be replayed as a login step, and the unique index on
 *   `token_hash` is what makes consumption atomic on every engine.
 * - A flow is matched by every identity field the caller supplies. Optional
 *   fields are enforced when non-empty, which is why a state token issued for
 *   one purpose cannot be spent on another user or session.
 * - Consumption claims with a write before it reads, because SQLite cannot
 *   reliably upgrade two concurrent deferred read transactions; the same rule
 *   that makes `model/auth_flow.go:250` do the update first.
 *
 * The Prisma client is passed in rather than reached for, so a caller that is
 * already inside a transaction hands its `TransactionClient` to the
 * `…WithAction` form and the ceremony commits as one unit. The root
 * `PrismaClient` is assignable to that parameter, and `$transaction` exists on
 * both, so the wrappers that open the transaction take the runner interface.
 */

import { randomBytes } from 'node:crypto';

import type { Prisma } from '../../generated/sqlite';

import { generateHMACWithKey } from '../common/crypto';
import { sessionSecret } from '../common/session-secret';

/** `model/auth_flow.go:17-36`. */
export const AUTH_FLOW_PURPOSE_OAUTH = 'oauth';
export const AUTH_FLOW_PURPOSE_2FA_LOGIN = '2fa_login';
export const AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION = 'login_verification';
export const AUTH_FLOW_PURPOSE_LOGIN_PASSKEY = 'login_passkey';
export const AUTH_FLOW_PURPOSE_PASSKEY_LOGIN = 'passkey_login';
export const AUTH_FLOW_PURPOSE_PASSKEY_REGISTER = 'passkey_register';
export const AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP = 'passkey_step_up';
export const AUTH_FLOW_PURPOSE_TELEGRAM_BIND = 'telegram_bind';
export const AUTH_FLOW_PURPOSE_TELEGRAM_ASSERTION = 'telegram_assertion';
export const AUTH_FLOW_PURPOSE_2FA_SETUP = '2fa_setup';
export const AUTH_FLOW_PURPOSE_SECURITY_PROOF = 'security_proof';
export const AUTH_FLOW_PURPOSE_EMAIL_BINDING = 'email_binding';
export const AUTH_FLOW_PURPOSE_PLUGIN_LOGIN = 'plugin_login';

export const AUTH_FLOW_INTENT_LOGIN = 'login';
export const AUTH_FLOW_INTENT_BIND = 'bind';
export const AUTH_FLOW_INTENT_VERIFY = 'verify';

/** `model/auth_flow.go:34-35` — token length and how long a spent row survives. */
export const AUTH_FLOW_TOKEN_BYTES = 32;
export const AUTH_FLOW_DEFAULT_CLEANUP_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * `model/auth_flow.go:39-42`. The messages are the ones the gateway answers to
 * an operator's log and, through `middleware/secure_verification.go`, to the
 * web console, so they stay verbatim.
 */
export class AuthFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthFlowError';
  }
}

export class AuthFlowInvalidError extends AuthFlowError {
  constructor() {
    super('auth flow is invalid');
    this.name = 'AuthFlowInvalidError';
  }
}

export class AuthFlowExpiredError extends AuthFlowError {
  constructor() {
    super('auth flow has expired');
    this.name = 'AuthFlowExpiredError';
  }
}

export class AuthFlowConsumedError extends AuthFlowError {
  constructor() {
    super('auth flow has already been consumed');
    this.name = 'AuthFlowConsumedError';
  }
}

/**
 * `model.AuthFlow`. `tokenHash` and `payload` are `json:"-"` in Go and stay
 * out of anything the port serialises to a client.
 */
export interface AuthFlowRecord {
  id: number;
  tokenHash: string;
  purpose: string;
  provider: string | null;
  intent: string | null;
  userId: number;
  sessionId: string | null;
  payload: string | null;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
}

/** `model.AuthFlowCreate`. */
export interface AuthFlowCreateInput {
  purpose: string;
  provider?: string;
  intent?: string;
  userId?: number;
  sessionId?: string;
  payload?: string;
  expiresAt: Date;
}

/** `model.AuthFlowMatch`. */
export interface AuthFlowMatch {
  purpose: string;
  provider?: string;
  intent?: string;
  userId?: number;
  sessionId?: string;
}

/**
 * `model.AuthSessionIdentity` — the server-validated identity a ceremony is
 * bound to. The versions are int64 in Go and arrive from Prisma as `bigint`, so
 * they are normalised to `number` here: every consumer compares or echoes them,
 * and a JWT claim is a JSON number either way.
 */
export interface AuthSessionIdentity {
  userId: number;
  sessionId: string;
  userAuthVersion: number;
  sessionVersion: number;
}

/** `model.AuthFlowAuthorization` — state carried on after a proof is spent. */
export interface AuthFlowAuthorization extends AuthSessionIdentity {
  proofId: number;
  scope: string;
  contextHash: string;
  method: string;
}

/**
 * A Prisma root client or a transaction client. Both expose the model
 * delegates; `$transaction` is present on both, which is why the wrappers that
 * need to open a transaction declare the wider runner type.
 */
export type AuthFlowExecutor = Prisma.TransactionClient;
export type AuthFlowRunner = Prisma.TransactionClient & {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
};

/** `model/auth_flow.go:144` `authFlowTokenHash`. */
export function authFlowTokenHash(token: string): string {
  return generateHMACWithKey(
    Buffer.from(`auth-flow-v1:${sessionSecret.value}`, 'utf8'),
    token,
  );
}

/**
 * `model/auth_flow.go:127` `applyAuthFlowMatch`, as a Prisma `where`. Optional
 * fields filter only when non-empty, exactly as the Go helper guards each one,
 * so an omitted field never turns into `column = ''` and silently excludes the
 * row the caller means to spend.
 */
function authFlowWhere(token: string, match: AuthFlowMatch): Prisma.AuthFlowWhereInput {
  const where: Prisma.AuthFlowWhereInput = {
    token_hash: authFlowTokenHash(token),
    purpose: match.purpose,
  };
  if (match.provider) where.provider = match.provider;
  if (match.intent) where.intent = match.intent;
  if (match.userId) where.user_id = match.userId;
  if (match.sessionId) where.session_id = match.sessionId;
  return where;
}

/** `model/auth_flow.go:74` — the empty-string columns Go writes for absent metadata. */
function textColumn(value: string | undefined): string {
  return value ?? '';
}

/**
 * `model/auth_flow.go:217` `GetAuthFlow`, the non-consuming read a ceremony uses
 * to show its next step.
 */
export async function getAuthFlow(
  executor: AuthFlowExecutor,
  token: string,
  match: AuthFlowMatch,
): Promise<AuthFlowRecord> {
  if (token === '' || match.purpose === '') throw new AuthFlowInvalidError();
  const row = await executor.authFlow.findFirst({ where: authFlowWhere(token, match) });
  if (!row) throw new AuthFlowInvalidError();
  const flow = mapAuthFlow(row);
  if (flow.consumedAt) throw new AuthFlowConsumedError();
  if (flow.expiresAt.getTime() <= Date.now()) throw new AuthFlowExpiredError();
  return flow;
}

/**
 * `model/auth_flow.go:152` `createAuthFlowWithTx`. Returns the opaque token to
 * the caller alongside the stored row; the token itself never reaches the
 * database, only its HMAC.
 */
export async function createAuthFlow(
  executor: AuthFlowExecutor,
  input: AuthFlowCreateInput,
): Promise<{ token: string; flow: AuthFlowRecord }> {
  const now = Date.now();
  if (
    input.purpose.trim() === '' ||
    !isValidDate(input.expiresAt) ||
    input.expiresAt.getTime() <= now
  ) {
    throw new AuthFlowInvalidError();
  }
  const token = randomBytes(AUTH_FLOW_TOKEN_BYTES).toString('base64url');
  const created = await executor.authFlow.create({
    data: {
      token_hash: authFlowTokenHash(token),
      purpose: input.purpose,
      provider: textColumn(input.provider),
      intent: textColumn(input.intent),
      user_id: input.userId ?? 0,
      session_id: textColumn(input.sessionId),
      payload: textColumn(input.payload),
      created_at: new Date(now),
      expires_at: input.expiresAt,
    },
  });
  return { token, flow: mapAuthFlow(created) };
}

/**
 * `model/auth_flow.go:189` `ClaimExternalAuthAssertionWithTx`: records a signed
 * provider assertion as spent, so the same assertion cannot authenticate twice.
 * The unique index makes the rejection atomic; a conflict is the answer, not an
 * error to report.
 */
export async function claimExternalAuthAssertionWithTx(
  executor: AuthFlowExecutor,
  purpose: string,
  assertion: string,
  expiresAt: Date,
): Promise<void> {
  const trimmedPurpose = purpose.trim();
  const trimmedAssertion = assertion.trim();
  const now = Date.now();
  if (
    trimmedPurpose === '' ||
    trimmedAssertion === '' ||
    !isValidDate(expiresAt) ||
    expiresAt.getTime() <= now
  ) {
    throw new AuthFlowInvalidError();
  }
  try {
    await executor.authFlow.create({
      data: {
        token_hash: authFlowTokenHash(`external:${trimmedPurpose}:${trimmedAssertion}`),
        purpose: trimmedPurpose,
        provider: '',
        intent: '',
        user_id: 0,
        session_id: '',
        payload: '',
        created_at: new Date(now),
        expires_at: expiresAt,
        consumed_at: new Date(now),
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthFlowConsumedError();
    throw error;
  }
}

/** `model/auth_flow.go:180` `ClaimExternalAuthAssertion`, on its own transaction. */
export async function claimExternalAuthAssertion(
  runner: AuthFlowRunner,
  purpose: string,
  assertion: string,
  expiresAt: Date,
): Promise<void> {
  await runner.$transaction(async (tx) =>
    claimExternalAuthAssertionWithTx(tx, purpose, assertion, expiresAt),
  );
}

/** `model/auth_flow.go:245` `ConsumeAuthFlowWithAction`, without the action. */
export async function consumeAuthFlow(
  executor: AuthFlowExecutor,
  token: string,
  match: AuthFlowMatch,
): Promise<AuthFlowRecord> {
  return consumeAuthFlowWithAction(executor, token, match);
}

/**
 * `model/auth_flow.go:245` `ConsumeAuthFlowWithAction`. Runs on the executor it
 * is handed, so `ConsumeAuthFlow` gets a transaction from
 * `consumeAuthFlowOnRunner` and a ceremony inside its own transaction passes
 * that transaction straight in.
 */
export async function consumeAuthFlowWithAction(
  executor: AuthFlowExecutor,
  token: string,
  match: AuthFlowMatch,
  action?: (tx: AuthFlowExecutor, flow: AuthFlowRecord) => Promise<void>,
): Promise<AuthFlowRecord> {
  if (token === '' || match.purpose === '') throw new AuthFlowInvalidError();
  const now = new Date();
  const claim = await executor.authFlow.updateMany({
    where: { ...authFlowWhere(token, match), consumed_at: null, expires_at: { gt: now } },
    data: { consumed_at: now },
  });
  const row = await executor.authFlow.findFirst({ where: authFlowWhere(token, match) });
  if (!row) throw new AuthFlowInvalidError();
  const consumed = mapAuthFlow(row);
  if (claim.count !== 1 && consumed.consumedAt) throw new AuthFlowConsumedError();
  if (consumed.expiresAt.getTime() <= Date.now()) throw new AuthFlowExpiredError();
  if (claim.count !== 1) throw new AuthFlowInvalidError();
  if (action) await action(executor, consumed);
  return consumed;
}

/** `model/auth_flow.go:239` `ConsumeAuthFlow` as Go wires it: on a new transaction. */
export async function consumeAuthFlowOnRunner(
  runner: AuthFlowRunner,
  token: string,
  match: AuthFlowMatch,
): Promise<AuthFlowRecord> {
  return runner.$transaction(async (tx) => consumeAuthFlow(tx, token, match));
}

/**
 * `model/auth_flow.go:293` `UpdateAuthFlowPayload`: a compare-and-set on the
 * payload of an unconsumed, unexpired flow, so of two concurrent submits of one
 * step exactly one proceeds. Reports whether this call made the change.
 */
export async function updateAuthFlowPayload(
  executor: AuthFlowExecutor,
  token: string,
  match: AuthFlowMatch,
  expected: string,
  payload: string,
): Promise<boolean> {
  if (token === '' || match.purpose === '') throw new AuthFlowInvalidError();
  const result = await executor.authFlow.updateMany({
    where: {
      ...authFlowWhere(token, match),
      consumed_at: null,
      expires_at: { gt: new Date() },
      payload: expected,
    },
    data: { payload },
  });
  return result.count === 1;
}

/** `model/auth_flow.go:306` `DeleteExpiredAuthFlows`. */
export async function deleteExpiredAuthFlows(
  executor: AuthFlowExecutor,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - AUTH_FLOW_DEFAULT_CLEANUP_RETENTION_MS);
  const result = await executor.authFlow.deleteMany({
    where: {
      OR: [
        { expires_at: { lt: cutoff } },
        { consumed_at: { not: null, lt: cutoff } },
      ],
    },
  });
  return result.count;
}

function mapAuthFlow(row: {
  id: number | bigint;
  token_hash: string;
  purpose: string;
  provider: string | null;
  intent: string | null;
  user_id: number;
  session_id: string | null;
  payload: string | null;
  created_at: Date;
  expires_at: Date;
  consumed_at: Date | null;
}): AuthFlowRecord {
  return {
    id: Number(row.id),
    tokenHash: row.token_hash,
    purpose: row.purpose,
    provider: row.provider,
    intent: row.intent,
    userId: row.user_id,
    sessionId: row.session_id,
    payload: row.payload,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

/**
 * GORM's `IsZero()` plus the `After(time.Now())` guard the Go code applies; a
 * missing or unparseable date is the same rejection.
 */
function isValidDate(value: Date): boolean {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * Prisma reports a unique-constraint violation as `P2002` on SQLite, MySQL and
 * PostgreSQL alike, which is the dialect-neutral form of Go's
 * `clause.OnConflict{DoNothing: true}` outcome.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
