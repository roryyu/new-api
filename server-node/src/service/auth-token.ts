/**
 * Port of `service/auth_token.go`: the two short-lived tokens the dashboard
 * authentication runs on, and the rules that decide whether one of them is ours.
 *
 * The security properties this file is responsible for, each of which is why a
 * rule below exists rather than some looser one:
 *
 * - A signing key is derived per token purpose (`authSigningKey`), so a security
 *   proof can never be presented as an access token: the signature itself fails.
 * - An invalid token that carries our issuer, audience and a known `token_use`
 *   is still classified as internal (`parseDashboardAccessToken`). Otherwise a
 *   forged or expired dashboard JWT would fall through to the personal-access-token
 *   or relay-token path and be re-examined as a credential for the AI relay,
 *   which is exactly the confusion this function closes.
 * - Every claim that names an identity (`sid`, `uv`, `sv`) is checked against the
 *   database, not trusted from the payload; role, status and group are never in
 *   the token at all, so revoking a session or fencing a user's auth version
 *   takes effect without waiting for a token to expire.
 * - Signature algorithm, issuer, audience, expiry, `iat`, `nbf` and `jti` are all
 *   required, and the algorithm is pinned to HS256, which is the defence against
 *   the `alg` confusion an unsigned token would otherwise allow.
 *
 * `go-jwt` v5.3.0 is the reference for the claim rules: `exp` must be at most
 * `leeway` in the past, `nbf` and `iat` may be at most `leeway` in the future,
 * and a missing `exp`, `iat`, `nbf` or `jti` is rejected by this package's own
 * checks rather than by the library. `jose` enforces the same three lifetimes
 * with `clockTolerance` but does not look at what `iat` says, so the future-`iat`
 * rule is asserted here.
 */

import { randomUUID } from 'node:crypto';

import * as jose from 'jose';

import { generateHMACWithKey, hmacEqual } from '../common/crypto';
import { sessionSecret } from '../common/session-secret';
import {
  type AuthSessionIdentity,
  type AuthFlowExecutor,
  createAuthFlow,
  AUTH_FLOW_PURPOSE_SECURITY_PROOF,
} from '../model/auth-flow';

/** `service/auth_token.go:20-23`. */
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
export const SECURITY_PROOF_TTL_MS = 60 * 1000;
export const LOGIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How long the immediately previous refresh digest remains valid for logout. */
export const REFRESH_PREVIOUS_TOKEN_WINDOW_MS = 30 * 1000;

const ACCESS_TOKEN_USE = 'access';
const SECURITY_PROOF_TOKEN_USE = 'security_proof';
const AUTH_TOKEN_ISSUER = 'new-api';
const AUTH_TOKEN_AUDIENCE = 'new-api-dashboard';

/**
 * `jwt.WithLeeway(5 * time.Second)`: the clock skew a distributed deployment
 * tolerates, in seconds, which is the unit both `jose` and JWT claims use.
 */
const CLOCK_LEEWAY_SECONDS = 5;

/** `service/auth_token.go:31-36`, kept verbatim so a log line reads the same. */
export class AuthTokenError extends Error {
  constructor(message: string, name: string, detail?: string) {
    super(detail === undefined ? message : `${message}: ${detail}`);
    this.name = name;
  }
}

export class AuthTokenInvalidError extends AuthTokenError {
  constructor(detail?: string) {
    super('authentication token is invalid', 'AuthTokenInvalidError', detail);
  }
}

export class AuthTokenExpiredError extends AuthTokenError {
  constructor() {
    super('authentication token has expired', 'AuthTokenExpiredError');
  }
}

export class ProofScopeError extends AuthTokenError {
  constructor() {
    super('security proof scope mismatch', 'ProofScopeError');
  }
}

export class ProofMethodError extends AuthTokenError {
  constructor() {
    super('security proof method mismatch', 'ProofMethodError');
  }
}

export class ProofContextError extends AuthTokenError {
  constructor() {
    super('security proof context mismatch', 'ProofContextError');
  }
}

export class ProofConsumedError extends AuthTokenError {
  constructor() {
    super('security proof has already been consumed', 'ProofConsumedError');
  }
}

/**
 * `service/security_verification.go:152` `VerificationBinding`, declared here
 * because this is the first ported file that needs it. It moves with the file
 * that produces it.
 */
export interface VerificationBinding {
  scope: string;
  contextHash: string;
}

/** The claims both token uses share, in the JSON spelling Go marshals. */
export interface AuthTokenClaims extends Record<string, unknown> {
  token_use?: string;
  sid?: string;
  uv?: number;
  sv?: number;
  method?: string;
  scopes?: string[];
  context_hash?: string;
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
}

/** A token and the unix second its `exp` holds, as `IssueAccessToken` returns. */
export interface IssuedToken {
  token: string;
  expiresAt: number;
}

/**
 * `service/auth_token.go:54` `authSigningKey`. The digest is used as raw key
 * material, which is what `hmac.New(sha256.New, …)` plus `Sum` gives Go: 32
 * bytes, not their hex spelling.
 *
 * Exported because `service/auth_session.go` derives the refresh-token keys from
 * the same function, and in Go both files call one package-level symbol.
 */
export function authSigningKey(purpose: string): Uint8Array {
  const digestHex = generateHMACWithKey(
    Buffer.from(sessionSecret.value, 'utf8'),
    `new-api/auth/${purpose}/v1`,
  );
  return Buffer.from(digestHex, 'hex');
}

/**
 * `service/auth_token.go:60` `IssueAccessToken`. A token with no session, no
 * user, or a non-positive version fence is refused rather than signed: the
 * verification path treats those numbers as mandatory, so issuing without them
 * would create a token that only ever fails.
 */
export async function issueAccessToken(identity: AuthSessionIdentity): Promise<IssuedToken> {
  assertIssuableIdentity(identity);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + Math.floor(ACCESS_TOKEN_TTL_MS / 1000);
  const token = await signClaims(
    {
      token_use: ACCESS_TOKEN_USE,
      sid: identity.sessionId,
      uv: identity.userAuthVersion,
      sv: identity.sessionVersion,
    },
    identity,
    now,
    expiresAt,
    randomUUID(),
    ACCESS_TOKEN_USE,
  );
  return { token, expiresAt };
}

/** `service/auth_token.go:85` `ParseAccessToken`. */
export async function parseAccessToken(raw: string): Promise<AuthSessionIdentity> {
  const claims = await parseAuthClaims(raw, ACCESS_TOKEN_USE);
  const userID = parseSubject(claims.sub);
  const sessionId = claims.sid ?? '';
  const userAuthVersion = claims.uv ?? 0;
  const sessionVersion = claims.sv ?? 0;
  if (userID <= 0 || sessionId === '' || userAuthVersion <= 0 || sessionVersion <= 0) {
    throw new AuthTokenInvalidError();
  }
  return { userId: userID, sessionId, userAuthVersion, sessionVersion };
}

/**
 * `service/auth_token.go:107` `ParseDashboardAccessToken`.
 *
 * `internal` is the answer to "is this our dashboard credential", and it is
 * decided from claims that are readable without a signature — the same reason Go
 * calls `ParseUnverified` here. An internal token is then verified for real, and
 * its error is returned to the caller, which is what stops the fall-through to
 * another credential class.
 */
export async function parseDashboardAccessToken(
  raw: string,
): Promise<{ identity: AuthSessionIdentity | null; internal: boolean; error: AuthTokenError | null }> {
  const trimmed = raw.trim();
  if (trimmed === '') return { identity: null, internal: false, error: null };
  let claims: AuthTokenClaims;
  try {
    claims = (await jose.decodeJwt(trimmed)) as AuthTokenClaims;
  } catch {
    return { identity: null, internal: false, error: null };
  }
  const audienceMatches =
    Array.isArray(claims.aud) ? claims.aud.includes(AUTH_TOKEN_AUDIENCE) : claims.aud === AUTH_TOKEN_AUDIENCE;
  const knownTokenUse =
    claims.token_use === ACCESS_TOKEN_USE || claims.token_use === SECURITY_PROOF_TOKEN_USE;
  if (claims.iss !== AUTH_TOKEN_ISSUER || !audienceMatches || !knownTokenUse) {
    return { identity: null, internal: false, error: null };
  }
  try {
    return { identity: await parseAccessToken(trimmed), internal: true, error: null };
  } catch (error) {
    return { identity: null, internal: true, error: asAuthTokenError(error) };
  }
}

/**
 * `service/auth_token.go:126` `IssueSecurityProof`. The flow row is the server's
 * record that a proof exists, single-use and expiring; its opaque token becomes
 * the `jti`, so presenting the proof and spending the row are the same act
 * (`service/security_verification.go:522`).
 */
export async function issueSecurityProof(
  executor: AuthFlowExecutor,
  identity: AuthSessionIdentity,
  method: string,
  binding: VerificationBinding,
): Promise<IssuedToken> {
  const trimmedMethod = method.trim();
  if (
    identity.userId <= 0 ||
    identity.sessionId === '' ||
    identity.userAuthVersion <= 0 ||
    identity.sessionVersion <= 0 ||
    trimmedMethod === '' ||
    binding.scope === '' ||
    binding.contextHash === ''
  ) {
    throw new AuthTokenInvalidError();
  }
  // Go truncates to a whole second because the claim is a second-granularity
  // timestamp; storing the truncated instant keeps the row and the token on the
  // same deadline, so a proof never validates after its row expired.
  const expiresAtMs = Math.floor((Date.now() + SECURITY_PROOF_TTL_MS) / 1000) * 1000;
  const expiresAt = Math.floor(expiresAtMs / 1000);
  const { token: proofId } = await createAuthFlow(executor, {
    purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF,
    userId: identity.userId,
    sessionId: identity.sessionId,
    expiresAt: new Date(expiresAtMs),
  });
  const token = await signClaims(
    {
      token_use: SECURITY_PROOF_TOKEN_USE,
      sid: identity.sessionId,
      uv: identity.userAuthVersion,
      sv: identity.sessionVersion,
      method: trimmedMethod,
      scopes: [binding.scope],
      context_hash: binding.contextHash,
    },
    identity,
    Math.floor(Date.now() / 1000),
    expiresAt,
    proofId,
    SECURITY_PROOF_TOKEN_USE,
  );
  return { token, expiresAt };
}

/**
 * `service/auth_token.go:162` `verifySecurityProof`: package-private in Go,
 * exported here because its caller lives in another file of the same layer. It
 * checks everything the JWT can prove on its own — signature, lifetime, that it
 * belongs to this exact session, and that it was minted for this operation. The
 * method comparison is the caller's, and spending the flow row is atomic there.
 */
export async function verifySecurityProof(
  raw: string,
  identity: AuthSessionIdentity,
  binding: VerificationBinding,
): Promise<AuthTokenClaims> {
  const claims = await parseAuthClaims(raw, SECURITY_PROOF_TOKEN_USE);
  const userID = parseSubject(claims.sub);
  if (
    userID !== identity.userId ||
    (claims.sid ?? '') !== identity.sessionId ||
    (claims.uv ?? 0) !== identity.userAuthVersion ||
    (claims.sv ?? 0) !== identity.sessionVersion
  ) {
    throw new AuthTokenInvalidError();
  }
  const scopes = claims.scopes ?? [];
  if (scopes.length !== 1 || scopes[0] !== binding.scope) throw new ProofScopeError();
  const contextHash = claims.context_hash ?? '';
  if (contextHash === '') throw new AuthTokenInvalidError();
  // `hmac.Equal` in Go: constant-time, and unequal lengths are simply not equal.
  if (!hmacEqual(contextHash, binding.contextHash)) throw new ProofContextError();
  return claims;
}

/**
 * `service/auth_token.go:183` `parseAuthClaims`. The HS256 pin, the issuer and
 * audience match, the three lifetimes with a 5-second leeway, and the required
 * `exp` are all delegated to `jose`, which reports each as its own error code;
 * `token_use` and `jti` are checked here because Go checks them here too.
 */
async function parseAuthClaims(raw: string, expectedUse: string): Promise<AuthTokenClaims> {
  const trimmed = raw.trim();
  if (trimmed === '') throw new AuthTokenInvalidError();
  const key = authSigningKey(expectedUse);
  let verified: jose.JWTVerifyResult<AuthTokenClaims>;
  try {
    verified = await jose.jwtVerify<AuthTokenClaims>(trimmed, key, {
      issuer: AUTH_TOKEN_ISSUER,
      audience: AUTH_TOKEN_AUDIENCE,
      algorithms: ['HS256'],
      clockTolerance: CLOCK_LEEWAY_SECONDS,
      requiredClaims: ['exp', 'iat', 'nbf'],
    });
  } catch (error) {
    throw mapVerifyError(error);
  }
  const claims = verified.payload;
  // go-jwt's `verifyIssuedAt` rejects a token stamped in the future beyond the
  // leeway; `jose` only requires the claim to exist, so the rule is asserted here.
  const iat = claims.iat;
  if (iat !== undefined && iat > Math.floor(Date.now() / 1000) + CLOCK_LEEWAY_SECONDS) {
    throw new AuthTokenInvalidError('jwt iat is more recent than the leeway allows');
  }
  if (claims.token_use !== expectedUse) throw new AuthTokenInvalidError();
  if (!claims.jti) throw new AuthTokenInvalidError();
  return claims;
}

/** `jwt.ErrTokenExpired` becomes our sentinel; everything else is "invalid". */
function mapVerifyError(error: unknown): AuthTokenError {
  if (error instanceof jose.errors.JWTExpired) return new AuthTokenExpiredError();
  if (error instanceof jose.errors.JWTClaimValidationFailed) return new AuthTokenInvalidError(error.reason);
  if (error instanceof Error) return new AuthTokenInvalidError(error.message);
  return new AuthTokenInvalidError();
}

function asAuthTokenError(error: unknown): AuthTokenError {
  return error instanceof AuthTokenError ? error : new AuthTokenInvalidError(String(error));
}

/** `strconv.Atoi(claims.Subject)` with Go's `userID <= 0` rejection folded in. */
function parseSubject(subject: string | undefined): number {
  if (subject === undefined || !/^\d+$/.test(subject)) return -1;
  const parsed = Number(subject);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

function assertIssuableIdentity(identity: AuthSessionIdentity): void {
  if (
    identity.userId <= 0 ||
    identity.sessionId === '' ||
    identity.userAuthVersion <= 0 ||
    identity.sessionVersion <= 0
  ) {
    throw new AuthTokenInvalidError();
  }
}

async function signClaims(
  privateClaims: Record<string, unknown>,
  identity: AuthSessionIdentity,
  issuedAt: number,
  expiresAt: number,
  jwtId: string,
  purpose: string,
): Promise<string> {
  return new jose.SignJWT(privateClaims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(AUTH_TOKEN_ISSUER)
    // Go marshals `jwt.ClaimStrings`, which is a JSON array even for one
    // audience. Emitting the same shape keeps a token written here readable by
    // the gateway during a staged rollout.
    .setAudience([AUTH_TOKEN_AUDIENCE])
    .setSubject(String(identity.userId))
    .setIssuedAt(issuedAt)
    .setNotBefore(issuedAt - CLOCK_LEEWAY_SECONDS)
    .setExpirationTime(expiresAt)
    .setJti(jwtId)
    .sign(authSigningKey(purpose));
}

