/**
 * The process-wide session secret the gateway signs with, as `common` holds it.
 *
 * `common/constants.go:35-36` declares both `SessionSecret` and `CryptoSecret`
 * with a value generated at package initialization, and `common/init.go:53-66`
 * overwrites them from the environment. Both halves matter: a deployment that
 * sets neither still gets one secret per process — not a new secret per reader —
 * while a deployment that sets `SESSION_SECRET` gets a JWT signing key that
 * survives a restart, because tokens are verified against this value rather than
 * a per-boot one. `CryptoSecret` has its own holder in `crypto.ts`.
 *
 * The holder exists so the modules that sign and verify read the same bytes.
 * `loadEnv()` publishes into it, which is the port's place for `common.InitEnv`.
 */

import { randomUUID } from 'node:crypto';

/** `common.SessionSecret`. */
export const sessionSecret: { value: string } = { value: randomUUID() };
