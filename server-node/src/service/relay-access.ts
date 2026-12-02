import { Injectable } from '@nestjs/common';

import { ROLE_ADMIN_USER, TOKEN_STATUS_ENABLED, TOKEN_STATUS_EXPIRED } from '../common/constants';
import { unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import {
  RelayTokenInvalidError,
  RelayTokenIpForbiddenError,
  validateRelayToken,
  type RelayTokenRecord,
} from '../model/relay-token';
import { tokenModelLimitAllows } from '../model/relay-model';
import { getUserCache, isUserEnabled, UserNotFoundError, type UserBase } from '../model/user';
import { accessDenied, invalidApiKey, internalError, invalidRequest, RelayError } from '../relay/errors';
import { translate } from '../i18n';
import { MsgDistributorGroupAccessDenied } from '../i18n/keys';
import {
  filterTokenAutoGroups,
  loadGroupSettings,
  userUsableGroups,
  type GroupSettings,
} from '../setting/ratio-setting/group';
import {
  parseModelRequestRateLimitSettings,
  type ModelRequestRateLimitSettings,
} from '../setting/rate-limit';
import { globalConfig } from '../setting/config/config-manager';
import { parseChannelDisablePolicy, type ChannelDisablePolicy } from './channel-health';
import { parseRelayRetryPolicy, type RelayRetryPolicy } from './relay-retry';

export interface RelayAccess {
  token: RelayTokenRecord;
  user: UserBase;
  group: string;
  autoGroups: string[];
  modelLimits: ReadonlySet<string> | null;
  pinnedChannelId: number;
  clientIp: string;
  rateLimit: ModelRequestRateLimitSettings;
  retry: RelayRetryPolicy;
  channelDisable: ChannelDisablePolicy;
  /** `relayInfo.IsPlayground`: /pg requests bill the user wallet only. */
  isPlayground: boolean;
}

@Injectable()
export class RelayAccessService {
  constructor(private readonly database: DatabaseService) {}

  async authenticate(authorization: string | undefined, clientIp: string): Promise<RelayAccess> {
    const credential = relayCredential(authorization);
    if (credential === null) throw invalidApiKey();

    let authenticated: {
      token: RelayTokenRecord;
      user: UserBase;
      settings: GroupSettings;
      rateLimit: ModelRequestRateLimitSettings;
      retry: RelayRetryPolicy;
      channelDisable: ChannelDisablePolicy;
    };
    try {
      authenticated = await this.database.main.$transaction(async (tx) => {
        const token = await validateRelayToken(tx, credential.key, clientIp);
        const user = await getUserCache(tx, token.user_id);
        const [settings, optionRows] = await Promise.all([
          loadGroupSettings(tx),
          tx.option.findMany({
            where: {
              key: {
                in: [
                  'RetryTimes',
                  'AutomaticRetryStatusCodes',
                  'AutomaticDisableChannelEnabled',
                  'AutomaticDisableStatusCodes',
                  'AutomaticDisableKeywords',
                  'ModelRequestRateLimitEnabled',
                  'ModelRequestRateLimitDurationMinutes',
                  'ModelRequestRateLimitCount',
                  'ModelRequestRateLimitSuccessCount',
                  'ModelRequestRateLimitGroup',
                  'channel_affinity_setting.enabled',
                  'channel_affinity_setting.session_mode',
                  'channel_affinity_setting.switch_on_success',
                  'channel_affinity_setting.keep_on_channel_disabled',
                  'channel_affinity_setting.max_entries',
                  'channel_affinity_setting.default_ttl_seconds',
                  'channel_affinity_setting.rules',
                ],
              },
            },
            select: { key: true, value: true },
          }),
        ]);
        globalConfig.loadFromDb(Object.fromEntries(optionRows.map((row) => [row.key, row.value])));
        return {
          token,
          user,
          settings,
          rateLimit: parseModelRequestRateLimitSettings(optionRows),
          retry: parseRelayRetryPolicy(optionRows),
          channelDisable: parseChannelDisablePolicy(optionRows),
        };
      });
    } catch (error) {
      if (error instanceof RelayTokenInvalidError) {
        if (error.tokenId !== undefined && error.terminalStatus !== undefined && error.observedValue !== undefined) {
          await this.database.main.token.updateMany({
            where: {
              id: error.tokenId,
              status: TOKEN_STATUS_ENABLED,
              ...(error.terminalStatus === TOKEN_STATUS_EXPIRED
                ? { expired_time: error.observedValue }
                : { remain_quota: error.observedValue }),
            },
            data: { status: error.terminalStatus },
          });
        }
        throw invalidApiKey();
      }
      if (error instanceof UserNotFoundError) {
        throw invalidApiKey();
      }
      if (error instanceof RelayTokenIpForbiddenError) {
        throw accessDenied('Invalid IP address', 'ip_forbidden');
      }
      sysError(`relay authentication database failure: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw internalError();
    }

    const { token, user, settings } = authenticated;
    let channelId = 0;
    if (credential.channelIdText !== null) {
      if (!/^[0-9]+$/.test(credential.channelIdText)) throw invalidRequest('Invalid channel id');
      channelId = Number(credential.channelIdText);
      if (!Number.isSafeInteger(channelId) || channelId <= 0) throw invalidRequest('Invalid channel id');
      if (user.role < ROLE_ADMIN_USER) {
        throw accessDenied('Regular users cannot specify a channel', 'channel_select_forbidden');
      }
    }
    if (!isUserEnabled(user)) throw accessDenied('User is disabled', 'user_disabled');
    if (token.group !== '') {
      if (!userUsableGroups(user.group, settings).has(token.group)) {
        throw accessDenied(`Token group ${token.group} is not available`, 'token_group_forbidden');
      }
      if (token.group !== 'auto' && !Object.hasOwn(settings.ratios, token.group)) {
        throw accessDenied(`Token group ${token.group} is deprecated`, 'token_group_deprecated');
      }
    }

    const group = token.group === '' ? user.group : token.group;
    let autoGroups: string[] = [];
    if (token.auto_groups !== '') {
      try {
        const parsed = unmarshal(token.auto_groups);
        if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
          throw new Error('invalid auto groups');
        }
        autoGroups = filterTokenAutoGroups(user.group, parsed as string[], settings);
      } catch {
        autoGroups = [];
      }
    } else {
      autoGroups = filterTokenAutoGroups(user.group, settings.autoGroups, settings);
    }

    return {
      token,
      user,
      group,
      autoGroups,
      modelLimits: token.model_limits_enabled
        ? new Set(token.model_limits.split(',').map((entry) => entry.trim()).filter((entry) => entry !== ''))
        : null,
      pinnedChannelId: channelId,
      clientIp,
      rateLimit: authenticated.rateLimit,
      retry: authenticated.retry,
      channelDisable: authenticated.channelDisable,
      isPlayground: false,
    };
  }

  /**
   * `controller/playground.go` + the `/pg` branch of `middleware/distributor.go`:
   * the playground relays under a zero-valued temp token bound to the user's
   * group, and the token ledger is never touched (Go's `IsPlayground` skips
   * `reserveToken` and the settle/refund token adjustments).
   */
  async playgroundAccess(userId: number, requestedGroup: string, clientIp: string, lang: string): Promise<RelayAccess> {
    let authenticated: {
      user: UserBase;
      settings: GroupSettings;
      rateLimit: ModelRequestRateLimitSettings;
      retry: RelayRetryPolicy;
      channelDisable: ChannelDisablePolicy;
    };
    try {
      authenticated = await this.database.main.$transaction(async (tx) => {
        const user = await getUserCache(tx, userId);
        const [settings, optionRows] = await Promise.all([
          loadGroupSettings(tx),
          tx.option.findMany({
            where: {
              key: {
                in: [
                  'RetryTimes',
                  'AutomaticRetryStatusCodes',
                  'AutomaticDisableChannelEnabled',
                  'AutomaticDisableStatusCodes',
                  'AutomaticDisableKeywords',
                  'ModelRequestRateLimitEnabled',
                  'ModelRequestRateLimitDurationMinutes',
                  'ModelRequestRateLimitCount',
                  'ModelRequestRateLimitSuccessCount',
                  'ModelRequestRateLimitGroup',
                  'channel_affinity_setting.enabled',
                  'channel_affinity_setting.session_mode',
                  'channel_affinity_setting.switch_on_success',
                  'channel_affinity_setting.keep_on_channel_disabled',
                  'channel_affinity_setting.max_entries',
                  'channel_affinity_setting.default_ttl_seconds',
                  'channel_affinity_setting.rules',
                ],
              },
            },
            select: { key: true, value: true },
          }),
        ]);
        globalConfig.loadFromDb(Object.fromEntries(optionRows.map((row) => [row.key, row.value])));
        return {
          user,
          settings,
          rateLimit: parseModelRequestRateLimitSettings(optionRows),
          retry: parseRelayRetryPolicy(optionRows),
          channelDisable: parseChannelDisablePolicy(optionRows),
        };
      });
    } catch (error) {
      if (error instanceof UserNotFoundError) throw internalError();
      sysError(`playground authentication database failure: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw internalError();
    }

    const user = authenticated.user;
    if (!isUserEnabled(user)) throw accessDenied('User is disabled', 'user_disabled');

    let group = user.group;
    if (requestedGroup !== '' && requestedGroup !== group) {
      if (!userUsableGroups(user.group, authenticated.settings).has(requestedGroup)) {
        throw new RelayError(403, { message: translate(lang, MsgDistributorGroupAccessDenied), type: 'new_api_error', param: '', code: '' });
      }
      group = requestedGroup;
    }

    const token: RelayTokenRecord = {
      id: 0,
      user_id: userId,
      status: TOKEN_STATUS_ENABLED,
      name: `playground-${group}`,
      created_time: 0n,
      accessed_time: 0n,
      expired_time: 0n,
      remain_quota: 0n,
      unlimited_quota: false,
      model_limits_enabled: false,
      model_limits: '',
      allow_ips: '',
      used_quota: 0n,
      group,
      cross_group_retry: false,
      auto_groups: '',
      allow_user_quota_query: false,
      deleted_at: null,
    };

    return {
      token,
      user,
      group,
      autoGroups: filterTokenAutoGroups(user.group, authenticated.settings.autoGroups, authenticated.settings),
      modelLimits: null,
      pinnedChannelId: 0,
      clientIp,
      rateLimit: authenticated.rateLimit,
      retry: authenticated.retry,
      channelDisable: authenticated.channelDisable,
      isPlayground: true,
    };
  }

  authorizeModel(access: RelayAccess, model: string): void {
    if (model === '') throw invalidRequest('Model is required', 'model');
    if (access.modelLimits !== null && !tokenModelLimitAllows(access.modelLimits, model)) {
      throw accessDenied(`Model ${model} is not allowed for this token`, 'model_forbidden');
    }
  }
}

interface RelayCredential {
  key: string;
  channelIdText: string | null;
}

function relayCredential(authorization: string | undefined): RelayCredential | null {
  let value = (authorization ?? '').trim();
  if (value.startsWith('Bearer ') || value.startsWith('bearer ')) value = value.slice(7).trim();
  if (value.startsWith('sk-')) value = value.slice(3);
  if (value === '') return null;
  const parts = value.split('-');
  if (parts[0] === '') return null;
  if (parts.length === 1) return { key: parts[0], channelIdText: null };
  return { key: parts[0], channelIdText: parts[1] };
}
