import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { loadEnv } from '../config/env';
import { CHANNEL_STATUS_AUTO_DISABLED, CHANNEL_STATUS_ENABLED, CHANNEL_TYPE_CODEX } from '../common/constants';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { parseCodexOAuthKey, type CodexOAuthKey, CodexModelsService } from './codex-models';

const CODEX_CREDENTIAL_REFRESH_TICK_MS = 10 * 60 * 1000;
const CODEX_CREDENTIAL_REFRESH_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const CODEX_CREDENTIAL_REFRESH_BATCH_SIZE = 200;

/**
 * `service/codex_credential_refresh_task.go`: the master node alone renews the
 * OAuth credential of every single-key Codex channel that has no usable expiry
 * or expires within a day, so channels stop failing on demand at 401.
 */
@Injectable()
export class CodexCredentialRefreshService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly codexModels: CodexModelsService,
  ) {}

  onModuleInit(): void {
    if (!this.env.server.isMasterNode) return;
    sysLog(logText('codex credential auto-refresh task started: tick=%s threshold=%s', '10m0s', '24h0m0s'));
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), CODEX_CREDENTIAL_REFRESH_TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let scanned = 0;
      let refreshed = 0;
      for (let offset = 0; ; offset += CODEX_CREDENTIAL_REFRESH_BATCH_SIZE) {
        const channels = await this.database.main.channel.findMany({
          where: {
            type: CHANNEL_TYPE_CODEX,
            status: { in: [CHANNEL_STATUS_ENABLED, CHANNEL_STATUS_AUTO_DISABLED] },
          },
          orderBy: { id: 'asc' },
          take: CODEX_CREDENTIAL_REFRESH_BATCH_SIZE,
          skip: offset,
        });
        if (channels.length === 0) break;
        for (const channel of channels) {
          if ((channel.channel_info as { is_multi_key?: unknown } | null)?.is_multi_key === true) continue;
          scanned++;
          let oauth: CodexOAuthKey;
          try {
            oauth = parseCodexOAuthKey(channel.key.trim());
          } catch {
            continue;
          }
          const refreshToken = oauth.refresh_token?.trim() ?? '';
          if (refreshToken === '') continue;
          const expiredRaw = oauth.expired?.trim() ?? '';
          const expiredAt = expiredRaw === '' ? Number.NaN : Date.parse(expiredRaw);
          if (Number.isFinite(expiredAt) && expiredAt - Date.now() > CODEX_CREDENTIAL_REFRESH_THRESHOLD_MS) continue;
          try {
            const newKey = await this.codexModels.refreshCredential(channel.id);
            refreshed++;
            sysLog(logText(
              'codex credential auto-refresh: channel_id=%d name=%s refreshed, expires_at=%s',
              channel.id,
              channel.name,
              newKey.expired ?? '',
            ));
          } catch (error) {
            sysLog(logText(
              'codex credential auto-refresh: channel_id=%d name=%s refresh failed: %v',
              channel.id,
              channel.name,
              error instanceof Error ? error.message : String(error),
            ));
          }
        }
      }
      if (this.env.server.debug) {
        sysLog(logText('codex credential auto-refresh: scanned=%d refreshed=%d', scanned, refreshed));
      }
    } catch (error) {
      sysError(logText('codex credential auto-refresh: query channels failed: %v', error instanceof Error ? error.message : String(error)));
    } finally {
      this.running = false;
    }
  }
}
