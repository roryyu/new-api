/**
 * controller/codex_usage.go's `fetchCodexChannelWhamData` and
 * service/codex_wham_usage.go — the three ChatGPT-backend `wham` reads the
 * channel console offers on a Codex channel: usage, rate-limit reset credits,
 * and consuming one reset credit. The console-facing failures whose text is a
 * fixed translatable sentence throw `CodexWhamUserError`; channel problems and
 * upstream payloads return the JSON body to write at HTTP 200.
 */

import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import { CHANNEL_TYPE_CODEX, getChannelBaseURL } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { sysLog } from '../common/sys-log';
import { logText } from '../common/log-text';
import { DatabaseService } from '../db/database';
import { sendChannelHttp } from './channel-http';
import { CodexModelsService, parseCodexOAuthKey, type CodexOAuthKey } from './codex-models';

/** `common.ApiErrorT(c, userMessage)` — the console translates the sentence. */
export class CodexWhamUserError extends Error {}

interface CodexWhamFetchResult {
  status: number;
  body: Buffer;
}

type CodexWhamFetch = (
  channel: Channel,
  baseURL: string,
  accessToken: string,
  accountID: string,
  signal: AbortSignal,
) => Promise<CodexWhamFetchResult>;

@Injectable()
export class CodexOpsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly codexModels: CodexModelsService,
  ) {}

  async usage(channelId: number, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.fetchWham(channelId, fetchCodexWhamUsage, 'failed to fetch codex usage', 'Failed to fetch usage. Please try again later', signal);
  }

  async rateLimitResetCredits(channelId: number, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.fetchWham(channelId, fetchCodexWhamRateLimitResetCredits, 'failed to fetch codex reset credits', 'Failed to fetch reset credit details. Please try again later', signal);
  }

  async consumeRateLimitResetCredit(channelId: number, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.fetchWham(channelId, consumeCodexWhamRateLimitResetCredit, 'failed to reset codex usage', 'Failed to reset usage. Please try again later', signal);
  }

  /**
   * The shared fetch-and-refresh flow: on 401/403 with a refresh token the
   * credential is refreshed once and the fetch retried with the new token.
   */
  private async fetchWham(
    channelId: number,
    fetch: CodexWhamFetch,
    logPrefix: string,
    userMessage: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) return { success: false, message: 'channel not found' };
    if (channel.type !== CHANNEL_TYPE_CODEX) return { success: false, message: 'channel type is not Codex' };
    const info = channel.channel_info as { is_multi_key?: unknown } | null;
    if (info?.is_multi_key === true) return { success: false, message: 'multi-key channel is not supported' };

    let oauth: CodexOAuthKey;
    try {
      oauth = parseCodexOAuthKey(channel.key.trim());
    } catch (error) {
      sysLog(logText('failed to parse oauth key: %s', error instanceof Error ? error.message : String(error)));
      throw new CodexWhamUserError('Failed to parse credentials. Please check the channel configuration');
    }
    const accessToken = oauth.access_token?.trim() ?? '';
    const accountID = oauth.account_id?.trim() ?? '';
    if (accessToken === '') return { success: false, message: 'codex channel: access_token is required' };
    if (accountID === '') return { success: false, message: 'codex channel: account_id is required' };

    let result: CodexWhamFetchResult;
    const baseURL = channelGetBaseURL(channel);
    try {
      result = await fetch(channel, baseURL, accessToken, accountID, signal);
    } catch (error) {
      sysLog(logText('%s: %s', logPrefix, error instanceof Error ? error.message : String(error)));
      throw new CodexWhamUserError(userMessage);
    }

    if ((result.status === 401 || result.status === 403) && (oauth.refresh_token?.trim() ?? '') !== '') {
      let refreshed: CodexOAuthKey | null = null;
      try {
        refreshed = await this.codexModels.refreshCredential(channelId, signal);
      } catch {}
      if (refreshed !== null) {
        try {
          result = await fetch({ ...channel, key: marshal(refreshed) }, baseURL, (refreshed.access_token ?? '').trim(), accountID, signal);
        } catch (error) {
          sysLog(logText('%s after refresh: %s', logPrefix, error instanceof Error ? error.message : String(error)));
          throw new CodexWhamUserError(userMessage);
        }
      }
    }

    let payload: unknown;
    try {
      payload = unmarshal(result.body.toString('utf8'));
    } catch {
      payload = result.body.toString('utf8');
    }
    const ok = result.status >= 200 && result.status < 300;
    return {
      success: ok,
      message: ok ? '' : `upstream status: ${result.status}`,
      upstream_status: result.status,
      data: payload,
    };
  }
}

async function fetchCodexWhamUsage(
  channel: Channel,
  baseURL: string,
  accessToken: string,
  accountID: string,
  signal: AbortSignal,
): Promise<CodexWhamFetchResult> {
  const response = await sendChannelHttp(channel, {
    method: 'GET',
    url: `${whamBase(baseURL)}/backend-api/wham/usage`,
    headers: whamHeaders(accessToken, accountID),
    signal,
    timeoutMs: 15_000,
  });
  return { status: response.status, body: response.body };
}

async function fetchCodexWhamRateLimitResetCredits(
  channel: Channel,
  baseURL: string,
  accessToken: string,
  accountID: string,
  signal: AbortSignal,
): Promise<CodexWhamFetchResult> {
  const response = await sendChannelHttp(channel, {
    method: 'GET',
    url: `${whamBase(baseURL)}/backend-api/wham/rate-limit-reset-credits`,
    headers: whamHeaders(accessToken, accountID),
    signal,
    timeoutMs: 15_000,
  });
  return { status: response.status, body: response.body };
}

async function consumeCodexWhamRateLimitResetCredit(
  channel: Channel,
  baseURL: string,
  accessToken: string,
  accountID: string,
  signal: AbortSignal,
): Promise<CodexWhamFetchResult> {
  const response = await sendChannelHttp(channel, {
    method: 'POST',
    url: `${whamBase(baseURL)}/backend-api/wham/rate-limit-reset-credits/consume`,
    headers: { ...whamHeaders(accessToken, accountID), 'Content-Type': 'application/json' },
    body: Buffer.from(marshal({ redeem_request_id: randomUUID() })),
    signal,
    timeoutMs: 15_000,
  });
  return { status: response.status, body: response.body };
}

/** `model.Channel.GetBaseURL`: an empty column falls back to the type default. */
function channelGetBaseURL(channel: Pick<Channel, 'base_url' | 'type'>): string {
  const base = channel.base_url ?? '';
  return base === '' ? getChannelBaseURL(channel.type) : base;
}

function whamBase(baseURL: string): string {
  const base = baseURL.trim().replace(/\/+$/, '');
  if (base === '') throw new Error('empty baseURL');
  return base;
}

function whamHeaders(accessToken: string, accountID: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': accountID,
    Accept: 'application/json',
    originator: 'codex_cli_rs',
  };
}
