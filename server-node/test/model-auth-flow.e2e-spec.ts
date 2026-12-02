/**
 * `src/model/auth-flow.ts` against real databases.
 *
 * This suite exists for the properties an authentication ceremony cannot be
 * debugged without, each of which is a database behaviour rather than a
 * TypeScript one:
 *
 * - Spending a flow is atomic. Two concurrent submits of the same step must
 *   produce exactly one winner on every engine, which is why Go claims with a
 *   write before it reads (`model/auth_flow.go:250`).
 * - A replay is refused by the unique index rather than by a read that happened
 *   first, so a provider assertion seen twice costs one authentication — and a
 *   ceremony that fails afterwards leaves no claim behind that would block a
 *   legitimate retry.
 * - A flow cannot cross its own identity: the purpose, user and session it was
 *   created for are part of the match, which is the bypass this checks.
 *
 * SQLite runs always. PostgreSQL runs when `TEST_PG_ADMIN_DSN` is set, because
 * the replay claim happens inside a transaction and only PostgreSQL shows
 * whether the surrounding transaction still reports the right outcome. MySQL is
 * not reachable from this run and is recorded as unverified here.
 *
 * Every case scopes its assertions to its own `user_id`, because the engines
 * share one table across the whole suite.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Prisma } from '../generated/sqlite';

import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import {
  AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
  AUTH_FLOW_PURPOSE_OAUTH,
  AUTH_FLOW_PURPOSE_SECURITY_PROOF,
  type AuthFlowRunner,
  AuthFlowConsumedError,
  AuthFlowExpiredError,
  AuthFlowInvalidError,
  authFlowTokenHash,
  claimExternalAuthAssertion,
  claimExternalAuthAssertionWithTx,
  consumeAuthFlow,
  consumeAuthFlowOnRunner,
  createAuthFlow,
  deleteExpiredAuthFlows,
  getAuthFlow,
  updateAuthFlowPayload,
} from '../src/model/auth-flow';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';

/** A minute in the future: the window a live ceremony runs inside. */
function future(): Date {
  return new Date(Date.now() + 60_000);
}

/** A directly inserted row, for the timestamps the creating path refuses to write. */
function seedRow(userId: number, expiresAt: Date, consumedAt?: Date): Prisma.AuthFlowCreateManyInput {
  return {
    token_hash: authFlowTokenHash(`seed-${userId}`),
    purpose: AUTH_FLOW_PURPOSE_OAUTH,
    provider: '',
    intent: '',
    user_id: userId,
    session_id: '',
    payload: '',
    created_at: new Date(expiresAt.getTime() - 1_000),
    expires_at: expiresAt,
    consumed_at: consumedAt,
  };
}

function describeAuthFlow(label: string, getRunner: () => AuthFlowRunner): void {
  describe(`the auth flow store on ${label}`, () => {
    it('refuses a flow with no purpose or no time left', async () => {
      const db = getRunner();
      await expect(
        createAuthFlow(db, { purpose: '  ', expiresAt: future() }),
      ).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(
        createAuthFlow(db, {
          purpose: AUTH_FLOW_PURPOSE_OAUTH,
          userId: 101,
          expiresAt: new Date(Date.now() - 1),
        }),
      ).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(
        createAuthFlow(db, {
          purpose: AUTH_FLOW_PURPOSE_OAUTH,
          userId: 101,
          expiresAt: new Date('nope'),
        }),
      ).rejects.toBeInstanceOf(AuthFlowInvalidError);
      expect(await db.authFlow.count({ where: { user_id: 101 } })).toBe(0);
    });

    it('stores only the hash of the token it hands back', async () => {
      const db = getRunner();
      const match = { purpose: AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION, userId: 7 };
      const { token, flow } = await createAuthFlow(db, {
        ...match,
        sessionId: 'sess-7',
        payload: JSON.stringify({ step: 1 }),
        expiresAt: future(),
      });
      // 32 random bytes, unpadded base64url — the token a client carries back,
      // and the only form that reaches the database is its HMAC.
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const row = await db.authFlow.findUnique({ where: { id: flow.id } });
      expect(row?.token_hash).toBe(authFlowTokenHash(token));
      expect(row?.token_hash).not.toContain(token);
      expect(row?.session_id).toBe('sess-7');
      expect(row?.consumed_at).toBeNull();
      // Go writes the empty string for absent metadata, so a row created here and
      // a row created by the gateway stay comparable to each other.
      expect(row?.provider).toBe('');
      expect(row?.intent).toBe('');
    });

    it('reads a live flow and reports an expired one as expired', async () => {
      const db = getRunner();
      const match = { purpose: AUTH_FLOW_PURPOSE_OAUTH, userId: 8 };
      const { token } = await createAuthFlow(db, { ...match, expiresAt: future() });
      const read = await getAuthFlow(db, token, match);
      expect(read.purpose).toBe(AUTH_FLOW_PURPOSE_OAUTH);

      await db.authFlow.update({
        where: { id: read.id },
        data: { expires_at: new Date(Date.now() - 1_000) },
      });
      await expect(getAuthFlow(db, token, match)).rejects.toBeInstanceOf(AuthFlowExpiredError);
      // Consumption enforces the same deadline, not only the read.
      await expect(consumeAuthFlowOnRunner(db, token, match)).rejects.toBeInstanceOf(
        AuthFlowExpiredError,
      );
    });

    it('spends a flow once and refuses the replay', async () => {
      const db = getRunner();
      const match = { purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF, userId: 3, sessionId: 'sess-3' };
      const { token } = await createAuthFlow(db, { ...match, expiresAt: future() });
      const consumed = await consumeAuthFlowOnRunner(db, token, match);
      expect(consumed.userId).toBe(3);
      const row = await db.authFlow.findUnique({ where: { id: consumed.id } });
      expect(row?.consumed_at).not.toBeNull();
      await expect(consumeAuthFlowOnRunner(db, token, match)).rejects.toBeInstanceOf(
        AuthFlowConsumedError,
      );
      // The non-consuming read agrees, so a step shown twice cannot be resubmitted.
      await expect(getAuthFlow(db, token, match)).rejects.toBeInstanceOf(AuthFlowConsumedError);
    });

    it('will not spend a flow belonging to another purpose, user or session', async () => {
      const db = getRunner();
      const match = {
        purpose: AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
        userId: 11,
        sessionId: 'sess-11',
      };
      const { token, flow } = await createAuthFlow(db, { ...match, expiresAt: future() });
      const wrongMatches = [
        { ...match, purpose: AUTH_FLOW_PURPOSE_OAUTH },
        { ...match, userId: 12 },
        { ...match, sessionId: 'sess-12' },
      ];
      for (const wrong of wrongMatches) {
        await expect(consumeAuthFlowOnRunner(db, token, wrong)).rejects.toBeInstanceOf(
          AuthFlowInvalidError,
        );
      }
      await expect(getAuthFlow(db, '', match)).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(
        getAuthFlow(db, token, { ...match, purpose: '' }),
      ).rejects.toBeInstanceOf(AuthFlowInvalidError);
      // Every rejected attempt left the real flow untouched and unspent.
      const row = await db.authFlow.findUnique({ where: { id: flow.id } });
      expect(row?.consumed_at).toBeNull();
      await expect(consumeAuthFlowOnRunner(db, token, match)).resolves.toMatchObject({
        userId: 11,
      });
    });

    it('lets exactly one of two concurrent submits win', async () => {
      const db = getRunner();
      const match = { purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF, userId: 21, sessionId: 'sess-21' };
      const { token } = await createAuthFlow(db, { ...match, expiresAt: future() });
      async function settle(tx: Parameters<typeof consumeAuthFlow>[0]): Promise<string> {
        try {
          await consumeAuthFlow(tx, token, match);
          return 'spent';
        } catch (error) {
          if (error instanceof AuthFlowConsumedError || error instanceof AuthFlowInvalidError) {
            return 'lost';
          }
          return `unexpected:${(error as Error).message}`;
        }
      }
      const outcomes = await Promise.all([
        db.$transaction((tx) => settle(tx)),
        db.$transaction((tx) => settle(tx)),
      ]);
      expect(outcomes.slice().sort()).toEqual(['lost', 'spent']);
      expect(
        await db.authFlow.count({ where: { token_hash: authFlowTokenHash(token) } }),
      ).toBe(1);
    });

    it('updates a payload only while it still holds what the caller expects', async () => {
      const db = getRunner();
      const match = { purpose: AUTH_FLOW_PURPOSE_OAUTH, userId: 31 };
      const { token } = await createAuthFlow(db, {
        ...match,
        payload: 'state-a',
        expiresAt: future(),
      });
      await expect(
        updateAuthFlowPayload(db, token, match, 'state-a', 'state-b'),
      ).resolves.toBe(true);
      await expect(
        updateAuthFlowPayload(db, token, match, 'state-a', 'state-c'),
      ).resolves.toBe(false);
      expect((await getAuthFlow(db, token, match)).payload).toBe('state-b');
      // A spent flow is never writable again, whatever its payload holds.
      await consumeAuthFlowOnRunner(db, token, match);
      await expect(
        updateAuthFlowPayload(db, token, match, 'state-b', 'state-d'),
      ).resolves.toBe(false);
    });

    it('claims an external assertion once, and rolls the claim back with its ceremony', async () => {
      const db = getRunner();
      const assertion = `assertion-${randomUUID()}`;
      const assertionHash = authFlowTokenHash(`external:oauth:${assertion}`);
      await claimExternalAuthAssertion(db, AUTH_FLOW_PURPOSE_OAUTH, assertion, future());
      await expect(
        claimExternalAuthAssertion(db, AUTH_FLOW_PURPOSE_OAUTH, assertion, future()),
      ).rejects.toBeInstanceOf(AuthFlowConsumedError);
      expect(await db.authFlow.count({ where: { token_hash: assertionHash } })).toBe(1);

      // A ceremony that spends its claim and then fails must leave nothing
      // behind, otherwise the refusal above would block the user's retry
      // permanently. This is the case that behaves differently per engine if the
      // claim were written outside the transaction.
      const retryable = `assertion-${randomUUID()}`;
      const retryableHash = authFlowTokenHash(`external:oauth:${retryable}`);
      let thrown: unknown;
      await db
        .$transaction(async (tx) => {
          await claimExternalAuthAssertionWithTx(tx, AUTH_FLOW_PURPOSE_OAUTH, retryable, future());
          await createAuthFlow(tx, {
            purpose: AUTH_FLOW_PURPOSE_OAUTH,
            userId: 41,
            expiresAt: future(),
          });
          throw new Error('the step after the claim failed');
        })
        .catch((error: unknown) => {
          thrown = error;
        });
      expect((thrown as Error).message).toBe('the step after the claim failed');
      expect(await db.authFlow.count({ where: { user_id: 41 } })).toBe(0);
      expect(await db.authFlow.count({ where: { token_hash: retryableHash } })).toBe(0);
      // So the same assertion may be claimed again by the retry.
      await expect(
        claimExternalAuthAssertion(db, AUTH_FLOW_PURPOSE_OAUTH, retryable, future()),
      ).resolves.toBeUndefined();
    });

    it('deletes expired rows and spent rows past the retention', async () => {
      const db = getRunner();
      const now = new Date();
      const past = new Date(now.getTime() - 25 * 60 * 60 * 1000);
      const live = new Date(now.getTime() + 60_000);
      await db.authFlow.createMany({
        data: [
          seedRow(901, past),
          seedRow(902, live, past),
          seedRow(903, live),
          seedRow(904, live, new Date(now.getTime() - 60_000)),
        ],
      });
      await expect(deleteExpiredAuthFlows(db, now)).resolves.toBe(2);
      // The survivors are the live row and the one spent inside the retention.
      await expect(
        db.authFlow.findMany({
          where: { user_id: { in: [901, 902, 903, 904] } },
          orderBy: { user_id: 'asc' },
        }),
      ).resolves.toMatchObject([
        { user_id: 903, consumed_at: null },
        { user_id: 904 },
      ]);
    });
  });
}

let sqliteDirectory = '';
let sqliteService: DatabaseService | null = null;
let pgService: DatabaseService | null = null;
let pgDatabaseName = '';

beforeAll(async () => {
  // A fixed secret makes the token hashes reproducible across engines and runs,
  // which is the property two deployments sharing one secret depend on.
  process.env.SESSION_SECRET = 'e2e-auth-flow-secret';
  process.env.LOG_SQL_DSN = '';
  sqliteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-auth-flow-'));
  const sqlitePath = path.join(sqliteDirectory, 'one-api.db');
  process.env.SQL_DSN = '';
  process.env.SQLITE_PATH = sqlitePath;
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'],
    { cwd: root, env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath }, stdio: 'pipe' },
  );
  sqliteService = new DatabaseService(loadEnv());
  await sqliteService.onModuleInit();
}, 180_000);

afterAll(async () => {
  await sqliteService?.onModuleDestroy();
  await pgService?.onModuleDestroy();
  fs.rmSync(sqliteDirectory, { recursive: true, force: true });
});

describeAuthFlow('SQLite', () => {
  if (!sqliteService) throw new Error('the SQLite database never opened');
  return sqliteService.main;
});

if (pgAdminDsn === '') {
  console.warn(
    'TEST_PG_ADMIN_DSN is not set: the auth flow store was NOT verified on PostgreSQL in this run',
  );
} else {
  const scratch = `na_auth_flow_${process.pid}_${randomUUID().slice(0, 8)}`;
  function scratchDsn(): string {
    const url = new URL(pgAdminDsn);
    url.pathname = `/${scratch}`;
    return url.toString();
  }

  beforeAll(async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${JSON.stringify(scratch)}`);
      pgDatabaseName = scratch;
    } finally {
      await admin.end();
    }
    execFileSync(
      process.execPath,
      [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'postgres', 'main'],
      { cwd: root, env: { ...process.env, SQL_DSN: scratchDsn(), SQLITE_PATH: '' }, stdio: 'pipe' },
    );
    const env = loadEnv();
    env.database.sqlDsn = scratchDsn();
    pgService = new DatabaseService(env);
    await pgService.onModuleInit();
  }, 300_000);

  afterAll(async () => {
    if (pgDatabaseName === '') return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      // A connection still open on the database makes the drop fail, so the
      // scratch database is terminated first, as an operator would. The name is
      // bound as a parameter here, because in a `WHERE` a double-quoted word is
      // an identifier to PostgreSQL, not the string this comparison needs.
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [pgDatabaseName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(pgDatabaseName)}`);
    } finally {
      await admin.end();
    }
  }, 120_000);

  describeAuthFlow('PostgreSQL', () => {
    if (!pgService) throw new Error('the PostgreSQL database never opened');
    return pgService.main;
  });
}
