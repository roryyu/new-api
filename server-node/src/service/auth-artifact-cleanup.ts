import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { loadEnv } from '../config/env';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { deleteExpiredAuthFlows } from '../model/auth-flow';
import { deleteExpiredUserAccessTokens } from '../model/user-access-token';
import {
  countUserSessionsCreatedSince,
  deleteExpiredUserSessions,
  deleteOldRevokedUserSessions,
  type UserSessionRetention,
} from '../model/user-session';
import { DatabaseService } from '../db/database';

const AUTH_ARTIFACT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const ISSUANCE_WINDOW_SECONDS = 60 * 60;

/**
 * `service/auth_cleanup.go`: the master node alone removes expired dashboard
 * sessions, old revoked sessions, spent one-time authentication flows and
 * access tokens past the revoked-session retention, and alerts when the
 * hourly session issuance burst exceeds the threshold.
 */
@Injectable()
export class AuthArtifactCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly database: DatabaseService) {}

  onModuleInit(): void {
    if (!this.env.server.isMasterNode) return;
    void this.cleanupOnce();
    this.timer = setInterval(() => void this.cleanupOnce(), AUTH_ARTIFACT_CLEANUP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async cleanupOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      const executor = this.database.main;
      try {
        const issued = await countUserSessionsCreatedSince(executor, 0, now - ISSUANCE_WINDOW_SECONDS);
        if (issued > this.env.security.userSessionHourlyAlertThreshold) {
          sysError(logText(
            'hourly user session issuance exceeded alert threshold: count=%d threshold=%d window_seconds=%d',
            issued,
            this.env.security.userSessionHourlyAlertThreshold,
            ISSUANCE_WINDOW_SECONDS,
          ));
        }
      } catch (error) {
        sysError(logText('failed to count hourly user session issuance: %s', errorMessage(error)));
      }
      const retention: UserSessionRetention = {
        issuanceWindowSeconds: this.env.security.userSessionIssuanceWindowSeconds,
        revokedRetentionDays: this.env.security.userSessionRevokedRetentionDays,
      };
      try {
        await deleteExpiredUserSessions(executor, now, retention);
      } catch (error) {
        sysError(logText('failed to delete expired user sessions: %s', errorMessage(error)));
      }
      try {
        await deleteOldRevokedUserSessions(executor, now, retention);
      } catch (error) {
        sysError(logText('failed to delete old revoked user sessions: %s', errorMessage(error)));
      }
      try {
        await deleteExpiredAuthFlows(executor, new Date(nowMs));
      } catch (error) {
        sysError(logText('failed to delete expired authentication flows: %s', errorMessage(error)));
      }
      try {
        await deleteExpiredUserAccessTokens(executor, now - retention.revokedRetentionDays * 24 * 60 * 60);
      } catch (error) {
        sysError(logText('failed to delete expired access tokens: %s', errorMessage(error)));
      }
    } finally {
      this.running = false;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
