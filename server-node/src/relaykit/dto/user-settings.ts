/**
 * `relaykit/dto/user_settings.go` — the per-user preferences the console edits.
 *
 * Three of these are pointers because "never chosen" is a real answer the
 * gateway treats differently from a chosen `false`: quota warnings are received
 * unless the user turned them off, channel notices go to the root admin only
 * when the flag is unset, and Gotify's priority is the one field Go sends even
 * when it is zero (no `omitempty`).
 *
 * The setting is stored as this struct's JSON in the user row
 * (`model/user.go:165-183`), so the table below reproduces every tag for
 * `marshalDto`: an omitted switch keeps its meaning across a save, while a
 * chosen `false` must survive as `false`.
 */

import { marshalDto, type DtoField } from './marshal';
/** `dto.UserSetting`. */
export interface UserSetting {
  /** `QuotaWarningType` — how the user is warned about a low balance. */
  notifyType?: string;
  quotaWarningThreshold?: number;
  /** Unset means warnings are received. */
  quotaWarningEnabled?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  notificationEmail?: string;
  barkUrl?: string;
  gotifyUrl?: string;
  gotifyToken?: string;
  /** Go has no `omitempty` here, so a zero priority is still sent. */
  gotifyPriority: number;
  upstreamModelUpdateNotifyEnabled?: boolean;
  /** Unset means the root administrator receives channel notices. */
  channelNotifyEnabled?: boolean;
  acceptUnsetRatioModel?: boolean;
  recordIpLog?: boolean;
  sidebarModules?: string;
  /** The charging strategy: subscription or wallet. */
  billingPreference?: string;
  language?: string;
}

// Rules follow the tags and declared types in user_settings.go:4-20. A `*bool`
// with omitempty is 'ptr' (lines 6, 15, 17): absent or null leaves the field nil,
// an explicit false is kept. A value-type bool/string/float64 with omitempty is
// 'zero', so choosing the off value stores nothing at all.
const USER_SETTING_FIELDS: readonly DtoField[] = [
  { key: 'notify_type', field: 'notifyType', omit: 'zero' },
  { key: 'quota_warning_threshold', field: 'quotaWarningThreshold', omit: 'zero' },
  { key: 'quota_warning_enabled', field: 'quotaWarningEnabled', omit: 'ptr' },
  { key: 'webhook_url', field: 'webhookUrl', omit: 'zero' },
  { key: 'webhook_secret', field: 'webhookSecret', omit: 'zero' },
  { key: 'notification_email', field: 'notificationEmail', omit: 'zero' },
  { key: 'bark_url', field: 'barkUrl', omit: 'zero' },
  { key: 'gotify_url', field: 'gotifyUrl', omit: 'zero' },
  { key: 'gotify_token', field: 'gotifyToken', omit: 'zero' },
  // user_settings.go:13 — `int` without omitempty, the only always-written scalar.
  { key: 'gotify_priority', field: 'gotifyPriority', omit: 'value' },
  { key: 'upstream_model_update_notify_enabled', field: 'upstreamModelUpdateNotifyEnabled', omit: 'zero' },
  { key: 'channel_notify_enabled', field: 'channelNotifyEnabled', omit: 'ptr' },
  { key: 'accept_unset_model_ratio_model', field: 'acceptUnsetRatioModel', omit: 'zero' },
  { key: 'record_ip_log', field: 'recordIpLog', omit: 'zero' },
  { key: 'sidebar_modules', field: 'sidebarModules', omit: 'zero' },
  { key: 'billing_preference', field: 'billingPreference', omit: 'zero' },
  { key: 'language', field: 'language', omit: 'zero' },
];

/** The JSON stored in the user row by `model/user.go:176-183` (`User.SetSetting`). */
export function marshalUserSetting(setting: UserSetting): Record<string, unknown> {
  return marshalDto(USER_SETTING_FIELDS, setting as unknown as Record<string, unknown>);
}

export function unmarshalUserSetting(value: unknown): UserSetting {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const text = (key: string): string | undefined => typeof source[key] === 'string' ? source[key] as string : undefined;
  const number = (key: string): number | undefined => typeof source[key] === 'number' ? source[key] as number : undefined;
  const flag = (key: string): boolean | undefined => typeof source[key] === 'boolean' ? source[key] as boolean : undefined;
  return {
    gotifyPriority: number('gotify_priority') ?? 0,
    notifyType: text('notify_type'),
    quotaWarningThreshold: number('quota_warning_threshold'),
    quotaWarningEnabled: flag('quota_warning_enabled'),
    webhookUrl: text('webhook_url'),
    webhookSecret: text('webhook_secret'),
    notificationEmail: text('notification_email'),
    barkUrl: text('bark_url'),
    gotifyUrl: text('gotify_url'),
    gotifyToken: text('gotify_token'),
    upstreamModelUpdateNotifyEnabled: flag('upstream_model_update_notify_enabled'),
    channelNotifyEnabled: flag('channel_notify_enabled'),
    acceptUnsetRatioModel: flag('accept_unset_model_ratio_model'),
    recordIpLog: flag('record_ip_log'),
    sidebarModules: text('sidebar_modules'),
    billingPreference: text('billing_preference'),
    language: text('language'),
  };
}

/** `dto.NotifyType*` in this file — the delivery methods a user picks. */
export const UserNotifyMethod = {
  Email: 'email',
  Webhook: 'webhook',
  Bark: 'bark',
  Gotify: 'gotify',
} as const;
