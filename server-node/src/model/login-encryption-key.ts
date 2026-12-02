/**
 * Persistence for `model/password_crypto.go:InitPasswordEncryption`.
 *
 * The private key belongs in the database, not environment configuration, so
 * every replica and a restarted gateway use the same browser password envelope.
 * The unique `active` slot elects one key when replicas start concurrently.
 */

import type { Prisma } from '../../generated/sqlite';

import {
  generatePasswordEncryptionPrivateKey,
  loadPasswordEncryptionPrivateKey,
} from '../common/password-crypto';

const ACTIVE_KEY_SLOT = 'active';

/** Load the persisted key, or create and then load the winner of a startup race. */
export async function initializePasswordEncryption(
  executor: Prisma.TransactionClient,
  enabled: boolean,
): Promise<void> {
  if (!enabled) return;
  const stored = await executor.loginEncryptionKey.findUnique({
    where: { slot: ACTIVE_KEY_SLOT },
    select: { private_key_pem: true },
  });
  if (stored) {
    loadPasswordEncryptionPrivateKey(stored.private_key_pem);
    return;
  }

  try {
    await executor.loginEncryptionKey.create({
      data: {
        slot: ACTIVE_KEY_SLOT,
        private_key_pem: generatePasswordEncryptionPrivateKey(),
      },
      select: { id: true },
    });
  } catch (error) {
    // Prisma's generated clients have parallel error classes, so match the
    // stable known-request code rather than coupling the runtime dialect to the
    // SQLite class imported only for its types.
    if (
      typeof error !== 'object' ||
      error === null ||
      !('code' in error) ||
      error.code !== 'P2002'
    ) {
      throw error;
    }
  }

  const winner = await executor.loginEncryptionKey.findUnique({
    where: { slot: ACTIVE_KEY_SLOT },
    select: { private_key_pem: true },
  });
  if (!winner) throw new Error('password encryption key disappeared after initialization');
  loadPasswordEncryptionPrivateKey(winner.private_key_pem);
}
