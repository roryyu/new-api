import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import { CHANNEL_TYPE_CODEX, getChannelBaseURL } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';
import { sendChannelHttp } from './channel-http';

const CODEX_RELEASE_URL = 'https://api.github.com/repos/openai/codex/releases/latest';
const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_JWT_CLAIM_PATH = 'https://api.openai.com/auth';
const CODEX_VERSION_CACHE_TTL_MS = 60 * 60 * 1000;

export interface CodexOAuthKey {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  account_id?: string;
  last_refresh?: string;
  email?: string;
  type?: string;
  expired?: string;
}

interface CodexModelsResponse {
  status: number;
  models: string[];
}

@Injectable()
export class CodexModelsService {
  private version = '';
  private versionExpiresAt = 0;
  private versionInFlight: Promise<string> | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  async fetchChannelModels(channel: Channel, signal?: AbortSignal): Promise<string[]> {
    if (channel.type !== CHANNEL_TYPE_CODEX) throw new Error('channel type is not Codex');
    const info = channel.channel_info as { is_multi_key?: unknown } | null;
    if (info?.is_multi_key === true) throw new Error('codex channel does not support multi-key model discovery');

    const controller = new AbortController();
    const abort = (): void => controller.abort(signal?.reason ?? new Error('request aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error('codex model discovery timed out')), 20_000);
    try {
      const baseURL = channel.base_url || getChannelBaseURL(CHANNEL_TYPE_CODEX);
      const version = await this.latestVersion(channel, controller.signal);
      const oauth = parseCodexOAuthKey(channel.key);
      let result = await this.fetchModels(channel, baseURL, oauth, version, controller.signal);
      if (result.status === 401) {
        if (channel.id <= 0) throw new Error('codex channel credential expired; save the channel before retrying model fetch');
        let refreshed: CodexOAuthKey;
        try {
          refreshed = await this.refreshCredential(channel.id, controller.signal);
        } catch (error) {
          throw new Error(`failed to refresh Codex channel credential: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        result = await this.fetchModels(channel, baseURL, refreshed, version, controller.signal);
      }
      if (result.status < 200 || result.status >= 300) throw new Error(`upstream status: ${result.status}`);
      return result.models;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  async refreshCredential(channelId: number, signal?: AbortSignal): Promise<CodexOAuthKey> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) throw new Error('channel not found');
    if (channel.type !== CHANNEL_TYPE_CODEX) throw new Error('channel type is not Codex');
    const oauth = parseCodexOAuthKey(channel.key);
    const refreshToken = oauth.refresh_token?.trim() ?? '';
    if (refreshToken === '') throw new Error('codex channel: refresh_token is required to refresh credential');

    const controller = new AbortController();
    const abort = (): void => controller.abort(signal?.reason ?? new Error('request aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error('codex credential refresh timed out')), 10_000);
    try {
      const settings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
      const strictTls = { ...channel, setting: marshal({ ...settings, tls_insecure_skip_verify: false }) };
      const response = await sendChannelHttp(strictTls, {
        method: 'POST',
        url: CODEX_OAUTH_TOKEN_URL,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: Buffer.from(new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: CODEX_OAUTH_CLIENT_ID,
        }).toString()),
        signal: controller.signal,
        authorizeRedirect: (next, previous) => next.origin === previous.origin,
        validateRedirect: (next, previous, method, hasBody) => {
          if (method !== 'GET' && method !== 'HEAD' && hasBody && next.origin !== previous.origin) {
            throw new Error('codex oauth redirect cannot replay a request body to another origin');
          }
        },
      });
      const payload = jsonRecord(response.body, 'codex oauth refresh response');
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`codex oauth refresh failed: status=${response.status}`);
      }
      const accessToken = stringField(payload, 'access_token').trim();
      const nextRefreshToken = stringField(payload, 'refresh_token').trim();
      const expiresIn = integerField(payload, 'expires_in');
      if (accessToken === '' || nextRefreshToken === '' || expiresIn <= 0) {
        throw new Error('codex oauth refresh response missing fields');
      }

      const now = new Date();
      oauth.access_token = accessToken;
      oauth.refresh_token = nextRefreshToken;
      oauth.last_refresh = now.toISOString();
      oauth.expired = new Date(now.getTime() + expiresIn * 1000).toISOString();
      if ((oauth.type ?? '').trim() === '') oauth.type = 'codex';
      const claims = decodeJwtClaims(accessToken);
      if ((oauth.account_id ?? '').trim() === '') {
        const auth = jsonRecordOrNull(claims?.[CODEX_JWT_CLAIM_PATH]);
        const accountId = typeof auth?.['chatgpt_account_id'] === 'string'
          ? (auth['chatgpt_account_id'] as string).trim()
          : '';
        if (accountId !== '') oauth.account_id = accountId;
      }
      if ((oauth.email ?? '').trim() === '' && typeof claims?.['email'] === 'string') {
        const email = (claims['email'] as string).trim();
        if (email !== '') oauth.email = email;
      }
      await this.database.main.channel.update({ where: { id: channelId }, data: { key: marshal(oauth) } });
      this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
      return oauth;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  private async latestVersion(channel: Channel, signal: AbortSignal): Promise<string> {
    const now = Date.now();
    if (this.version !== '' && now < this.versionExpiresAt) return this.version;
    if (this.versionInFlight !== null) return this.versionInFlight;
    this.versionInFlight = (async () => {
      try {
        const settings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
        const strictTls = { ...channel, setting: marshal({ ...settings, tls_insecure_skip_verify: false }) };
        const response = await sendChannelHttp(strictTls, {
          method: 'GET',
          url: CODEX_RELEASE_URL,
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'new-api' },
          signal,
        });
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`codex release lookup failed: status=${response.status}`);
        }
        const release = jsonRecord(response.body, 'codex release response');
        if (release['draft'] === true || release['prerelease'] === true) throw new Error('latest codex release is not stable');
        const name = stringField(release, 'name').trim();
        if (name === '') throw new Error('latest codex release has no version name');
        this.version = name;
        this.versionExpiresAt = now + CODEX_VERSION_CACHE_TTL_MS;
        return name;
      } catch (error) {
        if (this.version !== '') {
          this.versionExpiresAt = now + CODEX_VERSION_CACHE_TTL_MS;
          return this.version;
        }
        throw new Error(`failed to get Codex client version: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    })().finally(() => {
      this.versionInFlight = null;
    });
    return this.versionInFlight;
  }

  private async fetchModels(
    channel: Channel,
    baseURL: string,
    oauth: CodexOAuthKey,
    version: string,
    signal: AbortSignal,
  ): Promise<CodexModelsResponse> {
    const accessToken = oauth.access_token?.trim() ?? '';
    const accountId = oauth.account_id?.trim() ?? '';
    const base = baseURL.trim().replace(/\/+$/, '');
    if (base === '') throw new Error('empty baseURL');
    if (accessToken === '') throw new Error('codex channel: access_token is required');
    if (accountId === '') throw new Error('codex channel: account_id is required');
    const target = new URL(`${base}/backend-api/codex/models`);
    target.searchParams.set('client_version', version);
    const response = await sendChannelHttp(channel, {
      method: 'GET',
      url: target.toString(),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'ChatGPT-Account-Id': accountId,
        'User-Agent': `codex-cli/${version}`,
        Accept: 'application/json',
      },
      signal,
      authorizeRedirect: (next, previous) => next.origin === previous.origin,
    });
    if (response.status < 200 || response.status >= 300) return { status: response.status, models: [] };
    const payload = jsonRecord(response.body, 'codex models response');
    const entries = payload['models'];
    if (entries !== undefined && entries !== null && !Array.isArray(entries)) throw new Error('invalid codex models response');
    const models: string[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(entries) ? entries : []) {
      if (item === null) continue;
      const slug = stringField(jsonRecord(item, 'codex model'), 'slug').trim();
      if (slug === '' || seen.has(slug)) continue;
      seen.add(slug);
      models.push(slug);
    }
    return { status: response.status, models };
  }
}

export function parseCodexOAuthKey(raw: string): CodexOAuthKey {
  const key = raw.trim();
  if (key === '') throw new Error('codex channel: empty oauth key');
  let value: unknown;
  try {
    value = unmarshal(key);
  } catch {
    throw new Error('codex channel: invalid oauth key json');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('codex channel: invalid oauth key json');
  }
  const record = value as Record<string, unknown>;
  const oauth: CodexOAuthKey = {};
  for (const field of ['id_token', 'access_token', 'refresh_token', 'account_id', 'last_refresh', 'email', 'type', 'expired'] as const) {
    const item = record[field];
    if (item === undefined || item === null) continue;
    if (typeof item !== 'string') throw new Error('codex channel: invalid oauth key json');
    oauth[field] = item;
  }
  return oauth;
}

function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    return jsonRecord(decoded, 'JWT claims');
  } catch {
    return null;
  }
}

function jsonRecordOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function jsonRecord(body: Buffer | string, field: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = unmarshal(typeof body === 'string' ? body : body.toString('utf8'));
  } catch (error) {
    throw new Error(`invalid ${field}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const record = jsonRecordOrNull(value);
  if (record === null) throw new Error(`invalid ${field}`);
  return record;
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`invalid ${field}`);
  return value;
}

function integerField(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`invalid ${field}`);
  return value;
}
